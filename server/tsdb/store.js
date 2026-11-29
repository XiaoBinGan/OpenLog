/**
 * 时序存储层 —— 序列注册、采样写入、区间读取、过期清理。
 *
 * 设计上的四个关键决定：
 *
 * 1) **序列 id 走内存缓存**。抓取是热路径，每条序列每轮都要拿 id。
 *    每次都查 `ts_series` 会让一轮抓取变成 N 次往返。这里维护
 *    fingerprint → id 的 Map，未命中才落库。进程重启后第一次全量重建，
 *    之后一直是 O(1)。
 *
 * 2) **批量写入，一条语句多个点**。逐点 INSERT 在 SQLite 上是 N 次语句
 *    + N 次 fsync 排队，写锁被拉长，主服务的读请求全堵在后面。
 *    这与 api-store 的取舍一致。
 *
 * 3) **写失败只丢这一批，绝不重试**。监控是旁路数据，重试等于在库已经
 *    吃紧时再加压力。丢了下一轮还有。
 *
 * 4) **标签过滤在内存做，时间范围在 SQL 做**。标签是 JSON，SQL 里做
 *    过滤要全表反序列化；而时间范围有索引，走 SQL 最快。
 *    代价是「选择器很窄 + 时间窗很大」时要把窗口内的点全读出来，
 *    所以读路径有硬上限（见 MAX_READ_ROWS）。
 */

import { normalizeDbType } from '../metrics/sql-dialect.js';
import { tsdbDdl, sampleInsertSql, seriesInsertSql } from './schema.js';
import { normalizeLabels, makeSeries, matchesLabels } from './labels.js';

/** 分辨率毫秒 → 指标名后缀（300000 → "5m"）。与 retention.formatResolution 保持一致 */
function formatResolutionLoose(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n % 3_600_000 === 0) return `${n / 3_600_000}h`;
  if (n % 60_000 === 0) return `${n / 60_000}m`;
  if (n % 1000 === 0) return `${n / 1000}s`;
  return null;
}

/** 单次写入最多拼多少个点。太大容易撞参数上限（SQLite 默认 32766），太小失去批处理意义 */
const MAX_ROWS_PER_INSERT = 500;

/** 读路径单次最多返回多少行。防止一个宽时间窗把内存打爆 */
export const MAX_READ_ROWS = 200_000;

/**
 * 存储概况（`/api/tsdb/status` 的 `storage` 段）缓存多久。
 *
 * 为什么必须缓存：这个面板统计原本每次请求都跑一条
 * `SELECT COUNT(*) , MIN(ts_ms), MAX(ts_ms) FROM ts_sample` —— 三个聚合写在
 * 同一条语句里，优化器只能老老实实遍历全表。生产库 5.5GB / 495 万行时
 * 单次 1138ms（慢查询阈值 200ms），面板每刷一次就把整个实例拖住。
 *
 * 取 45s（30–60s 区间内）：面板按 5–15s 轮询，45s 让绝大多数请求直接命中缓存；
 * 又短于「运维想看到新数字」的等待容忍度。详见 stats()。
 */
export const STATS_CACHE_TTL_MS = 45_000;

/**
 * @param {object} deps
 * @param {() => ({run:Function,get:Function,all:Function})|null} deps.getDb 取适配层
 * @param {() => string} [deps.getDbType] 取数据库类型
 * @param {() => number} [deps.now] 时钟（测试注入）
 */
export function createTsdbStore(deps = {}) {
  const getDb = deps.getDb || (() => null);
  const getDbType = deps.getDbType || (() => 'sqlite');
  const now = deps.now || (() => Date.now());

  /** fingerprint → series id */
  const idCache = new Map();
  /** series id → { fingerprint, name, labels } */
  const seriesCache = new Map();
  let schemaReady = false;
  /** 上次 schema 初始化失败的原因，供 /api/tsdb/status 报告 */
  let schemaError = null;
  /**
   * 存储概况缓存 `{ at, value }`。value 里只放**查库得来**的字段
   * （seriesCount / sampleCount / oldestMs / newestMs / estimated / error），
   * 内存里现成的字段（cachedSeries 等）每次重新算 —— 它们本来 O(1)，
   * 缓存它们只会让面板显示过期数字。
   */
  let statsCache = null;
  /**
   * 单飞句柄：TTL 刚过期时并发的 N 个请求共用这一个 in-flight Promise，
   * 否则就是「缓存穿透」，一瞬间又打出一串全表扫。
   */
  let statsInFlight = null;

  function dbType() {
    try {
      return normalizeDbType(getDbType());
    } catch {
      return 'sqlite';
    }
  }

  /**
   * 建表。幂等，重复调用无副作用。
   *
   * MySQL 不支持 `CREATE INDEX IF NOT EXISTS`，会报 "Duplicate key name"，
   * 这里按错误文本容忍 —— 这与 api-store 的做法一致。
   */
  async function ensureSchema() {
    if (schemaReady) return true;
    const db = getDb();
    if (!db) {
      schemaError = 'db 未就绪';
      return false;
    }
    try {
      for (const stmt of tsdbDdl(dbType())) {
        try {
          await db.run(stmt);
        } catch (err) {
          const msg = String(err?.message || err);
          // 索引/约束已存在是正常情况（MySQL 没有 IF NOT EXISTS）
          if (/already exists|Duplicate key name|UNIQUE constraint.*already/i.test(msg)) continue;
          throw err;
        }
      }
      schemaReady = true;
      schemaError = null;
      return true;
    } catch (err) {
      schemaError = String(err?.message || err);
      return false;
    }
  }

  /** 清空内存索引（进程重启后第一次访问会重建） */
  function resetCache() {
    idCache.clear();
    seriesCache.clear();
    // 序列索引一变，面板上的 seriesCount / sampleCount 就不该再拿旧缓存顶着
    statsCache = null;
  }

  /**
   * 拿序列 id。命中内存直接返回，未命中落库（或复用已有行）。
   * @returns {Promise<number|null>}
   */
  async function ensureSeries(series) {
    const { fingerprint, name, labels } = series;
    if (idCache.has(fingerprint)) return idCache.get(fingerprint);

    const db = getDb();
    if (!db) return null;

    // 可能是别的进程/上次运行已经建过这条序列：先查
    try {
      const row = await db.get('SELECT id FROM ts_series WHERE fingerprint = ?', fingerprint);
      if (row && row.id != null) {
        const id = Number(row.id);
        idCache.set(fingerprint, id);
        seriesCache.set(id, { fingerprint, name, labels });
        return id;
      }
    } catch {
      // 查询失败就往下走插入路径，插入也会失败则返回 null
    }

    try {
      const sql = seriesInsertSql(dbType());
      const row = await db.get(sql, fingerprint, name, JSON.stringify(labels));
      // PG/SQLite 走 RETURNING 拿到 id；MySQL 的 LAST_INSERT_ID 由适配层补
      let id = row && row.id != null ? Number(row.id) : null;
      if (id == null) {
        const back = await db.get('SELECT id FROM ts_series WHERE fingerprint = ?', fingerprint);
        id = back && back.id != null ? Number(back.id) : null;
      }
      if (id == null) return null;
      idCache.set(fingerprint, id);
      seriesCache.set(id, { fingerprint, name, labels });
      return id;
    } catch {
      return null;
    }
  }

  /**
   * 批量写入采样点。
   *
   * @param {Array<{name:string, labels?:Object, value:number, timestamp?:number}>} samples
   * @param {{timestamp?:number}} [opts] 统一时间戳（抓取时刻），单点 timestamp 优先
   * @returns {Promise<{ written:number, series:number, skipped:number }>}
   */
  async function writeSamples(samples, opts = {}) {
    const list = Array.isArray(samples) ? samples : [];
    if (list.length === 0) return { written: 0, series: 0, skipped: 0 };

    const db = getDb();
    if (!db) return { written: 0, series: 0, skipped: 0, error: 'db 未就绪' };
    if (!(await ensureSchema())) {
      return { written: 0, series: 0, skipped: 0, error: schemaError || 'schema 未就绪' };
    }

    const fallbackTs = Number.isFinite(opts.timestamp) ? Number(opts.timestamp) : now();

    // 按序列聚合：同一序列在同一批里可能有多个点（不同时间戳）
    const rows = [];
    const seenSeries = new Set();
    let skipped = 0;

    for (const s of list) {
      if (!s || typeof s.name !== 'string') { skipped += 1; continue; }
      const value = Number(s.value);
      // NaN / ±Inf 是合法值（Prometheus 允许），但 Infinity 存进 REAL 列在
      // SQLite 会变成 NULL。这里保留 NaN/Inf 的语义代价太高，统一按跳过处理，
      // 与「坏点不该污染序列」的取舍一致。
      if (!Number.isFinite(value)) { skipped += 1; continue; }

      let series;
      try {
        series = makeSeries(s.name, s.labels || {});
      } catch {
        skipped += 1;
        continue;
      }

      const ts = Number.isFinite(s.timestamp) ? Number(s.timestamp) : fallbackTs;
      const id = await ensureSeries(series);
      if (id == null) { skipped += 1; continue; }
      seenSeries.add(id);
      rows.push({ series_id: id, ts_ms: Math.floor(ts), value });
    }

    if (rows.length === 0) return { written: 0, series: 0, skipped };

    let written = 0;
    const t = dbType();
    for (let i = 0; i < rows.length; i += MAX_ROWS_PER_INSERT) {
      const chunk = rows.slice(i, i + MAX_ROWS_PER_INSERT);
      const sql = sampleInsertSql(t, chunk.length);
      const params = [];
      for (const r of chunk) params.push(r.series_id, r.ts_ms, r.value);
      try {
        await db.run(sql, ...params);
        written += chunk.length;
      } catch (err) {
        // 写失败只丢这一批。监控数据不是业务数据，重试会拖垮主服务。
        return { written, series: seenSeries.size, skipped, error: String(err?.message || err) };
      }
    }

    return { written, series: seenSeries.size, skipped };
  }

  /**
   * 只列出匹配的序列，**不读任何采样点**。
   *
   * 为什么单独开一个方法：`/api/v1/series` 只关心「有哪些序列」，
   * 用 queryRange 再配个 limit 会掉进两个坑 ——
   * limit 是**总点数**上限，配成 1 就只返回一条序列；
   * 配大了又会把成千上万个点读出来再丢掉，纯浪费。
   *
   * @param {{metricName?:string, matchers?:Array}} q
   * @returns {Promise<Array<{fingerprint:string,name:string,labels:Object}>>}
   */
  async function listSeries(q = {}) {
    const db = getDb();
    if (!db) return [];
    if (!(await ensureSchema())) return [];
    let rows;
    try {
      if (typeof q.metricName === 'string' && q.metricName) {
        rows = await db.all('SELECT id, fingerprint, name, labels FROM ts_series WHERE name = ?', q.metricName);
      } else {
        rows = await db.all('SELECT id, fingerprint, name, labels FROM ts_series');
      }
    } catch {
      return [];
    }
    const matchers = Array.isArray(q.matchers) ? q.matchers : [];
    const out = [];
    for (const r of rows || []) {
      let labels = {};
      try {
        labels = typeof r.labels === 'string' ? JSON.parse(r.labels) : (r.labels || {});
      } catch {
        labels = {};
      }
      if (!matchesLabels(labels, matchers)) continue;
      out.push({ fingerprint: r.fingerprint, name: r.name, labels });
    }
    return out;
  }

  /**
   * 按标签选择器与时间范围读点。
   *
   * @param {object} q
   * @param {Array<{name:string,op:string,value:string}>} [q.matchers] 标签选择器
   * @param {string} [q.metricName] 指标名（等值）
   * @param {number} q.start 起始毫秒（含）
   * @param {number} q.end 结束毫秒（含）
   * @param {number} [q.limit] 最多返回点数
   * @returns {Promise<{ series: Array<{fingerprint:string,name:string,labels:Object,points:Array<{ts:number,value:number}>}>,
   *                     truncated: boolean, scannedSeries: number }>}
   */
  async function queryRange(q = {}) {
    const db = getDb();
    const empty = { series: [], truncated: false, scannedSeries: 0 };
    if (!db) return { ...empty, error: 'db 未就绪' };
    if (!(await ensureSchema())) return { ...empty, error: schemaError || 'schema 未就绪' };

    const start = Number.isFinite(q.start) ? Number(q.start) : 0;
    const end = Number.isFinite(q.end) ? Number(q.end) : now();
    if (end < start) return empty;

    // 1) 先圈出候选序列：指标名走 SQL 索引，标签在内存过滤
    let candidates;
    try {
      if (typeof q.metricName === 'string' && q.metricName) {
        candidates = await db.all(
          'SELECT id, fingerprint, name, labels FROM ts_series WHERE name = ?',
          q.metricName,
        );
      } else {
        candidates = await db.all('SELECT id, fingerprint, name, labels FROM ts_series');
      }
    } catch (err) {
      return { ...empty, error: String(err?.message || err) };
    }

    const matchers = Array.isArray(q.matchers) ? q.matchers : [];
    const matched = [];
    for (const c of candidates || []) {
      let labels = {};
      try {
        labels = typeof c.labels === 'string' ? JSON.parse(c.labels) : (c.labels || {});
      } catch {
        labels = {};
      }
      if (!matchesLabels(labels, matchers)) continue;
      matched.push({ id: Number(c.id), fingerprint: c.fingerprint, name: c.name, labels });
    }

    if (matched.length === 0) return { series: [], truncated: false, scannedSeries: 0 };

    // 2) 按时间范围读点。序列多时按 id 分批，避免占位符数量爆掉
    const limit = Number.isFinite(q.limit) && q.limit > 0 ? Math.min(Number(q.limit), MAX_READ_ROWS) : MAX_READ_ROWS;
    const t = dbType();
    const byId = new Map();
    for (const m of matched) byId.set(m.id, { ...m, points: [] });

    const ID_CHUNK = 500;
    let total = 0;
    let truncated = false;

    for (let i = 0; i < matched.length; i += ID_CHUNK) {
      if (total >= limit) { truncated = true; break; }
      const chunk = matched.slice(i, i + ID_CHUNK);
      // 占位符顺序必须与参数顺序严格一致。这里把时间范围写在前面，
      // 于是 params 自然是 [start, end, ...ids] —— 之前把 IN 写在前、
      // 参数按 [start, end, ...] 传，三处错位，查询恒返回空集。
      const ph = chunk.map((_, k) => (t === 'postgres' ? `$${k + 3}` : '?')).join(',');
      const p1 = t === 'postgres' ? '$1' : '?';
      const p2 = t === 'postgres' ? '$2' : '?';
      const sql = `SELECT series_id, ts_ms, value FROM ts_sample
WHERE ts_ms >= ${p1} AND ts_ms <= ${p2} AND series_id IN (${ph})
ORDER BY series_id, ts_ms
LIMIT ${limit - total}`;
      const params = [start, end, ...chunk.map((c) => c.id)];
      let rows;
      try {
        rows = await db.all(sql, ...params);
      } catch (err) {
        return { ...empty, error: String(err?.message || err) };
      }
      for (const r of rows || []) {
        const bucket = byId.get(Number(r.series_id));
        if (!bucket) continue;
        bucket.points.push({ ts: Number(r.ts_ms), value: Number(r.value) });
        total += 1;
      }
      if (total >= limit) { truncated = true; break; }
    }

    const series = [];
    for (const s of byId.values()) {
      if (s.points.length === 0) continue;
      series.push({ fingerprint: s.fingerprint, name: s.name, labels: s.labels, points: s.points });
    }
    return { series, truncated, scannedSeries: matched.length };
  }

  /**
   * 列出所有指标名（去重）。
   * @returns {Promise<string[]>}
   */
  async function listMetricNames() {
    const db = getDb();
    if (!db) return [];
    if (!(await ensureSchema())) return [];
    try {
      const rows = await db.all('SELECT DISTINCT name FROM ts_series ORDER BY name');
      return (rows || []).map((r) => r.name);
    } catch {
      return [];
    }
  }

  /**
   * 列出某指标（或全部）的标签键值分布 —— `/api/v1/label/<name>/values` 与
   * Grafana 的变量查询都依赖它。
   *
   * @param {string} labelName 标签名；`__name__` 特指指标名
   * @returns {Promise<string[]>}
   */
  async function labelValues(labelName) {
    const db = getDb();
    if (!db) return [];
    if (!(await ensureSchema())) return [];

    if (labelName === '__name__') return listMetricNames();

    try {
      const rows = await db.all('SELECT labels FROM ts_series');
      const seen = new Set();
      for (const r of rows || []) {
        let labels;
        try {
          labels = typeof r.labels === 'string' ? JSON.parse(r.labels) : r.labels;
        } catch {
          continue;
        }
        if (labels && Object.prototype.hasOwnProperty.call(labels, labelName)) {
          seen.add(String(labels[labelName]));
        }
      }
      return [...seen].sort();
    } catch {
      return [];
    }
  }

  /**
   * 清理过期采样点。
   *
   * 只删 ts_sample，不删 ts_series —— 序列一旦消失，历史数据就没法解读了；
   * 而且序列数量远小于点数，留着不占空间。孤儿序列（有点被删光）由
   * 调用方定期用 `pruneOrphanSeries` 收拾。
   *
   * @param {number} retentionMs 保留多久
   * @returns {Promise<{deleted:number}>}
   */
  async function pruneSamples(retentionMs) {
    const db = getDb();
    if (!db) return { deleted: 0 };
    if (!(await ensureSchema())) return { deleted: 0 };
    const cutoff = now() - Math.max(0, Number(retentionMs) || 0);
    try {
      const res = await db.run('DELETE FROM ts_sample WHERE ts_ms < ?', cutoff);
      // 删完立刻作废统计缓存：否则面板会继续报删之前的行数，最长要等一个 TTL
      statsCache = null;
      return { deleted: Number(res?.changes) || 0 };
    } catch {
      return { deleted: 0 };
    }
  }

  /**
   * 按绝对截止时间清理原始（非降采样）采样点。
   *
   * 与 `pruneSamples(retentionMs)` 的区别：那个是「保留最近 N 毫秒」，
   * 这个直接给时刻 —— 分层保留里降采样和原始数据用不同截止点，
   * 传相对量容易算错一天。
   *
   * 降采样序列（指标名带 `:5m_max` 这类后缀）**不会**被这个方法删掉，
   * 由 `pruneDownsampledBefore` 按各自的保留期处理。
   */
  async function pruneSamplesBefore(cutoffMs) {
    const db = getDb();
    if (!db) return { deleted: 0 };
    if (!(await ensureSchema())) return { deleted: 0 };
    const cutoff = Number(cutoffMs);
    if (!Number.isFinite(cutoff)) return { deleted: 0 };
    try {
      // 用 NOT LIKE 排除降采样指标名。为什么不用在 ts_sample 加标记列：
      // 加列要迁移已有表，而指标名后缀本来就唯一决定「是不是降采样」。
      const res = await db.run(
        `DELETE FROM ts_sample
WHERE ts_ms < ?
  AND series_id IN (
    SELECT id FROM ts_series
     WHERE name NOT LIKE '%:%\\_max' ESCAPE '\\'
       AND name NOT LIKE '%:%\\_min' ESCAPE '\\'
       AND name NOT LIKE '%:%\\_avg' ESCAPE '\\'
       AND name NOT LIKE '%:%\\_count' ESCAPE '\\'
  )`,
        cutoff,
      );
      statsCache = null; // 同 pruneSamples：删完作废统计缓存
      return { deleted: Number(res?.changes) || 0 };
    } catch {
      return { deleted: 0 };
    }
  }

  /**
   * 按分辨率清理某一档降采样数据。
   *
   * @param {number} resolutionMs 桶宽（拼出指标名后缀）
   * @param {number} cutoffMs 早于这个时刻的删掉
   */
  async function pruneDownsampledBefore(resolutionMs, cutoffMs) {
    const db = getDb();
    if (!db) return { deleted: 0 };
    if (!(await ensureSchema())) return { deleted: 0 };
    const cutoff = Number(cutoffMs);
    if (!Number.isFinite(cutoff)) return { deleted: 0 };
    const suffix = formatResolutionLoose(resolutionMs);
    if (!suffix) return { deleted: 0 };
    try {
      const like = `%:${suffix}\\_%`;
      const res = await db.run(
        `DELETE FROM ts_sample
WHERE ts_ms < ?
  AND series_id IN (SELECT id FROM ts_series WHERE name LIKE ? ESCAPE '\\')`,
        cutoff, like,
      );
      statsCache = null; // 同 pruneSamples：删完作废统计缓存
      return { deleted: Number(res?.changes) || 0 };
    } catch {
      return { deleted: 0 };
    }
  }

  /**
   * 最老的**原始**采样点时刻（排除降采样产物）。
   *
   * 分层保留靠它决定从哪开始降采样。没有这个方法就只能猜「从现在往前推一天」，
   * 而进程停过几天的话，那几天会跳过降采样直接被删。
   *
   * @returns {Promise<number|null>}
   */
  async function oldestRawTimestamp() {
    const db = getDb();
    if (!db) return null;
    if (!(await ensureSchema())) return null;
    try {
      const row = await db.get(
        `SELECT MIN(s.ts_ms) AS lo FROM ts_sample s
          JOIN ts_series r ON r.id = s.series_id
         WHERE r.name NOT LIKE '%:%\\_max' ESCAPE '\\'
           AND r.name NOT LIKE '%:%\\_min' ESCAPE '\\'
           AND r.name NOT LIKE '%:%\\_avg' ESCAPE '\\'
           AND r.name NOT LIKE '%:%\\_count' ESCAPE '\\'`,
      );
      return row && row.lo != null ? Number(row.lo) : null;
    } catch {
      return null;
    }
  }

  /**
   * 某一分辨率下已降采样到的时刻（水位线）。
   *
   * 为什么需要它：分层保留是「从最老的点往后推进」，如果不删原始数据
   * （降采样没追平时不该删），下一轮会**从同一个最老点重新开始** ——
   * 永远推进不了。用水位线记录「已经处理到哪」，跨进程重启也有效。
   *
   * 实现上不需要额外的元数据表：降采样产物本身的 MAX(ts_ms) 就是水位线。
   *
   * @param {string} suffix 指标名后缀，如 "5m"
   * @returns {Promise<number|null>} 没有降采样数据时返回 null
   */
  async function downsampledWatermark(suffix) {
    const db = getDb();
    if (!db) return null;
    if (!(await ensureSchema())) return null;
    try {
      const like = `%:${suffix}\\_%`;
      const row = await db.get(
        `SELECT MAX(s.ts_ms) AS hi FROM ts_sample s
          JOIN ts_series r ON r.id = s.series_id
         WHERE r.name LIKE ? ESCAPE '\\'`,
        like,
      );
      return row && row.hi != null ? Number(row.hi) : null;
    } catch {
      return null;
    }
  }

  /**
   * 删除没有任何采样点的序列。
   * 为什么需要：抓取目标删掉后，它的序列会一直留在 ts_series 里，
   * 让 `listMetricNames` 和标签值列表混进已消失的目标。
   */
  async function pruneOrphanSeries() {
    const db = getDb();
    if (!db) return { deleted: 0 };
    if (!(await ensureSchema())) return { deleted: 0 };
    try {
      const res = await db.run(
        'DELETE FROM ts_series WHERE id NOT IN (SELECT DISTINCT series_id FROM ts_sample)',
      );
      resetCache();
      return { deleted: Number(res?.changes) || 0 };
    } catch {
      return { deleted: 0 };
    }
  }

  /**
   * 采样表行数 —— **绝不在大表上跑 count(*)**。
   *
   * PG：读 `pg_class.reltuples`。它是上次 ANALYZE/VACUUM 采样出来的估算值，
   *     查询只读一行目录元数据，代价 O(1)（实测 <1ms，与表大小无关）。
   *     误差来源：统计之后新增的行不计入 —— 抓取是持续写入，实际行数通常
   *     比 reltuples 略多几个百分点，面板展示完全够用。
   *     `reltuples = -1` 表示这张表从未被 analyze 过（PG 14+ 对刚建的空表就是 -1），
   *     此时估算不可用；能出现这种状态只可能是表刚建好还没数据，退回精确
   *     count(*) 没有性能风险，但结果按「精确」上报（estimated: false）。
   * SQLite：`MAX(rowid)`。rowid 由 SQLite 自增维护，取最大值是 B-tree 最右叶子
   *     定位，O(log n)，不是计数扫描。误差来源：删除行后 rowid 不连续，
   *     `MAX(rowid) >= 真实行数`。保留期清理一直在删尾部之外的老点，所以误差会
   *     累积（可能偏大几百甚至几千行，相对 495 万行是 0.1% 量级），
   *     因此对外一律标 `estimated: true`，不冒充满行数。
   * MySQL：`information_schema.TABLES.TABLE_ROWS`，同样是估算（InnoDB 的统计采样）。
   *
   * @param {object} db 适配层
   * @param {string} t 归一化后的方言
   * @returns {Promise<{n:number, estimated:boolean}>}
   */
  async function estimateSampleCount(db, t) {
    if (t === 'postgres') {
      const row = await db.get("SELECT reltuples::bigint AS n FROM pg_class WHERE relname = 'ts_sample'");
      const est = Number(row?.n);
      if (Number.isFinite(est) && est >= 0) return { n: est, estimated: true };
      // reltuples = -1（从未 analyze）：此时表必然极小，精确 count 不构成慢查询
      const exact = await db.get('SELECT COUNT(*) AS n FROM ts_sample');
      return { n: Number(exact?.n) || 0, estimated: false };
    }

    if (t === 'mysql') {
      const row = await db.get(
        `SELECT TABLE_ROWS AS n FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ts_sample'`,
      );
      if (row && row.n != null) return { n: Number(row.n) || 0, estimated: true };
      // information_schema 还没刷新出这张表（刚建表）：精确 count 不会慢
      const exact = await db.get('SELECT COUNT(*) AS n FROM ts_sample');
      return { n: Number(exact?.n) || 0, estimated: false };
    }

    // SQLite（默认分支）
    try {
      const row = await db.get('SELECT MAX(rowid) AS n FROM ts_sample');
      return { n: Number(row?.n) || 0, estimated: true };
    } catch (err) {
      // 只有 WITHOUT ROWID 表没有 rowid 列（本项目 DDL 建的是普通表，属兜底路径）。
      // 其它错误（database is locked / 连接断）必须往上抛：拿 count(*) 兜底等于
      // 把刚拆掉的全表扫又请回来，还会把「查不到」伪装成「0 行」。
      if (!/rowid|no such column|unknown column|does not exist/i.test(String(err?.message || err))) {
        throw err;
      }
      const exact = await db.get('SELECT COUNT(*) AS n FROM ts_sample');
      return { n: Number(exact?.n) || 0, estimated: false };
    }
  }

  /**
   * 时间边界 —— 走索引正/反序取一条，而不是 `MIN()/MAX()` 聚合。
   *
   * 关键点：PG 其实对单独的 `MIN(ts_ms)`/`MAX(ts_ms)` 有索引捷径优化，
   * 但旧写法把 `COUNT(*)` 和它们写在**同一条 SELECT** 里 —— 一旦语句里有
   * 需要遍历全表的聚合，优化器就无法用索引捷径回答 min/max，整条语句退化成
   * 一次完整的 495 万行扫描。拆成独立语句才是这一步真正生效的原因。
   *
   * 依赖 `ts_sample(ts_ms)` 索引（tsdbDdl 里的 idx_ts_sample_ts）：
   *   ORDER BY ts_ms ASC  LIMIT 1 → 索引正序取第一条
   *   ORDER BY ts_ms DESC LIMIT 1 → 索引反向取第一条
   * 两者都是 O(log n) 的索引定位。**若该索引缺失**，两条查询会退化成
   * 全表扫 + 排序（O(n log n)，PG 上还要落盘 sort），那就比原来的聚合更糟 ——
   * 所以这个优化和数据访问路径强绑定，索引必须在（见交付报告里的 DDL 建议）。
   *
   * @returns {Promise<{oldestMs:number|null, newestMs:number|null}>}
   */
  async function sampleTimeBounds(db) {
    const lo = await db.get('SELECT ts_ms FROM ts_sample ORDER BY ts_ms ASC LIMIT 1');
    const hi = await db.get('SELECT ts_ms FROM ts_sample ORDER BY ts_ms DESC LIMIT 1');
    return {
      oldestMs: lo && lo.ts_ms != null ? Number(lo.ts_ms) : null,
      newestMs: hi && hi.ts_ms != null ? Number(hi.ts_ms) : null,
    };
  }

  /**
   * 真正查库的部分 —— 只有缓存未命中且没有 in-flight 请求时才会走到。
   *
   * 预期耗时：4 条 O(1)/O(log n) 查询，合计亚毫秒到几毫秒，
   * 与表大小基本无关，远低于 200ms 慢查询阈值。
   * 分三段 try：某一段失败不该把另外两段的真实结果一起吞成 null。
   */
  async function computeStats(db) {
    const t = dbType();
    const value = {
      seriesCount: null,
      sampleCount: null,
      oldestMs: null,
      newestMs: null,
      estimated: false,
      error: null,
    };
    const fail = (err) => {
      if (!value.error) value.error = String(err?.message || err);
    };

    // ts_series 是几千行的字典表，与采样表不是一个量级，精确 count 仍是毫秒级；
    // 而「序列数」是容量判断的依据，必须准。
    try {
      const s = await db.get('SELECT COUNT(*) AS n FROM ts_series');
      value.seriesCount = Number(s?.n) || 0;
    } catch (err) { fail(err); }

    try {
      const est = await estimateSampleCount(db, t);
      value.sampleCount = est.n;
      value.estimated = est.estimated;
    } catch (err) { fail(err); }

    try {
      const b = await sampleTimeBounds(db);
      value.oldestMs = b.oldestMs;
      value.newestMs = b.newestMs;
    } catch (err) { fail(err); }

    return value;
  }

  /**
   * 存储概况（`/api/tsdb/status` 的 `storage` 段）。
   *
   * ## 对外契约（字段名不变，`estimated` 为 P2-7 新增）
   *
   * | 字段 | 含义 |
   * |---|---|
   * | `seriesCount` | 精确序列数 |
   * | `sampleCount` | 采样行数，**可能是估算值**，看 `estimated` |
   * | `oldestMs` / `newestMs` | 精确（索引定位到的真实首/末点） |
   * | `estimated` | `true` = sampleCount 是估算值 |
   *
   * 前端可以照旧用 `sampleCount`，被 `estimated: true` 时改成「约 N 行」
   * （例如 `${estimated ? '约 ' : ''}${sampleCount.toLocaleString()} 行`），
   * 免得运维拿估算值和 Grafana 的精确值对不上时以为丢了数据。
   *
   * ## 性能契约
   *
   * - 缓存命中（TTL 内）：**0 条 SQL**；
   * - 未命中：4 条 O(1)/O(log n) 查询（见 estimateSampleCount / sampleTimeBounds）；
   * - TTL 到期瞬间的并发：单飞，只放一个请求进库，其余等同一个 Promise。
   *
   * @returns {Promise<object>}
   */
  async function stats() {
    const db = getDb();
    /**
     * 内存字段现算（每次都重新取）：本来就 O(1)，缓存它们只会让面板显示过期的
     * 缓存大小。注意必须在 `await ensureSchema()` **之后**取 —— 之前取会拿到
     * 首轮的 ready:false。
     */
    const snapshot = (extra) => ({
      ready: schemaReady,
      error: schemaError,
      dbType: dbType(),
      cachedSeries: idCache.size,
      ...extra,
    });
    const empty = {
      seriesCount: null,
      sampleCount: null,
      oldestMs: null,
      newestMs: null,
      estimated: false,
    };
    if (!db) return snapshot(empty);
    if (!(await ensureSchema())) return snapshot(empty);

    const at = now();
    if (statsCache && at - statsCache.at < STATS_CACHE_TTL_MS) {
      return snapshot(statsCache.value);
    }

    // 单飞：TTL 刚过期时并发 N 个请求（面板 + 自采集 + /api/v1/alert_groups
    // 都可能同时问）只让第一个真正查库，其余 await 同一个 Promise。
    if (!statsInFlight) statsInFlight = computeStats(db);
    const inflight = statsInFlight;
    let value;
    try {
      value = await inflight;
    } catch (err) {
      value = { ...empty, error: String(err?.message || err) };
    } finally {
      if (statsInFlight === inflight) statsInFlight = null;
    }

    // 失败不缓存：一次抖动不该让面板在 45s 里反复报同一个错
    if (!value.error) statsCache = { at, value };
    return snapshot(value);
  }

  /** 手动作废统计缓存（清理/迁移后想让面板立刻刷新时用） */
  function invalidateStatsCache() {
    statsCache = null;
  }

  return {
    ensureSchema,
    resetCache,
    writeSamples,
    queryRange,
    listSeries,
    listMetricNames,
    labelValues,
    pruneSamples,
    oldestRawTimestamp,
    downsampledWatermark,
    pruneSamplesBefore,
    pruneDownsampledBefore,
    pruneOrphanSeries,
    stats,
    invalidateStatsCache,
  };
}

export { normalizeLabels };