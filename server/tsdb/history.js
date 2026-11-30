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

/**
 * TSDB 指标名 → history 字段（gauge：直接取值）
 *
 * 注意 network **不在这里**：self-metrics 导出的是
 * `openlog_network_{receive,transmit}_bytes_total`（counter，累计字节），
 * 要差分才能得到 bytes/s，见 COUNTER_METRICS。
 */
export const HISTORY_METRICS = Object.freeze({
  cpu: 'openlog_cpu_usage_percent',
  memory: 'openlog_memory_usage_percent',
  disk: 'openlog_disk_usage_percent',
});

/**
 * counter 指标：同一序列相邻两点求差分再除时间差 = 速率（bytes/s）。
 * 首点没有前一个点，算不出速率 —— 跳过而不是填 0（填 0 会在曲线开头画一个假谷底）。
 */
export const COUNTER_METRICS = Object.freeze({
  networkRx: 'openlog_network_receive_bytes_total',
  networkTx: 'openlog_network_transmit_bytes_total',
});


/**
 * 需要回读的全部指标名（gauge + counter）。
 *
 * 存在的意义：调用方要**按名字逐个查**，不能 `metricName: undefined` 一把抓 ——
 * 全表扫会被 `:5m_avg/:5m_max` 这类降采样序列挤满（它们是独立序列，名字更长、
 * id 更靠前），趋势指标一条都读不到。
 */
export const HISTORY_METRIC_NAMES = Object.freeze([
  ...Object.values(HISTORY_METRICS),
  ...Object.values(COUNTER_METRICS),
]);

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
  const counterOf = new Map(Object.entries(COUNTER_METRICS).map(([field, metric]) => [metric, field]));
  /** @type {Map<number, Record<string, number>>} */
  const byTs = new Map();

  const bump = (t, field, v, mode = 'max') => {
    const bucket = byTs.get(t) || {};
    if (bucket[field] === undefined) bucket[field] = v;
    else if (mode === 'sum') bucket[field] += v;
    else bucket[field] = Math.max(bucket[field], v);
    byTs.set(t, bucket);
  };

  for (const series of Array.isArray(seriesList) ? seriesList : []) {
    if (!series || typeof series.name !== 'string') continue;
    // ⚠️ 字段名以 **store.queryRange 的真实输出**为准：它给的是 `{ ts, value }`
    // （见 server/tsdb/store.js 的 bucket.points.push({ ts, value })）。
    // 之前这里写死 `{ t, v }`，于是每个点都被判成非法值过滤掉，`?range=` 永远静默
    // 回退内存数组 —— 部署到真机才发现。两种名字都接受，是为了让上游改字段时不至于
    // 又静默空转。
    const points = (Array.isArray(series.points) ? series.points : [])
      .map((p) => ({
        t: Number(p?.t ?? p?.ts),
        v: Number(p?.v ?? p?.value),
      }))
      .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
      .sort((a, b) => a.t - b.t);

    const gaugeField = fieldOf.get(series.name);
    if (gaugeField) {
      for (const { t, v } of points) {
        // 同一时间戳同一指标多条（多 label 序列，比如多块盘）时取最大：
        // 监控里「最满的那块盘」才有意义，取平均会把尖峰抹平
        bump(t, gaugeField, v, 'max');
      }
      continue;
    }

    const counterField = counterOf.get(series.name);
    if (counterField) {
      for (let i = 1; i < points.length; i += 1) {
        const dt = points[i].t - points[i - 1].t;
        const dv = points[i].v - points[i - 1].v;
        // counter 回绕 / 重置（进程重启、TSDB 重采样）会让 dv < 0，直接跳过这一段
        if (dt <= 0 || dv < 0) continue;
        bump(points[i].t, counterField, (dv / dt) * 1000, 'sum');
      }
    }
  }

  // 网络：rx + tx 合成一个吞吐（与内存数组里 `rx_sec + tx_sec` 的口径一致）
  for (const [t, bucket] of byTs) {
    const rx = bucket.networkRx;
    const tx = bucket.networkTx;
    if (rx === undefined && tx === undefined) continue;
    bucket.network = (rx || 0) + (tx || 0);
    delete bucket.networkRx;
    delete bucket.networkTx;
    byTs.set(t, bucket);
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
