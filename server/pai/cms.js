/**
 * 云监控采集器（namespace `acs_pai_quota`）。
 *
 * 这是 PAI 算力观测的**唯一官方数据源**：配额/节点/实例的「分配量」可以从
 * PAI OpenAPI 拿，但「实际在不在算」只有云监控有。
 *
 * 与 PAI OpenAPI 的关键差异（实测确认，踩过才知道）：
 *   · pai-dsw   → V3 签名（ACS3-HMAC-SHA256）+ ROA 风格（/api/v2/instances）
 *   · cms       → 老 RPC 签名（query 带 Signature）+ RPC 风格（?Action=DescribeMetricList）
 * 同一个账号下两种产品用两种协议，签名实现不能混用。
 *
 * 三个核心指标（dimensions 见下）：
 *   QUOTA_GPU_ACCELERATOR_REQUEST      配额已分配卡数     {quotaId}
 *   QUOTA_GPU_ACCELERATOR_DUTTY_UTIL   配额 GPU 利用率%   {quotaId}
 *   NODE_GPU_ACCELERATOR_REQUEST       节点已分配卡数     {quotaId} 返回所有节点
 *   CARD_GPU_DUTY_CYCLE                单卡利用率%        {quotaId,nodeId} 返回该节点所有卡
 */
import { signRpcRequest, commonParams } from './sign.js';

const CMS_HOST = (regionId) => `metrics.${regionId}.aliyuncs.com`;
const CMS_VERSION = '2019-01-01';

/** 阿里云返回的时间戳是毫秒，转成 ISO 便于阅读 */
const toIso = (ms) => new Date(Number(ms)).toISOString();

/**
 * 调一个云监控接口（RPC 风格）。
 *
 * @param {object} opts
 * @param {string} opts.action
 * @param {Record<string, any>} opts.params
 * @param {{accessKeyId:string, accessKeySecret:string, securityToken?:string}} opts.credentials
 * @param {string} opts.regionId
 * @param {number} [opts.timeoutMs]
 */
export async function callCms({ action, params = {}, credentials, regionId, timeoutMs = 10000 }) {
  if (!credentials?.accessKeyId || !credentials?.accessKeySecret) {
    throw new Error('缺少 AccessKeyId / AccessKeySecret');
  }
  const all = commonParams({
    action, version: CMS_VERSION,
    accessKeyId: credentials.accessKeyId,
    regionId,
    securityToken: credentials.securityToken,
    extra: params,
  });
  for (const k of Object.keys(all)) {
    if (all[k] === undefined || all[k] === null || all[k] === '') delete all[k];
  }
  const qs = signRpcRequest(all, { method: 'GET', accessKeySecret: credentials.accessKeySecret });

  let res;
  try {
    res = await fetch(`https://${CMS_HOST(regionId)}/?${qs}`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json' },
    });
  } catch (err) {
    const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return { ok: false, error: timeout ? `请求超时（${timeoutMs}ms）` : `网络错误：${err?.message || err}` };
  }

  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      code: body?.Code,
      error: body?.Message || `HTTP ${res.status}`,
      requestId: body?.RequestId,
    };
  }
  return { ok: true, status: res.status, body };
}

/**
 * 拉一段时间内的指标点。
 *
 * @returns {{ok: boolean, points: Array<{ts:number, iso:string, value:number, dims:object}>, error?: string}}
 */
export async function queryMetric({ credentials, regionId, metricName, dimensions, startTime, endTime, period = 300 }) {
  const r = await callCms({
    action: 'DescribeMetricList',
    params: {
      Namespace: 'acs_pai_quota',
      MetricName: metricName,
      Dimensions: JSON.stringify(dimensions || {}),
      StartTime: startTime,
      EndTime: endTime,
      Period: period,
    },
    credentials, regionId,
  });
  if (!r.ok) return { ok: false, points: [], error: r.error, code: r.code };

  const raw = r.body?.Datapoints;
  let arr = [];
  if (typeof raw === 'string') { try { arr = JSON.parse(raw); } catch { arr = []; } }
  else if (Array.isArray(raw)) arr = raw;

  const points = arr.map((p) => ({
    ts: Number(p.timestamp) || 0,
    iso: toIso(p.timestamp),
    value: Number(p.Value ?? p.value ?? 0),
    dims: {
      quotaId: p.quotaId, nodeId: p.nodeId, gpu: p.gpu, userId: p.userId,
    },
  })).filter((p) => p.ts > 0).sort((a, b) => a.ts - b.ts);

  return { ok: true, points };
}

/** 把点序列按维度聚成「最新值」表 */
export function latestByDim(points, key) {
  const out = new Map();
  for (const p of points) {
    const k = String(p.dims?.[key] ?? '');
    if (!k) continue;
    const prev = out.get(k);
    if (!prev || p.ts >= prev.ts) out.set(k, p);
  }
  return out;
}

/**
 * 一次采集：配额水位 + 利用率 + 每节点分配 + 每卡利用率。
 *
 * @param {object} opts
 * @param {string} opts.quotaId
 * @param {string} opts.regionId
 * @param {object} opts.credentials
 * @param {Date|string} opts.startTime
 * @param {Date|string} opts.endTime
 * @param {number} [opts.period]
 * @param {number} [opts.concurrency] 单卡查询按节点并发
 */
export async function collectQuotaSnapshot({
  quotaId, regionId, credentials, startTime, endTime, period = 300, concurrency = 4,
}) {
  const fmt = (v) => (v instanceof Date
    ? v.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '')
    : String(v));
  const st = fmt(startTime);
  const en = fmt(endTime);
  const dims = { quotaId };

  const [req, total, util, nodeReq] = await Promise.all([
    queryMetric({ credentials, regionId, metricName: 'QUOTA_GPU_ACCELERATOR_REQUEST', dimensions: dims, startTime: st, endTime: en, period }),
    queryMetric({ credentials, regionId, metricName: 'QUOTA_GPU_ACCELERATOR_TOTAL', dimensions: dims, startTime: st, endTime: en, period }),
    queryMetric({ credentials, regionId, metricName: 'QUOTA_GPU_ACCELERATOR_DUTTY_UTIL', dimensions: dims, startTime: st, endTime: en, period }),
    queryMetric({ credentials, regionId, metricName: 'NODE_GPU_ACCELERATOR_REQUEST', dimensions: dims, startTime: st, endTime: en, period }),
  ]);

  const errors = [];
  for (const [name, r] of [['配额调度量', req], ['配额总量', total], ['配额利用率', util], ['节点调度量', nodeReq]]) {
    if (!r.ok) errors.push(`${name}: ${r.error}${r.code ? ` (${r.code})` : ''}`);
  }

  const allocLatest = latestByDim(req.points, 'quotaId');
  const totalLatest = latestByDim(total.points, 'quotaId');
  const utilLatest = latestByDim(util.points, 'quotaId');
  const nodes = [...latestByDim(nodeReq.points, 'nodeId').entries()]
    .map(([nodeId, p]) => ({ nodeId, allocatedCards: p.value, at: p.iso }))
    .sort((a, b) => a.nodeId.localeCompare(b.nodeId));

  // 逐节点拉单卡利用率（并发受限，避免触发 50 次/秒限流）
  const cardResults = [];
  for (let i = 0; i < nodes.length; i += concurrency) {
    const batch = nodes.slice(i, i + concurrency);
    const rs = await Promise.all(batch.map(async (n) => {
      const r = await queryMetric({
        credentials, regionId, metricName: 'CARD_GPU_DUTY_CYCLE',
        dimensions: { quotaId, nodeId: n.nodeId },
        startTime: st, endTime: en, period,
      });
      if (!r.ok) {
        errors.push(`单卡利用率 ${n.nodeId}: ${r.error}${r.code ? ` (${r.code})` : ''}`);
        return [];
      }
      return [...latestByDim(r.points, 'gpu').entries()].map(([gpu, p]) => ({
        nodeId: n.nodeId, gpu, utilization: p.value, at: p.iso,
      }));
    }));
    cardResults.push(...rs.flat());
  }

  const cards = cardResults.sort((a, b) => (a.nodeId + a.gpu).localeCompare(b.nodeId + b.gpu));
  const idleCards = cards.filter((c) => c.utilization <= 0);
  const allocated = allocLatest.size ? [...allocLatest.values()][0].value : null;
  const totalCards = totalLatest.size ? [...totalLatest.values()][0].value : null;
  const utilization = utilLatest.size ? [...utilLatest.values()][0].value : null;

  return {
    quotaId,
    regionId,
    window: { startTime: st, endTime: en, period },
    allocatedCards: allocated,
    totalCards,
    utilizationPercent: utilization,
    nodes,
    cards,
    summary: {
      nodeCount: nodes.length,
      allocatedCardsSum: nodes.reduce((s, n) => s + n.allocatedCards, 0),
      sampledCards: cards.length,
      zeroUtilCards: idleCards.length,
      zeroUtilRatio: cards.length > 0 ? Math.round((idleCards.length / cards.length) * 1000) / 10 : null,
    },
    errors,
  };
}
