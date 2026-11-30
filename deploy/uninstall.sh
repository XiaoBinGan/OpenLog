#!/usr/bin/env bash
# ─── OpenLog 卸载 ───────────────────────────────────────────────────────
#
# 设计原则：**默认不删数据**。
# 卸载最容易出事的地方不是「容器没删干净」，而是「手一抖把生产库删了」。
# 所以分成三级，必须显式指定才升级：
#
#     bash deploy/uninstall.sh                    # 只停容器（数据/镜像/网络全留）
#     bash deploy/uninstall.sh --remove-container # 停 + 删容器（数据保留，可直接重装）
#     bash deploy/uninstall.sh --purge            # 删容器 + 删数据（不可撤销，需二次确认）
#     bash deploy/uninstall.sh --purge --images   # 连同镜像一起删
#
# 用法：
#     bash deploy/uninstall.sh --dry-run          # 只打印将执行什么，不动线上
#     bash deploy/uninstall.sh --yes              # 跳过交互确认（自动化/CI 用）
#     bash deploy/uninstall.sh --container-name openlog-2   # 同机多实例
#     bash deploy/uninstall.sh --keep-db          # --purge 时保留 PostgreSQL 容器
#     bash deploy/uninstall.sh --list             # 只列出会受影响的资源，然后退出
#
# 卸载**不会**做的事（避免误伤）：
#   * 不删 PostgreSQL 容器（`openlog-pg`）—— 它可能被别的实例共用；
#     要删显式传 --with-postgres；传了也仍然保留数据卷，除非同时 --purge-db-volume
#   * 不删日志卷（openlog-logs）—— 那是排查历史；要删显式传 --purge-logs
#   * 不动代码目录（仓库本身）
#
# 退出码：0 成功；1 失败；2 参数错误。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

CONTAINER_NAME="openlog"
DATA_DIR="$PKG_DIR/data"
LOGS_VOLUME="openlog-logs"
PG_CONTAINER="openlog-pg"
LEVEL="stop"          # stop | remove | purge
ASSUME_YES=0
DRY_RUN=0
LIST_ONLY=0
WITH_POSTGRES=0
PURGE_LOGS=0
PURGE_DB_VOLUME=0
REMOVE_IMAGES=0

log()  { printf '\n▶ %s\n' "$*"; }
ok()   { printf '  ✅ %s\n' "$*"; }
warn() { printf '  ⚠️  %s\n' "$*" >&2; }
die()  { printf '  ❌ %s\n' "$*" >&2; exit 1; }
run()  { if [ "$DRY_RUN" = "1" ]; then printf '  [dry-run] %s\n' "$*"; else eval "$@"; fi; }

usage() { sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; exit 0; }

while [ $# -gt 0 ]; do
  case "$1" in
    --remove-container) LEVEL="remove"; shift ;;
    --purge)           LEVEL="purge"; shift ;;
    --container-name)  CONTAINER_NAME="$2"; shift 2 ;;
    --data-dir)        DATA_DIR="$2"; shift 2 ;;
    --logs-volume)     LOGS_VOLUME="$2"; shift 2 ;;
    --with-postgres)   WITH_POSTGRES=1; shift ;;
    --purge-logs)      PURGE_LOGS=1; shift ;;
    --purge-db-volume) PURGE_DB_VOLUME=1; shift ;;
    --images)          REMOVE_IMAGES=1; shift ;;
    --keep-db)         WITH_POSTGRES=0; shift ;;
    --yes|-y)          ASSUME_YES=1; shift ;;
    --dry-run)         DRY_RUN=1; shift ;;
    --list)            LIST_ONLY=1; shift ;;
    -h|--help)         usage ;;
    *) die "未知参数: $1（--help 看用法）" ;;
  esac
done

command -v docker >/dev/null 2>&1 || die "没有 docker（这个脚本只处理 Docker 部署）"

container_exists() { docker ps -a --format '{{.Names}}' | grep -qx "$1"; }
image_of()        { docker inspect "$1" --format '{{.Config.Image}}' 2>/dev/null || true; }
image_size()      { docker inspect "$1" --format '{{.Size}}' 2>/dev/null || true; }

# ─── 1. 盘点 ───────────────────────────────────────────────────────────
log "将受影响的对象"
FOUND=0
if container_exists "$CONTAINER_NAME"; then
  img="$(image_of "$CONTAINER_NAME")"
  size="$(image_size "$CONTAINER_NAME")"
  ok "容器 $CONTAINER_NAME（镜像 ${img:-未知}，占用 ${size:-?} 字节）"
  FOUND=1
else
  warn "容器 $CONTAINER_NAME 不存在（可能已经卸载过）"
fi

DATA_BYTES=0
if [ -d "$DATA_DIR" ]; then
  DATA_BYTES="$(du -sk "$DATA_DIR" 2>/dev/null | awk '{print $1*1024}')"
  ok "数据目录 $DATA_DIR（$(du -sh "$DATA_DIR" 2>/dev/null | awk '{print $1}')）"
fi

# 数据里有没有真实配置/日志（决定 --purge 的提示语气）
DATA_HAS_CONTENT=0
if [ -d "$DATA_DIR" ] && [ -n "$(ls -A "$DATA_DIR" 2>/dev/null)" ]; then DATA_HAS_CONTENT=1; fi

if [ "$WITH_POSTGRES" = "1" ] && container_exists "$PG_CONTAINER"; then
  ok "PostgreSQL 容器 $PG_CONTAINER"
fi
if [ "$PURGE_LOGS" = "1" ]; then
  ok "日志卷 $LOGS_VOLUME"
fi

if [ "$FOUND" = "0" ] && [ "$DATA_HAS_CONTENT" = "0" ]; then
  log "没有可卸载的内容"
  exit 0
fi

if [ "$LIST_ONLY" = "1" ]; then
  exit 0
fi

# ─── 2. 确认 ───────────────────────────────────────────────────────────
confirm() {
  # dry-run 本来就不动线上，不需要确认；它也必须在非交互环境跑完（CI 里看会执行什么）
  [ "$DRY_RUN" = "1" ] && return 0
  [ "$ASSUME_YES" = "1" ] && return 0
  if [ ! -t 0 ]; then
    die "非交互环境必须显式传 --yes（避免脚本里误删）"
  fi
  local answer
  printf '  %s [y/N] ' "$1"
  read -r answer
  case "$answer" in
    y|Y|yes|YES) return 0 ;;
    *) die "已取消（什么都没动）" ;;
  esac
}

case "$LEVEL" in
  stop)
    log "只停止容器（数据、镜像、网络都保留）"
    confirm "停止容器 $CONTAINER_NAME？"
    run "docker stop '$CONTAINER_NAME' >/dev/null"
    ok "已停止。重新启动：docker start $CONTAINER_NAME"
    ok "要彻底删除容器：bash $0 --remove-container"
    ;;
  remove)
    log "停止并删除容器（数据保留，可直接重装）"
    confirm "删除容器 $CONTAINER_NAME？数据目录 $DATA_DIR 会保留。"
    run "docker rm -f '$CONTAINER_NAME' >/dev/null"
    ok "容器已删除；数据仍在 $DATA_DIR"
    ;;
  purge)
    log "⚠️  彻底卸载：容器 + 数据"
    if [ "$DATA_HAS_CONTENT" = "1" ]; then
      warn "数据目录 $DATA_DIR 里有内容（配置 / 数据库 / 令牌 / 历史指标）"
      warn "删除后**不可恢复**，需要重新部署并重新配置"
    fi
    confirm "确认彻底删除容器 $CONTAINER_NAME 与数据目录 $DATA_DIR？"
    run "docker rm -f '$CONTAINER_NAME' >/dev/null"

    if [ -d "$DATA_DIR" ]; then
      # 先备份一份最近的状态文件，方便事后追溯（不含令牌）
      if [ -f "$DATA_DIR/../.last-deploy.json" ]; then
        run "cp '$DATA_DIR/../.last-deploy.json' '/tmp/openlog-last-deploy-$(date +%s).json' 2>/dev/null || true"
      fi
      run "rm -rf '$DATA_DIR'"
      ok "数据目录已删除"
    fi

    if [ "$PURGE_LOGS" = "1" ]; then
      run "docker volume rm '$LOGS_VOLUME' >/dev/null 2>&1 || true"
      ok "日志卷已删除"
    else
      ok "日志卷 $LOGS_VOLUME 保留（要删加 --purge-logs）"
    fi

    if [ "$WITH_POSTGRES" = "1" ]; then
      if container_exists "$PG_CONTAINER"; then
        run "docker rm -f '$PG_CONTAINER' >/dev/null"
        ok "PostgreSQL 容器已删除"
      fi
      if [ "$PURGE_DB_VOLUME" = "1" ]; then
        run "docker volume rm openlog-pgdata >/dev/null 2>&1 || true"
        ok "PostgreSQL 数据卷已删除"
      else
        ok "PostgreSQL 数据卷保留（要删加 --purge-db-volume）"
      fi
    else
      ok "PostgreSQL 容器未动（要删加 --with-postgres）"
    fi
    ;;
  *) die "内部错误：未知级别 $LEVEL" ;;
esac

# ─── 3. 镜像 ───────────────────────────────────────────────────────────
if [ "$REMOVE_IMAGES" = "1" ] && [ "$LEVEL" != "stop" ]; then
  log "删除 OpenLog 镜像"
  imgs="$(docker images 'openlog' --format '{{.Repository}}:{{.Tag}}' 2>/dev/null || true)"
  if [ -z "$imgs" ]; then
    ok "没有 openlog:* 镜像"
  else
    printf '%s\n' "$imgs" | sed 's/^/    /'
    confirm "删除以上镜像？"
    printf '%s\n' "$imgs" | while read -r img; do
      [ -n "$img" ] || continue
      run "docker rmi '$img' >/dev/null 2>&1 || true"
    done
    ok "镜像已删除"
  fi
else
  ok "镜像保留（要删加 --images）"
fi

# ─── 4. 善后提示 ───────────────────────────────────────────────────────
log "完成"
echo "  重新部署："
echo "    bash $PKG_DIR/install.sh            # 离线包"
echo "    npm run deploy                       # 仓库里"
echo
echo "  残留检查（可选）："
echo "    docker ps -a | grep openlog"
echo "    docker volume ls | grep openlog"
echo "    docker images | grep openlog"
echo
echo "  代码目录未动：$PKG_DIR"
