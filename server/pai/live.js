/**
 * 实时采集层：把云监控拿到的数据整理成页面要的形状。
 *
 * 与 `state`（粘贴导入）的区别：
 *   · state  → 刷新的那一刻人类看到的那一屏，字段是控制台表格的投影
 *   · live   → 云监控的时序数据，能算出「这一小时有多少张卡一次都没算」
 *
 * 为什么带缓存：云监控最细粒度是 60 秒，而我们一屏要发 8 次请求
 * （配额 ×2 + 节点 ×1 + 逐节点单卡 ×6）。不加缓存的话，页面每刷新一次就打 8 个请求，
 * 很容易撞上「一个账号 50 次/秒」的限流。缓存 60 秒与数据粒度对齐。
 *
 * 凭证来源优先级：
 *   1. 显式传入（设置页里配的云账号）
 *   2. 环境变量 ALIBABA_CLOUD_ACCESS_KEY_ID / _SECRET（适合试跑/容器注入）
 * 两者都没有时直接抛错，让上层给出「未配置凭证」而不是空数据。
 */

import { collectQuotaSnapshot } from './cms.js';

const CACHE_TTL_MS = 60_000;

/** 进程内缓存：key = quotaId|regionId */
const cache = new Map();

/** 从环境变量读凭证；没配返回 null */
export function credentialsFromEnv() {
  const accessKeyId = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID || '';
  const accessKeySecret = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET || '';
  const securityToken = process.env.ALIBABA_CLOUD_SECURITY_TOKEN || undefined;
  if (!accessKeyId || !accessKeySecret) return null;
  return { accessKeyId, accessKeySecret, securityToken };
}

/** 打码显示凭证来源，便于页面上核对「用的是哪把 Key」 */
export function describeCredentials(cred) {
  if (!cred) return null;
  return {
    accessKeyIdMasked: `${String(cred.accessKeyId).slice(0, 8)}***`,
    isSts: Boolean(cred.securityToken),
  };
}

/**
 * 取一次快照（带缓存）。
 *
 * @param {object} opts
 * @param {string} opts.quotaId
 * @param {string} opts.regionId
 * @param {object} [opts.credentials] 不给则用环境变量
 * @param {number} [opts.windowMinutes] 回看窗口，默认 60
 * @param {number} [opts.period] 粒度秒数，默认 300（云监控最细 60）
 * @param {boolean} [opts.force] 跳过缓存
 */
export async function getLiveSnapshot({
  quotaId, regionId, credentials, windowMinutes = 60, period = 300, force = false,
}) {
  const cred = credentials || credentialsFromEnv();
  if (!cred) {
    return { ok: false, code: 'NO_CREDENTIALS', error: '没有可用的云凭证（设置页未配置，环境变量也没有）' };
  }
  if (!quotaId) return { ok: false, code: 'NO_QUOTA_ID', error: '缺少 quotaId' };
  if (!regionId) return { ok: false, code: 'NO_REGION', error: '缺少 regionId' };

  const key = `${quotaId}|${regionId}|${period}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (!force && hit && now - hit.at < CACHE_TTL_MS) {
    return { ...hit.value, cached: true, cachedAgeMs: now - hit.at };
  }

  const endTime = new Date(now);
  const startTime = new Date(now - windowMinutes * 60_000);

  const snap = await collectQuotaSnapshot({
    quotaId, regionId, credentials: cred, startTime, endTime, period,
  });

  // 采集失败时不要把「空数据」写进缓存 —— 否则接下来一分钟都返回同一个失败
  if (snap.errors?.length && snap.summary?.sampledCards === 0) {
    return {
      ok: false,
      code: 'COLLECT_FAILED',
      error: snap.errors.join('；'),
      quotaId, regionId, window: snap.window, errors: snap.errors,
    };
  }

  const value = {
    ok: true,
    source: 'cms',
    credential: describeCredentials(cred),
    quotaId, regionId,
    window: snap.window,
    allocatedCards: snap.allocatedCards,
    totalCards: snap.totalCards,
    utilizationPercent: snap.utilizationPercent,
    summary: snap.summary,
    nodes: snap.nodes.map((n) => {
      const cards = snap.cards.filter((c) => c.nodeId === n.nodeId);
      const zero = cards.filter((c) => c.utilization <= 0).length;
      return {
        ...n,
        sampledCards: cards.length,
        zeroUtilCards: zero,
        // 节点内利用率均值：只看有采样的卡，避免「无数据」被当 0
        avgUtilization: cards.length
          ? Math.round((cards.reduce((s, c) => s + c.utilization, 0) / cards.length) * 10) / 10
          : null,
      };
    }),
    cards: snap.cards,
    waste: {
      // 「分配了但一次都没算」的卡数，这是最硬的一个浪费指标
      zeroUtilCards: snap.summary?.zeroUtilCards ?? 0,
      // 按利用率线性折算的「等效空转卡数」：91 张卡跑在 55% → 约 40 张等效闲置
      effectiveIdleCards: snap.allocatedCards != null && snap.utilizationPercent != null
        ? Math.round(snap.allocatedCards * (1 - snap.utilizationPercent / 100) * 10) / 10
        : null,
    },
    errors: snap.errors,
  };

  cache.set(key, { at: now, value });
  return { ...value, cached: false };
}

/** 清缓存（测试与手动刷新用） */
export function clearLiveCache() { cache.clear(); }
