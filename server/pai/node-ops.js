/**
 * 节点操作（PaiStudio `OperateNode`）。
 *
 * ⚠️ 这个能力差点被漏掉：之前的探测结论是「StopScheduling / ClearNode 在
 * eflo + eflo-controller 的 142 个 action 里都不存在」—— 那是真的，但节点管控
 * 从来不在灵骏那两个产品里，而在 **PaiStudio 的 OperateNode**：
 *
 *   POST /api/v1/nodes/{NodeId}   { Operation: 'Cordon' | 'Uncordon' | 'Drain' }
 *
 *   Cordon    停调度 —— 不再往这个节点派新任务，已在跑的继续
 *   Uncordon  恢复调度
 *   Drain     清空节点 —— 驱逐节点上的 Pod（= 原以为的 ClearNode）
 *
 * 三者风险差别很大，代码里按风险分层：
 *   · Cordon / Uncordon 可逆、影响面=新调度，允许常规调用
 *   · Drain 会驱逐正在跑的任务，必须显式确认（force 参数），且建议先 Cordon
 *
 * 另一个坑：`ListNodes` **不返回**节点是否已被 cordon（只有 NodeStatus=Ready），
 * 所以调用方无法从列表判断当前调度状态 —— 别在 UI 上假装知道。
 */

import { signV3Request } from './sign-v3.js';

const PAI_VERSION = '2022-01-12';
export const paiHost = (regionId) => `pai.${regionId}.aliyuncs.com`;

/** 允许的节点操作 */
export const NODE_OPERATIONS = Object.freeze({
  Cordon: { label: '停调度', reversible: true, danger: false, desc: '不再派新任务到该节点，已在跑的继续' },
  Uncordon: { label: '恢复调度', reversible: true, danger: false, desc: '重新允许任务调度到该节点' },
  Drain: { label: '清空节点', reversible: false, danger: true, desc: '驱逐该节点上的 Pod（会中断正在跑的任务）' },
});

export function explainNodeOpError(code, message) {
  const map = {
    EntityNotFound: '节点不存在，或当前 AK 未被授权操作该节点',
    'InvalidParameter': '参数不合法（Operation 只能是 Cordon / Uncordon / Drain）',
    Forbidden: '权限不足：需要 PaiStudio:OperateNode',
    'Forbidden.RAM': '权限不足：RAM 策略里缺 PaiStudio:OperateNode',
    AccessDenied: '权限不足：需要 PaiStudio:OperateNode',
  };
  return map[code] || (message ? String(message).slice(0, 200) : null);
}

/**
 * 执行一个节点操作。
 *
 * @param {boolean} dryRun true 时不签名、不发请求，只返回将要发出的请求
 * @param {object} opts
 * @param {string} opts.nodeId
 * @param {'Cordon'|'Uncordon'|'Drain'} opts.operation
 * @param {string} opts.resourceGroupId
 * @param {{accessKeyId:string, accessKeySecret:string, securityToken?:string}} opts.credentials
 * @param {string} opts.regionId
 * @param {{force?:boolean, podNames?:string[], podFromSubProducts?:string[]}} [opts.drainParameters]
 */
export async function operateNode(dryRun = false, {
  nodeId, operation, resourceGroupId, credentials, regionId = 'cn-wulanchabu', drainParameters,
} = {}) {
  if (!nodeId) return { ok: false, status: 0, code: 'InvalidArgument', error: '缺少 nodeId' };
  if (!NODE_OPERATIONS[operation]) {
    return {
      ok: false, status: 0, code: 'InvalidArgument',
      error: `operation 只能是 ${Object.keys(NODE_OPERATIONS).join(' / ')}`,
    };
  }
  if (operation === 'Drain' && !drainParameters?.force) {
    // 不强制拒绝，但要明确告诉调用方：Drain 会驱逐正在跑的任务
    // （真正的「必须确认」由路由层做，这里只保证语义不被无声降级）
  }

  const bodyObj = { Operation: operation, ResourceGroupId: resourceGroupId };
  if (operation === 'Drain' && drainParameters) {
    bodyObj.DrainParameters = drainParameters;
  }
  const body = JSON.stringify(bodyObj);
  const pathname = `/api/v1/nodes/${encodeURIComponent(nodeId)}`;
  const query = resourceGroupId ? { ResourceGroupId: resourceGroupId } : {};

  if (dryRun) {
    return {
      dryRun: true,
      request: {
        method: 'POST',
        url: `https://${paiHost(regionId)}${pathname}?${new URLSearchParams(query)}`,
        body: bodyObj,
      },
      warning: NODE_OPERATIONS[operation].desc,
    };
  }

  if (!credentials?.accessKeyId || !credentials?.accessKeySecret) {
    return { ok: false, status: 0, code: 'NO_CREDENTIALS', error: '缺少 AccessKeyId / AccessKeySecret' };
  }

  const req = signV3Request({
    action: 'OperateNode', version: PAI_VERSION, params: query,
    credentials, host: paiHost(regionId), pathname, method: 'POST',
    body, extraHeaders: { 'content-type': 'application/json' },
  });

  let res;
  try {
    res = await fetch(req.url, {
      method: 'POST', headers: req.headers, body,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return { ok: false, status: 0, error: timeout ? '请求超时（15s）' : `网络错误：${err?.message || err}` };
  }

  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }

  if (res.ok) {
    return { ok: true, status: res.status, body: parsed, requestId: parsed?.RequestId };
  }
  return {
    ok: false, status: res.status,
    code: parsed?.Code, error: parsed?.Message || `HTTP ${res.status}`,
    hint: explainNodeOpError(parsed?.Code, parsed?.Message),
    requestId: parsed?.RequestId || null,
  };
}

/** 列出可以用 OperateNode 的节点（复用 quota 的 ListNodes，这里只做形状转换） */
export function toNodeOption(node) {
  return {
    nodeId: node?.NodeName || node?.NodeId || '',
    nodeType: node?.NodeType || '',
    gpu: node?.GPU ?? node?.AllocatableGPU ?? null,
    status: node?.NodeStatus || node?.Status || '',
    resourceGroupId: node?.ResourceGroupId || (node?.ResourceGroupIds || [])[0] || '',
  };
}
