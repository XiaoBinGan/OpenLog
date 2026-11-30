import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 部署脚本的回归守卫。
 *
 * 这些 bug 全部是在真实目标机（4卡T4，Docker 29.1.2）上实测暴露的，
 * 不是假想场景 —— 每个用例对应一次实际失败。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

describe('uninstall.sh —— 默认不删数据', () => {
  const un = read('deploy/uninstall.sh');

  /**
   * 卸载最容易出事的地方不是「容器没删干净」，是「手一抖把生产库删了」。
   * 所以默认级别必须是**只停容器**，删东西要显式升级。
   */
  it('默认级别是 stop（只停容器，不删数据）', () => {
    expect(un).toMatch(/LEVEL="stop"/);
    expect(un).toContain('只停止容器（数据、镜像、网络都保留）');
  });

  it('三级破坏程度都存在且逐级升级', () => {
    expect(un).toContain('--remove-container');
    expect(un).toContain('--purge');
    // purge 必须额外确认，且提示不可恢复
    expect(un).toContain('不可恢复');
  });

  it('--purge 在非交互环境必须 --yes（防脚本里误删）', () => {
    expect(un).toContain('非交互环境必须显式传 --yes');
    expect(un).toMatch(/\[ ! -t 0 \]/);
  });

  it('数据目录有内容时额外警告一次', () => {
    expect(un).toContain('DATA_HAS_CONTENT');
    expect(un).toContain('删除后**不可恢复**');
  });

  it('PG 容器与日志卷默认不动（可能被别的实例共用）', () => {
    expect(un).toContain('PostgreSQL 容器未动');
    expect(un).toMatch(/日志卷 \$LOGS_VOLUME 保留/);
    expect(un).toContain('--with-postgres');
    expect(un).toContain('--purge-logs');
  });

  it('--dry-run / --list 都不动线上', () => {
    expect(un).toMatch(/DRY_RUN.*=.*1/);
    expect(un).toContain('LIST_ONLY');
    expect(un).toContain('[dry-run]');
  });

  it('只删 openlog:* 镜像（不碰其它项目）', () => {
    expect(un).toMatch(/docker images 'openlog'/);
  });
});

describe('MANUAL.md —— 快速上手与卸载章节', () => {
  const manual = read('deploy/MANUAL.md');

  it('有「快速上手」且提供三种部署路径', () => {
    expect(manual).toContain('## 0. 快速上手');
    expect(manual).toContain('本机试跑');
    expect(manual).toContain('离线包部署');
    expect(manual).toContain('远程一键部署');
  });

  it('快速上手给出「装完先看什么」的验证清单', () => {
    expect(manual).toContain('/api/health');
    expect(manual).toContain('/api/version');
    expect(manual).toContain('healthy');
  });

  it('有「卸载」章节，且写明刻意不动的对象', () => {
    expect(manual).toContain('## 13. 卸载');
    expect(manual).toContain('刻意不动的三样东西');
    expect(manual).toContain('uninstall.sh');
  });

  it('目录同时索引这两章', () => {
    expect(manual).toMatch(/#13-卸载/);
    expect(manual).toMatch(/#0-快速上手/);
  });
});

describe('deploy.sh —— HAMi 能力自检', () => {
  const deploy = read('deploy/deploy.sh');

  /**
   * OpenLog 纯读集群，**不安装** HAMi。装不装只影响 vGPU 分配列与算力实测。
   * 自检的作用是：用户看到「—」时能知道是「集群没有 HAMi」而不是「装坏了」。
   */
  it('提供自检函数并在部署末尾调用', () => {
    expect(deploy).toContain('check_hami_support()');
    const call = deploy.lastIndexOf('check_hami_support');
    const def = deploy.indexOf('check_hami_support()');
    expect(call).toBeGreaterThan(def);
  });

  it('自检走集群维度端点（/api/k8s/clusters 再取 id 查 usage），不依赖宿主机 kubectl', () => {
    // 曾经写成 /api/k8s/usage —— 那个路径不存在（404），自检永远静默跳过
    expect(deploy).toContain('/api/k8s/clusters');
    expect(deploy).toContain('/api/k8s/clusters/$cid/usage');
    // 注释里允许提到旧路径（说明为什么不用它），但不能真的去请求
    expect(deploy).not.toMatch(/http_get "[^"]*\/api\/k8s\/usage"/);
    expect(deploy).not.toMatch(/kubectl\s+get\s+nodes?-o\s+json/);
  });

  it('没有配置 K8s 集群时跳过（纯 Docker 部署不该看到 HAMi 提示）', () => {
    expect(deploy).toMatch(/\[ -n "\$cid" \] \|\| return 0/);
  });

  it('任何失败都静默跳过（自检不能变成新的失败点）', () => {
    // 取 token 失败 / 接口 403 / 响应没有 available 字段 → 直接 return 0
    expect(deploy).toMatch(/\[ -n "\$tok" \] \|\| return 0/);
    expect(deploy).toContain('2>/dev/null || true');
    expect(deploy).toMatch(/grep -q '"available"' \<\<\< "\$usage"/);
  });

  it('未检测到时给中文提示与下一步，而不是只说「不可用」', () => {
    expect(deploy).toContain('HAMi：未检测到');
    expect(deploy).toContain('vGPU 分配列与算力实测显示「—」');
    expect(deploy).toContain('deploy/k8s/cluster/README.md');
  });

  it('调用点在 ACCESS_TOKEN 解析之后（否则永远拿不到 token）', () => {
    const tokenAssign = deploy.indexOf('ACCESS_TOKEN="$(cat "$DATA_DIR/.auth_token"');
    const call = deploy.lastIndexOf('check_hami_support');
    expect(tokenAssign).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(tokenAssign);
  });
});

describe('make-packages.sh —— 构建前必须检查 Docker 磁盘', () => {
  const pkg = read('deploy/scripts/make-packages.sh');

  /**
   * 事故：2026-11-29 连续两次打包失败，报错是 `npm install ... exit code 1/228`，
   * 真因却是 Docker Desktop 虚拟磁盘 58.4G 写满（宿主还有 200G+，宿主 `df` 看不出来）。
   * 所以脚本必须在构建前用**容器内 df** 判定空间，并在不足时给出中文处理路径。
   */
  it('构建前调用空间检查，且阈值可配', () => {
    expect(pkg).toContain('ensure_docker_space');
    expect(pkg).toMatch(/DOCKER_MIN_FREE_MB="\$\{DOCKER_MIN_FREE_MB:-\d+\}"/);
    // 调用点必须在出包源之后、构建之前
    const call = pkg.indexOf('ensure_docker_space\n');
    const build = pkg.indexOf('docker build --provenance=false');
    expect(call).toBeGreaterThan(0);
    expect(call).toBeLessThan(build);
  });

  it('用容器内 df 读空间（宿主 df 看不出 Docker VM 的上限）', () => {
    expect(pkg).toContain('docker run --rm alpine:latest df -k /');
  });

  it('空间不足的提示必须写清真因与三条处理路径', () => {
    expect(pkg).toContain('docker builder prune -af');
    expect(pkg).toContain('Disk image size');
    expect(pkg).toContain('npm install');
  });

  it('--prune 可在构建前自动清理', () => {
    expect(pkg).toContain('--prune)');
    expect(pkg).toContain('docker builder prune -af >/dev/null 2>&1 || true');
  });
});

describe('deploy.sh —— 容器/镜像不能混查', () => {
  const deploy = read('deploy/deploy.sh');

  it('所有 docker inspect 都带 --type container（否则容器不存在时会去查同名镜像）', () => {
    // 事故：首次部署时镜像已 load、容器还没建，`docker inspect openlog` 命中了
    // openlog:latest 这个镜像，模板 {{.Image}} 报 “map has no entry for key Image”，
    // 在 set -e 下直接打死脚本 —— 表现为「部署失败」但容器根本没起来。
    // 只看**可执行行**：注释里出现 `docker inspect openlog` 是说明文字
    //（例如解释 health-cmd 判据时引用了它），不该被当成命令断言。
    // 这条守卫的目的是「别让容器不存在时误查同名镜像」，误报会逼人删掉有价值的注释。
    const lines = deploy
      .split('\n')
      .filter(l => l.includes('docker inspect'))
      .filter(l => !l.trim().startsWith('#'));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line, `未带 --type container: ${line.trim()}`).toContain('--type container');
    }
  });

  it('取不到上一个镜像时不致命（首次部署本来就没有）', () => {
    expect(deploy).toMatch(/docker inspect --type container "\$CONTAINER_NAME" --format '\{\{\.Image\}\}'[^\n]*\|\| true/);
  });

  it('健康检查不硬依赖 curl（curl → wget → 容器内 node）', () => {
    expect(deploy).toContain('http_code()');
    expect(deploy).toContain('http_get()');
    expect(deploy).toMatch(/wh?i?c?h?e?n?|command -v curl/);
    expect(deploy).toContain('docker exec "$CONTAINER_NAME" node -e');
  });

  it('http_get 的第二参数可选（set -u 下 $2 会 unbound variable）', () => {
    expect(deploy).toContain('local auth="${2:-}"');
  });
});

describe('install.sh —— 一键部署的健壮性', () => {
  const install = read('deploy/install.sh');

  it('显式参数必须生效（曾静默沿用旧 deploy.env，把新实例建到旧端口上）', () => {
    expect(install).toContain('EXPLICIT_CONFIG');
    for (const flag of ['--port', '--data-dir', '--container-name', '--with-postgres', '--db-url']) {
      const line = install.split('\n').find(l => l.trim().startsWith(flag + ')'));
      expect(line, `${flag} 未置 EXPLICIT_CONFIG`).toContain('EXPLICIT_CONFIG=1');
    }
  });

  it('多实例各有独立配置文件（--env-file，并传给 deploy.sh）', () => {
    expect(install).toContain('--env-file');
    expect(install).toContain('ENV_FILE_OVERRIDE');
    expect(install).toContain('DEPLOY_ENV_FILE="$ENV_FILE"');
  });

  it('PostgreSQL：包内归档优先，其次 docker pull，最后给三条明确出路', () => {
    expect(install).toContain('postgres-*.tar.gz');   // 包内归档
    expect(install).toMatch(/docker pull "\$PG_IMAGE"/); // 有外网时兜底
    expect(install).toMatch(/离线环境/);              // 失败时的指引
  });

  it('旧 Docker 会提示没有 docker compose 但继续（脚本本身不需要 compose）', () => {
    expect(install).toContain('DOCKER_VER');
    expect(install).toMatch(/不需要 compose/);
    // 提示文案里不能出现裸反引号（双引号内会被 shell 当命令执行）
    const hint = install.split('\n').find(l => l.includes('没有 docker compose 子命令'));
    expect(hint).toBeTruthy();
    expect(hint).not.toContain('`');
  });

  it('失败时区分「启动前失败」与「回滚过」（原提示一律说已回滚，误导排查）', () => {
    expect(install).toMatch(/并没有发生回滚/);
  });
});

describe('构建一致性 —— 换行符必须统一为 LF', () => {
  const gitattrs = (() => {
    try { return read('.gitattributes'); } catch { return ''; }
  })();

  it('.gitattributes 强制文本文件用 LF', () => {
    // 真因记录：Windows 开发机 core.autocrlf=true，工作区 CRLF；
    // Linux 服务器检出 LF。同一份源码构建出的前端产物 hash 不同：
    //   CRLF 上下文 → index-EGEQfdxr.js
    //   LF   上下文 → index-D_DQ4OgQ.js
    // 排查时先后误判为「Docker 构建缓存复用旧层」和「架构差异」，都不是。
    // 决定性的对照：在 243 上用同一 commit 的 git 检出（LF）--no-cache 构建
    // 得到 D_DQ4OgQ；用 Windows 上传的上下文（CRLF）--no-cache 构建得到 EGEQfdxr。
    expect(gitattrs).toMatch(/text=auto/);
    expect(gitattrs).toMatch(/eol=lf/);
  });

  it('Windows 批处理脚本单独豁免（cmd.exe 不认 LF）', () => {
    if (!gitattrs) return;
    expect(gitattrs).toMatch(/\*\.(bat|cmd)\s+text eol=crlf/);
  });

  it('二进制文件禁止换行符转换', () => {
    if (!gitattrs) return;
    // 缺了这条，png/woff/node 会被当作文本转换，直接损坏。
    for (const ext of ['png', 'woff2', 'node', 'gz']) {
      expect(gitattrs, `${ext} 应声明 binary`).toMatch(new RegExp(`\\*\\.${ext} binary`));
    }
  });
});

describe('install.sh —— 架构自检（装错架构的包）', () => {
  const install = read('deploy/install.sh');

  it('有架构归一化：uname 与 docker 的叫法要能对上', () => {
    // uname 给 x86_64 / aarch64；docker 给 amd64 / arm64。
    // 不做归一化直接比，x86 机器装 x86 包都会被判成不匹配。
    expect(install).toContain('host_arch');
    expect(install).toMatch(/x86_64\|amd64\)\s+echo amd64/);
    expect(install).toMatch(/aarch64\|arm64\|armv8\*\)\s+echo arm64/);
  });

  it('从归档里读架构走 manifest.json，不裸 grep 整个 tar 流', () => {
    // 裸 `tar -xOf f | grep` 会把 layer.tar 等二进制算进来，
    // grep 输出 "Binary file (standard input) matches" 而不是字段值。
    expect(install).toContain('archive_arch');
    expect(install).toMatch(/tar -xzOf "\$f" manifest\.json/);
    expect(install).toMatch(/"Config"/);
  });

  it('应用镜像与 PostgreSQL 镜像都要校验', () => {
    expect(install).toMatch(/check_arch "应用镜像"/);
    expect(install).toMatch(/check_arch "PostgreSQL 镜像"/);
  });

  it('导入后再用镜像元数据复核（tar 里的 json 可能不止一个）', () => {
    expect(install).toMatch(/docker image inspect "openlog:\$IMAGE_TAG" --format '\{\{\.Architecture\}\}'/);
  });

  it('有不匹配时的逃生参数，且默认拦截', () => {
    expect(install).toContain('--allow-arch-mismatch');
    expect(install).toMatch(/ALLOW_ARCH_MISMATCH=0/);   // 默认拦截，不是默认放行
  });

  it('报错文案要说清三件事：两边架构、真实症状、该换哪个包', () => {
    const msg = install.slice(install.indexOf('check_arch()'), install.indexOf('HOST_ARCH='));
    expect(msg).toContain('架构不匹配');
    expect(msg).toMatch(/本机: \$want/);
    expect(msg).toMatch(/包内: \$got/);
    expect(msg).toContain('exec format error');   // 真实症状，否则用户查不到架构上
    expect(msg).toContain('arm64');               // 对应包名提示
  });

  it('--skip-load 时不做文件级校验（镜像已就位，没有归档可读）', () => {
    expect(install).toMatch(/\[ "\$SKIP_LOAD" = "1" \] && CHECK_ARCH=0/);
  });
});

describe('离线 compose 文件', () => {
  it('用格式 2.4（v1 与 v2 都认，且支持 depends_on.condition）', () => {
    const compose = read('deploy/docker-compose.offline.yml');
    expect(compose).toMatch(/^version: "2\.4"$/m);
    expect(compose).toContain('condition: service_healthy');
  });

  it('用已导入的镜像，不 build（目标机没有源码）', () => {
    const compose = read('deploy/docker-compose.offline.yml');
    expect(compose).toContain('image: ${OPENLOG_IMAGE:-openlog:latest}');
    expect(compose).not.toMatch(/^\s*build:/m);
  });
});

describe('SQLite 备份 —— WAL 模式下不能 cp', () => {
  const sh = fs.readFileSync(path.join(ROOT, 'deploy/deploy.sh'), 'utf8');

  it('用 .backup 在线备份（能正确处理 WAL）', () => {
    expect(sh).toContain('.backup');
  });

  it('**没有 cp 兜底**（cp 主文件会丢未 checkpoint 的数据）', () => {
    // 唯一允许出现 cp 的地方不该是备份主 db
    expect(sh).not.toMatch(/cp -p '\$DATA_DIR\/openlog\.db'/);
  });

  it('缺 sqlite3 时明确失败并给出安装命令', () => {
    expect(sh).toMatch(/command -v sqlite3/);
    expect(sh).toContain('apt-get install -y sqlite3');
  });

  it('备份后做完整性校验（不是只看文件存在）', () => {
    expect(sh).toContain('PRAGMA integrity_check');
  });
});
