/**
 * 算力日报（纯函数：输入归因 + 策略，输出一段 markdown）。
 *
 * 为什么用「日报」而不是「自动停止」：
 *   自动停止需要写权限，而试跑凭证只有监控只读。但闲置 DSW 的成因绝大多数是
 *   **忘了关**，不是「故意占着」——一份每天准时出现在群里的清单，本身就是有效管控。
 *   它不依赖任何权限，也不会误伤任何人（不做事，只说话）。
 *
 * 输出刻意做成 markdown：飞书/钉钉/企业微信的 webhook 都能直接渲染，
 * 邮件正文也能看，粘到 issue 里也不会散架。
 */

const pad = (n) => String(n).padStart(2, '0');

/** 北京时间「YYYY-MM-DD HH:mm」 */
export function beijingTime(date = new Date()) {
  const d = new Date(date.getTime() + 8 * 3600_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

const LEVEL_ICON = { critical: '🔴', alert: '🟠', warn: '🟡', ok: '🟢' };
const LEVEL_LABEL = { critical: '建议停止', alert: '需确认', warn: '留意', ok: '正常' };

/** 人员名字太长时截断（SSO 角色名动辄 50 字符） */
function shortUser(name) {
  const s = String(name || '(未知)');
  if (s.length <= 28) return s;
  // `AliyunReservedSSO-sso-developer(Role)` → `…pai-developer(Role)`
  return `…${s.slice(-26)}`;
}

/**
 * 生成日报。
 *
 * @param {object} input
 * @param {object} input.classification `classifyWaste()` 的输出
 * @param {object} [input.live]        实时快照（可选，用于头部水位）
 * @param {Date}   [input.now]
 * @param {string} [input.quotaId]
 * @param {string} [input.regionId]
 * @param {string} [input.consoleUrl]  控制台直链
 * @returns {{ title: string, markdown: string, level: string, hasIssue: boolean }}
 */
export function buildDailyDigest({
  classification, live, now = new Date(), quotaId, regionId, consoleUrl,
}) {
  const c = classification || { enabled: false, items: [], counts: { critical: 0, alert: 0, warn: 0 }, idleCards: 0, affectedUsers: [] };
  const when = beijingTime(now);
  const level = c.level || 'ok';
  const hasIssue = (c.items?.length ?? 0) > 0;

  const title = `PAI 算力日报 ${when.slice(0, 10)} ${LEVEL_ICON[level] || ''}`.trim();
  const lines = [];

  lines.push(`**${title}**`);
  lines.push('');

  // 头部水位
  if (live?.ok) {
    const alloc = live.allocatedCards ?? '—';
    const total = live.totalCards ?? '—';
    const util = live.utilizationPercent != null ? `${live.utilizationPercent.toFixed(1)}%` : '—';
    const zero = live.waste?.zeroUtilCards ?? '—';
    const sampled = live.summary?.sampledCards ?? '—';
    lines.push(`配额 \`${quotaId || '—'}\` · 已分配 **${alloc}/${total}** · 利用率 **${util}** · 一次没算 **${zero}/${sampled}** 张`);
  } else {
    lines.push(`配额 \`${quotaId || '—'}\``);
  }
  lines.push('');

  if (!hasIssue) {
    lines.push(`🟢 没有达到阈值的闲置实例（策略：DSW 闲置 ≥ ${c.policy?.warnHours ?? 2}h 才提示）`);
    return { title, markdown: lines.join('\n'), level: 'ok', hasIssue: false };
  }

  // 按人汇总（这一块是给人压力最直接的）
  lines.push(`**闲置 ${c.idleCards} 张卡，涉及 ${c.affectedUsers.length} 人**`);
  lines.push('');
  lines.push('| 责任人 | 闲置卡 | 级别 |');
  lines.push('|---|---:|---|');
  for (const u of c.affectedUsers) {
    lines.push(`| ${shortUser(u.userName)} | ${u.idleCards} | ${LEVEL_ICON[u.level]} ${LEVEL_LABEL[u.level]} |`);
  }
  lines.push('');

  // 明细
  lines.push('**明细**');
  lines.push('');
  lines.push('| 实例 | 类型 | 闲置/采样 | 利用率 | 责任人 | 建议 |');
  lines.push('|---|---|---:|---:|---|---|');
  for (const it of c.items) {
    lines.push(
      `| \`${it.workloadName}\` | ${String(it.workloadType).toUpperCase()} | `
      + `${it.idleCards}/${it.sampledCards} | ${it.avgUtilization ?? '—'}% | `
      + `${shortUser(it.userName)} | ${LEVEL_ICON[it.level]} ${it.suggestion} |`,
    );
  }
  lines.push('');

  // 说明与入口
  const p = c.policy || {};
  lines.push(`> 判定：DSW 闲置 ≥ ${p.warnHours}h 提示 / ≥ ${p.alertHours}h 需确认 / ≥ ${p.criticalHours}h 建议停止。`);
  lines.push('> 训练任务（DLC）不计入——它的低利用率来自数据加载与落盘，停掉会丢训练进度。');
  if (consoleUrl) {
    lines.push('');
    lines.push(`[到 PAI 控制台处理](${consoleUrl})`);
  }

  return { title, markdown: lines.join('\n'), level, hasIssue: true };
}

/**
 * 生成控制台直链（不同配额/工作空间的 URL 结构不一样，这里用最通用的工作空间详情页）。
 */
export function consoleUrlFor({ regionId = 'cn-wulanchabu', workspaceId = '200001', quotaId = '' } = {}) {
  const base = 'https://pai.console.aliyun.com/';
  const q = new URLSearchParams({ regionId, workspaceId });
  const hash = quotaId ? `#/workspace/detail/base?quotaId=${quotaId}` : '#/workspace/detail/base';
  return `${base}?${q}${hash}`;
}
