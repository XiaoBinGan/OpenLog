/**
 * 归因的实时采集层：把 cms + quota 三个数据源拉下来，交给纯函数做拼接。
 *
 * 为什么单独一个文件：`attribution.js` 是纯函数（可测、可用真实快照回归），
 * 而这里负责 IO 与缓存。混在一起会让纯函数再也不能脱离网络测试。
 *
 * 采集成本（一次归因）：
 *   1 次 ListNodes  +  N 次 ListNodePods（每节点一次）  +  N 次 CARD_GPU_DUTY_CYCLE
 *   + 1 次 ListQuotaWorkloads
 * 6 节点时约 14 次调用。按阿里云 50 QPS/账号的上限，串行执行约 3~5 秒。
 * 所以必须缓存，且与 live 一样取 60 秒（云监控最细粒度就是 60 秒）。
 */

import { queryMetric, latestByDim } from './cms.js';
import { listNodes, listNodePods, listQuotaWorkloads, getQuota } from './quota.js';
import { attributeCards } from './attribution.js';
import { credentialsFromEnv, describeCredentials } from './live.js';

const CACHE_TTL_MS = 60_000;
const cache = new Map();

/** 云监控要求的时间格式：`YYYY-MM-DD HH:mm:ss`（UTC） */
const fmtTime = (d) => d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');

/**
 * 跑一次完整归因。
 *
 * @param {object} opts
 * @param {string} opts.quotaId
 * @param {string} opts.regionId
 * @param {object} [opts.credentials] 不给则用环境变量
 * @param {string} [opts.resourceGroupId] 默认从 ListNodes 的 ResourceGroupIds 推断
 * @param {number} [opts.windowMinutes] 默认 60
 * @param {boolean} [opts.force] 跳过缓存
 */
export async function getAttribution({
  quotaId, regionId, credentials, resourceGroupId, windowMinutes = 60, force = false,
}) {
  const cred = credentials || credentialsFromEnv();
  if (!cred) {
    return { ok: false, code: 'NO_CREDENTIALS', error: '没有可用的云凭证' };
  }
  if (!quotaId || !regionId) {
    return { ok: false, code: 'INVALID_REQUEST', error: '缺少 quotaId 或 regionId' };
  }

  const key = `${quotaId}|${regionId}|${windowMinutes}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (!force && hit && now - hit.at < CACHE_TTL_MS) {
    return { ...hit.value, cached: true, cachedAgeMs: now - hit.at };
  }

  const errors = [];

  // ── ① 节点清单 ──
  const nodesRes = await listNodes({ credentials: cred, regionId, quotaId });
  if (!nodesRes.ok) {
    return {
      ok: false, code: nodesRes.code || 'LIST_NODES_FAILED',
      error: `节点清单读取失败：${nodesRes.error}`, detail: nodesRes.requestId,
    };
  }
  const rawNodes = nodesRes.body?.Nodes || [];
  const nodes = rawNodes
    .map((n) => n.NodeName || n.NodeId || n.Name || '')
    .filter(Boolean);

  // ListNodePods 必须带 ResourceGroupId。取值的三个来源按可靠性排序：
  //   ① 调用方显式传入
  //   ② GetQuota 的 ResourceGroupIds[0]（配额归属的资源组，最权威）
  //   ③ 节点对象上的 ResourceGroupId（单数，每个节点都带）
  // 之前只用 ③ 的复数形式 ResourceGroupIds，取不到 → 直接抛错。
  let rgId = resourceGroupId || '';
  if (!rgId) {
    const q = await getQuota({ credentials: cred, regionId, quotaId });
    rgId = (q.body?.ResourceGroupIds || [])[0] || '';
  }
  if (!rgId) rgId = rawNodes.map((n) => n.ResourceGroupId).find(Boolean) || '';
  if (!rgId) {
    return { ok: false, code: 'NO_RESOURCE_GROUP', error: '拿不到 ResourceGroupId，无法读取节点上的 Pod 归属' };
  }

  // ── ② 每节点的 pod → 卡号映射 ──
  const pods = [];
  for (const nodeId of nodes) {
    const r = await listNodePods({ credentials: cred, regionId, nodeId, resourceGroupId: rgId });
    if (!r.ok) {
      errors.push(`ListNodePods(${nodeId}): ${r.error}${r.code ? ` (${r.code})` : ''}`);
      continue;
    }
    for (const p of (r.body?.NodePodInfos || [])) {
      pods.push({
        nodeId,
        workloadId: p.WorkloadId || '',
        gpuIndexes: p.GPUIndexes || [],
        podName: p.PodName || '',
      });
    }
  }

  // ── ③ 每卡利用率 ──
  const endTime = new Date(now);
  const startTime = new Date(now - windowMinutes * 60_000);
  const cards = [];
  for (const nodeId of nodes) {
    const r = await queryMetric({
      credentials: cred, regionId,
      metricName: 'CARD_GPU_DUTY_CYCLE',
      dimensions: { quotaId, nodeId },
      startTime: fmtTime(startTime), endTime: fmtTime(endTime),
      period: 300,
    });
    if (!r.ok) {
      errors.push(`CARD_GPU_DUTY_CYCLE(${nodeId}): ${r.error}${r.code ? ` (${r.code})` : ''}`);
      continue;
    }
    for (const [gpu, p] of latestByDim(r.points, 'gpu').entries()) {
      cards.push({ nodeId, gpu, utilization: p.value });
    }
  }

  // ── ④ 工作负载元信息 ──
  const wlRes = await listQuotaWorkloads({ credentials: cred, regionId, quotaId, pageSize: 100 });
  if (!wlRes.ok) {
    errors.push(`ListQuotaWorkloads: ${wlRes.error}${wlRes.code ? ` (${wlRes.code})` : ''}`);
  }
  const workloads = wlRes.workloads || [];

  const result = attributeCards({ cards, pods, workloads });

  const value = {
    ok: true,
    source: 'cms+quota',
    credential: describeCredentials(cred),
    quotaId, regionId,
    window: { startTime: fmtTime(startTime), endTime: fmtTime(endTime), minutes: windowMinutes },
    nodeCount: nodes.length,
    workloadCount: workloads.length,
    podCount: pods.length,
    summary: result.summary,
    byWorkload: result.byWorkload,
    byUser: result.byUser,
    unattributed: result.unattributed.map((c) => ({
      nodeId: c.nodeId, gpu: c.gpu, utilization: c.utilization,
    })),
    errors,
  };

  // 一张卡都没采到就不写缓存 —— 否则接下来一分钟都返回同一个失败
  if (cards.length === 0) {
    return { ok: false, code: 'NO_CARDS', error: '没有采到任何卡的利用率数据', errors };
  }

  cache.set(key, { at: now, value });
  return { ...value, cached: false };
}

export function clearAttributionCache() { cache.clear(); }
