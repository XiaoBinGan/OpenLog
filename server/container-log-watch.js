/**
 * container-log-watch.js — 容器日志「实时」错误监听。
 *
 * 背景（真实 bug）：容器打 ERROR 日志后前端没有弹框。原因是：
 *   1. 定时巡检默认关闭（containerPatrolEnabled=false），没人扫日志；
 *   2. 巡检间隔 5 分钟，且等级识别只认 `[ERROR]` 前缀，绝大多数真实日志判成 INFO。
 *
 * 这个模块负责「实时」那一半：按固定间隔增量 tail 运行中容器的日志，
 * 命中 ERROR/FATAL 就立刻回调广播，页面马上弹 toast。
 *
 * 实现选择：轮询 + `since` 增量，而不是对每个容器开 `follow` 长连接。
 *  - follow 流在 SSH 桥接的 docker.sock 上容易因为网络抖动堆积/泄漏；
 *  - 轮询每次只取「上次之后」的新行，成本与日志量无关；
 *  - 容器频繁重启/新建时，轮询天然自愈，不需要重连状态机。
 */

import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { parseLogLevel } from './log-level.js';
import { errorMessage } from './errors.js';

/** 默认轮询间隔（ms）。可在设置里改，最小 2s。 */
export const DEFAULT_INTERVAL_MS = 5000;
/** 旧名保留（60s）：`collectAlerts` 现在按「消息指纹」抑制，窗口见 DEFAULT_SUPPRESS_WINDOW_MS。 */
export const DEFAULT_SIGNATURE_COOLDOWN_MS = 60 * 1000;
/**
 * 同一 `(容器, 消息指纹)` 再次上报的最小间隔：默认 **10 分钟**。
 * 第一次出现立即上报，之后窗口内只累计次数，下一次上报时带上 `suppressed`。
 */
export const DEFAULT_SUPPRESS_WINDOW_MS = 10 * 60 * 1000;
/**
 * 指纹状态表上限：超过就按「最久未见」（LRU）淘汰最旧的一批。
 * 为什么需要：容器每天都在打新的错误模板（带随机 id 的日志指纹会一直变），
 * 长跑进程如果只增不删，Map 会无限增长（24h 实测 4 个热点模板 + 每轮新增若干）。
 */
export const MAX_FINGERPRINTS = 500;
/** 单轮单容器最多推几条（其余合并成计数） */
export const MAX_LINES_PER_CONTAINER_PER_TICK = 5;
/**
 * 「告警行入日志流」的去重表上限（最近 N 条 key）。
 *
 * 为什么需要单独一张按「原始行」去重的表，而不是复用上面的指纹抑制表：
 *   指纹抑制管的是「推送 toast 的频率」（10 分钟窗口，按消息模板合并）；
 *   日志流要的是「同一条日志只入流一次」，粒度必须是**原始行**——
 *   两个不同的 IP 打同一句 RPC failed 是两条真实日志，toast 可以合并，日志流不能。
 */
export const MAX_STREAM_KEYS = 500;
/**
 * 入日志流去重 key 的存活时间：30 分钟。
 *
 * 巡检每 5s 拉一次同一批 ERROR 行，没有 TTL 的话这张表会一直失效不了，
 * 容器真出第二次同样的错误时反而不进日志流了；30 分钟足够覆盖「同一个崩溃循环」，
 * 又不会把白天和晚上的同一条错误永久合并。
 */
export const STREAM_DEDUPE_TTL_MS = 30 * 60 * 1000;
/** 首次发现容器时回看的时间窗（ms）——只补最近几条，避免刷历史 */
export const FIRST_SEEN_LOOKBACK_MS = 5000;
/** 覆盖抑制窗口的运维开关（毫秒）：`OPENLOG_LOG_WATCH_SUPPRESS_MS`；0 = 关闭抑制（每条都报）。 */
export const SUPPRESS_WINDOW_ENV = 'OPENLOG_LOG_WATCH_SUPPRESS_MS';

/**
 * 自身日志前缀：OpenLog 自己的容器不要监听自己的告警输出，否则会自激放大。
 * 例：`[LogWatch] ⚠️ openlog [ERROR] ...` 会被当成新的 ERROR 再告警一次。
 */
export const SELF_LOG_PREFIXES = ['[LogWatch]', '[Patrol]', '[Alert]', '[Docker Events]'];

/** 该行是否来自 OpenLog 自己的日志 */
export function isSelfLogLine(line) {
  const text = String(line || '').trim();
  return SELF_LOG_PREFIXES.some(p => text.startsWith(p));
}

/** 检测当前进程所在容器 ID（用于跳过自身容器） */
export function detectSelfContainerId() {
  try {
    const cgroup = readFileSync('/proc/self/cgroup', 'utf8');
    const m = cgroup.match(/(?:docker|containerd|kubepods)[^\n]*?\/([0-9a-f]{12,64})/);
    if (m) return m[1];
  } catch { /* 非 Linux / 无 cgroup 时忽略 */ }
  return null;
}

/** 去重签名：去掉时间戳/请求 ID 等动态部分 */
export function alertSignature(line) {
  return String(line || '')
    .replace(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\w+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\w+\s+\d{4}\s*-\s*/i, '')
    .replace(/^\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}[.,\d]*\S*\s*-?\s*/i, '')
    .replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?\b/g, 'IP')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, 'UUID')
    .replace(/req_[a-f0-9]+/gi, 'req_XXX')
    .replace(/\b\d{2,5}\b/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/**
 * 把一条日志正文归一化成「消息模板」：动态部分全部替换成占位符。
 *
 * 为什么要做这一步（P2-8，243 生产实测）：
 *   `docker logs openlog --since 24h` 里 197 条 ERROR/WARN，去掉重复后只剩 4 条 ——
 *   因为同一条消息每次都带着不同的计数/IP/容器 id/耗时：
 *     consul_dc_client [ERROR] agent.client: RPC failed ... 127.0.0.1:8300
 *     consul_dc_client [ERROR] memberlist: failed to receive ... 10.0.0.5:8301
 *   不去掉这些变化的部分，任何按「原文」做的去重都形同虚设（每个 RPC 都是新错误）。
 *
 * 归一化顺序有讲究：UUID 必须在「长十六进制」之前（否则 `a1b2c3d4` 段会先被替换掉），
 * 时间戳必须在「纯数字」之前（否则 `18:35:14` 先变成 `N:N:N`）。
 *
 * 与 docker.js 的 `patrolErrorSignature` 同一思路「把变化的部分抹掉再比」，
 * 但这里面对的是任意业务日志，所以规则更多、并且产出 hash 而不是可读签名。
 */
export function messageTemplate(line) {
  return String(line ?? '')
    // 带日期的时间戳：2026-10-26 18:35:14 / 2026-10-26T18:35:14.532Z / 2026/10/26 18:35:14+08:00
    .replace(/\b\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<ts>')
    // syslog 风格：Mon Oct 26 18:35:14 2026
    .replace(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}\s*/i, '<ts> ')
    // 只有时间：18:35:14.532
    .replace(/\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?/g, '<ts>')
    // UUID（先于长十六进制，否则会被拆成三段）
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    // 0x 前缀十六进制（指针 / 错误码）
    .replace(/0x[0-9a-f]+/gi, '<hex>')
    // 裸长十六进制（docker/containerd id、trace id、hash）
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    // 请求 id
    .replace(/req_[0-9a-z]+/gi, '<reqid>')
    // IPv4[:port]
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '<ip>')
    // 其余数字：计数 / 端口 / 耗时 / 行号 / 字节数 / `12ms` `#3` 这种紧贴字母的写法。
    // 这里不用 \b：`12ms` 里 2 和 m 都是单词字符，没有词边界，`\b\d+\b` 会漏掉它，
    // 于是同一条消息因为耗时不同被判成两种模板（实测踩到）。
    .replace(/\d+(?:\.\d+)?/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/**
 * 消息指纹：模板的 sha1 前 16 位。
 *
 * 为什么用 hash 而不是直接拿模板当 key：模板最长 300 字符，500 条就是 150KB 常驻内存；
 * hash 定长 16 字节，且日志内容（可能含密码/token）不必留在内存里。
 */
export function messageFingerprint(line) {
  return createHash('sha1').update(messageTemplate(line)).digest('hex').slice(0, 16);
}

/**
 * 「这条告警行是否已经入过日志流」的去重 key：`容器 + 消息指纹 + 原始行 hash`。
 *
 * 三段各管一件事，缺一段都会错：
 *   · 容器：A 容器的错误进流了，不该把 B 容器的同一条错误也吞掉；
 *   · 指纹：把「同一模板、只是 IP/耗时不同」的行归到同一族（挡住巡检重复抓取时
 *     行内数字被 docker 重新渲染造成的极小差异）；
 *   · 原始行 hash：同族里**确实是同一条日志**才算重复 —— 也避免把整行明文
 *     （可能含 token）常驻内存。
 */
export function streamDedupeKey(containerKey, fingerprint, line) {
  const lineHash = createHash('sha1').update(String(line ?? '')).digest('hex').slice(0, 16);
  return `${String(containerKey ?? '')}\u0000${fingerprint || ''}\u0000${lineHash}`;
}

/**
 * 把一条容器告警行转成「日志流」里的一条日志记录。
 *
 * 字段与文件采集（index.js 的 `parseLogLine` + `source_type: 'file'`）对齐，
 * 这样日志页的等级筛选 / 关键字搜索 / 来源列对容器日志同样可用：
 *   message      —— 日志原文（搜索命中就是靠它）
 *   level        —— 从行内解析出的等级（ERROR / FATAL / WARN …）
 *   timestamp    —— docker 自带的时间戳（缺失时用本轮时间）
 *   source       —— `源名/容器名`，与文件源的 `源名/文件名` 同形
 *   source_type  —— 固定 'container'
 *   source_name  —— 容器名（日志页按来源筛选的就是它）
 *   metadata     —— 原始行 + 指纹（与文件采集的 `{raw}` 同形，只是多一个指纹）
 */
export function buildContainerStreamEntry({
  sourceId,
  sourceName,
  containerId,
  containerName,
  level,
  line,
  timestamp,
  fingerprint,
  now,
}) {
  const message = String(line ?? '');
  const name = containerName || containerId || 'container';
  const srcLabel = sourceName || sourceId || 'docker';
  return {
    id: randomUUID(),
    timestamp: timestamp || new Date(now ?? Date.now()).toISOString(),
    level: String(level || 'ERROR').toUpperCase(),
    message,
    source: `${srcLabel}/${name}`,
    sourceId: sourceId ?? null,
    source_type: 'container',
    source_name: name,
    containerId: containerId ?? null,
    containerName: name,
    fingerprint: fingerprint || null,
    metadata: JSON.stringify({ raw: message, container: name, fingerprint: fingerprint || null }),
  };
}

/** 抑制窗口：环境变量 > 构造参数 > 默认 10 分钟。非法值回落默认，0 表示关闭抑制。 */
export function resolveSuppressWindowMs(env = process.env) {
  const raw = env?.[SUPPRESS_WINDOW_ENV];
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_SUPPRESS_WINDOW_MS;
  return normalizeSuppressWindowMs(raw);
}

export function normalizeSuppressWindowMs(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_SUPPRESS_WINDOW_MS;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_SUPPRESS_WINDOW_MS;
  return n;
}

/**
 * 指纹状态表。
 *
 * 结构：`Map<`${容器}:${fingerprint}`, { lastReportMs, suppressed, lastSeenMs }>`
 *   - lastReportMs：上一次**真正上报**的时间（判断窗口）
 *   - suppressed：窗口内被抑制掉的条数（下一次上报时带给前端）
 *   - lastSeenMs：最后一次出现（LRU 淘汰依据）
 *
 * 为什么 key 里带容器：不同容器的同一句模板是两回事（A 容器 RPC 失败 vs B 容器
 * 恰好也打同一句），合起来会漏报 —— 要求里明确「不同容器同模板不合并」。
 */
export function createSuppressionState() {
  return { fingerprints: new Map() };
}

/** 兼容旧 state 形状：以前 Map 里直接存时间戳（number），读的时候补成记录。 */
function suppressionEntryOf(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return { lastReportMs: value, suppressed: 0, lastSeenMs: value };
  return value;
}

/**
 * 超出上限时按「最久未见」淘汰。
 *
 * 为什么是 LRU 而不是「按时间过期」：长期占着窗口的 4 个热点模板恰好是 lastSeenMs
 * 最新的，永远不会被淘汰；而只出现一次的噪声模板会自然沉到底部先出局。
 */
function evictFingerprints(table, limit) {
  const overflow = table.size - limit;
  if (overflow <= 0) return;
  const sorted = [...table.entries()].sort(
    (a, b) => (suppressionEntryOf(a[1])?.lastSeenMs ?? 0) - (suppressionEntryOf(b[1])?.lastSeenMs ?? 0),
  );
  for (let i = 0; i < overflow; i++) table.delete(sorted[i][0]);
}

/**
 * 把 docker logs 的原始 Buffer（8 字节帧头）拆成行。
 * 与 docker.js 里 getContainerLogs 共用同一格式，但这里不复用那个函数：
 * 它固定 tail=500 且不带 since，实时监听需要增量参数。
 */
export function demuxDockerLogBuffer(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const out = [];
  let i = 0;
  let currentTimestamp = null;

  while (i + 8 <= buf.length) {
    const size = buf.readUInt32BE(i + 4);
    if (size <= 0 || i + 8 + size > buf.length) break;
    const data = buf.slice(i + 8, i + 8 + size).toString('utf8');
    i += 8 + size;

    const parts = data.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)\s*([\s\S]*)$/);
    if (parts) {
      currentTimestamp = parts[1];
      out.push({ timestamp: currentTimestamp, line: parts[2].trim() });
      continue;
    }
    // 多行日志（堆栈）里后续行没有独立时间戳，沿用上一条的
    const line = data.trim();
    if (!line) continue;
    out.push({ timestamp: currentTimestamp || new Date().toISOString(), line });
  }
  return out;
}

/**
 * 处理一批日志行 → 需要告警的事件。
 *
 * 纯函数（除传入的 state 外无副作用），方便单测。
 *
 * P2-8 之后的抑制策略（原来的「60s 内同签名只报一次」升级版）：
 *   1. 指纹 = `messageTemplate()`（时间戳/数字/十六进制/UUID 全抹成占位符）的 hash；
 *   2. key = `${容器}:${指纹}`，首次出现**立即上报**（不延迟，实时性不能丢）；
 *   3. 窗口（默认 10 分钟）内再出现只累加 `suppressed`，不再上报；
 *   4. 窗口过后的下一次上报把累计的 `suppressed` 带上（「同类消息已抑制 N 次」），
 *      让人知道问题还在发生，而不是以为它自己好了。
 *
 * 返回值 `events` 里每条新增了两个可选字段（不影响既有字段，前端 toast 照旧读 level/content）：
 *   - `fingerprint`：消息指纹，便于前端/日志里定位「同一条」；
 *   - `suppressed`：本次上报之前被抑制掉的同类条数（首次出现为 0）。
 *
 * @param {Array<{timestamp:string, line:string}>} lines
 * @param {object} state 指纹状态；`createSuppressionState()` 产物，跨容器共享
 * @param {object} [opts]
 * @param {string[]} [opts.levels] 命中哪些等级算异常
 * @param {number} [opts.now]
 * @param {string} [opts.container] 容器标识（参与指纹 key，避免跨容器合并）
 * @param {number} [opts.suppressWindowMs] 抑制窗口（ms）；兼容旧名 `cooldownMs`
 * @param {number} [opts.maxFingerprints] 状态表上限，默认 MAX_FINGERPRINTS
 * @returns {{ events: Array, dropped: number }}
 */
export function collectAlerts(lines, state, opts = {}) {
  const levels = opts.levels || ['ERROR', 'FATAL'];
  const now = opts.now ?? Date.now();
  const windowMs = normalizeSuppressWindowMs(opts.suppressWindowMs ?? opts.cooldownMs);
  const maxFingerprints = Math.max(1, Number(opts.maxFingerprints) || MAX_FINGERPRINTS);
  const containerKey = opts.container ? String(opts.container) : '';
  // 兼容旧 state：以前只有 `state.sigCooldown`（同一条信息按容器分开存）。
  // 现在它就是这张指纹表本身（同一个 Map 引用），老测试/老调用方读 size 仍然成立。
  const table = state.fingerprints
    || state.sigCooldown
    || (state.fingerprints = state.sigCooldown = new Map());

  const events = [];
  const wanted = levels.map(l => String(l).toUpperCase());
  let dropped = 0;

  for (const { timestamp, line } of lines || []) {
    // 跳过 OpenLog 自己的告警输出，否则会自激放大
    if (isSelfLogLine(line)) continue;
    const { level, content } = parseLogLevel(line);
    if (!wanted.includes(level)) continue;

    const text = content || line;
    const fingerprint = messageFingerprint(text);
    const key = `${containerKey}\u0000${fingerprint}`;
    const prev = suppressionEntryOf(table.get(key));

    if (prev && now - prev.lastReportMs < windowMs) {
      // 窗口内：只累计，不打扰用户；同时刷新 lastSeenMs 供 LRU 使用
      prev.suppressed += 1;
      prev.lastSeenMs = now;
      table.set(key, prev);
      dropped += 1;
      continue;
    }

    const suppressedBefore = prev ? prev.suppressed : 0;
    table.set(key, { lastReportMs: now, suppressed: 0, lastSeenMs: now });
    events.push({
      level,
      line,
      content: text,
      signature: alertSignature(text), // 人可读模板，保留给日志/排障
      fingerprint,                     // 新增（可选）：消息指纹
      suppressed: suppressedBefore,    // 新增（可选）：本次之前被抑制的同类条数
      timestamp,
    });
  }

  // 上限保护放循环外：一轮里最多几千行，最后统一淘汰一次比每行排序便宜得多
  evictFingerprints(table, maxFingerprints);

  return { events, dropped };
}

/**
 * 实时监听器。
 *
 * 注入依赖、不直接 import docker/index，便于测试：
 *   listRunningSources: () => Promise<Array<{ sourceId, sourceName, config, containers: [{id, name}] }>>
 *   fetchLogs: (source, container, sinceUnixSec) => Promise<Buffer|string>
 *   onAlert: (alert) => void
 */
export class ContainerLogWatcher {
  constructor({
    listRunningSources, fetchLogs, onAlert, onError, intervalMs = DEFAULT_INTERVAL_MS,
    levels = ['ERROR', 'FATAL'], suppressWindowMs, cooldownMs, clock,
    // 任务 3（P3-1）：告警行入「日志流」的回调。不传 = 只走原来的 toast 路径（完全向后兼容）。
    onStreamLog,
    /**
     * 入日志流关注的等级：默认**等于** toast 等级（不传时行为与 v1.7.1 完全一致）。
     * 为什么能和 toast 分开：日志流是「查/筛/搜」的界面，WARN 属于该看的内容；
     * toast 是打断式提醒，WARN 太吵。index.js 传 ['ERROR','FATAL','WARN']：
     * 243 实测那 197 条 ERROR/WARN 才都会出现在日志页里，而弹窗依旧是 ERROR/FATAL。
     */
    streamLevels,
    streamDedupeMax = MAX_STREAM_KEYS,
    streamDedupeTtlMs = STREAM_DEDUPE_TTL_MS,
  }) {
    this.listRunningSources = listRunningSources;
    this.fetchLogs = fetchLogs;
    this.onAlert = onAlert || (() => {});
    /** 入流回调：可选。注入后每条「已上报且未入过流」的告警行都会回调一次。 */
    this.onStreamLog = typeof onStreamLog === 'function' ? onStreamLog : null;
    this.onError = onError || (() => {});
    this.intervalMs = Math.max(2000, Number(intervalMs) || DEFAULT_INTERVAL_MS);
    this.levels = levels;
    /** toast 等级（归一化后），与 `levels` 同源，供 `_shouldAlert` 用 */
    this.alertLevels = (Array.isArray(levels) ? levels : [levels])
      .map((l) => String(l).toUpperCase());
    /** 入日志流等级：未显式传时就是 toast 等级 */
    const rawStreamLevels = Array.isArray(streamLevels) && streamLevels.length > 0
      ? streamLevels
      : levels;
    this.streamLevels = (Array.isArray(rawStreamLevels) ? rawStreamLevels : [rawStreamLevels])
      .map((l) => String(l).toUpperCase());
    /** 采集时取两边的并集：只采 toast 等级的话，WARN 永远进不了日志流 */
    this.collectLevels = [...new Set([...this.alertLevels, ...this.streamLevels])];
    /**
     * 抑制窗口：构造参数 > `OPENLOG_LOG_WATCH_SUPPRESS_MS` 环境变量 > 默认 10 分钟。
     * `cooldownMs` 是旧参数名，保留兼容（老调用方/老配置不必改）。
     */
    this.suppressWindowMs = normalizeSuppressWindowMs(
      suppressWindowMs ?? cooldownMs ?? resolveSuppressWindowMs(),
    );
    /** @deprecated 旧字段名，仅用于日志/兼容读取 */
    this.cooldownMs = this.suppressWindowMs;
    /**
     * 指纹状态表（跨容器共享，key 里带容器，所以不会互相合并）。
     * 放在 watcher 上而不是每容器一份：上限 500 是全进程的上限，
     * 每容器一份时 1000 个容器 = 50 万条目，长跑必炸。
     */
    this.suppression = createSuppressionState();
    /**
     * 入日志流的去重表：`Map<去重 key, 入流时间>`（插入顺序 == 入流顺序，便于淘汰最旧）。
     * 与 suppression 分开维护：一张管「弹窗频率」，一张管「这条日志是否已进日志流」。
     */
    this.streamedKeys = new Map();
    this.streamDedupeMax = Math.max(1, Number(streamDedupeMax) || MAX_STREAM_KEYS);
    this.streamDedupeTtlMs = Number.isFinite(Number(streamDedupeTtlMs)) && Number(streamDedupeTtlMs) >= 0
      ? Number(streamDedupeTtlMs)
      : STREAM_DEDUPE_TTL_MS;
    /** 时钟注入（测试用）：默认系统时间；tick 内部所有时间都走它，便于精确测窗口 */
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.timer = null;
    this.running = false;
    /** 防重入标记：上一轮还没跑完时跳过这一轮 */
    this.busy = false;
    /** 上一轮耗时（ms），用于间隔自适应 */
    this.lastTickMs = 0;
    /** key `${sourceId}:${containerId}` → { sinceMs } */
    this.checkpoints = new Map();
  }

  get isRunning() { return this.running; }

  /** 当前指纹表大小（观测用；正常情况下应该稳定在热点模板数量附近，而不是一直涨） */
  get fingerprintCount() { return this.suppression.fingerprints.size; }

  /** 入流去重表大小（观测用；上限 MAX_STREAM_KEYS，不会无限涨） */
  get streamedKeyCount() { return this.streamedKeys.size; }

  /** 这条等级的日志要不要弹 toast（比日志流收得更紧：默认只看 ERROR/FATAL） */
  shouldAlert(level) {
    return this.alertLevels.includes(String(level).toUpperCase());
  }

  /**
   * 申请一个「入日志流」名额：TTL 内同一 key 只成功一次。
   *
   * 纯状态操作（不调用回调），便于单测直接验证 TTL / 容量淘汰。
   * @returns {boolean} true = 首次出现，应该入流；false = 重复，丢弃
   */
  claimStreamSlot(key, now = this.clock()) {
    const ttl = this.streamDedupeTtlMs;
    const seenAt = this.streamedKeys.get(key);
    if (seenAt !== undefined) {
      if (ttl > 0 && now - seenAt < ttl) return false; // 窗口内：同一条日志已经入过流
      this.streamedKeys.delete(key);                    // 已过期：允许再入一次
    }

    // 过期清理：插入顺序即时间顺序，遇到第一个未过期的就停（O(过期条数)）
    if (ttl > 0) {
      for (const [k, ts] of this.streamedKeys) {
        if (now - ts < ttl) break;
        this.streamedKeys.delete(k);
      }
    }

    // 容量上限：淘汰最旧的一条（按入流顺序）
    while (this.streamedKeys.size >= this.streamDedupeMax) {
      const oldest = this.streamedKeys.keys().next();
      if (oldest.done) break;
      this.streamedKeys.delete(oldest.value);
    }

    this.streamedKeys.set(key, now);
    return true;
  }

  /**
   * 把一条**已上报**的告警行交给 `onStreamLog`（去重后）。返回入流的日志记录。
   *
   * 注意入参是「已经通过 suppression 判定的那条」（即 `collectAlerts` 产出的
   * event），被抑制的重复行不在这里 —— 日志流不该被同一句错误刷屏。
   *
   * @returns {object|null} 入流记录；重复（或未注入回调）时 null
   */
  deliverStreamEntry(alert, now = this.clock()) {
    if (!this.onStreamLog) return null; // 未注入：完全保持旧行为（只有 toast）
    // 等级白名单：日志流关注的等级由 `streamLevels` 决定（默认等于 toast 等级）。
    // 放在这里而不是只靠调用方过滤，是为了让「直接调用」也不会把 INFO 写进日志流。
    if (!this.streamLevels.includes(String(alert.level ?? '').toUpperCase())) return null;
    const containerKey = alert.containerKey
      || `${alert.sourceId ?? ''}:${alert.containerId ?? ''}`;
    const key = streamDedupeKey(containerKey, alert.fingerprint, alert.line);
    if (!this.claimStreamSlot(key, now)) return null;
    const entry = buildContainerStreamEntry({ ...alert, now });
    try {
      this.onStreamLog(entry);
    } catch (err) {
      // 入流失败不能打断巡检（否则一个坏的下游回调会把整个 watcher 卡死）
      this.onError(`告警入日志流失败: ${errorMessage(err)}`);
    }
    return entry;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.tick().catch(err => this.onError(errorMessage(err)));
    this.timer = setInterval(() => {
      // 防重入：一轮要轮询 N 个容器的日志，几百个容器时可能跑不完一个间隔。
      // 旧实现没有这个保护，setInterval 会让一轮套一轮，请求越积越多。
      // 注意放在定时器这一侧判断（而不是 tick() 开头）：手动/测试触发的 tick
      // 仍然应该执行，生产里真正怕的是定时器把任务堆起来。
      if (this.busy) return;
      this.tick().catch(err => this.onError(errorMessage(err)));
    }, this.intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.checkpoints.clear();
    // 故意不清 suppression：开关实时提醒（stop → start）不该让用户重新挨一轮同样的弹窗。
    // 表本身有 MAX_FINGERPRINTS 上限，不会因为不清而膨胀。
  }

  /** 单轮扫描（测试里直接调用；定时器侧已做防重入判断） */
  async tick() {
    if (!this.running) return;
    this.busy = true;
    const startedAt = this.clock();
    try {
      await this._tickBody(startedAt);
    } finally {
      this.busy = false;
      this.lastTickMs = this.clock() - startedAt;
      if (this.lastTickMs > this.intervalMs * 1.5) {
        // 采集比间隔还慢：把间隔自适应放宽，避免持续堆积（1000 台场景必需）
        this.intervalMs = Math.min(Math.round(this.lastTickMs * 2), 60_000);
        if (this.timer) {
          clearInterval(this.timer);
          this.timer = setInterval(() => {
            if (this.busy) return;
            this.tick().catch(err => this.onError(errorMessage(err)));
          }, this.intervalMs);
          if (this.timer.unref) this.timer.unref();
        }
        this.onError(`[LogWatch] 采集耗时 ${this.lastTickMs}ms 超过间隔，自动放宽到 ${this.intervalMs}ms`);
      }
    }
  }

  async _tickBody(now) {
    let sources;
    try {
      sources = await this.listRunningSources();
    } catch (err) {
      this.onError(errorMessage(err));
      return;
    }

    const activeKeys = new Set();

    for (const source of sources || []) {
      for (const container of source.containers || []) {
        const key = `${source.sourceId}:${container.id}`;
        activeKeys.add(key);
        let cp = this.checkpoints.get(key);
        if (!cp) {
          // 首次发现：只看最近几秒，避免把历史错误一次性弹出来
          // 注意：指纹表不放在 checkpoint 里 —— 容器重启/消失时 checkpoint 会被删掉，
          // 但「这条错误刚刚报过」的记忆不该跟着丢（否则容器每重启一次就重弹一遍）。
          cp = { sinceMs: now - FIRST_SEEN_LOOKBACK_MS };
          this.checkpoints.set(key, cp);
        }
        try {
          const sinceSec = Math.max(0, Math.floor(cp.sinceMs / 1000));
          const raw = await this.fetchLogs(source, container, sinceSec);
          const lines = demuxDockerLogBuffer(raw);
          if (lines.length > 0) {
            cp.sinceMs = now;
            const { events, dropped } = collectAlerts(lines, this.suppression, {
              // 取 toast ∪ 日志流的并集：只采 toast 等级的话 WARN 永远进不了日志流
              levels: this.collectLevels,
              now,
              // key 里带容器：不同容器的同一句模板各自独立计数
              container: key,
              suppressWindowMs: this.suppressWindowMs,
            });
            if (events.length > 0 || dropped > 0) {
              // 1) toast：只报 `levels` 里的等级（默认 ERROR/FATAL），WARN 不弹窗
              const reported = events.filter((ev) => this.shouldAlert(ev.level));
              const shown = reported.slice(0, MAX_LINES_PER_CONTAINER_PER_TICK);
              shown.forEach((ev, i) => {
                // suppressed 的含义（既有字段，形状不变，只是算得更全）：
                //   本条指纹在窗口内被抑制的同类条数（ev.suppressed）
                // + 本轮因为「单容器最多 5 条」没推出去的条数
                // + 本轮全局被抑制的重复条数（只挂在最后一条上，避免每条都重复计一遍）
                this.onAlert({
                  sourceId: source.sourceId,
                  sourceName: source.sourceName,
                  containerId: container.shortId || container.id?.slice(0, 12),
                  containerName: container.name || container.shortId,
                  level: ev.level,
                  line: ev.line,
                  content: ev.content,
                  timestamp: ev.timestamp,
                  // 分母用 `reported`（toast 可报的条数），不能用 events（含只入流的 WARN）
                  suppressed: (ev.suppressed || 0)
                    + (reported.length - shown.length)
                    + (i === shown.length - 1 ? dropped : 0),
                  // 新增（可选）字段：消息指纹，便于前端/日志把同类告警串起来
                  fingerprint: ev.fingerprint,
                });
              });

              // 2) 日志流：任务是「巡检抓到的行要能在日志页看到」（243：197 条 ERROR/WARN
              //    页面显示 0 条），所以这里不受 toast 等级限制，按 streamLevels 入流；
              //    去重（同一 容器+指纹+原始行 30 分钟内只入一次）由 watcher 负责。
              for (const ev of events.slice(0, MAX_LINES_PER_CONTAINER_PER_TICK)) {
                this.deliverStreamEntry({
                  containerKey: key,
                  sourceId: source.sourceId,
                  sourceName: source.sourceName,
                  containerId: container.shortId || container.id?.slice(0, 12),
                  containerName: container.name || container.shortId || container.id,
                  level: ev.level,
                  line: ev.line,
                  timestamp: ev.timestamp,
                  fingerprint: ev.fingerprint,
                }, now);
              }
            }
          }
        } catch (err) {
          this.onError(`${container.name || container.id}: ${errorMessage(err)}`);
        }
      }
    }

    // 清理已经不在运行的容器的检查点
    for (const key of this.checkpoints.keys()) {
      if (!activeKeys.has(key)) this.checkpoints.delete(key);
    }
  }
}

export default ContainerLogWatcher;