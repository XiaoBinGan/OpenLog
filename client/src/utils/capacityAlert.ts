/**
 * capacityAlert.ts —— 容量告警弹窗的**抑制逻辑**（纯函数，可被 vitest 覆盖）。
 *
 * 需求原文：
 *   「内存使用超过 90% / 磁盘超过 80% 就报警，这种弹出框持续展示在屏幕上，
 *    除非手动点击关闭，一小时内不显示，未处理继续弹出」
 *
 * 这里要精确表达三件事：
 *   1. **持续展示**：弹窗没有自动关闭、没有倒计时、点遮罩也不关 —— 只有明确的
 *      「我知道了」按钮才关。所以本模块不提供任何 timeout / 自动消失逻辑。
 *   2. **关掉后一段时间不弹**：按**告警指纹**（kind + 阈值 + 级别）分别记关闭时间，
 *      不是全局静音，也不是"同一个内存告警压住三次不同级别的提醒"。
 *   3. **未处理继续弹**：snooze 到点后，只要仍然超标就重新弹。
 *
 * ─────────────────────────────────────────────────────────────
 * P3-6 为什么重写抑制层（v1 → v2）
 *
 * v1 按 `alert.key`（memory / disk:/data）存一条 `关闭时间戳`，看起来没问题，
 * 但有两个真实缺口：
 *
 *   a) **一次轮询的缺席就把 snooze 永久删掉**。v1 在每轮轮询里调用
 *      `pruneSnoozes(prev, 当前告警 key)`，只要某一轮 `/api/monitor/stats`
 *      返回的告警里没有这个 key（设置保存的中间态、多实例负载均衡到另一台、
 *      磁盘无名盘下标漂移……），这条"关过了"的记录就没了，下一轮立刻再弹。
 *      用户体感就是「关过也没用，一进页面就又弹」。
 *
 *   b) **没有指纹**：warn 升级到 critical（95.5% 继续涨到 98%）会被静默压住，
 *      而反过来"每次刷新都弹"的怀疑也印证了抑制层没有区分
 *      「同一次告警」和「新的一次/更严重的一次」。
 *
 * v2 因此改成：
 *   · 记录 = 指纹（`mem:90:critical` / `disk:80:warn`）+ 覆盖的告警 key 列表；
 *   · 记录只按**到期时间**清，不再按"这一轮看起来有没有告警"清 —— 一次坏轮询
 *     不该让用户重新挨一遍弹窗；
 *   · 升级（warn → critical）或继续恶化（百分比再涨 ≥2pp）允许再弹一次，
 *     但同一条告警（同一 key）距上次弹窗不足 **10 分钟**时先压住，避免抖动刷屏；
 *   · 最多保留 20 条指纹，按最近一次弹窗时间淘汰；
 *   · localStorage 损坏 / 隐私模式 → 静默降级成模块级内存表（同一次页面会话内
 *     仍然只弹一次），不会再出现"每个页面都弹"。
 *
 * v1 的纯函数（readSnoozes / isSnoozed / visibleAlerts / snoozeAlerts /
 * pruneSnoozes ……）保留原语义，只用于**迁移旧数据**与历史测试，不再参与渲染。
 */
// 本文件被组件与单测共同使用；不要在模块顶层触碰 window / document。

/** 一条告警的最小形状（与 server/capacity-alerts.js 对齐） */
export interface CapacityAlert {
  key: string;
  kind: 'memory' | 'disk' | 'pool';
  name: string;
  percent: number;
  /** 本条告警**实际生效**的阈值（= 下面按 kind 取到的 memoryThreshold / diskThreshold） */
  threshold: number;
  level: 'critical' | 'warning';
  title: string;
  detail: string;
  /**
   * 实际生效的两个阈值与来源（按设备覆盖时由服务端补上，见 server/capacity-alerts.js
   * 的 withDeviceCapacityThresholds）。
   *
   * 全部可选：老服务端 / 演示数据不带这几个字段，弹窗要能退回只用 `threshold` 显示。
   */
  memoryThreshold?: number;
  diskThreshold?: number;
  thresholdSource?: ThresholdSource;
  /** 采样所用的设备标识（`'local'` / `'remote:<id>'`） */
  deviceKey?: string;
}

/** 阈值来自哪里：设备覆盖 / 全局值 */
export type ThresholdSource = 'device' | 'global';

export type AlertLevel = 'critical' | 'warning';

// ─────────────────────────────────────────────────────────────
// v1（历史语义，保留给旧数据迁移 + 老测试）
// ─────────────────────────────────────────────────────────────

/** key → 关闭时间戳(ms) */
export type SnoozeMap = Record<string, number>;

export const DEFAULT_SNOOZE_MINUTES = 60;
/** v1 存储键：只读迁移用，写新数据一律走 v2 */
const STORAGE_KEY = 'openlog_capacity_alert_snooze_v1';

/**
 * 从 localStorage 读 v1 抑制表。
 * 脏数据（非对象、时间戳是未来、值不是数字）一律丢弃 ——
 * 否则一条坏记录能让告警永远不弹，属于最危险的那种静默失效。
 */
export function readSnoozes(raw: string | null, now = Date.now()): SnoozeMap {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: SnoozeMap = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    const n = Number(v);
    if (!k) continue;
    if (!Number.isFinite(n) || n <= 0) continue;
    // 时间戳在未来：时钟回拨或被手改过，不可信 → 丢掉（宁可多弹一次）
    if (n > now + 60_000) continue;
    out[k] = n;
  }
  return out;
}

export function writeSnoozes(map: SnoozeMap): string {
  return JSON.stringify(map);
}

/** 某条告警是否仍在抑制期（关闭后未满 1 小时）—— v1 语义 */
export function isSnoozed(
  key: string,
  snoozes: SnoozeMap,
  now = Date.now(),
  snoozeMinutes = DEFAULT_SNOOZE_MINUTES,
): boolean {
  const at = snoozes[key];
  if (!Number.isFinite(at)) return false;
  const windowMs = Math.max(1, Number(snoozeMinutes) || DEFAULT_SNOOZE_MINUTES) * 60_000;
  return now - at < windowMs;
}

/** v1：从全部告警里挑出现在该弹的（按 key 抑制） */
export function visibleAlerts(
  alerts: CapacityAlert[] | undefined,
  snoozes: SnoozeMap,
  now = Date.now(),
  snoozeMinutes = DEFAULT_SNOOZE_MINUTES,
): CapacityAlert[] {
  const list = Array.isArray(alerts) ? alerts : [];
  return list.filter((a) => a && a.key && !isSnoozed(a.key, snoozes, now, snoozeMinutes));
}

/** v1：给这些告警打上当前时间戳（不修改入参） */
export function snoozeAlerts(
  alertKeys: string[],
  snoozes: SnoozeMap,
  now = Date.now(),
): SnoozeMap {
  const next: SnoozeMap = { ...snoozes };
  for (const k of Array.isArray(alertKeys) ? alertKeys : []) {
    if (k) next[k] = now;
  }
  return next;
}

/**
 * v1 清理：只保留「仍然超标」的 key。
 *
 * 注意：**v2 渲染路径不再使用**。这条"恢复即遗忘"是 P3-6 的一处放大器 ——
 * 任意一轮轮询里 key 缺席就会删掉 snooze，用户下一轮又挨一次弹窗。
 */
export function pruneSnoozes(snoozes: SnoozeMap, activeKeys: string[]): SnoozeMap {
  const active = new Set(Array.isArray(activeKeys) ? activeKeys : []);
  const next: SnoozeMap = {};
  for (const [k, v] of Object.entries(snoozes)) {
    if (active.has(k)) next[k] = v;
  }
  return next;
}

/** 剩余抑制时间（分钟，向上取整）；不在抑制期返回 0 —— v1 语义 */
export function snoozeRemainingMinutes(
  key: string,
  snoozes: SnoozeMap,
  now = Date.now(),
  snoozeMinutes = DEFAULT_SNOOZE_MINUTES,
): number {
  const at = snoozes[key];
  if (!Number.isFinite(at)) return 0;
  const windowMs = Math.max(1, Number(snoozeMinutes) || DEFAULT_SNOOZE_MINUTES) * 60_000;
  const left = windowMs - (now - at);
  return left > 0 ? Math.ceil(left / 60_000) : 0;
}

/** 本轮是否有 critical（内存 ≥95% 或磁盘 ≥90%） */
export function hasCritical(alerts: CapacityAlert[] | undefined): boolean {
  return (Array.isArray(alerts) ? alerts : []).some((a) => a?.level === 'critical');
}

// ─────────────────────────────────────────────────────────────
// v2：指纹化抑制表
// ─────────────────────────────────────────────────────────────

/** v2 存储键。改结构时必须换版本号，否则老数据会被当成脏数据丢掉。 */
export const STORAGE_KEY_V2 = 'openlog_capacity_alert_snooze_v2';
export const LEGACY_STORAGE_KEY = STORAGE_KEY;
export const STORE_VERSION = 2;

/** 最多保留多少条指纹（localStorage 不能无限长） */
export const MAX_SNOOZE_RECORDS = 20;
/** 同一条告警的最小重弹间隔：防抖动刷屏 */
export const MIN_REPEAT_MINUTES = 10;
/** 同级别下百分比再涨多少算"继续恶化"（95.5% → 98% 是 2.5pp） */
export const WORSEN_PERCENT_DELTA = 2;

/** 一条抑制记录：一个指纹一次弹窗 */
export interface SnoozeRecord {
  /** 指纹：`mem:90:critical` / `disk:80:warn`；v1 迁移来的记录直接沿用旧 key */
  fp: string;
  level: AlertLevel;
  threshold: number;
  /** 上次弹窗时的百分比；v1 迁移数据没有该信息，用 0 表示未知 */
  percent: number;
  /** 这条记录覆盖的告警 key（memory / disk:/data），保证"关掉 A 盘不压住 B 盘" */
  keys: string[];
  /** 上次弹窗时间 */
  at: number;
  /** 抑制到期时间 */
  until: number;
  /** 由 v1 迁移来的记录：级别/百分比是猜的，不能拿它做"恶化"判定 */
  legacy?: boolean;
}

export interface SnoozeStore {
  v: typeof STORE_VERSION;
  records: SnoozeRecord[];
}

export function emptyStore(): SnoozeStore {
  return { v: STORE_VERSION, records: [] };
}

function finite(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeSnoozeMinutes(minutes: unknown): number {
  const n = Number(minutes);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SNOOZE_MINUTES;
  return n;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * 一条告警「生效阈值 + 来源」的可读描述。
 *
 * 为什么要单独一个函数：弹窗里既要显示数字（95%），也要说清这个数字从哪来
 * （本机覆盖 / 全局）。来源只能由服务端告知（客户端无法从 95 反推它是覆盖还是全局值，
 * 因为全局值也可能正好被设成 95），所以缺字段时**按全局显示**，不猜。
 *
 * 例：`内存 95%（本机覆盖）` / `磁盘 90%（全局）` / `内存 95%（远程设备覆盖）`
 */
export function effectiveThresholdFor(alert: Partial<CapacityAlert> | null | undefined): {
  /** 生效阈值（该告警对应 kind 的那一项） */
  percent: number;
  source: ThresholdSource;
  sourceLabel: string;
  /** 完整可读描述，例如 `内存 95%（本机覆盖）` */
  label: string;
} {
  const kind = alert?.kind === 'memory' ? 'memory' : 'disk';
  const explicit = kind === 'memory' ? alert?.memoryThreshold : alert?.diskThreshold;
  // 优先用服务端给的分项阈值；没有就用本条告警的 threshold（老数据 / 演示数据）
  const percent = finite(explicit) ?? finite(alert?.threshold) ?? 0;
  const source: ThresholdSource = alert?.thresholdSource === 'device' ? 'device' : 'global';
  const remote = typeof alert?.deviceKey === 'string' && alert.deviceKey.startsWith('remote:');
  const sourceLabel = source === 'device' ? (remote ? '远程设备覆盖' : '本机覆盖') : '全局';
  const kindLabel = kind === 'memory' ? '内存' : '磁盘';
  return { percent: round1(percent), source, sourceLabel, label: `${kindLabel} ${round1(percent)}%（${sourceLabel}）` };
}

/** kind → 指纹前缀：内存 `mem`，磁盘 `disk` */
export function alertKindTag(kind: unknown): 'mem' | 'disk' {
  return kind === 'memory' ? 'mem' : 'disk';
}

/** 级别 → 指纹后缀：critical / warn（服务端叫 warning，指纹里缩写为 warn） */
export function alertLevelTag(level: unknown): 'critical' | 'warn' {
  return level === 'critical' ? 'critical' : 'warn';
}

/**
 * 告警指纹 = (kind, 阈值, 告警级别)。
 *
 * 例：`mem:90:critical`（内存 90% 阈值、严重）/ `disk:80:warn`（磁盘 80% 阈值、告警）。
 * 阈值归一化到 0.1，避免 90 与 90.0 / 89.999999 之类的浮点噪声把同一告警分裂成两条。
 */
export function alertFingerprint(alert: Partial<CapacityAlert> | null | undefined): string {
  const threshold = finite(alert?.threshold);
  return `${alertKindTag(alert?.kind)}:${threshold === null ? 0 : round1(threshold)}:${alertLevelTag(alert?.level)}`;
}

function severity(level: AlertLevel | null | undefined): number {
  return level === 'critical' ? 2 : level === 'warning' ? 1 : 0;
}

/**
 * 把一条记录写回抑制表：**同一告警实例（指纹 + 告警 key）覆盖**，其余不动。
 *
 * 为什么带 key：指纹按需求是 (kind, 阈值, 级别)，两块盘都超 80% 时指纹相同，
 * 只按指纹去重会把「/data 关过了」顺带压住「/ 也快满了」。一条记录因此代表
 * 一个 (指纹, 告警实例) 对。
 */
function upsertRecord(records: SnoozeRecord[], record: SnoozeRecord): SnoozeRecord[] {
  // 同一个告警 key 上，最新一次弹窗的记录就是唯一真相：
  // 旧记录（例如升级前的 warn 记录）必须删掉，否则它的"级别更低"会一直被当成
  // 继续恶化，导致每满 10 分钟就再弹一次，把 snooze 彻底架空。
  const keySet = new Set(record.keys);
  const kept = records.filter(
    (r) => !(r.at <= record.at && r.keys.some((k) => keySet.has(k))),
  );
  return [...kept, record];
}

/**
 * 按「最近一次弹窗时间」倒序，只留最新的 `max` 条。
 * 这条是 localStorage 不无限增长的唯一保证。
 */
export function capRecords(records: SnoozeRecord[], max = MAX_SNOOZE_RECORDS): SnoozeRecord[] {
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_SNOOZE_RECORDS;
  return [...records].sort((a, b) => b.at - a.at).slice(0, limit);
}

function sanitizeRecord(raw: unknown, now: number): SnoozeRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const fp = typeof r.fp === 'string' ? r.fp.trim() : '';
  if (!fp) return null;
  const at = finite(r.at);
  const until = finite(r.until);
  if (at === null || at <= 0 || until === null || until <= 0) return null;
  // 时间戳在未来：时钟回拨或被手改过，不可信 → 丢掉（宁可多弹一次）
  if (at > now + 60_000) return null;
  const keys = Array.isArray(r.keys)
    ? r.keys.filter((k): k is string => typeof k === 'string' && k.length > 0)
    : [];
  // until 夸张地远（数据被改过）→ 收敛成默认窗口，否则这条告警永远不弹
  const maxWindow = Math.max(24 * 60, DEFAULT_SNOOZE_MINUTES) * 60_000;
  const safeUntil = until > at + maxWindow ? at + maxWindow : until;
  return {
    fp,
    level: r.level === 'critical' ? 'critical' : 'warning',
    threshold: finite(r.threshold) ?? 0,
    percent: Math.max(0, finite(r.percent) ?? 0),
    keys,
    at,
    until: safeUntil,
    ...(r.legacy === true ? { legacy: true } : {}),
  };
}

/**
 * 解析存储内容：支持 v2（`{v:2, records:[…]}`）与 v1（`{memory: ts, 'disk:/': ts}`）。
 *
 * **任何脏数据都返回空表，绝不抛异常** —— 抛了会让整个弹窗组件挂掉，
 * 而"按从未 snooze 过处理"最多就是多弹一次。
 */
export function parseStore(raw: string | null, now = Date.now()): SnoozeStore {
  if (!raw) return emptyStore();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyStore();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyStore();
  const obj = parsed as Record<string, unknown>;

  // v2
  if (Array.isArray(obj.records)) {
    const records = obj.records
      .map((r) => sanitizeRecord(r, now))
      .filter((r): r is SnoozeRecord => r !== null);
    return { v: STORE_VERSION, records: capRecords(records) };
  }

  // v1 迁移：旧记录只有 key 和时间戳，阈值/级别未知（percent=0 表示未知）。
  // 迁移后仍然能压住"刚关过就被刷新"的那一次，不会让升级瞬间重新挨弹。
  const legacy = readSnoozes(raw, now);
  const records: SnoozeRecord[] = Object.entries(legacy).map(([key, at]) => ({
    fp: key,
    level: 'warning',
    threshold: 0,
    percent: 0,
    keys: [key],
    at,
    until: at + DEFAULT_SNOOZE_MINUTES * 60_000,
    legacy: true,
  }));
  return { v: STORE_VERSION, records: capRecords(records) };
}

export function serializeStore(store: SnoozeStore | null | undefined): string {
  const records = Array.isArray(store?.records) ? store!.records : [];
  return JSON.stringify({ v: STORE_VERSION, records: capRecords(records) });
}

/**
 * 清理：丢掉 **已过期且已经过了最小间隔** 的记录。
 *
 * 刻意**不**按"这一轮有没有告警"来清（v1 的 pruneSnoozes 就是这么干的），
 * 因为一次轮询缺席就删记录 = 用户马上又被弹一次，这正是 P3-6 的放大器。
 */
export function pruneStore(
  store: SnoozeStore | null | undefined,
  now = Date.now(),
  minRepeatMinutes = MIN_REPEAT_MINUTES,
): SnoozeStore {
  const records = Array.isArray(store?.records) ? store!.records : [];
  const minMs = Math.max(1, Number(minRepeatMinutes) || MIN_REPEAT_MINUTES) * 60_000;
  const kept = records.filter((r) => !(r.until <= now && now - r.at >= minMs));
  return { v: STORE_VERSION, records: capRecords(kept) };
}

export type AlertDecision = 'show' | 'snoozed';

export interface DecideOptions {
  /** 同一条告警的最小重弹间隔（分钟） */
  minRepeatMinutes?: number;
  /** 同级别下算"继续恶化"的百分比增量 */
  worsenPercentDelta?: number;
}

/**
 * 这条告警现在该不该弹。
 *
 * 判定顺序（顺序本身是需求）：
 *   1. 有覆盖它的**未过期**记录（同一告警 key）→ 默认不弹；
 *   2. 除非**恶化**（级别更高，或百分比再涨 ≥ delta）且距上次弹窗 ≥ 最小间隔
 *      → 允许弹一次（"95.5% → 98%" 就是这条）；
 *   3. 没记录 / 记录已过期 → 弹（snooze 到期就该再提醒一次）。
 *
 * 刻意**不**做"同一 family 全局节流"：两块盘同属 disk:80，把 /data 关掉不该
 * 顺带压住 / 的提醒（v1 的按 key 独立是正确设计，这里保留）。
 */
export function decideAlert(
  alert: CapacityAlert | null | undefined,
  store: SnoozeStore | null | undefined,
  now = Date.now(),
  opts: DecideOptions = {},
): AlertDecision {
  if (!alert || !alert.key) return 'snoozed';
  const minMs = Math.max(1, Number(opts.minRepeatMinutes ?? MIN_REPEAT_MINUTES) || MIN_REPEAT_MINUTES) * 60_000;
  const delta = Number.isFinite(opts.worsenPercentDelta)
    ? Number(opts.worsenPercentDelta)
    : WORSEN_PERCENT_DELTA;
  const records = Array.isArray(store?.records) ? store!.records : [];

  const covering = records.filter((r) => r.keys.includes(alert.key) && now < r.until);
  if (covering.length > 0) {
    const worsened = covering.some((r) => {
      if (r.legacy) return false; // v1 迁移数据没有可信的级别，不能判"恶化"
      if (now - r.at < minMs) return false; // 最小间隔没过，恶化也先压住
      const levelUp = severity(alert.level) > severity(r.level);
      const percentUp = r.percent > 0 && Number(alert.percent) - r.percent >= delta;
      return levelUp || percentUp;
    });
    if (!worsened) return 'snoozed';
  }

  return 'show';
}

/** 现在该弹的告警列表 */
export function visibleAlertsV2(
  alerts: CapacityAlert[] | undefined,
  store: SnoozeStore | null | undefined,
  now = Date.now(),
  opts: DecideOptions = {},
): CapacityAlert[] {
  const list = Array.isArray(alerts) ? alerts : [];
  return list.filter((a) => decideAlert(a, store, now, opts) === 'show');
}

/**
 * 用户关闭（「我知道了」/「稍后提醒」/Esc）：把这些告警按指纹写进抑制表。
 * 返回新 store（不修改入参），并做一次容量收敛。
 */
export function recordAlerts(
  alerts: CapacityAlert[] | undefined,
  store: SnoozeStore | null | undefined,
  now = Date.now(),
  snoozeMinutes = DEFAULT_SNOOZE_MINUTES,
): SnoozeStore {
  const windowMs = normalizeSnoozeMinutes(snoozeMinutes) * 60_000;
  let records = Array.isArray(store?.records) ? [...store!.records] : [];
  for (const a of Array.isArray(alerts) ? alerts : []) {
    if (!a || !a.key) continue;
    const percent = finite(a.percent);
    records = upsertRecord(records, {
      fp: alertFingerprint(a),
      level: a.level === 'critical' ? 'critical' : 'warning',
      threshold: finite(a.threshold) ?? 0,
      percent: percent === null ? 0 : Math.max(0, percent),
      keys: [a.key],
      at: now,
      until: now + windowMs,
    });
  }
  return { v: STORE_VERSION, records: capRecords(records) };
}

/** 某条告警还要等多久（分钟，向上取整）；0 表示现在就可以弹 */
export function remainingMinutesFor(
  alert: CapacityAlert | null | undefined,
  store: SnoozeStore | null | undefined,
  now = Date.now(),
): number {
  if (!alert || !alert.key) return 0;
  const records = Array.isArray(store?.records) ? store!.records : [];
  const until = records.reduce(
    (max, r) => (r.keys.includes(alert.key) && r.until > now ? Math.max(max, r.until) : max),
    0,
  );
  return until > now ? Math.ceil((until - now) / 60_000) : 0;
}

// ─────────────────────────────────────────────────────────────
// localStorage 读写（含降级）
// ─────────────────────────────────────────────────────────────

/**
 * 模块级兜底表。
 *
 * localStorage 在隐私模式 / 配额满 / 被策略禁用时会直接抛，而"抛了就当从没 snooze 过"
 * 正是「每次进页面都弹」的另一个真实来源。这里保留一份内存副本：
 * 存不了至少还能保证**同一次页面会话内**（SPA 内跳页、组件重挂）不重复打扰。
 */
let memoryStore: SnoozeStore = emptyStore();
let storageBroken = false;

function cloneStore(store: SnoozeStore): SnoozeStore {
  return { v: STORE_VERSION, records: store.records.map((r) => ({ ...r, keys: [...r.keys] })) };
}

/** 读取抑制表：优先 v2，其次把 v1 迁移过来，最后退回内存副本 */
export function loadSnoozeStore(now = Date.now()): SnoozeStore {
  if (storageBroken) return cloneStore(memoryStore);
  try {
    if (typeof localStorage === 'undefined') {
      storageBroken = true;
      return cloneStore(memoryStore);
    }
    const rawV2 = localStorage.getItem(STORAGE_KEY_V2);
    if (rawV2 != null) {
      const parsed = pruneStore(parseStore(rawV2, now), now);
      memoryStore = cloneStore(parsed);
      return parsed;
    }
    const rawV1 = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (rawV1 != null) {
      const migrated = pruneStore(parseStore(rawV1, now), now);
      memoryStore = cloneStore(migrated);
      return migrated;
    }
    return emptyStore();
  } catch {
    storageBroken = true;
    return cloneStore(memoryStore);
  }
}

/** 写入抑制表：先更新内存副本，再尽量落盘；失败静默（不影响弹窗本身） */
export function saveSnoozeStore(store: SnoozeStore | null | undefined, now = Date.now()): void {
  const pruned = pruneStore(store, now);
  memoryStore = cloneStore(pruned);
  if (storageBroken) return;
  try {
    if (typeof localStorage === 'undefined') {
      storageBroken = true;
      return;
    }
    localStorage.setItem(STORAGE_KEY_V2, serializeStore(pruned));
    // v1 已经迁走：留着只会让两套状态打架（老标签页还会往 v1 写）
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    storageBroken = true;
  }
}

/** 测试钩子：把模块级降级状态复位（生产代码不调用） */
export function __resetSnoozeStorageForTests(): void {
  memoryStore = emptyStore();
  storageBroken = false;
}

export { STORAGE_KEY };
