/**
 * 监控趋势落库（#7）—— 把 TSDB 的样本还原成 `/api/monitor/history` 的形状。
 *
 * 为什么需要：`monitorHistory` 是内存数组，上限 1000 点、每 30s 一点 ≈ 8.3 小时，
 * 而且**重启即失**。运维问「上周五凌晨那次抖动」时，内存里早就没有了。
 *
 * 数据来源：`startMonitor` 每轮除了写内存数组，还写一份 Prometheus 样本
 * （`systemStatsToSamples`），所以同一份指标在 TSDB 里是长窗口的。
 *
 * 这里只做「多序列按时间对齐」这一件事，纯函数，便于单测。
 */

/** TSDB 指标名 → history 字段 */
export const HISTORY_METRICS = Object.freeze({
  cpu: 'openlog_cpu_usage_percent',
  memory: 'openlog_memory_usage_percent',
  disk: 'openlog_disk_usage_percent',
  network: 'openlog_network_bytes_per_second',
});

/**
 * 把 `queryRange` 的结果按时间戳对齐成 history 数组。
 *
 * 同一时间戳上可能只有部分指标（比如某轮 disk 采集失败），缺失的字段保持
 * `undefined` 而不是填 0 —— 填 0 会在曲线上画出一个假的「归零」尖峰。
 *
 * @param {Array<{name: string, points: Array<{t: number, v: number}>}>} seriesList
 * @param {{limit?: number}} [opts]
 * @returns {Array<{timestamp: string, cpu?: number, memory?: number, disk?: number, network?: number}>}
 *   按时间**倒序**（最新在前），与内存数组的 `unshift` 语义一致
 */
export function samplesToHistory(seriesList, opts = {}) {
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0
    ? Math.min(Number(opts.limit), 5000)
    : 100;

  const fieldOf = new Map(Object.entries(HISTORY_METRICS).map(([field, metric]) => [metric, field]));
  /** @type {Map<number, Record<string, number>>} */
  const byTs = new Map();

  for (const series of Array.isArray(seriesList) ? seriesList : []) {
    if (!series || typeof series.name !== 'string') continue;
    const field = fieldOf.get(series.name);
    if (!field) continue;
    for (const point of Array.isArray(series.points) ? series.points : []) {
      const t = Number(point?.t);
      const v = Number(point?.v);
      if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
      const bucket = byTs.get(t) || {};
      // 同一时间戳同一指标多条（多 label 序列）时取最大：监控里「最满的那块盘」
      // 才是有意义的，取平均会把尖峰抹平
      bucket[field] = bucket[field] === undefined ? v : Math.max(bucket[field], v);
      byTs.set(t, bucket);
    }
  }

  return [...byTs.entries()]
    .sort((a, b) => b[0] - a[0])   // 最新在前
    .slice(0, limit)
    .map(([t, fields]) => ({
      timestamp: new Date(t).toISOString(),
      ...fields,
    }));
}

/** 把 `?range=7d` / `?range=1h` / `?range=30m` 解析成毫秒；非法返回 null */
export function parseRange(range) {
  if (typeof range !== 'string') return null;
  const m = /^(\d+)([smhd])$/.exec(range.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]];
  return n * unit;
}
