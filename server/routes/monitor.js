/**
 * routes/monitor.js — 系统监控路由
 *
 * 从 server/index.js 抽出。`monitorHistory` 由 index.js 的监控定时器写入，
 * 这里只读取，因此通过工厂函数显式注入，而不是重新引入隐式全局耦合。
 *
 * 修复记录：原实现里 GPU 查询写的是 `const { execSync } = require('child_process')`，
 * 但本包是 `"type": "module"`，ESM 中没有 `require` —— 该行必然抛 ReferenceError，
 * 又被外层 try/catch 静默吞掉，导致本地 nvidia-smi 分支从未生效过
 * （/api/monitor/stats 永远返回 gpus: []）。这里改用顶层 ESM import，
 * 并用 execFileSync + 参数数组，不经 shell。
 */
import express from 'express';
import { errorMessage } from '../errors.js';
import { execFileSync } from 'child_process';
import * as si from 'systeminformation';
import { queryHostGpu } from '../gpu-host-ssh.js';
import { dedupeDisks } from '../disk-utils.js';
import { evaluateCapacityAlerts, normalizeThresholds } from '../capacity-alerts.js';
import { isDemoMode, demoJson } from '../demo/mode.js';
import { demoLocalStats, demoMonitorHistory } from '../demo/fixtures-runtime.js';

const NO_CACHE_HEADERS = (res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
};

/* ────────────────────────── 5xx 错误契约 ────────────────────────── */

/**
 * 与 v1.7.2 全局错误中间件同一套形状：`{ error, code, detail? }`。
 *
 *   · error  —— 中文业务描述（前端直接 toast），不含技术细节
 *   · code   —— 稳定机器码（MONITOR_*）
 *   · detail —— errorMessage(err) 摘要，单行、≤200 字，**不含 stack**
 *
 * 状态码与成功响应形状都不变；这里只补"路由内自捕获"的 5xx。
 */
const ERROR_DETAIL_MAX = 200;

/**
 * detail 摘要：`errorMessage(err)` → 单行、≤200 字、**不含 stack**。
 * 与 logs.js / k8s-alerts.js 的同名实现同一口径。
 */
function summarizeErrorDetail(err) {
  const text = String(errorMessage(err) ?? '')
    .split('\n')
    .filter((line) => !/^\s+at\s/.test(line) && !line.includes('node:internal'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return text.length > ERROR_DETAIL_MAX ? `${text.slice(0, ERROR_DETAIL_MAX - 1)}…` : text;
}

/**
 * 5xx 响应体：`{ error, code, detail? }`。状态码由调用方决定。
 * @param {unknown} err  原始异常
 * @param {string} code  稳定标识（`MONITOR_*`）
 * @param {string} error 中文业务描述（前端直接展示）
 */
function serverErrorBody(err, code, error) {
  const body = { error, code };
  const detail = summarizeErrorDetail(err);
  if (detail) body.detail = detail;
  return body;
}

/** 本机 nvidia-smi。不在 PATH 或无 GPU 时返回 []。 */
function readLocalGpus() {
  try {
    const out = execFileSync('nvidia-smi', [
      '--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu',
      '--format=csv,noheader,nounits',
    ], { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!out) return [];
    return out.split('\n').filter(Boolean).map((line) => {
      const [idx, name, util, memUsed, memTotal, temp] = line.split(',').map((s) => s.trim());
      return {
        index: parseInt(idx) || 0,
        name: name || '',
        util: parseFloat(util) || 0,
        memUsed: parseFloat(memUsed) || 0,
        memTotal: parseFloat(memTotal) || 1,
        temp: parseFloat(temp) || 0,
      };
    });
  } catch {
    return [];
  }
}

/**
 * 采集一次系统指标。
 *
 * 抽成独立导出的函数，是为了让 `/api/monitor/stats` 和 TSDB 的 `/metrics`
 * 用**同一份**数据形状。之前 `/metrics` 自己按「直觉形状」去解 monitorHistory，
 * 而那里面是简化版（cpu 是数字不是对象、network 是数字不是数组），
 * 结果一条系统指标都导不出来，而且因为每个字段都走了静默跳过，连报错都没有。
 *
 * @param {object} [opts]
 * @param {object} [opts.settings] 用于算容量告警
 * @returns {Promise<object>} 与 /api/monitor/stats 完全一致的形状
 */
export async function collectSystemStats(opts = {}) {
  const [cpu, mem, disks, network, processes] = await Promise.all([
    si.currentLoad(),
    si.mem(),
    si.fsSize(),
    si.networkStats(),
    si.processes(),
  ]);

  let gpus = readLocalGpus();

  // 容器内 nvidia-smi 不可用，SSH 到宿主机查询。
  // 凭据来自环境变量；未配置时 queryHostGpu() 返回 []（不再有硬编码后备值）。
  if (gpus.length === 0 && process.env.NODE_ENV === 'production') {
    const viaSsh = await queryHostGpu();
    if (viaSsh.length > 0) gpus = viaSsh;
  }

  const memoryPercent = mem.total > 0 ? (mem.used / mem.total) * 100 : 0;
  const diskList = dedupeDisks(disks.map((d) => ({ name: d.fs, used: d.used, total: d.size, usePercent: d.use })));

  // 容量告警：服务端**无条件如实报告**，不在这里记「提醒过没有」。
  // 抑制重复弹窗是浏览器本地状态（localStorage），由前端负责 ——
  // 这样刷新页面、开新标签页都不会出现「关过了又弹」或「明明超标却不弹」。
  const settings = opts.settings || {};
  const thresholds = normalizeThresholds({
    memoryPercent: settings.capacityAlertMemoryPercent,
    diskPercent: settings.capacityAlertDiskPercent,
  });
  const capacityAlerts = settings.capacityAlertEnabled === false
    ? []
    : evaluateCapacityAlerts({ memoryPercent, disks: diskList }, thresholds);

  return {
    cpu: { load: cpu.currentLoad || 0, cores: cpu.cpus.map((c) => c.load) },
    memory: {
      used: mem.used || 0,
      total: mem.total || 1,
      free: mem.free || 0,
      percent: Math.round(memoryPercent * 10) / 10,
    },
    // 容器里同一块盘会被 bind mount 重复列出（T4 上 /dev/sda3 出现过 6 次），
    // 不去重的话前端把 6 条加起来会显示 476.9%。这里统一收敛成"一块盘一条"。
    disk: diskList,
    network: network.map((n) => ({ iface: n.iface, rx: n.rx_sec, tx: n.tx_sec })),
    processes: processes.list.slice(0, 10).map((p) => ({ pid: p.pid, name: p.name, cpu: p.cpu, mem: p.mem })),
    gpus,
    // 容量告警（内存 > 阈值、任一磁盘 > 阈值）。没有告警时是空数组，不是 undefined。
    capacityAlerts,
    capacityThresholds: thresholds,
    capacitySnoozeMinutes: Number(settings.capacityAlertSnoozeMinutes) > 0
      ? Number(settings.capacityAlertSnoozeMinutes)
      : 60,
    processCount: processes.all,
    // si.time() 在测试环境/某些容器里可能不存在，取不到就不给（下游按缺省处理）
    uptime: typeof si.time === 'function' ? si.time().uptime : undefined,
  };
}

/**
 * /api/monitor/stats 的服务端缓存参数（P2-1）
 *
 * 243 的实测：这个端点每次请求都 `await collectSystemStats()` 重新跑一遍
 * systeminformation 整机扫描（本地 p50 661ms / p95 909ms，100 并发直接 11.9s ≈ 8 rps）。
 * 而前端是 5–10s 轮询、TSDB 抓取也是秒级，根本不需要每次请求都现扫。
 *
 * 所以这里做两件事，**响应体形状一字不改**：
 *   1. TTL 缓存：3s 内的重复请求直接返回，`X-Cache: hit`；
 *   2. 单飞（single-flight）：同一 key 的并发请求共享同一个 in-flight Promise，
 *      100 并发最多只触发 1 次采集（其余全部等同一个 Promise）。
 *
 * 失败不按 TTL 缓存：一次抖动若把错误缓存 3s，用户会连续看到好几次「获取监控数据失败」。
 * 失败只做 500ms 的短退避 —— 足以挡住重试风暴，又不会让用户以为接口挂了。
 */
export const STATS_CACHE_TTL_MS = 3000;
export const STATS_ERROR_BACKOFF_MS = 500;
/**
 * 缓存条目上限。正常情况下只有 `'default'` 一个键，但缓存键是按 query 拼的
 * （以后加了 ?fields= 之类的参数也不用改这里），所以给个硬上限防止
 * 「随机 query 把 Map 撑大」。超了按最久未使用淘汰。
 */
export const STATS_CACHE_MAX_ENTRIES = 32;

/**
 * 缓存键：区分不同 query 参数（例如 ?fields=… / ?full=1）。
 * 没有参数时就是 `'default'`。
 */
export function statsCacheKey(query) {
  const q = query && typeof query === 'object' ? query : {};
  const keys = Object.keys(q).filter(k => q[k] !== undefined).sort();
  if (keys.length === 0) return 'default';
  return keys
    .map(k => `${k}=${Array.isArray(q[k]) ? q[k].join(',') : String(q[k])}`)
    .join('&');
}

/**
 * 造一个「TTL + 单飞 + 失败短退避」的缓存。
 *
 * collect / now 可注入：测试里用假采集器数调用次数、用假时钟推进时间，
 * 不需要真的等 3 秒或扫一遍本机硬件。
 *
 * @param {object} [opts]
 * @param {number} [opts.ttlMs] 成功结果的有效期
 * @param {number} [opts.errorBackoffMs] 失败结果的退避时间
 * @param {(ctx: {settings: object}) => Promise<object>} [opts.collect] 采集函数
 * @param {() => number} [opts.now] 时间源
 */
export function createStatsCache({
  ttlMs = STATS_CACHE_TTL_MS,
  errorBackoffMs = STATS_ERROR_BACKOFF_MS,
  collect = collectSystemStats,
  now = () => Date.now(),
  maxEntries = STATS_CACHE_MAX_ENTRIES,
} = {}) {
  /** @type {Map<string, {at:number, value:object|null, error:Error|null, errorAt:number, inflight:Promise<object>|null}>} */
  const entries = new Map();

  function entryFor(key) {
    const existing = entries.get(key);
    if (existing) {
      // LRU：命中后移动到末尾，淘汰时从最旧的开始
      entries.delete(key);
      entries.set(key, existing);
      return existing;
    }
    if (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) entries.delete(oldestKey);
    }
    const entry = { at: 0, value: null, error: null, errorAt: 0, inflight: null };
    entries.set(key, entry);
    return entry;
  }

  function start(entry, settings) {
    const task = (async () => {
      try {
        const value = await collect({ settings });
        entry.value = value;
        entry.at = now();
        entry.error = null;
        entry.errorAt = 0;
        return value;
      } catch (err) {
        // 失败：作废旧值，只记 500ms 退避，绝不按 3s 缓存错误
        entry.value = null;
        entry.at = 0;
        entry.error = err instanceof Error ? err : new Error(String(err));
        entry.errorAt = now();
        throw err;
      } finally {
        entry.inflight = null;
      }
    })();
    entry.inflight = task;
    return task;
  }

  return {
    /**
     * @param {string} key
     * @param {object} settings 仅首次/过期时用于采集（容量告警阈值）
     * @returns {Promise<{value: object, cache: 'hit'|'miss'}>}
     */
    async get(key, settings) {
      const entry = entryFor(key);
      const t = now();

      // 1) 命中新鲜缓存
      if (entry.value && t - entry.at < ttlMs) return { value: entry.value, cache: 'hit' };

      // 2) 上一次刚失败：短退避窗口内直接抛同一个错误，不再打一次采集
      if (entry.error && t - entry.errorAt < errorBackoffMs) throw entry.error;

      // 3) 已有在途采集：共享它（单飞），不再发起第二次
      if (entry.inflight) return { value: await entry.inflight, cache: 'hit' };

      // 4) 真正去采集（只有并发里的第一个请求会走到这里）
      return { value: await start(entry, settings), cache: 'miss' };
    },
    clear() { entries.clear(); },
    size() { return entries.size; },
    _entries: entries,
  };
}

export default function createMonitorRouter({ monitorHistory, ensureSettings, statsCache }) {
  const router = express.Router();
  // 每个 router 实例一份缓存（生产只挂一次；测试里每次 startApp 都是干净的）
  const cache = statsCache || createStatsCache();

  router.get('/api/monitor/stats', async (req, res) => {
    NO_CACHE_HEADERS(res);
    // 演示模式：不碰 systeminformation / nvidia-smi / 宿主机 SSH，
    // 直接返回常量表里这台「64 核 / 128 GiB / 2 块盘 / 4×RTX 4090」的假机器。
    // 形状与下面 collectSystemStats() 的 return 逐字段一致（fixtures-runtime.js 有对照）。
    if (isDemoMode()) {
      res.setHeader('X-Cache', 'demo');
      return res.json(demoJson(demoLocalStats()));
    }
    // 缓存键跟着 query 走：无参数 = 'default'
    const key = statsCacheKey(req.query);
    try {
      const settings = typeof ensureSettings === 'function' ? (ensureSettings() || {}) : {};
      const { value, cache: cacheState } = await cache.get(key, settings);
      // X-Cache 便于现场验证：hit=没重新采集，miss=这次真的采了
      res.setHeader('X-Cache', cacheState);
      // processCount / uptime 是给 TSDB 用的附加字段，界面不消费，
      // 但一起返回没有坏处（前端按需取）
      res.json(value);
    } catch (err) {
      // 失败没有可用的缓存值，标 miss 让压测/联调能看出这不是命中
      res.setHeader('X-Cache', 'miss');
      res.status(500).json(serverErrorBody(err, 'MONITOR_STATS_FAILED', '采集系统指标失败'));
    }
  });

  router.get('/api/monitor/history', (req, res) => {
    NO_CACHE_HEADERS(res);
    // limit 必须是「正整数」才算数。原来直接 `parseInt(limit)`：
    // 传 `?limit=abc` → NaN → `slice(0, NaN)` = []，用户会以为历史记录丢了。
    // 非法值退回默认 100，而不是返回空列表；上限 5000 防一次性拉爆。
    const raw = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 5000) : 100;
    // 演示模式：不再读 monitorHistory（它由 index.js#startMonitor 的真机采集写入，
    // 演示里可能为空、也可能是宿主机的真指标），改返回固定 60 点的确定性曲线。
    // 注意这**不是** stats 的形状，是 index.js#startMonitor 写进 monitorHistory 的
    // 简化版（cpu/memory/disk/network 都是数字），前端 dataKey="cpu" 按数字画。
    // 数组响应体挂不了 demo 标记，所以逐条带 demo:true（同 /api/logs/files）。
    if (isDemoMode()) return res.json(demoMonitorHistory(limit));
    const result = monitorHistory.slice(0, limit);
    res.json(result);
  });

  return router;
}
