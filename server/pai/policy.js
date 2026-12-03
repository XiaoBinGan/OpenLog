/**
 * 闲置分级策略（纯函数）。
 *
 * 为什么需要分级而不是一个阈值：
 * 「闲置 2 小时」和「闲置 3 天」是完全不同的事 —— 前者可能是人在思考，
 * 后者基本是忘了关。用一个阈值要么天天误报（阈值太低），要么永远不报（阈值太高）。
 *
 * 三级对应三种处理方式：
 *   warn     （默认 2h）  → 页面上标一下，不打扰人
 *   alert    （默认 12h） → 进日报高亮，让本人看到
 *   critical （默认 72h） → 单独列出 + 建议停止
 *
 * 只看 DSW：DLC 是训练任务，它的「利用率低」来自数据加载/落盘/评估，
 * 停掉会丢训练进度。训练任务的低效属于效率优化，不是浪费治理。
 */

/** 默认策略；数字按「交互式环境的真实使用节奏」定，不是拍的 */
export const DEFAULT_POLICY = Object.freeze({
  enabled: true,
  warnHours: 2,
  alertHours: 12,
  criticalHours: 72,
  /** 少于这个卡数不进入报告（1 卡实例刷屏没意义） */
  minIdleCards: 1,
  /** 指标口径：只要 DSW（见文件头） */
  onlyDsw: true,
});

const HOUR = 60;

/** 把外部传入的策略归一化，任何非法值回落到默认 */
export function normalizePolicy(input = {}) {
  const p = { ...DEFAULT_POLICY };
  if (typeof input.enabled === 'boolean') p.enabled = input.enabled;
  for (const key of ['warnHours', 'alertHours', 'criticalHours']) {
    const v = Number(input[key]);
    if (Number.isFinite(v) && v >= 0) p[key] = v;
  }
  // 保证三级严格递增，否则分级就乱了
  if (p.alertHours < p.warnHours) p.alertHours = p.warnHours;
  if (p.criticalHours < p.alertHours) p.criticalHours = p.alertHours;

  const minCards = Number(input.minIdleCards);
  if (Number.isFinite(minCards) && minCards >= 0) p.minIdleCards = Math.round(minCards);
  if (typeof input.onlyDsw === 'boolean') p.onlyDsw = input.onlyDsw;
  return p;
}

/**
 * 判定单个工作负载的闲置等级。
 *
 * @param {{idleCards:number, sampledCards:number, avgUtilization:number|null, idleMinutes?:number}} workload
 * @param {object} policy
 * @returns {'critical'|'alert'|'warn'|'ok'}
 */
export function levelOf(workload, policy = DEFAULT_POLICY) {
  const p = normalizePolicy(policy);
  const idleCards = Number(workload?.idleCards) || 0;
  if (idleCards < Math.max(1, p.minIdleCards)) return 'ok';

  // 闲置时长：能用 idleMinutes 就用，否则按利用率反推。
  //
  // ⚠️ 反推只能给到「一整天的量级」——归因层看的是一个 1 小时窗口，
  // 它知道「此刻是 0%」，但不知道「已经 0% 多久」。所以折算上限是 24h，
  // 这也意味着**单靠快照永远判不出 critical（72h）**：
  //   · 0% 的实例 → 24h → alert（需确认），这是诚实的结论
  //   · 要判 critical，必须由调用方从历史数据（TSDB 趋势）算出真实 idleMinutes 传进来
  // 与其编一个「肯定闲置三天」的判断，不如老实停在 alert。
  let hours = Number(workload?.idleMinutes) / HOUR;
  if (!Number.isFinite(hours)) {
    const util = Number(workload?.avgUtilization);
    hours = Number.isFinite(util) ? (util <= 0 ? 24 : Math.max(0, (1 - util / 100) * 24)) : 0;
  }

  if (hours >= p.criticalHours) return 'critical';
  if (hours >= p.alertHours) return 'alert';
  if (hours >= p.warnHours) return 'warn';
  return 'ok';
}

/**
 * 对一次归因结果做分级。
 *
 * @param {object} attribution `attributeCards()` 的输出
 * @param {object} policy
 * @returns {{
 *   enabled: boolean,
 *   policy: object,
 *   level: 'critical'|'alert'|'warn'|'ok',
 *   items: Array<object>,   // 有问题的，按严重程度排序
 *   counts: { critical:number, alert:number, warn:number },
 *   idleCards: number,
 *   affectedUsers: Array<{userName:string, idleCards:number, level:string}>,
 * }}
 */
export function classifyWaste(attribution, policy = DEFAULT_POLICY) {
  const p = normalizePolicy(policy);
  const empty = {
    enabled: p.enabled, policy: p, level: 'ok', items: [],
    counts: { critical: 0, alert: 0, warn: 0 }, idleCards: 0, affectedUsers: [],
  };
  if (!p.enabled) return empty;

  const workloads = Array.isArray(attribution?.byWorkload) ? attribution.byWorkload : [];
  const items = [];
  for (const w of workloads) {
    if (p.onlyDsw && String(w.workloadType || '').toLowerCase() !== 'dsw') continue;
    const level = levelOf(w, p);
    if (level === 'ok') continue;
    items.push({
      workloadId: w.workloadId,
      workloadName: w.workloadName || w.workloadId,
      userName: w.userName || '',
      workloadType: w.workloadType || '',
      idleCards: Number(w.idleCards) || 0,
      sampledCards: Number(w.sampledCards) || 0,
      avgUtilization: w.avgUtilization ?? null,
      level,
      suggestion: level === 'critical'
        ? '确认无人使用后停止（可随时恢复）'
        : level === 'alert'
          ? '通知责任人确认是否还需要'
          : '页面标记，不打扰',
    });
  }

  const order = { critical: 0, alert: 1, warn: 2 };
  items.sort((a, b) => (order[a.level] - order[b.level]) || (b.idleCards - a.idleCards));

  const counts = { critical: 0, alert: 0, warn: 0 };
  const users = new Map();
  let idleCards = 0;
  for (const it of items) {
    counts[it.level] += 1;
    idleCards += it.idleCards;
    const u = it.userName || '(未知)';
    if (!users.has(u)) users.set(u, { userName: u, idleCards: 0, level: 'warn' });
    const rec = users.get(u);
    rec.idleCards += it.idleCards;
    if (order[it.level] < order[rec.level]) rec.level = it.level;
  }

  const level = counts.critical > 0 ? 'critical' : counts.alert > 0 ? 'alert' : counts.warn > 0 ? 'warn' : 'ok';

  return {
    enabled: true,
    policy: p,
    level,
    items,
    counts,
    idleCards,
    affectedUsers: [...users.values()].sort((a, b) => b.idleCards - a.idleCards),
  };
}
