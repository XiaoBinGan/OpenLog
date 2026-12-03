/**
 * 阿里云 PAI（PaiStudio）配额 / 节点 / 工作负载客户端 —— V3 签名 + ROA。
 *
 * 产品：`pai`（PaiStudio），版本 `2022-01-12`
 * host：`pai.${regionId}.aliyuncs.com`（regional，必须带区域）
 * 签名：`signV3Request`（ACS3-HMAC-SHA256，header 签名）
 * 风格：ROA —— Action 走 `x-acs-action` 请求头，业务标识走**真实路径**
 *       （`/api/v1/quotas/{QuotaId}/workloads`），不是 `?Action=...` 的 RPC 风格。
 *
 * 三个容易踩的点（都是实测出来的，不是猜的）：
 *   1. 路径里的资源 ID 必须 percentEncode。签名用的是 CanonicalURI，
 *      传进来什么就签什么，服务端按解码后的值取参数 —— 带空格/quota 名里
 *      出现怪字符时，不编码会得到 `InvalidSignature` 或路径不匹配。
 *   2. `ListQuotaWorkloads` 的 PageSize 上限是 **100**，101 起直接 `InvalidPageSize`。
 *      这里统一夹紧到 1..100，不把这种可避免的 400 丢给调用方。
 *   3. 节点维度的「已分配」字段是空的（见下），别把 ListNodes 当分配量来源。
 *
 * ── 实测记录 ────────────────────────────────────────────────────────────────
 * 时间 2026-12-03 / 区域 cn-wulanchabu / 账号 1422…6204（脱敏）/ 配额 4 个全 Ready。
 * 记录规则：只记字段名与计数，不记业务值，不记任何凭证。
 *
 * [200] ListQuotas  GET /api/v1/quotas/
 *   返回键：Quotas[] + TotalCount + RequestId。4 条配额：
 *   Inference-L20(ECS) / Experiment(Lingjun) / CPU-Data-Processing(ECS) / ai_pai_quota(Lingjun)。
 *   每条含 QuotaId/QuotaName/ResourceType/GPUType/Status/QuotaDetails/
 *   ResourceGroupIds/Workspaces/QuotaConfig/SubQuotas/Min/AllocateStrategy/QueueStrategy。
 *   `QuotaDetails.NodeStatistics` 实测为 null —— 别指望从这里拿节点数，走 ListNodes。
 *   PageSize=500 也接受（不像 workloads 那样限 100）。
 *
 * [200] GetQuota  GET /api/v1/quotas/{QuotaId}
 *   ai_pai_quota：ResourceType=Lingjun / GPUType=GP7V / Status=Ready /
 *   ResourceGroupIds=[lingjdemo0000] / Workspaces=[200001]。
 *   QuotaDetails 八个子对象：AllocatableQuota / ActualMinQuota / SchedulableQuota /
 *   DesiredMinQuota / RequestedQuota / UsedQuota / SystemReservedQuota / NodeStatistics。
 *   AllocatableQuota.GPU=96，UsedQuota.GPU=88（= RequestedQuota.GPU=88）。
 *   未知 quotaId → 404 EntityNotFound（不是 400），见 ERROR_HINTS。
 *
 * [200] ListQuotaWorkloads  GET /api/v1/quotas/{QuotaId}/workloads   ← 本次核心
 *   TotalCount=17，**默认只回 10 条**（不传 PageSize 就会漏数据）。
 *   Workloads[] 每项 29 个字段：
 *     WorkloadId / WorkloadName / Name / WorkloadType / Phase / Status / WorkloadStatus /
 *     Resource{CPU,GPU,Memory} / ScheduledResource{CPU,GPU,Memory} /
 *     UserId / UserName / TenantId / WorkspaceId / WorkspaceName / QuotaId /
 *     Priority / Position / IsScheduled / QueueStrategy / Code / CodeType / Reason /
 *     UseOversoldResource / GmtEnqueuedTime / GmtDequeuedTime / GmtPositionModifiedTime /
 *     WorkloadCreatedTime。
 *   17 条 = 8×dsw + 9×dlc，全部 Phase=Running / Status=Dequeued / WorkloadStatus=Running；
 *   `Resource.GPU` 求和 = 88，与 GetQuota.UsedQuota.GPU 完全一致（控制台「资源观测 →
 *   任务」页口径）。WorkloadType 是小写字符串；过滤参数大小写不敏感（'DSW' 也回 8 条）。
 *   坑位：
 *     · PageSize 上限 100（101 → 400 InvalidPageSize）
 *     · Status 是 oneof 校验：实测只有 'Dequeued' 通过；Queued/Running/dequeued →
 *       400 InvalidParameter（"Field validation for 'Status' failed on the 'oneof' tag"）
 *   注意 `Resource` 是**申请量**，`ScheduledResource` 是调度落地量，两者实测相等；
 *   判断「占了几张卡」用 ScheduledResource，判断「申请了多少」用 Resource。
 *
 * [200] ListQuotaActiveUserUsages  GET /api/v1/quotas/{QuotaId}/activeuserusages
 *   `QuotaUserUsages[]` 与 `QuotaUsers[]` 内容完全相同（同一份数据的两个别名，
 *   别重复累加）。每项：UserId / Username / WorkloadCount /
 *   Resources{Submitted,Used}{CPU,GPU,Memory}。
 *   5 个用户 GPU Used 求和 26+4+12+38+8=88，与 UsedQuota.GPU 对得上。
 *
 * [200] ListNodes  GET /api/v1/nodes
 *   不带参数 → 400 InvalidParameter：`QuotaId` 与 `ResourceGroupIds` 是 required_without
 *   （必须给其中一个）。带 QuotaId=quota-default → 6 台节点，TotalCount=6，全部
 *   NodeType=ml.gp7vf.16.46xlarge、GPU=AllocatableGPU=16、NodeStatus=Ready、GPUType=GP7V、
 *   PaymentType=PREPAY、BoundQuotas=[{quotaId,quotaName}]、ResourceGroupId=lingjdemo0000。
 *   返回字段 50+ 个，本项目用到：NodeName / NodeType / GPUType / GPU / AllocatableGPU /
 *   RequestGPU / RequestCPU / NodeStatus / ResourceGroupId / ResourceGroupName /
 *   BoundQuotas / PodNum / GmtExpiredTime / PaymentType / HealthRate。
 *   ⚠️ 关键坑：RequestGPU / RequestCPU / PodNum / WorkloadNum 实测**全是 0（未回填）**，
 *   而同一台节点 ListNodePods 能返回 3 个 Running pod —— 「节点已分配卡数」不能读
 *   ListNodes，必须用 ListQuotaWorkloads 按节点聚合，或走云监控
 *   NODE_GPU_ACCELERATOR_REQUEST（见 cms.js）。PageSize 传 500 也接受。
 *
 * [200] ListNodePods  GET /api/v1/nodes/{NodeId}/Pods
 *   NodeId 用 **NodeName**（不是实例 ID/机器组 ID）。必须带查询参数 ResourceGroupId，
 *   否则 400 MissingResourceGroupId。返回 NodePodInfos[]：PodName / PodNamespace /
 *   PodIP / Phase / GPUIndexes[] / ResourceSpec{CPU,GPU,GPUMemory,Memory} /
 *   WorkloadId / WorkloadName / WorkloadType / QuotaId / WorkspaceId。
 *   这是「哪个 pod 占了哪几张物理卡」的唯一 API 来源（GPUIndexes 是物理卡号）。
 *
 * [404] GetNodeMetrics  GET /api/v1/resources/{ResourceGroupID}/nodemetrics/{MetricType}
 *   路径与官方文档一致，MetricType 试过 GpuUtilization / CpuUsageRate / DiskWriteRate，
 *   ResourceGroupID 试过资源组 ID 与集群 ID，全部 `InvalidApi.NotFound`
 *   （RequestId 01A23B06-3657-5166-BA82-9B85FA65CD23 等）。官方文档已把该接口
 *   标记为弃用并推荐 CMS(2019-01-01) DescribeMetricList。
 *   → **这条走不通**。替代方案：节点/单卡利用率全部走 cms.js 的 queryMetric
 *   （NODE_GPU_ACCELERATOR_REQUEST 给节点分配量，CARD_GPU_DUTY_CYCLE 给单卡利用率）。
 *
 * [500] GetResourceGroupTotal  GET /api/v1/resources/data/total
 *   带不带 ResourceGroupID 都返回 500，而且回的是 Tengine 的 HTML 错误页
 *   （无 JSON、无 RequestId、无 Code），确认是服务端故障而不是参数问题
 *   （与 API Explorer 里观察到的 500 一致）。
 *   → **这条走不通**。替代方案：资源总数用 GetQuota.QuotaDetails.AllocatableQuota
 *   （配额口径）+ ListNodes 对 GPU/AllocatableGPU 求和（物理口径），两者在
 *   灵骏配额上实测一致（6 台 × 16 卡 = 96 = AllocatableQuota.GPU）。
 *
 * [签名验证] 路径段 percentEncode 之后签名仍然通过：`/api/v1/quotas/quota%20x`
 *   返回 400 InvalidParameter（服务端已解出 `quota x` 并做参数校验），不是
 *   InvalidSignature —— 说明 CanonicalURI 用编码后的路径是对的。
 *
 * 结论：**ListQuotaWorkloads 可以替代 DLC GetJob**。它一次给出该配额下所有
 * dsw/dlc 工作负载的类型、卡数、状态、创建者、创建时间，不读取容器环境变量
 * （GetJob 会回显启动参数），也不需要按 jobId 逐个轮询；GPU 求和与配额
 * UsedQuota 一致，可直接做「配额水位 vs 实际占用」的比对。
 */
import { signV3Request, uriEncode } from './sign-v3.js';

export const PAI_VERSION = '2022-01-12';
export const DEFAULT_TIMEOUT_MS = 10000;
/** ListQuotaWorkloads 的 PageSize 硬上限（101 起 InvalidPageSize） */
export const MAX_WORKLOAD_PAGE_SIZE = 100;

/** 产品 host（regional） */
export const paiHost = (regionId) => `pai.${regionId}.aliyuncs.com`;

/**
 * 阿里云错误码 → 中文可操作提示。
 * 这套错误码是实测撞出来的：参数写错、权限不足、资源不存在在 PAI 里分别是
 * 400/403/404，且 `EntityNotFound` 的 Message 同时覆盖「无权」和「不存在」两种情况。
 */
const ERROR_HINTS = {
  InvalidSignature: '签名不匹配。确认 AccessKeySecret 无空格、STS 时带了 SecurityToken、用的是 V3 签名而不是 RPC 签名',
  InvalidAccessKeyId: 'AccessKeyId 不存在或已被删除',
  InvalidAccessKeyIdNotFound: 'AccessKeyId 找不到，确认是否属于本账号',
  InvalidAction: 'Action 与路径不匹配：PAI Studio 是 ROA 风格，Action 放 x-acs-action 头、资源走真实路径',
  'InvalidAction.NotFound': '路径与该 Action 不匹配：核对 /api/v1/... 的路径模板（资源 ID 要 percentEncode）',
  'InvalidAction.Mismatch': '请求 URI 与 x-acs-action 指定的接口不一致',
  'InvalidApi.NotFound': '该接口在当前区域/版本上不存在（GetNodeMetrics 已被官方弃用，改用 CMS DescribeMetricList）',
  InvalidParameter: '参数不合法：注意 PageSize 上限 100、Status 只接受 Dequeued、ListNodes 必须给 QuotaId 或 ResourceGroupIds',
  InvalidPageSize: 'PageSize 超限：ListQuotaWorkloads 最大 100',
  InvalidVersion: `Version 不被支持。PaiStudio 需要 ${PAI_VERSION}`,
  InvalidRegionId: '区域 ID 不合法（例如应为 cn-wulanchabu）',
  MissingResourceGroupId: '缺少 ResourceGroupId：ListNodePods 必须显式带上该查询参数',
  EntityNotFound: '配额不存在，或当前 AK 无权访问该配额（PAI 把「无权」和「不存在」合并成这一个码）',
  Forbidden: '权限不足：该 AK 没有 pai 的对应 RAM 权限',
  'Forbidden.RAM': '权限不足：RAM 策略里缺 pai 相关 Action',
  Throttling: '请求过于频繁，请降低采集频率',
  'Throttling.User': '请求过于频繁（用户级流控），降低并发或退避重试',
  ServiceUnavailable: '阿里云服务暂时不可用，稍后重试',
};

/** 把原始错误码翻译成中文；未知码返回 null */
export function explainErrorCode(code) {
  return ERROR_HINTS[code] || null;
}

/**
 * 单个路径段的 percentEncode（RFC3986，`/` 也编码）。
 * 用于把 QuotaId / NodeId / ResourceGroupID 安全地嵌进 ROA 路径。
 */
export function encodePathSegment(value) {
  return uriEncode(value);
}

/** 把 "16" / "471040Mi" / 16 统一成数字；空值和垃圾值 → null */
function numeric(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number.parseFloat(String(value));
  return Number.isFinite(n) ? n : null;
}

/** 夹紧 PageSize；PageNumber 至少 1 */
function clampPage(pageSize, pageNumber) {
  const rawSize = Number(pageSize);
  const size = Number.isFinite(rawSize) && rawSize > 0
    ? Math.min(Math.floor(rawSize), MAX_WORKLOAD_PAGE_SIZE)
    : MAX_WORKLOAD_PAGE_SIZE;
  const rawPage = Number(pageNumber);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
  return { size, page };
}

/**
 * 调用一个 PAI Studio 接口（V3 签名 + ROA）。
 *
 * @param {object} opts
 * @param {string} opts.action           Action 名，如 'ListQuotaWorkloads'
 * @param {string} opts.pathname         真实路径（资源 ID 需已 percentEncode）
 * @param {Record<string, any>} [opts.params] 查询参数
 * @param {{accessKeyId:string, accessKeySecret:string, securityToken?:string}} opts.credentials
 * @param {string} opts.regionId
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ok:boolean, status:number, body:any, code?:string|null, error?:string, hint?:string|null, requestId?:string|null}>}
 */
export async function callPaiStudio({
  action, pathname, params = {}, credentials, regionId, timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!credentials?.accessKeyId || !credentials?.accessKeySecret) {
    throw new Error('缺少 AccessKeyId / AccessKeySecret');
  }
  if (!regionId) throw new Error('缺少 regionId（例如 cn-wulanchabu）');
  if (!action) throw new Error('缺少 action');
  if (!pathname) throw new Error('缺少 pathname');

  // 空值会被阿里云当成非法参数，先清掉
  const cleanParams = {};
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') cleanParams[k] = v;
  }

  const signed = signV3Request({
    action,
    version: PAI_VERSION,
    params: cleanParams,
    credentials,
    host: paiHost(regionId),
    method: 'GET',
    pathname,
  });

  let res;
  try {
    res = await fetch(signed.url, {
      method: signed.method,
      headers: { ...signed.headers, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      body: null,
      code: null,
      error: timeout ? `请求超时（${timeoutMs}ms）` : `网络错误：${err?.message || err}`,
      hint: timeout ? '网络慢或配额接口响应慢，可提高 timeoutMs 或降低并发' : '确认 regionId、出网与 DNS 可用',
      requestId: null,
    };
  }

  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // 5xx 时阿里云网关（Tengine）回的是 HTML，保留片段便于排查
    body = { raw: text.slice(0, 800) };
  }

  const requestId = body?.RequestId
    || res.headers.get('x-acs-request-id')
    || null;

  if (res.ok) return { ok: true, status: res.status, body, requestId };

  const code = body?.Code || body?.code || null;
  const baseHint = explainErrorCode(code);
  const hint = baseHint
    || (res.status >= 500 ? '服务端 5xx（PAI 侧故障），换用备用口径或稍后重试' : null);

  return {
    ok: false,
    status: res.status,
    body,
    code,
    error: body?.Message || body?.message || `HTTP ${res.status}`,
    hint,
    requestId,
  };
}

/**
 * 归一化一个工作负载。
 * 状态有三个层级：Phase（调度阶段）/ Status（队列状态）/ WorkloadStatus（业务状态），
 * 实测三者分别是 Running / Dequeued / Running，不要混用。
 */
export function normalizeWorkload(w = {}) {
  return {
    id: w.WorkloadId || null,
    name: w.WorkloadName || w.Name || null,
    type: String(w.WorkloadType || '').toLowerCase() || null,
    phase: w.Phase || null,
    status: w.WorkloadStatus || null,
    queueStatus: w.Status || null,
    gpuCards: numeric(w.Resource?.GPU),
    scheduledGpuCards: numeric(w.ScheduledResource?.GPU),
    cpuCores: numeric(w.Resource?.CPU),
    scheduledCpuCores: numeric(w.ScheduledResource?.CPU),
    memoryMi: numeric(w.Resource?.Memory),
    user: w.UserName || null,
    userId: w.UserId || null,
    quotaId: w.QuotaId || null,
    workspaceId: w.WorkspaceId || null,
    priority: w.Priority ?? null,
    scheduled: Boolean(w.IsScheduled),
    useOversoldResource: Boolean(w.UseOversoldResource),
    createdAt: w.WorkloadCreatedTime || null,
    enqueuedAt: w.GmtEnqueuedTime || null,
    dequeuedAt: w.GmtDequeuedTime || null,
    reason: w.Reason || '',
  };
}

/**
 * 按类型汇总（控制台「任务」页的顶部计数就是这个口径）。
 * GPU 用申请量，调度落量为 0 时退回申请量，避免把未调度的工作负载算成 0 卡。
 */
export function summarizeWorkloads(workloads = []) {
  const byType = {};
  let gpuCards = 0;
  let cpuCores = 0;
  let scheduledGpuCards = 0;

  for (const w of workloads) {
    const type = w.type || 'unknown';
    if (!byType[type]) byType[type] = { count: 0, gpuCards: 0, cpuCores: 0 };
    byType[type].count += 1;
    const gpu = w.gpuCards || 0;
    const cpu = w.cpuCores || 0;
    byType[type].gpuCards += gpu;
    byType[type].cpuCores += cpu;
    gpuCards += gpu;
    cpuCores += cpu;
    scheduledGpuCards += w.scheduledGpuCards || 0;
  }

  return { count: workloads.length, gpuCards, cpuCores, scheduledGpuCards, byType };
}

/** 归一化节点。注意 allocatedGpu/Cpu 实测恒为 0（未回填），仅作字段位保留。 */
export function normalizeNode(n = {}) {
  return {
    nodeId: n.NodeName || null,
    nodeType: n.NodeType || null,
    gpuType: n.GPUType || null,
    totalGpu: numeric(n.GPU ?? n.AllocatableGPU),
    allocatableGpu: numeric(n.AllocatableGPU),
    allocatedGpu: numeric(n.RequestGPU),
    totalCpu: numeric(n.CPU),
    allocatedCpu: numeric(n.RequestCPU),
    memoryGi: numeric(n.Memory),
    gpuMemory: n.NodeGPUMemory || null,
    status: n.NodeStatus || null,
    healthRate: numeric(n.HealthRate),
    acceleratorType: n.AcceleratorType || null,
    resourceType: n.ResourceType || null,
    resourceGroupId: n.ResourceGroupId || null,
    resourceGroupName: n.ResourceGroupName || null,
    quotaIds: (n.BoundQuotas || []).map((q) => q.QuotaId).filter(Boolean),
    quotaNames: (n.BoundQuotas || []).map((q) => q.QuotaName).filter(Boolean),
    podNum: numeric(n.PodNum),
    workloadNum: numeric(n.WorkloadNum),
    paymentType: n.PaymentType || null,
    expiredAt: n.GmtExpiredTime || null,
    availabilityZone: n.AvailabilityZone || null,
    machineGroupId: n.MachineGroupId || null,
  };
}

/** 归一化配额（ListQuotas / GetQuota 同构） */
export function normalizeQuota(q = {}) {
  const d = q.QuotaDetails || {};
  return {
    quotaId: q.QuotaId || null,
    name: q.QuotaName || null,
    description: q.Description || '',
    resourceType: q.ResourceType || null,
    gpuType: q.GPUType || null,
    status: q.Status || null,
    parentQuotaId: q.ParentQuotaId || null,
    resourceGroupIds: q.ResourceGroupIds || [],
    workspaceIds: (q.Workspaces || []).map((w) => w.WorkspaceId).filter(Boolean),
    workloadTypes: q.QuotaConfig?.WorkloadTypes || [],
    allocatableGpu: numeric(d.AllocatableQuota?.GPU),
    usedGpu: numeric(d.UsedQuota?.GPU),
    requestedGpu: numeric(d.RequestedQuota?.GPU),
    allocatableCpu: numeric(d.AllocatableQuota?.CPU),
    usedCpu: numeric(d.UsedQuota?.CPU),
    createdAt: q.GmtCreatedTime || null,
    modifiedAt: q.GmtModifiedTime || null,
  };
}

/** 归一化「活跃用户用量」 */
export function normalizeQuotaUserUsage(u = {}) {
  return {
    userId: u.UserId || null,
    username: u.Username || null,
    workloadCount: numeric(u.WorkloadCount),
    gpuUsed: numeric(u.Resources?.Used?.GPU),
    gpuSubmitted: numeric(u.Resources?.Submitted?.GPU),
    cpuUsed: numeric(u.Resources?.Used?.CPU),
    cpuSubmitted: numeric(u.Resources?.Submitted?.CPU),
    memoryUsed: u.Resources?.Used?.Memory || null,
  };
}

/**
 * 配额下的工作负载（控制台「资源观测 → 任务」页的数据源）。
 *
 * 这是首版采集 DSW/DLC 工作负载状态的正路：一次拿全类型、卡数、状态、创建者，
 * 不读容器环境变量，也不用按 jobId 轮询 DLC GetJob。
 *
 * @param {object} opts
 * @param {object} opts.credentials
 * @param {string} opts.regionId
 * @param {string} opts.quotaId
 * @param {number} [opts.pageSize=100]  上限 100（超出会被夹紧，避免 InvalidPageSize）
 * @param {number} [opts.pageNumber=1]
 * @param {string} [opts.status]        队列状态过滤，实测只有 'Dequeued' 合法
 * @param {string} [opts.workloadType]  'dsw' | 'dlc'（大小写不敏感）
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<object>} 失败时同样返回 workloads: []，便于调用方无脑遍历
 */
export async function listQuotaWorkloads({
  credentials, regionId, quotaId, pageSize = MAX_WORKLOAD_PAGE_SIZE, pageNumber = 1,
  status, workloadType, timeoutMs,
}) {
  if (!quotaId) throw new Error('缺少 quotaId');

  const { size, page } = clampPage(pageSize, pageNumber);
  const params = { PageSize: size, PageNumber: page };
  if (status) params.Status = status;
  if (workloadType) params.WorkloadType = String(workloadType).toUpperCase();

  const r = await callPaiStudio({
    action: 'ListQuotaWorkloads',
    pathname: `/api/v1/quotas/${encodePathSegment(quotaId)}/workloads`,
    params,
    credentials,
    regionId,
    timeoutMs,
  });

  if (!r.ok) return { ...r, workloads: [], total: null, summary: summarizeWorkloads([]) };

  const raw = Array.isArray(r.body?.Workloads) ? r.body.Workloads : [];
  const workloads = raw.map(normalizeWorkload);
  return {
    ...r,
    workloads,
    total: r.body?.TotalCount ?? workloads.length,
    summary: summarizeWorkloads(workloads),
    pageNumber: page,
    pageSize: size,
  };
}

/**
 * 单配额详情。
 * @returns {Promise<object>} 成功时附带 `quota`（归一化）
 */
export async function getQuota({ credentials, regionId, quotaId, timeoutMs }) {
  if (!quotaId) throw new Error('缺少 quotaId');
  const r = await callPaiStudio({
    action: 'GetQuota',
    pathname: `/api/v1/quotas/${encodePathSegment(quotaId)}`,
    credentials,
    regionId,
    timeoutMs,
  });
  return r.ok ? { ...r, quota: normalizeQuota(r.body || {}) } : { ...r, quota: null };
}

/**
 * 列出区域内所有配额。
 * @returns {Promise<object>} 成功时附带 `quotas`（归一化数组）+ `total`
 */
export async function listQuotas({
  credentials, regionId, pageSize = 100, pageNumber = 1, timeoutMs,
}) {
  const { size, page } = clampPage(pageSize, pageNumber);
  const r = await callPaiStudio({
    action: 'ListQuotas',
    pathname: '/api/v1/quotas/',
    params: { PageSize: size, PageNumber: page },
    credentials,
    regionId,
    timeoutMs,
  });

  if (!r.ok) return { ...r, quotas: [], total: null };

  const raw = Array.isArray(r.body?.Quotas) ? r.body.Quotas : [];
  const quotas = raw.map(normalizeQuota);
  return { ...r, quotas, total: r.body?.TotalCount ?? quotas.length };
}

/**
 * 配额下的活跃用户用量（按用户聚合的卡数）。
 * 只读 QuotaUserUsages，忽略内容相同的 QuotaUsers 别名，避免重复统计。
 *
 * @returns {Promise<object>} 成功时附带 `users`（归一化数组）
 */
export async function getQuotaActiveUserUsages({ credentials, regionId, quotaId, timeoutMs }) {
  if (!quotaId) throw new Error('缺少 quotaId');
  const r = await callPaiStudio({
    action: 'ListQuotaActiveUserUsages',
    pathname: `/api/v1/quotas/${encodePathSegment(quotaId)}/activeuserusages`,
    credentials,
    regionId,
    timeoutMs,
  });
  if (!r.ok) return { ...r, users: [] };

  const raw = Array.isArray(r.body?.QuotaUserUsages) ? r.body.QuotaUserUsages : [];
  return { ...r, users: raw.map(normalizeQuotaUserUsage) };
}

/**
 * 节点清单。
 *
 * 必填 QuotaId 或 resourceGroupIds 之一（API 用 required_without 校验，两个都不给
 * 会吃 400）。节点已分配卡数（RequestGPU）实测恒为 0，聚合分配量请用
 * listQuotaWorkloads 或 cms.js 的 NODE_GPU_ACCELERATOR_REQUEST。
 *
 * @param {object} opts
 * @param {string} [opts.quotaId]
 * @param {string|string[]} [opts.resourceGroupIds]
 * @param {number} [opts.pageSize=100]
 * @param {number} [opts.pageNumber=1]
 * @returns {Promise<object>} 成功时附带 `nodes`（归一化数组）+ `total`
 */
export async function listNodes({
  credentials, regionId, quotaId, resourceGroupIds, pageSize = 100, pageNumber = 1, timeoutMs,
}) {
  const groups = Array.isArray(resourceGroupIds) ? resourceGroupIds.join(',') : resourceGroupIds;
  if (!quotaId && !groups) {
    throw new Error('缺少 quotaId 或 resourceGroupIds（ListNodes 二者必填其一）');
  }

  const { size, page } = clampPage(pageSize, pageNumber);
  const params = { PageSize: size, PageNumber: page };
  if (quotaId) params.QuotaId = quotaId;
  if (groups) params.ResourceGroupIds = groups;

  const r = await callPaiStudio({
    action: 'ListNodes',
    pathname: '/api/v1/nodes',
    params,
    credentials,
    regionId,
    timeoutMs,
  });

  if (!r.ok) return { ...r, nodes: [], total: null };

  const raw = Array.isArray(r.body?.Nodes) ? r.body.Nodes : [];
  const nodes = raw.map(normalizeNode);
  return { ...r, nodes, total: r.body?.TotalCount ?? nodes.length };
}

/**
 * 节点上的 Pod（「哪个 pod 占了哪几张物理卡」的唯一来源）。
 * NodeId 用 NodeName；ResourceGroupId 是必填查询参数（缺失 → 400 MissingResourceGroupId）。
 *
 * @returns {Promise<object>} 成功时附带 `pods`
 */
export async function listNodePods({
  credentials, regionId, nodeId, resourceGroupId, pageSize, pageNumber, timeoutMs,
}) {
  if (!nodeId) throw new Error('缺少 nodeId（用 NodeName）');
  if (!resourceGroupId) throw new Error('缺少 resourceGroupId（ListNodePods 必填）');

  const params = {};
  params.ResourceGroupId = resourceGroupId;
  if (pageSize) params.PageSize = pageSize;
  if (pageNumber) params.PageNumber = pageNumber;

  const r = await callPaiStudio({
    action: 'ListNodePods',
    pathname: `/api/v1/nodes/${encodePathSegment(nodeId)}/Pods`,
    params,
    credentials,
    regionId,
    timeoutMs,
  });

  if (!r.ok) return { ...r, pods: [] };

  const raw = Array.isArray(r.body?.NodePodInfos) ? r.body.NodePodInfos : [];
  const pods = raw.map((p) => ({
    podName: p.PodName || null,
    namespace: p.PodNamespace || null,
    ip: p.PodIP || null,
    phase: p.Phase || null,
    gpuIndexes: p.GPUIndexes || [],
    gpuCards: numeric(p.ResourceSpec?.GPU),
    cpuCores: numeric(p.ResourceSpec?.CPU),
    workloadId: p.WorkloadId || null,
    workloadName: p.WorkloadName || null,
    workloadType: String(p.WorkloadType || '').toLowerCase() || null,
    quotaId: p.QuotaId || null,
    workspaceId: p.WorkspaceId || null,
  }));
  return { ...r, pods };
}

/**
 * 节点维度指标 —— **实测走不通**。
 *
 * `GET /api/v1/resources/{ResourceGroupID}/nodemetrics/{MetricType}` 在
 * cn-wulanchabu 上对任意 MetricType 都返回 404 `InvalidApi.NotFound`；官方文档
 * 已把该接口标记为弃用，推荐 CMS(2019-01-01) DescribeMetricList。
 * 保留这个函数只为把「弃用」这件事显式化：调用方拿到 404 时应该切到 cms.js。
 *
 * @param {object} opts
 * @param {string} opts.resourceGroupId
 * @param {string} opts.metricType   如 'CpuUsageRate' / 'DiskWriteRate'（文档值）
 * @param {string} [opts.startTime]  ISO 8601 UTC
 * @param {string} [opts.endTime]
 * @param {string} [opts.timeStep]   如 '5m'
 * @param {string} [opts.gpuType]
 * @returns {Promise<object>} 成功时附带 `metrics`
 */
export async function getNodeMetrics({
  credentials, regionId, resourceGroupId, metricType,
  startTime, endTime, timeStep, gpuType, timeoutMs,
}) {
  if (!resourceGroupId) throw new Error('缺少 resourceGroupId');
  if (!metricType) throw new Error('缺少 metricType（路径参数，如 CpuUsageRate）');

  const params = {};
  if (startTime) params.StartTime = startTime;
  if (endTime) params.EndTime = endTime;
  if (timeStep) params.TimeStep = timeStep;
  if (gpuType) params.GPUType = gpuType;

  const r = await callPaiStudio({
    action: 'GetNodeMetrics',
    pathname: `/api/v1/resources/${encodePathSegment(resourceGroupId)}/nodemetrics/${encodePathSegment(metricType)}`,
    params,
    credentials,
    regionId,
    timeoutMs,
  });

  if (!r.ok) {
    return {
      ...r,
      metrics: [],
      hint: r.hint || '该接口在 cn-wulanchabu 实测 404 且已弃用，改用 cms.js queryMetric（DescribeMetricList）',
    };
  }

  return { ...r, metrics: Array.isArray(r.body?.NodesMetrics) ? r.body.NodesMetrics : [] };
}

/**
 * 资源组资源总数 —— **实测走不通**（500，Tengine HTML，无 JSON/RequestId）。
 *
 * `GET /api/v1/resources/data/total` 带/不带 ResourceGroupID 都是 500。
 * 替代口径：GetQuota.QuotaDetails.AllocatableQuota（配额视角）+
 * ListNodes 汇总 GPU/AllocatableGPU（物理视角）。
 * 保留函数是为了让「已知故障」可被显式探测而不是被悄悄绕过。
 *
 * @returns {Promise<object>} 成功时附带 `total`（{cpu,memory,gpu,gpuInfos}）
 */
export async function getResourceGroupTotal({
  credentials, regionId, resourceGroupId, timeoutMs,
}) {
  const params = {};
  if (resourceGroupId) params.ResourceGroupID = resourceGroupId;

  const r = await callPaiStudio({
    action: 'GetResourceGroupTotal',
    pathname: '/api/v1/resources/data/total',
    params,
    credentials,
    regionId,
    timeoutMs,
  });

  if (!r.ok) {
    return {
      ...r,
      total: null,
      // 已知故障：这里覆盖掉通用的 5xx 提示，直接给可用替代口径
      hint: '该接口实测 500（服务端故障，回的是 Tengine HTML 而非 JSON），'
        + '改用 GetQuota.QuotaDetails + ListNodes 汇总（前者配额口径，后者物理口径）',
    };
  }

  const b = r.body || {};
  return {
    ...r,
    total: {
      cpu: numeric(b.totalCPU),
      memory: numeric(b.totalMemory),
      gpu: numeric(b.totalGPU),
      gpuInfos: Array.isArray(b.totalGPUInfos) ? b.totalGPUInfos : [],
    },
  };
}
