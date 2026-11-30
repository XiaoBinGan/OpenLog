/**
 * capacity-alerts.js —— 容量告警判定（内存 / 磁盘）。
 *
 * 需求：内存使用率 > 90%，或任意一块磁盘 > 80%，就要报警。
 *
 * 阈值可以是全局的（`capacityAlertMemoryPercent` / `capacityAlertDiskPercent`），
 * 也可以按设备覆盖（`capacityAlertOverrides[deviceKey]`）。**判定本身仍然是服务端的事**：
 * 设备标识由采样方传入，覆盖表来自 settings，客户端拿到的始终是"已判定好的告警"。
 *
 * 这里只做**判定**，不做"提醒过没有"的记忆 —— 那是客户端的事。
 * 为什么拆开：告警是否该弹，取决于「当前是否超标」×「用户多久前手动关过」，
 * 后者是浏览器本地状态（localStorage），服务端不持有。
 * 服务端无条件如实报告，客户端负责抑制重复打扰，这样刷新页面、换标签页
 * 都不会出现「关过了又弹」或者「明明超标却不弹」。
 */

/** 默认阈值：内存 90%、磁盘 80% */
export const DEFAULT_CAPACITY_THRESHOLDS = Object.freeze({
  memoryPercent: 90,
  diskPercent: 80,
});

/* ══════════════════════════════════════════════════════════════
 * 按设备覆盖阈值（capacityAlertOverrides）
 * ══════════════════════════════════════════════════════════════
 * 为什么要有这一层：全局两个数（90 / 80）对不同机器不可能同时合适。
 * 一台跑满缓存的 125G 物理机（新口径下 available 还剩 ~36G 时约 71%），用 90
 * 可能永远看不到告警；一台 24G 开发机 90% 才是真的危险（随时 OOM），用 90 又太晚。
 * 所以策略要能按设备分别调。
 *
 * 键的口径必须与前端 `client/src/utils/monitorSnapshot.ts` 的
 * `monitorDeviceKey()` 一致：本机是 `'local'`，远程是 `'remote:<serverId>'`。
 * 两边各写一套拼法，迟早会出现「设置里存了 remote:abc，采样时查的是 abc」这种
 * 静默不生效。
 */

/** 本机设备标识（与前端 monitorDeviceKey(false, ...) 同值） */
export const LOCAL_DEVICE_KEY = 'local';

/** 覆盖值里允许出现的字段：缺省即「用全局值」 */
export const CAPACITY_OVERRIDE_FIELDS = Object.freeze(['memoryPercent', 'diskPercent']);

/** 设备标识归一化：空白 / 非字符串一律视为本机 */
export function normalizeDeviceKey(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return s === '' ? LOCAL_DEVICE_KEY : s;
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * 归一化 `capacityAlertOverrides`。
 *
 * 写侧（routes/settings.js）已经逐字段校验过；这里再清洗一遍是**读侧兜底**：
 * 存量库里可能已经有脏值（手改 settings.json、旧版本写入），而一个 NaN 阈值
 * 会让告警永远不弹 —— 那比多弹一次危险得多。所以脏字段直接丢掉（= 回落全局），
 * 并拒绝把 `__proto__` 之类的键当作设备标识。
 */
export function normalizeOverrides(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  for (const key of Object.keys(raw)) {
    if (!key) continue;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const row = raw[key];
    if (!isPlainObject(row)) continue;
    const entry = {};
    for (const field of CAPACITY_OVERRIDE_FIELDS) {
      if (!Object.hasOwn(row, field) || row[field] === undefined || row[field] === null) continue;
      const n = Number(row[field]);
      // 1–100 之外的值没有语义（0 = 永远告警，>100 = 永不告警），按未配置处理
      if (!Number.isFinite(n) || n < 1 || n > 100) continue;
      entry[field] = n;
    }
    if (Object.keys(entry).length > 0) out[key] = entry;
  }
  return out;
}

/**
 * 解析「某台设备本次采样该用哪套阈值」。
 *
 * 优先级：设备 override 的该字段 → 全局该字段 → 代码默认值（90 / 80）。
 * 逐字段回落而不是整体回落：给某台机器只放宽内存时，磁盘仍然按全局值判，
 * 「覆盖了内存」不该顺带把磁盘也变成"用默认"。
 *
 * @param {object} [globalThresholds] 全局阈值（可以是设置形状的两个数字）
 * @param {object} [overrides] `capacityAlertOverrides`
 * @param {string} [deviceKey] 设备标识（'local' / 'remote:<id>'）
 * @returns {{deviceKey: string, memoryPercent: number, diskPercent: number,
 *   source: {memory: 'device'|'global', disk: 'device'|'global'}}}
 */
export function resolveThresholdsForDevice(globalThresholds, overrides, deviceKey = LOCAL_DEVICE_KEY) {
  const global = normalizeThresholds(globalThresholds);
  const key = normalizeDeviceKey(deviceKey);
  const own = normalizeOverrides(overrides)[key] || {};
  const memoryPercent = own.memoryPercent !== undefined ? own.memoryPercent : global.memoryPercent;
  const diskPercent = own.diskPercent !== undefined ? own.diskPercent : global.diskPercent;
  return {
    deviceKey: key,
    memoryPercent,
    diskPercent,
    // 来源按字段记：前端弹窗要显示「内存 95%（本机覆盖）」，这条信息不能靠猜
    source: {
      memory: own.memoryPercent !== undefined ? 'device' : 'global',
      disk: own.diskPercent !== undefined ? 'device' : 'global',
    },
  };
}

/**
 * 从 settings 形状（`capacityAlertMemoryPercent` / `capacityAlertDiskPercent`）
 * 解析某设备的生效阈值。给 index.js 的接线用。
 */
export function resolveCapacityThresholds(settings, deviceKey = LOCAL_DEVICE_KEY) {
  const src = isPlainObject(settings) ? settings : {};
  return resolveThresholdsForDevice(
    {
      memoryPercent: src.capacityAlertMemoryPercent,
      diskPercent: src.capacityAlertDiskPercent,
    },
    src.capacityAlertOverrides,
    deviceKey,
  );
}

/**
 * 把「本机」的覆盖值折进 settings 的两个全局阈值字段。
 *
 * 用途只有一个：`routes/monitor.js#collectSystemStats` 读的是
 * `settings.capacityAlertMemoryPercent / DiskPercent` 两个**扁平**字段。
 * index.js 在把 settings 交给监控子系统之前先过这一层，本机覆盖就已经生效，
 * 不必改 monitor.js（那是别的改动面）。原始 settings 不受影响 ——
 * 设置页读到的仍然是「全局值 + 覆盖表」，两者语义不能混。
 */
export function capacitySettingsForDevice(settings, deviceKey = LOCAL_DEVICE_KEY) {
  const src = isPlainObject(settings) ? settings : {};
  const resolved = resolveCapacityThresholds(src, deviceKey);
  return {
    ...src,
    capacityAlertMemoryPercent: resolved.memoryPercent,
    capacityAlertDiskPercent: resolved.diskPercent,
  };
}

/**
 * 给 `collectSystemStats()` 的产物补上「生效阈值 + 来源」。
 *
 * 为什么在 index.js 这层补而不是在 monitor.js 里：monitor.js 只拿到两个数字，
 * 不知道这次采样是哪台设备；设备标识是 index.js 才知道的事实。补在采样结果上，
 * 弹窗就能显示「内存 95%（本机覆盖）」而不是只能说「阈值 95%」。
 *
 * 无告警时原样返回（形状不变，也就没有多出的字段）。
 *
 * @param {object} stats collectSystemStats 的返回
 * @param {object} settings 原始 settings（含 capacityAlertOverrides）
 * @param {string} [deviceKey]
 */
export function withDeviceCapacityThresholds(stats, settings, deviceKey = LOCAL_DEVICE_KEY) {
  if (!isPlainObject(stats)) return stats;
  const alerts = Array.isArray(stats.capacityAlerts) ? stats.capacityAlerts : null;
  if (!alerts || alerts.length === 0) return stats;
  const resolved = resolveCapacityThresholds(settings, deviceKey);
  return {
    ...stats,
    capacityAlerts: alerts.map((a) => {
      if (!isPlainObject(a)) return a;
      return {
        ...a,
        // 实际生效的两个阈值都给出来：前端按 kind 取用，也便于排障时一眼看出另一项是多少
        memoryThreshold: resolved.memoryPercent,
        diskThreshold: resolved.diskPercent,
        thresholdSource: a.kind === 'memory' ? resolved.source.memory : resolved.source.disk,
        deviceKey: resolved.deviceKey,
      };
    }),
  };
}

const clampPercent = (v, fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(100, n);
};

/**
 * 归一化阈值。用户可在设置里改；这里保证脏值（0 / 负数 / NaN / >100）
 * 不会变成"永不报警"或"永远报警"。
 */
export function normalizeThresholds(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    memoryPercent: clampPercent(src.memoryPercent, DEFAULT_CAPACITY_THRESHOLDS.memoryPercent),
    diskPercent: clampPercent(src.diskPercent, DEFAULT_CAPACITY_THRESHOLDS.diskPercent),
  };
}

/**
 * 告警条目的稳定标识。
 *
 * 必须是「同类告警不同实例才不同」：
 *   memory      —— 内存只有一条
 *   disk:/data  —— 每块盘一条（关掉 /data 的提示不该顺带压住 / 的提示）
 * 客户端拿这个 key 记"1 小时内已关闭"。
 */
export function alertKey(kind, name) {
  return kind === 'memory' ? 'memory' : `disk:${String(name || '')}`;
}

/**
 * 判定容量告警。
 *
 * 阈值来源：本次采样的**设备**覆盖优先，缺字段回落全局（见 resolveThresholdsForDevice）。
 * 设备标识既可以从 options 传，也可以挂在 input 上 —— 两种写法都支持，
 * 因为调用方有的拿得到 options，有的只有一个 input 字面量。
 *
 * @param {object} input
 * @param {number} input.memoryPercent 内存使用率（0-100），口径必须是
 *   `(total - available) / total`（可用内存口径，宿主视角；由
 *   `routes/monitor.js#memorySnapshot` 计算，`available` 不可用时回退
 *   `(total - free) / total`）。不要传 systeminformation 的 `used / total` ——
 *   那是 `(total - free) / total`，会把可回收的 page cache 算成已用。
 * @param {Array<{name?: string, usePercent?: number, used?: number, total?: number}>} input.disks
 * @param {string} [input.deviceKey] 本次采样的设备标识
 * @param {object} [input.overrides] capacityAlertOverrides
 * @param {object} [thresholds] 全局阈值
 * @param {{deviceKey?: string, overrides?: object}} [options] 设备标识 / 覆盖表
 * @returns {Array<{key: string, kind: 'memory'|'disk'|'pool', name: string, percent: number,
 *   threshold: number, level: 'critical'|'warning', title: string, detail: string,
 *   memoryThreshold: number, diskThreshold: number,
 *   thresholdSource: 'device'|'global', deviceKey: string}>}
 */
export function evaluateCapacityAlerts(input, thresholds, options = {}) {
  const deviceKey = options?.deviceKey ?? input?.deviceKey;
  const overrides = options?.overrides ?? input?.overrides;
  const resolved = resolveThresholdsForDevice(thresholds, overrides, deviceKey);
  const t = {
    memoryPercent: resolved.memoryPercent,
    diskPercent: resolved.diskPercent,
    // 连接池排队比例阈值（%）：默认 20%。没有按设备覆盖 —— 池是进程级的，
    // 和设备无关，覆盖它只会让语义混乱。
    poolWaitPercent: Number.isFinite(Number(thresholds?.poolWaitPercent))
      ? Number(thresholds.poolWaitPercent)
      : 20,
  };
  const common = {
    memoryThreshold: resolved.memoryPercent,
    diskThreshold: resolved.diskPercent,
    deviceKey: resolved.deviceKey,
  };
  const out = [];

  const memPct = Number(input?.memoryPercent);
  if (Number.isFinite(memPct) && memPct > t.memoryPercent) {
    out.push({
      key: alertKey('memory'),
      kind: 'memory',
      name: '内存',
      percent: round1(memPct),
      threshold: t.memoryPercent,
      ...common,
      thresholdSource: resolved.source.memory,
      // 超过 95% 视为严重：这时已经接近 OOM，语气要更重
      level: memPct >= 95 ? 'critical' : 'warning',
      title: '内存使用率过高',
      detail: `当前 ${round1(memPct)}%，已超过阈值 ${t.memoryPercent}%`,
    });
  }

  const diskList = Array.isArray(input?.disks) ? input.disks : [];
  for (let i = 0; i < diskList.length; i += 1) {
    const d = diskList[i];
    if (!d) continue;
    const pct = Number(d.usePercent);
    if (!Number.isFinite(pct) || pct <= t.diskPercent) continue;
    const rawName = String(d.name ?? '').trim();
    const name = rawName || '未知磁盘';
    out.push({
      // 没设备名的盘用下标兜底：两块无名盘不能共用一个 key，
      // 否则关掉其中一条会把另一条的提醒一起压住（而且刷新后下标也可能变，
      // 但无名盘本来就取不到稳定标识，宁可多弹一次）
      key: alertKey('disk', rawName || `#${i}`),
      kind: 'disk',
      name,
      percent: round1(pct),
      threshold: t.diskPercent,
      ...common,
      thresholdSource: resolved.source.disk,
      // 磁盘 >90% 时写入随时可能失败，标 critical
      level: pct >= 90 ? 'critical' : 'warning',
      title: `磁盘 ${name} 空间不足`,
      detail: `当前 ${round1(pct)}%，已超过阈值 ${t.diskPercent}%`,
    });
  }

  // 连接池水位（#1）：只有池型数据库（PG / MySQL）会传 dbPool，SQLite 传 null 直接跳过。
  // 为什么值得单列一条：池打满时接口全部卡在「等连接」上，但 CPU/内存/磁盘都正常 ——
  // 没有这条告警，运维只会看到「服务没挂但不响应」，排查会从错误的方向开始。
  const pool = input?.dbPool;
  if (pool && Number.isFinite(Number(pool.max)) && Number(pool.max) > 0) {
    const max = Number(pool.max);
    const total = Number.isFinite(Number(pool.total)) ? Number(pool.total) : null;
    const waiting = Number.isFinite(Number(pool.waiting)) ? Number(pool.waiting) : 0;
    const waitPercent = (waiting / max) * 100;
    const waitThreshold = t.poolWaitPercent;
    // 判定：排队比例到阈值 → 告警；池真的满了且有人在等 → critical（新请求一律超时）
    const poolFull = total !== null && total >= max;
    if (waiting > 0 && waitPercent >= waitThreshold) {
      const critical = poolFull || waitPercent >= 50;
      out.push({
        key: alertKey('pool'),
        kind: 'pool',
        name: '数据库连接池',
        percent: round1(waitPercent),
        threshold: waitThreshold,
        ...common,
        thresholdSource: resolved.source.memory, // 池阈值暂无按设备覆盖，跟随全局来源
        level: critical ? 'critical' : 'warning',
        title: poolFull ? '数据库连接池已满' : '数据库连接池排队',
        detail: poolFull
          ? `连接池 ${total}/${max} 已满，${waiting} 个请求在排队 —— 调大 OPENLOG_PG_POOL_MAX 或排查慢查询`
          : `${waiting}/${max} 个请求在排队（${round1(waitPercent)}%），超过阈值 ${waitThreshold}%`,
      });
    }
  }

  // 严重的排前面：一次弹出多条时，用户先看到最要紧的
  return out.sort((a, b) => (b.percent - b.threshold) - (a.percent - a.threshold));
}

function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}
