/**
 * 阿里云**灵骏**（eflo）客户端 —— 两个产品，两套结论。
 *
 * ── 产品 A：`eflo`（`2022-05-30`）—— 只有网络 ─────────────────────────
 * 协议：RPC（同 quotas，form body）；域名 `eflo.<region>.aliyuncs.com`。
 * 全量 77 个 action 扫过，**节点/实例管理一个都没有**（ListNode/ListNodes/
 * StopScheduling/StartScheduling/ClearNode 全部 404 `InvalidAction.NotFound`）。
 * 名字里带 node 的只有 4 个，全是「给 Pod 查网络信息」的：
 *   GetNodeInfoForPod / ListNodeInfosForPod / ListInstancesByNcd / QueryInstanceNcd
 * 而且这 4 个对当前 AK 是 403 `1018`（ExplicitDeny，action=eflo:*）。
 * 也就是说：**灵骏的 VPD/子网/网卡能查，节点查不到。**
 *
 * ── 产品 B：`eflo-controller`（`2022-12-15`）—— 节点管控在这里 ─────────
 * 协议：RPC，但**必须 POST**（GET 直接 403 `UnsupportedHTTPMethod`，
 * 和 quotas 的 GetQuotaUtilizationOverview 一样是 POST-only 动作）。
 * 域名 `eflo-controller.<region>.aliyuncs.com`，且**按地域分立**：
 * 只有 cn-wulanchabu 返回 200，cn-zhongwei / cn-beijing / cn-shanghai 等
 * 一律 403 `InvalidAccount.PermissionDenied`。
 *
 * 65 个 action 里真正跟节点有关的（实测存在，不是猜的）：
 *   ✅ ListClusters         200  （当前账号：`{"Clusters":[]}` 空列表）
 *   ✅ ListClusterNodes     400 `MissingClusterId` → 传假 id 变 404 `RESOURCE_NOT_FOUND`
 *                            （说明鉴权过了、请求打到后端了，只是没有真集群可列）
 *   ✅ DescribeNode         400 `MissingNodeId`   → 传假 id 变 404 `RESOURCE_NOT_FOUND`
 *   ✅ ListHyperNodes       200  （`{"HyperNodes":[]}`）
 *   ✅ ListMachineTypes     200  （机型清单，带 NodeCount 字段）
 *   ✅ DescribeZones/DescribeRegions/ListImages/ListUserClusterTypes 200
 *   ⛔ ListFreeNodes / ListFreeHyperNodes / ListVscs / ListFaultReports 403 ExplicitDeny
 *   ⛔ StopNodes / RebootNodes / ReimageNodes / RefreshNodeGroupNodes / ShrinkCluster
 *      403（写操作；`ReimageNodes` 报的是一条更难读的 `'NoneType' object is not iterable`）
 *
 * ── 关于「停/启调度」和「清空节点」──────────────────────────────────────
 * `eflo-controller` 的 65 个 action 里**没有** StopScheduling / StartScheduling，
 * `eflo` 的 77 个里也没有 —— 两个产品名里都不存在 *Sched* / Clear / Drain / Cordon
 * 这类动作。灵骏的调度开关是控制台侧能力，不在公开 OpenAPI 里。
 * 名字上最接近的两件事，都不是同一件事：
 *   · `StopNodes`        → 关机/停止节点（不是停调度）
 *   · `ReimageNodes`     → 重装系统（会清数据，不是"清空调度队列"）
 * 所以本模块对这三个动作返回明确的 `not_supported`，而不是空数组装成功。
 *
 * ── 那节点数据从哪来 ────────────────────────────────────────────────────
 * 1) **有集群 id 时**：`ListClusterNodes`（本文件已实现）。当前账号 `ListClusters`
 *    在 cn-wulanchabu 返回空列表，所以这条链现在拿不到东西。
 * 2) **常规路径**：云监控 `acs_pai_quota` 的 `NODE_*` 指标 ——
 *    `NODE_GPU_ACCELERATOR_REQUEST`（按 nodeId 维度给每个节点的已分配卡数）、
 *    `CARD_GPU_DUTY_CYCLE`（按 nodeId+gpu 给单卡利用率）。见 `server/pai/cms.js`。
 */
import { signRpcRequest, commonParams } from './sign.js';

/** `eflo` 产品（网络） */
export const EFLO_PRODUCT = Object.freeze({
  name: 'eflo',
  version: '2022-05-30',
  host: (regionId) => `eflo.${regionId}.aliyuncs.com`,
});

/** `eflo-controller` 产品（集群/节点） */
export const EFLO_CONTROLLER_PRODUCT = Object.freeze({
  name: 'eflo-controller',
  version: '2022-12-15',
  host: (regionId) => `eflo-controller.${regionId}.aliyuncs.com`,
});

/** 归一化后的权限错误码 */
export const FORBIDDEN = 'Forbidden.RAM';
/** 网络层失败 */
export const NETWORK_ERROR = 'network_error';
/** 能力缺失（接口根本不存在，不是没权限） */
export const NOT_SUPPORTED = 'not_supported';

/**
 * 灵骏只在这几个地域有 controller 端点；实测只有 cn-wulanchabu 对当前账号放行。
 * 其余地域会在鉴权阶段就被 `InvalidAccount.PermissionDenied` 挡掉。
 */
export const EFLO_CONTROLLER_REGIONS = Object.freeze([
  'cn-wulanchabu',
  'cn-zhongwei',
]);

/** 默认探询地域：只有它实测 200 */
export const DEFAULT_REGION = 'cn-wulanchabu';

/**
 * 节点管控「不存在」的动作表。
 *
 * 每一项都是全量扫 action 后确认的：既不在 `eflo` 的 77 个里，
 * 也不在 `eflo-controller` 的 65 个里。这不是权限问题，是接口没有。
 */
export const UNSUPPORTED_NODE_ACTIONS = Object.freeze({
  stopScheduling: {
    requested: ['StopScheduling', 'StopNodeScheduling', 'StopSchedulingForNode'],
    products: ['eflo@2022-05-30', 'eflo-controller@2022-12-15'],
    closest: 'StopNodes（关机，不是停调度）',
  },
  startScheduling: {
    requested: ['StartScheduling', 'StartNodeScheduling', 'StartSchedulingForNode'],
    products: ['eflo@2022-05-30', 'eflo-controller@2022-12-15'],
    closest: 'StopNodes 的反向操作同样没有对外暴露',
  },
  clearNode: {
    requested: ['ClearNode', 'ClearClusterNode', 'ResetNode'],
    products: ['eflo@2022-05-30', 'eflo-controller@2022-12-15'],
    closest: 'ReimageNodes（重装系统）/ RefreshNodeGroupNodes（换机型）',
  },
});

/** 探测日志：只记 HTTP 状态 + 错误码 + RequestId 是否拿到，不记具体 id */
export const EFLO_PROBE_LOG = Object.freeze([
  { product: 'eflo', action: 'ListVpds', http: 403, code: '1018', note: 'ExplicitDeny, action=eflo:ListVpds' },
  { product: 'eflo', action: 'GetVpd', http: 400, code: 'MissingVpdId', note: '接口存在，缺参数' },
  { product: 'eflo', action: 'ListNodeInfosForPod', http: 403, code: '1018', note: '存在但是权限拒绝' },
  { product: 'eflo', action: 'ListNode', http: 404, code: 'InvalidAction.NotFound', note: '接口不存在' },
  { product: 'eflo', action: 'ListNodes', http: 404, code: 'InvalidAction.NotFound', note: '接口不存在' },
  { product: 'eflo', action: 'StopScheduling', http: 404, code: 'InvalidAction.NotFound', note: '接口不存在' },
  { product: 'eflo', action: 'StartScheduling', http: 404, code: 'InvalidAction.NotFound', note: '接口不存在' },
  { product: 'eflo', action: 'ClearNode', http: 404, code: 'InvalidAction.NotFound', note: '接口不存在' },
  { product: 'eflo-controller', action: 'ListClusters', http: 200, code: 'OK', note: 'cn-wulanchabu，Clusters 为空' },
  { product: 'eflo-controller', action: 'ListClusterNodes', http: 400, code: 'MissingClusterId', note: '接口存在' },
  { product: 'eflo-controller', action: 'ListClusterNodes', http: 404, code: 'RESOURCE_NOT_FOUND', note: '假 clusterId，鉴权已过' },
  { product: 'eflo-controller', action: 'DescribeNode', http: 400, code: 'MissingNodeId', note: '接口存在' },
  { product: 'eflo-controller', action: 'ListFreeNodes', http: 403, code: 'InvalidAccount.PermissionDenied', note: 'ExplicitDeny' },
  { product: 'eflo-controller', action: 'ListHyperNodes', http: 200, code: 'OK', note: '空列表' },
  { product: 'eflo-controller', action: 'ListMachineTypes', http: 200, code: 'OK', note: '机型清单可用' },
  { product: 'eflo-controller', action: 'StopScheduling', http: 404, code: 'InvalidAction.NotFound', note: '接口不存在' },
]);

/**
 * 节点数据的两个来源 —— 上层按这个顺序降级，别自己拍。
 */
export const NODE_INVENTORY_SOURCES = Object.freeze([
  {
    order: 1,
    name: 'eflo-controller:ListClusterNodes',
    available: 'conditionally',
    requires: ['clusterId', 'eflo-controller 可选地域（当前仅 cn-wulanchabu）'],
    gives: ['nodeId', 'hostname', 'sn', 'machineType', 'operatingState', 'zoneId', 'nodeGroupId'],
    caveat: '当前账号 ListClusters 返回空列表，拿不到 clusterId 就列不出节点',
  },
  {
    order: 2,
    name: 'cms:acs_pai_quota',
    available: true,
    requires: ['quotaId', 'regionId'],
    gives: ['每个 nodeId 的已分配卡数', '每个 nodeId+gpu 的利用率'],
    metrics: ['NODE_GPU_ACCELERATOR_REQUEST', 'CARD_GPU_DUTY_CYCLE', 'QUOTA_GPU_ACCELERATOR_REQUEST'],
    module: 'server/pai/cms.js',
    caveat: '只有"分配量/利用率"，没有节点生命周期状态（是否可调度、是否在维保）',
  },
]);

/** 供应商错误码 → 权限错误的映射（eflo 用 1018，controller 用 InvalidAccount.*） */
const FORBIDDEN_CODES = new Set([
  '1018',
  'InvalidAccount.PermissionDenied',
  'Forbidden.RAM',
  'RAM.PERMISSION.DENIED',
  'NoPermission',
]);

/**
 * 调一个灵骏接口。两个产品共用一个实现，靠 `product` 切 host / version。
 *
 * @param {object} opts
 * @param {'eflo'|'eflo-controller'} [opts.product]
 * @param {string} opts.action
 * @param {Record<string, any>} [opts.params]
 * @param {{accessKeyId:string, accessKeySecret:string, securityToken?:string}} opts.credentials
 * @param {string} [opts.regionId]
 * @param {number} [opts.timeoutMs]
 */
export async function callEflo({
  product = 'eflo-controller', action, params = {}, credentials, regionId = DEFAULT_REGION, timeoutMs = 10000,
} = {}) {
  if (!action) throw new Error('action 必填');
  if (!credentials?.accessKeyId || !credentials?.accessKeySecret) {
    throw new Error('缺少 AccessKeyId / AccessKeySecret');
  }
  if (!regionId) throw new Error('regionId 必填（灵骏端点按地域分立）');

  const spec = product === 'eflo' ? EFLO_PRODUCT : EFLO_CONTROLLER_PRODUCT;
  const all = commonParams({
    action,
    version: spec.version,
    accessKeyId: credentials.accessKeyId,
    regionId,
    securityToken: credentials.securityToken,
    extra: params,
  });
  for (const k of Object.keys(all)) {
    if (all[k] === undefined || all[k] === null || all[k] === '') delete all[k];
  }
  const form = signRpcRequest(all, { method: 'POST', accessKeySecret: credentials.accessKeySecret });

  let res;
  try {
    res = await fetch(`https://${spec.host(regionId)}/`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      ok: false,
      code: NETWORK_ERROR,
      error: timeout ? `请求超时（${timeoutMs}ms）` : `网络错误：${err?.message || err}`,
    };
  }

  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }

  if (!res.ok) return normalizeEfloError(res.status, body);
  return { ok: true, status: res.status, body };
}

/**
 * 灵骏错误归一化。
 *
 * `1018` 的 message 里带 `action=eflo:ListVpds, arn=...`，把 action 抽出来放进
 * `denied.action` —— 排查权限时这是唯一有用的线索（阿里云不给 AuthAction 字段）。
 */
export function normalizeEfloError(status, body) {
  const vendorCode = body?.Code !== undefined && body?.Code !== null ? String(body.Code) : undefined;
  const message = body?.Message || `HTTP ${status}`;
  const forbidden = FORBIDDEN_CODES.has(vendorCode) || (status === 403 && Boolean(vendorCode));

  const out = {
    ok: false,
    status,
    code: forbidden ? FORBIDDEN : (vendorCode || `HTTP_${status}`),
    vendorCode,
    error: message,
    requestId: body?.RequestId,
  };

  if (forbidden) {
    const m = /action=([\w-]+:[\w]+)/.exec(message);
    const detail = body?.AccessDeniedDetail;
    out.denied = {
      action: m ? m[1] : detail?.AuthAction,
      type: detail?.NoPermissionType || (vendorCode === '1018' ? 'ExplicitDeny' : undefined),
    };
    for (const k of Object.keys(out.denied)) if (out.denied[k] === undefined) delete out.denied[k];
  }
  return out;
}

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** ListClusters 条目 */
export function normalizeCluster(c = {}) {
  return {
    clusterId: c.ClusterId,
    clusterName: c.ClusterName,
    operatingState: c.OperatingState,
    zoneId: c.ZoneId,
    clusterType: c.ClusterType,
    machineType: c.MachineType,
    hpnZone: c.HpnZone,
    nodeCount: num(c.NodeCount),
    createTime: c.CreateTime,
    description: c.Description,
  };
}

/** ListClusterNodes / DescribeNode 条目 */
export function normalizeNode(n = {}) {
  return {
    nodeId: n.NodeId,
    hostname: n.Hostname,
    sn: n.Sn,
    nodeType: n.NodeType,
    machineType: n.MachineType,
    operatingState: n.OperatingState,
    zoneId: n.ZoneId,
    clusterId: n.ClusterId,
    clusterName: n.ClusterName,
    nodeGroupId: n.NodeGroupId,
    nodeGroupName: n.NodeGroupName,
    hyperNodeId: n.HyperNodeId,
    hpnZone: n.HpnZone,
    vpcId: n.VpcId,
    vSwitchId: n.VSwitchId,
    imageId: n.ImageId,
    imageName: n.ImageName,
    createTime: n.CreateTime,
    expiredTime: n.ExpiredTime,
    networks: n.Networks || null,
    tags: n.Tags || null,
  };
}

/**
 * 列 VPD（`eflo` 产品）。当前 AK 是 403 / 1018 —— 保留实现，策略放行即可用。
 */
export async function listVpds({ credentials, regionId = DEFAULT_REGION, maxResults = 100, nextToken, timeoutMs } = {}) {
  const params = { MaxResults: maxResults };
  if (nextToken) params.NextToken = nextToken;
  const r = await callEflo({ product: 'eflo', action: 'ListVpds', params, credentials, regionId, timeoutMs });
  if (!r.ok) return { ...r, vpds: [] };
  return { ok: true, vpds: r.body?.Vpds || [], nextToken: r.body?.NextToken || null, totalCount: num(r.body?.TotalCount) };
}

/**
 * 列集群（`eflo-controller`）。当前账号在 cn-wulanchabu 返回 200 + 空列表。
 *
 * @returns {Promise<{ok:boolean, clusters:Array, totalCount?:number, pages?:number, code?:string, error?:string}>}
 */
export async function listClusters({ credentials, regionId = DEFAULT_REGION, maxResults = 100, maxPages = 10, timeoutMs } = {}) {
  const clusters = [];
  let token;
  let totalCount;
  let pages = 0;

  for (;;) {
    const params = { MaxResults: maxResults };
    if (token) params.NextToken = token;
    const r = await callEflo({ product: 'eflo-controller', action: 'ListClusters', params, credentials, regionId, timeoutMs });
    if (!r.ok) return { ...r, ok: false, clusters, pages };
    pages += 1;
    for (const c of r.body?.Clusters || []) clusters.push(normalizeCluster(c));
    totalCount = num(r.body?.TotalCount) ?? totalCount;
    token = r.body?.NextToken;
    if (!token || pages >= maxPages) break;
  }

  return { ok: true, clusters, totalCount: totalCount ?? clusters.length, pages };
}

/**
 * 列集群下的节点 —— 这是**唯一**真实存在的节点清单接口。
 *
 * 没有 clusterId 就别调用：服务端会 400 `MissingClusterId`，这里提前拦住，
 * 省一次往返（并且让调用方明确知道是"缺参数"而不是"没节点"）。
 *
 * @param {object} opts
 * @param {string} opts.clusterId
 * @param {string} [opts.nodeGroupId]
 * @param {string[]} [opts.operatingStates]
 */
export async function listClusterNodes({
  credentials, regionId = DEFAULT_REGION, clusterId, nodeGroupId, operatingStates,
  maxResults = 100, nextToken, timeoutMs,
} = {}) {
  if (!clusterId) {
    return { ok: false, code: 'MissingClusterId', error: 'clusterId 必填（灵骏按集群列节点）', nodes: [] };
  }

  const params = { ClusterId: clusterId, MaxResults: maxResults };
  if (nodeGroupId) params.NodeGroupId = nodeGroupId;
  if (nextToken) params.NextToken = nextToken;
  // 数组参数走 RPC 的 `Tags.1` / `OperatingStates.1` 风格
  if (Array.isArray(operatingStates)) {
    operatingStates.forEach((s, i) => { params[`OperatingStates.${i + 1}`] = s; });
  }

  const r = await callEflo({ product: 'eflo-controller', action: 'ListClusterNodes', params, credentials, regionId, timeoutMs });
  if (!r.ok) return { ...r, nodes: [] };

  return {
    ok: true,
    clusterId,
    nodes: (r.body?.Nodes || []).map(normalizeNode),
    nextToken: r.body?.NextToken || null,
  };
}

/** 自动翻页版 listClusterNodes */
export async function collectClusterNodes({
  credentials, regionId = DEFAULT_REGION, clusterId, nodeGroupId, maxResults = 100, maxPages = 20, timeoutMs,
} = {}) {
  const nodes = [];
  let token;
  let pages = 0;

  for (;;) {
    const r = await listClusterNodes({
      credentials, regionId, clusterId, nodeGroupId, maxResults, nextToken: token, timeoutMs,
    });
    if (!r.ok) return { ...r, ok: false, nodes, pages };
    pages += 1;
    nodes.push(...r.nodes);
    token = r.nextToken;
    if (!token || pages >= maxPages) break;
  }

  const byState = {};
  for (const n of nodes) {
    const k = n.operatingState || 'unknown';
    byState[k] = (byState[k] || 0) + 1;
  }
  return { ok: true, clusterId, nodes, pages, summary: { count: nodes.length, byState } };
}

/** 单节点详情 */
export async function describeNode({ credentials, regionId = DEFAULT_REGION, nodeId, timeoutMs } = {}) {
  if (!nodeId) return { ok: false, code: 'MissingNodeId', error: 'nodeId 必填', node: null };
  const r = await callEflo({
    product: 'eflo-controller', action: 'DescribeNode', params: { NodeId: nodeId }, credentials, regionId, timeoutMs,
  });
  if (!r.ok) return { ...r, node: null };
  return { ok: true, node: normalizeNode(r.body || {}) };
}

/** 空闲节点池 —— 当前 AK 403 ExplicitDeny */
export async function listFreeNodes({ credentials, regionId = DEFAULT_REGION, maxResults = 100, timeoutMs } = {}) {
  const r = await callEflo({
    product: 'eflo-controller', action: 'ListFreeNodes', params: { MaxResults: maxResults }, credentials, regionId, timeoutMs,
  });
  if (!r.ok) return { ...r, nodes: [] };
  return { ok: true, nodes: (r.body?.Nodes || []).map(normalizeNode) };
}

/** 超节点列表（当前返回空） */
export async function listHyperNodes({ credentials, regionId = DEFAULT_REGION, maxResults = 100, timeoutMs } = {}) {
  const r = await callEflo({
    product: 'eflo-controller', action: 'ListHyperNodes', params: { MaxResults: maxResults }, credentials, regionId, timeoutMs,
  });
  if (!r.ok) return { ...r, hyperNodes: [] };
  return { ok: true, hyperNodes: r.body?.HyperNodes || [] };
}

/** 机型清单（含 GPU 型号 / 卡数 / NodeCount） */
export async function listMachineTypes({ credentials, regionId = DEFAULT_REGION, maxResults = 100, timeoutMs } = {}) {
  const r = await callEflo({
    product: 'eflo-controller', action: 'ListMachineTypes', params: { MaxResults: maxResults }, credentials, regionId, timeoutMs,
  });
  if (!r.ok) return { ...r, machineTypes: [] };
  return { ok: true, machineTypes: r.body?.MachineTypes || [] };
}

/**
 * 能力缺失的统一返回 —— **明确说没有，而不是静默给空**。
 *
 * 为什么不用 `{ok:true, nodes:[]}`：空数组会被上层当成"集群是空的"，
 * 而这种误判在算力观测里代价很高（会把闲置告警算错）。
 */
function notSupported(feature, detail = {}) {
  return {
    ok: false,
    code: NOT_SUPPORTED,
    feature,
    action: detail.requested?.[0],
    searched: detail.requested || [],
    products: detail.products || [],
    reason: '灵骏两个产品的 OpenAPI 里都不存在该动作（404 InvalidAction.NotFound），不是权限问题',
    closest: detail.closest,
    alternative: '节点状态请从 cms acs_pai_quota 的 NODE_GPU_ACCELERATOR_REQUEST / CARD_GPU_DUTY_CYCLE 取',
  };
}

/** 停调度 —— 无接口 */
export async function stopScheduling() {
  return notSupported('stopScheduling', UNSUPPORTED_NODE_ACTIONS.stopScheduling);
}

/** 启调度 —— 无接口 */
export async function startScheduling() {
  return notSupported('startScheduling', UNSUPPORTED_NODE_ACTIONS.startScheduling);
}

/** 清空节点 —— 无接口 */
export async function clearNode() {
  return notSupported('clearNode', UNSUPPORTED_NODE_ACTIONS.clearNode);
}

/**
 * 一次把「节点从哪来」讲清楚，给面板/健康检查直接用。
 */
export function describeNodeInventory() {
  return {
    hasNodeApi: true,
    via: 'eflo-controller:ListClusterNodes',
    requiresClusterId: true,
    fallback: 'cms:acs_pai_quota NODE_* 指标',
    sources: NODE_INVENTORY_SOURCES,
    schedulingControl: false,
  };
}
