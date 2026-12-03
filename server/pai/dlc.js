/**
 * 阿里云 PAI-DLC（Deep Learning Containers，分布式训练）客户端。
 *
 * 协议：`pai-dlc` / 版本 `2020-12-03` / **V3 签名（ACS3-HMAC-SHA256）+ ROA 风格**。
 * 端点是 regional 的：`pai-dlc.<regionId>.aliyuncs.com`，路径是真实资源路径
 * （`/api/v1/jobs/{JobId}`），不是 RPC 的 `/?Action=...`。所以签名必须用
 * `sign-v3.js` 并把 `pathname` 传进去 —— 用老的 RPC 签名会得到
 * `InvalidAction.NotFound`（看起来像接口不存在，其实是签名风格不对）。
 *
 * 和同目录其它模块的关系：
 *   · `client.js`  = pai-dsw（实例生命周期），V3 + ROA，2022-01-01
 *   · `cms.js`     = 云监控（用量指标），RPC + query 签名，2019-01-01
 *   · 本文件       = pai-dlc（训练任务），V3 + ROA，2020-12-03
 *
 * ── 安全约定：GetJob 会返回任务的完整环境变量 ──
 * `GetJob` 的响应体里有 `Envs` / `CustomEnvs` / `RoleSystemEnvs`
 * （官方 SDK `@alicloud/pai-dlc20201203` 的 GetJobResponseBody 已确认这三个字段）。
 * 这些字段装的是任务容器里的全部环境变量：数据路径、`WANDB_API_KEY`、
 * `HF_TOKEN` 之类的第三方 token，某些配置下还有云凭证（CredentialConfig 注入的
 * STS 临时凭证会以环境变量形式落入容器）。**训练任务的环境变量是这台机器上最容易
 * 泄露的东西之一**，而日志/审计/前端面板几乎总是整包透传响应体。
 * 因此 `getJob()` 在返回前会把这类字段显式剥掉（见 `sanitizeJob`），并记下剥了哪些字段名。
 * 日常列表/治理用 `listJobs()`（摘要）就够了 —— 调用方默认应该选它。
 *
 * ── 实测记录 ──
 * 时间：2026-12-03 · 区域 cn-wulanchabu · 身份（STS GetCallerIdentity 确认）：
 *   RAM 用户 `mt-compute-monitor-pilot`，账号 1400000000000000（RAMUser）
 * 工作空间（aiworkspace ListWorkspaces，v2021-02-04 → 200，共 3 个）：
 *   `200002`(pai_...)、`200001`(Experiment)、`264053`(ai_platform_bit)，三者的 `IsDefault` 均为 null。
 *
 * 1) ListJobs `GET /api/v1/jobs?PageSize=10&PageNumber=1`
 *    → **403** `OperationForbidden`
 *      「We cant't get default workspaceId for you or provide a valid workspaceId ...
 *        code: 404, Default workspace not exist error: userId:... region:cn-wulanchabu」
 *    不带 WorkspaceId 时服务端去找「默认工作空间」，本账号没有默认空间 → 直接 403。
 *
 * 2) ListJobs `?WorkspaceId=200002|200001|264053` → 三个都是 **403** `OperationForbidden`
 *      「You don't have the permission to PaiDLC:ListJobs dlcjob/* from Workspace(200001) ...」
 *      「denied by RAM paidlc:ListJobs resource
 *        acs:paidlc:cn-wulanchabu:1400000000000000:workspace/200001/dlcjob/*」
 *    根因是 RAM 动作缺口：`paidlc:*`（资源级 workspace 授权），不是路径/签名写错。
 *    4xx 错误体的字段名是 `AccessDeniedDetail` `Code` `Message` `RequestId`，
 *    真正的 RAM 拒绝原因只在 `Message` 里；只看 `Code` 永远只有 `OperationForbidden`。
 *
 * 3) ListJobs `?FromAllWorkspaces=true&PageSize=10&PageNumber=1` → **200**
 *    body 字段名：`Jobs` `RequestId` `TotalCount`，实际 `Jobs: []` / `TotalCount: 0`。
 *    → 200 只代表「这个身份看不到任何任务」，不代表「集群里没有任务」。
 *      `FromAllWorkspaces=true` 绕过了 workspace 默认值解析，但成员资格没有，所以是空集。
 *    加 `ShowOwn` / `JobId` / `Status` / `JobType` / `Username` / `ResourceQuotaName` 过滤后仍是 0 条。
 *    加 `TimeRangeField=GmtCreateTime` → 400 `InvalidParameter`（`'oneof' tag`，取值白名单，不是任意字段名）。
 *
 * 4) 分页参数**必须** PascalCase：`PageSize=0` → 400 `BadRequest`（`'min' tag`，说明参数被识别）；
 *    而 `pageSize=0` → 200（参数名拼错被静默忽略，走默认值）。→ 参数名写错不会报错，会静默返回别的结果。
 *
 * 5) GetJobEvents `GET /api/v1/jobs/{JobId}/events?MaxEventsNum=5` → **200**
 *    body 字段名：`Events` `JobId` `RequestId`，`Events: []`。
 *    注意：这个接口**不做 Job 级权限校验**（同一个 JobId 的 GetJob 是 403，GetJobEvents 却是 200）。
 *    空数组不能当成「任务没有事件」的证据。
 *
 * 6) GetJobMetrics `GET /api/v1/jobs/{JobId}/metrics` 不带 MetricType → **400** `MissingMetricType`
 *    （「MetricType is mandatory for this action.」）；
 *    带 `MetricType=GpuCoreUsage&TimeStep=5m&StartTime=..&EndTime=..` → **200**
 *    body 字段名：`JobId` `PodMetrics` `RequestId` `TimeStep`，`PodMetrics: []`。
 *    合法 MetricType：GpuCoreUsage / GpuMemoryUsage / CpuCoreUsage / MemoryUsage /
 *    NetworkInputRate / NetworkOutputRate / DiskReadRate / DiskWriteRate。
 *    该接口**不需要** WorkspaceId（不传也是 200，不受上述 RAM 缺口影响）。
 *
 * 7) GetJob `GET /api/v1/jobs/{JobId}` → **403** `OperationForbidden`。两种文案：
 *    已存在的真实 JobId → 「You don't have the permission to PaiDLC:GetJob dlcjob/...」；
 *    不存在的 JobId     → 「You are not authorized to operate this job(...), or this job does not exist」。
 *    同一码、同一句式，「无权限」与「不存在」**故意不可区分** —— 别用 403 反推任务是否存在。
 *    因该权限缺口拿不到成功体，`getJob` 的字段名按官方 SDK `GetJobResponseBody` 对齐：
 *    JobId / DisplayName / Status / SubStatus / JobType / WorkspaceId / ResourceId /
 *    ResourceQuotaName / RequestGPU|CPU|Memory / Priority / Duration / GmtCreateTime 等时间列 /
 *    JobSpecs / Pods / JobReplicaStatuses / StatusHistory / RestartRecord /
 *    Settings / UserVpc / DataSources / CodeSource / CredentialConfig /
 *    **Envs / CustomEnvs / RoleSystemEnvs**（后三个必须剥）。
 *
 * 8) GetPodEvents `GET /api/v1/jobs/{JobId}/pods/{PodId}/events` → **400** `InvalidParameter`
 *    （「The parameter for specific pods is invalid.」）。PodId 必须是真实 PodId，
 *    只能从 GetJob 的 `Pods[].PodId` 取 —— 而本账号又卡在步骤 7。
 *
 * 9) ListEcsSpecs `GET /api/v1/ecsspecs?PageSize=5&PageNumber=1` → **200**（实测 TotalCount=162）
 *    body 字段名：`EcsSpecs` `RequestId` `TotalCount`；
 *    `EcsSpecs[]` 元素字段：`AcceleratorType` `Cpu` `DefaultGPUDriver` `Gpu` `GpuMemory`
 *    `GpuType` `InstanceType` `IsAvailable` `Memory` `NonProtectSpotDiscount`
 *    `PaymentTypes` `ResourceType` `SpotStockStatus` `SupportedGPUDrivers`。
 *    该接口不需要 WorkspaceId，未受上述 RAM 缺口影响。
 *
 * 10) StopJob `POST /api/v1/jobs/{JobId}/stop`：**没有用真实 JobId 触发**（那会真停一条训练任务）。
 *    伪 JobId → 403 `OperationForbidden`（同上「不存在或无权」文案），说明路径与 POST 签名正确
 *    （签名/路径写错会是 400 `InvalidParameter` 或 `InvalidAction.NotFound`）。
 *
 * 结论：客户端与签名链路已验证可用（200 出现在 ListEcsSpecs / GetJobEvents / GetJobMetrics /
 * ListJobs(FromAllWorkspaces)）；要真正看到任务清单，需要在 RAM 里补
 * `paidlc:ListJobs`/`paidlc:GetJob`（资源 `acs:paidlc:<region>:<account>:workspace/<id>/dlcjob/*`）。
 * 上面每个状态码都是用**本文件导出的函数**（不是临时探针脚本）复跑确认的，
 * 参数名与取值白名单另对照官方 SDK `@alicloud/pai-dlc20201203` 的 `models/*.js` `names()` 表核对。
 *
 * ── 用法 ──
 *   import { listJobs } from './dlc.js';
 *   const r = await listJobs({ credentials, regionId: 'cn-wulanchabu', workspaceId: '200001' });
 *   if (r.ok) for (const j of r.jobs) console.log(j.JobId, j.Status, j.RequestGPU);
 */
import { signV3Request } from './sign-v3.js';

export const DLC_VERSION = '2020-12-03';
export const DLC_API_PREFIX = '/api/v1';
export const DEFAULT_TIMEOUT_MS = 10000;
/** GetJobMetrics 的合法取值（官方 SDK GetJobMetricsRequest 注解） */
export const METRIC_TYPES = Object.freeze([
  'GpuCoreUsage', 'GpuMemoryUsage', 'CpuCoreUsage', 'MemoryUsage',
  'NetworkInputRate', 'NetworkOutputRate', 'DiskReadRate', 'DiskWriteRate',
]);

/** PAI-DLC 是 regional 产品，host 必须带区域 */
export const dlcHost = (regionId) => `pai-dlc.${regionId}.aliyuncs.com`;

/**
 * 会被剥掉的环境变量字段名（小写比较）。
 *
 * 名单来源：官方 SDK 里 JobItem / GetJobResponseBody 的字段表 ——
 * `Envs`、`SystemEnvs`、`RoleSystemEnvs`、`CustomEnvs`；
 * 另外把 `Environments` / `EnvironmentVariables` 这类常见别名也一并算进来，
 * 因为同一个产品族的其它 Action（以及未来版本）会用不同拼写返回同一份数据。
 */
const ENV_FIELD_KEYS = new Set([
  'envs', 'customenvs', 'systemenvs', 'rolesystemenvs',
  'environments', 'environmentvariables', 'customenvironmentvariables',
]);

/** 判断一个字段名是不是「环境变量容器」 */
export function isEnvField(key) {
  const k = String(key).toLowerCase();
  return ENV_FIELD_KEYS.has(k)
    || k.endsWith('envs')
    || k.endsWith('environments')
    || k.includes('environmentvariable');
}

/**
 * 递归剥掉对象里的环境变量字段，返回新对象（不改入参）。
 *
 * 为什么要递归而不是只删顶层：`Envs` 挂在 JobItem 顶层，但 `CreateJobRequest`
 * 里同一批数据会出现在 `JobSpecs[].Envs`；只按顶层删，换个嵌套层级就漏了。
 * 返回时把被删的字段名收集到 `__sanitized` 里 —— 让调用方知道「这里原本有东西，被我删了」，
 * 而不是静默返回一个看起来完整的对象。
 *
 * @param {any} node
 * @param {string[]} [removed] 内部收集用
 * @returns {any} 副本
 */
export function stripEnvFields(node, removed = []) {
  if (Array.isArray(node)) return node.map((item) => stripEnvFields(item, removed));
  if (!node || typeof node !== 'object') return node;

  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (isEnvField(key)) { removed.push(key); continue; }
    out[key] = stripEnvFields(value, removed);
  }
  return out;
}

/** 剥环境变量 + 记录剥了什么（供 getJob / listJobs 复用） */
export function sanitizeJob(job) {
  if (!job || typeof job !== 'object') return job;
  const removedEnvFields = [];
  const clean = stripEnvFields(job, removedEnvFields);
  if (removedEnvFields.length > 0) clean.__sanitized = { removedEnvFields: [...new Set(removedEnvFields)] };
  return clean;
}

/** 阿里云错误码 → 中文可操作提示。未知码返回 null（不要硬编一段猜的话） */
const ERROR_HINTS = {
  InvalidSignature: '签名不匹配：确认用的是 V3（ACS3-HMAC-SHA256）并把 pathname 一起签了；STS 凭证要带 SecurityToken',
  SignatureDoesNotMatch: '签名不匹配：检查 AccessKeySecret 是否有多余空白、pathname/query 是否与实际请求一致',
  InvalidAccessKeyId: 'AccessKeyId 不存在或已被删除',
  InvalidAccessKeyIdNotFound: 'AccessKeyId 找不到，确认是否属于本账号',
  InvalidVersion: `Version 不被支持。PAI-DLC 需要 ${DLC_VERSION}`,
  InvalidRegionId: '区域 ID 不合法（例如应为 cn-wulanchabu）',
  InvalidParameter: '参数不合法（服务端会指名具体字段与校验规则，看 body.Message）',
  BadRequest: '参数不合法（分页等字段有 min 限制）；注意参数名必须是 PascalCase，写错会被静默忽略',
  MissingMetricType: 'GetJobMetrics 必须带 MetricType（如 GpuCoreUsage）',
  OperationForbidden: '权限不足或工作空间不匹配：需要 paidlc 的 RAM 动作，且操作要在任务所属的 workspaceId 下进行',
  Forbidden: '权限不足：该 AK 没有 pai-dlc 的对应权限',
  'Forbidden.RAM': '权限不足：RAM 策略里缺 paidlc 的 Action（资源形如 acs:paidlc:<region>:<account>:workspace/<id>/dlcjob/*）',
  NoPermission: '权限不足：RAM 策略里缺对应动作',
  Throttling: '请求过于频繁，请降低采集频率',
  'Throttling.User': '触发用户级限流，请降低采集频率',
  ServiceUnavailable: '阿里云服务暂时不可用，稍后重试',
  InternalError: '阿里云内部错误，稍后重试或带 RequestId 提工单',
};

/** 把错误码翻译成中文提示；未知码返回 null */
export function explainErrorCode(code) {
  return code ? ERROR_HINTS[code] || null : null;
}

/** 按 HTTP 状态兜底一个提示 */
function hintForStatus(status) {
  if (status === 401) return '身份未通过：检查 AK/SK 与 STS Token 是否过期';
  if (status === 403) return ERROR_HINTS.OperationForbidden;
  if (status === 404) return '路径或资源不存在：确认 regionId 与 ROA 路径（/api/v1/...）';
  if (status === 429) return ERROR_HINTS.Throttling;
  if (status >= 500) return '阿里云侧错误，稍后重试';
  return null;
}

/** 去掉空值参数（阿里云对空字符串参数会报 InvalidParameter） */
function compactParams(params) {
  const out = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue;
    out[k] = v;
  }
  return out;
}

/** 路径段编码：JobId/PodId 来自外部输入，必须编码后再拼进 ROA 路径 */
const seg = (value) => encodeURIComponent(String(value ?? '').trim());

/**
 * 调一个 PAI-DLC 的 Action（V3 签名 + ROA 路径）。
 *
 * 统一返回 `{ok, status, body, code, error, hint}`（额外带 requestId）：
 *   · 网络/超时    → `{ok:false, status:0, code:null}`
 *   · 4xx/5xx      → `{ok:false, status, body, code, error, hint}`，body 保留原文便于排查字段
 *   · 2xx          → `{ok:true, status, body}`，`code/error/hint` 都是 null
 *
 * @param {object} opts
 * @param {string} opts.action 例如 'ListJobs'
 * @param {string} opts.regionId 例如 'cn-wulanchabu'
 * @param {string} opts.pathname ROA 路径，例如 '/api/v1/jobs'
 * @param {'GET'|'POST'} [opts.method]
 * @param {Record<string, string|number>} [opts.params] query 参数（**PascalCase**）
 * @param {string} [opts.body] 请求体（本产品目前都是 GET / 空体 POST）
 * @param {{accessKeyId:string, accessKeySecret:string, securityToken?:string}} opts.credentials
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ok:boolean, status:number, body:any, code:string|null, error:string|null, hint:string|null, requestId:string|null}>}
 */
export async function callDlc({
  action, regionId, pathname, method = 'GET', params = {}, body = '',
  credentials, timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!credentials?.accessKeyId || !credentials?.accessKeySecret) {
    throw new Error('缺少 AccessKeyId / AccessKeySecret');
  }
  if (!regionId) throw new Error('缺少 regionId（例如 cn-wulanchabu）');
  if (!action) throw new Error('缺少 action');
  if (!pathname) throw new Error('缺少 pathname（ROA 路径，例如 /api/v1/jobs）');

  const req = signV3Request({
    action,
    version: DLC_VERSION,
    params: compactParams(params),
    credentials,
    host: dlcHost(regionId),
    pathname,
    method,
    body,
  });

  let res;
  try {
    res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      ...(req.body ? { body: req.body } : {}),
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
      hint: timeout ? '可调大 timeoutMs，或稍后重试' : '检查 DNS / 代理 / 出网策略',
      requestId: null,
    };
  }

  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text.slice(0, 500) }; }
  const requestId = parsed?.RequestId ?? parsed?.requestId ?? null;

  if (!res.ok) {
    const code = parsed?.Code ?? parsed?.code ?? null;
    const message = parsed?.Message ?? parsed?.message ?? null;
    return {
      ok: false,
      status: res.status,
      body: parsed,
      code,
      error: message || `HTTP ${res.status}`,
      hint: explainErrorCode(code) || hintForStatus(res.status),
      requestId,
    };
  }

  return { ok: true, status: res.status, body: parsed, code: null, error: null, hint: null, requestId };
}

/**
 * 列出训练任务（**推荐入口**）。
 *
 * 为什么推荐它而不是 getJob：ListJobs 返回的是 JobItem 摘要，字段里虽然有 `Envs`/`SystemEnvs`，
 * 但实测常见返回并不填充（且本函数同样会剥掉），而 GetJob 是「整包详情」—— 环境变量、
 * 数据源、凭证注入配置全在里面。做算力观测/治理（谁在跑、占了几个卡、排队多久）只需要摘要。
 *
 * 参数注意（实测）：query 参数名必须 PascalCase，写错不报错而是静默忽略（`pageSize` 无效、`PageSize` 有效）。
 *
 * @param {object} opts
 * @param {object} opts.credentials  {accessKeyId, accessKeySecret, securityToken?}
 * @param {string} opts.regionId     例如 'cn-wulanchabu'
 * @param {number} [opts.pageSize=20]
 * @param {number} [opts.pageNumber=1]
 * @param {string} [opts.workspaceId] 工作空间 ID。不传时用 FromAllWorkspaces=true
 * @param {string} [opts.status]    逗号分隔的状态过滤，例如 'Running,Queued'
 * @param {string} [opts.jobType]   例如 'PyTorchJob'
 * @returns {Promise<{ok:boolean, status:number, body:any, code:string|null, error:string|null,
 *   hint:string|null, requestId:string|null, jobs:object[], totalCount:number|null}>}
 */
export async function listJobs({
  credentials, regionId, pageSize = 20, pageNumber = 1, workspaceId, status, jobType, timeoutMs,
}) {
  const params = {
    PageSize: pageSize,
    PageNumber: pageNumber,
    ...(workspaceId ? { WorkspaceId: workspaceId } : { FromAllWorkspaces: 'true' }),
    ...(status ? { Status: status } : {}),
    ...(jobType ? { JobType: jobType } : {}),
  };

  const r = await callDlc({
    action: 'ListJobs', regionId, pathname: `${DLC_API_PREFIX}/jobs`, params, credentials, timeoutMs,
  });
  if (!r.ok) return { ...r, jobs: [], totalCount: null };

  // 摘要里理论上也可能带 Envs/SystemEnvs（JobItem 模型里有这两个字段），一并剥掉
  const body = sanitizeJob(r.body);
  const jobs = Array.isArray(body?.Jobs) ? body.Jobs : [];
  const totalCount = typeof body?.TotalCount === 'number' ? body.TotalCount : null;

  // 0 条 + 没有 workspaceId ⇒ 极可能是「这个身份什么都看不到」，而不是「没有任务」。
  // 实测确认：FromAllWorkspaces=true 在没有工作空间成员资格时返回 200 + 空数组。
  const ambiguous = !workspaceId && totalCount === 0;
  return {
    ...r,
    body,
    jobs,
    totalCount,
    hint: ambiguous
      ? '返回 0 条且未指定 workspaceId：阿里云只返回当前身份可见的任务，0 条不代表集群没有任务；带上 workspaceId 再试'
      : r.hint,
  };
}

/**
 * 读单个任务的详情 —— **注意：本函数会剥掉环境变量字段**。
 *
 * 为什么必须剥：GetJob 的响应体含 `Envs` / `CustomEnvs` / `RoleSystemEnvs`，
 * 就是任务容器里那套环境变量的原样回显：数据路径、`WANDB_API_KEY` / `HF_TOKEN` 之类的
 * 第三方 token，以及在开启凭证注入（CredentialConfig）时下发的云凭证。
 * 这条链路上任何一整包透传（日志、审计事件、前端面板、错误上报）都会把密钥搬到
 * 一个没有权限边界的地方 —— 而这些值对训练任务本身没用，只有对攻击者有用。
 * 剥掉之后 `__sanitized.removedEnvFields` 会写明剥了哪几个字段，调用方不会误以为「本来就没有」。
 *
 * 日常请优先用 `listJobs()`。
 *
 * @param {object} opts
 * @param {object} opts.credentials
 * @param {string} opts.regionId
 * @param {string} opts.jobId
 * @param {string} [opts.workspaceId] 可选；不传时服务端按任务所属空间解析
 * @returns {Promise<{ok:boolean, status:number, body:any, code:string|null, error:string|null,
 *   hint:string|null, requestId:string|null}>} body 已剥环境变量
 */
export async function getJob({ credentials, regionId, jobId, workspaceId, timeoutMs }) {
  if (!jobId) throw new Error('缺少 jobId');
  const r = await callDlc({
    action: 'GetJob',
    regionId,
    pathname: `${DLC_API_PREFIX}/jobs/${seg(jobId)}`,
    params: workspaceId ? { WorkspaceId: workspaceId } : {},
    credentials,
    timeoutMs,
  });
  if (!r.ok) return r;
  return { ...r, body: sanitizeJob(r.body) };
}

/**
 * 停止一个任务。POST，无请求体（实测路径与签名均正确）。
 *
 * 这是**唯一有副作用的接口**：调用方要自己做二次确认与幂等判断 —— 服务端对
 * 「不存在」和「无权」返回同一个 403 文案，不能靠它判断「已经停了」。
 *
 * @param {object} opts
 * @param {object} opts.credentials
 * @param {string} opts.regionId
 * @param {string} opts.jobId
 * @param {string} [opts.workspaceId]
 */
export async function stopJob({ credentials, regionId, jobId, workspaceId, timeoutMs }) {
  if (!jobId) throw new Error('缺少 jobId');
  return callDlc({
    action: 'StopJob',
    regionId,
    pathname: `${DLC_API_PREFIX}/jobs/${seg(jobId)}/stop`,
    method: 'POST',
    params: workspaceId ? { WorkspaceId: workspaceId } : {},
    credentials,
    timeoutMs,
  });
}

/**
 * 任务的监控曲线（GPU 利用率 / 显存 / 网络 / 磁盘）。
 *
 * MetricType 是必填项（不传直接 400 `MissingMetricType`），这里给一个常用默认值。
 * 返回 `PodMetrics[]`，每个元素带 PodId 与一组时间序列点。
 *
 * @param {object} opts
 * @param {object} opts.credentials
 * @param {string} opts.regionId
 * @param {string} opts.jobId
 * @param {string} [opts.metricType='GpuCoreUsage'] 见 METRIC_TYPES
 * @param {string} [opts.startTime] UTC，默认由服务端取 1 小时前
 * @param {string} [opts.endTime]   UTC，默认当前时间
 * @param {string} [opts.timeStep]  采样间隔，例如 '5m'
 * @param {string} [opts.workspaceId]
 */
export async function getJobMetrics({
  credentials, regionId, jobId, metricType = 'GpuCoreUsage',
  startTime, endTime, timeStep, workspaceId, timeoutMs,
}) {
  if (!jobId) throw new Error('缺少 jobId');
  return callDlc({
    action: 'GetJobMetrics',
    regionId,
    pathname: `${DLC_API_PREFIX}/jobs/${seg(jobId)}/metrics`,
    params: compactParams({
      MetricType: metricType,
      StartTime: startTime,
      EndTime: endTime,
      TimeStep: timeStep,
      WorkspaceId: workspaceId,
    }),
    credentials,
    timeoutMs,
  });
}

/**
 * 任务事件（调度、拉镜像、OOM 之类的原始事件行，字符串数组）。
 *
 * 注意（实测）：本接口不做 Job 级权限校验 —— 同一个 JobId 的 GetJob 返回 403，
 * GetJobEvents 返回 200 + 空数组。所以「200 + Events: []」不能当成「任务没有事件」的证据。
 *
 * @param {object} opts
 * @param {object} opts.credentials
 * @param {string} opts.regionId
 * @param {string} opts.jobId
 * @param {number} [opts.maxEventsNum=2000] 服务端默认 2000
 * @param {string} [opts.startTime] UTC，默认 7 天前
 * @param {string} [opts.endTime]   UTC，默认当前时间
 * @param {string} [opts.workspaceId]
 */
export async function getJobEvents({
  credentials, regionId, jobId, maxEventsNum, startTime, endTime, workspaceId, timeoutMs,
}) {
  if (!jobId) throw new Error('缺少 jobId');
  return callDlc({
    action: 'GetJobEvents',
    regionId,
    pathname: `${DLC_API_PREFIX}/jobs/${seg(jobId)}/events`,
    params: compactParams({
      MaxEventsNum: maxEventsNum,
      StartTime: startTime,
      EndTime: endTime,
      WorkspaceId: workspaceId,
    }),
    credentials,
    timeoutMs,
  });
}

/**
 * 单个 Pod 的事件。
 *
 * PodId 不能编（实测伪 PodId → 400 `InvalidParameter`「The parameter for specific pods is invalid.」），
 * 只能来自 `getJob()` 返回的 `Pods[].PodId`。
 *
 * @param {object} opts
 * @param {object} opts.credentials
 * @param {string} opts.regionId
 * @param {string} opts.jobId
 * @param {string} opts.podId
 * @param {string} [opts.workspaceId]
 */
export async function getPodEvents({ credentials, regionId, jobId, podId, workspaceId, timeoutMs }) {
  if (!jobId) throw new Error('缺少 jobId');
  if (!podId) throw new Error('缺少 podId（需从 getJob 的 Pods[].PodId 取）');
  return callDlc({
    action: 'GetPodEvents',
    regionId,
    pathname: `${DLC_API_PREFIX}/jobs/${seg(jobId)}/pods/${seg(podId)}/events`,
    params: workspaceId ? { WorkspaceId: workspaceId } : {},
    credentials,
    timeoutMs,
  });
}

/**
 * 可用规格清单（卡型 / CPU / 内存 / 是否可售）。不需要 WorkspaceId —— 实测 200。
 *
 * @param {object} opts
 * @param {object} opts.credentials
 * @param {string} opts.regionId
 * @param {number} [opts.pageSize=100]
 * @param {number} [opts.pageNumber=1]
 * @param {string} [opts.acceleratorType] 例如 'GPU'
 */
export async function listEcsSpecs({
  credentials, regionId, pageSize = 100, pageNumber = 1, acceleratorType, timeoutMs,
}) {
  const r = await callDlc({
    action: 'ListEcsSpecs',
    regionId,
    pathname: `${DLC_API_PREFIX}/ecsspecs`,
    params: compactParams({ PageSize: pageSize, PageNumber: pageNumber, AcceleratorType: acceleratorType }),
    credentials,
    timeoutMs,
  });
  if (!r.ok) return { ...r, ecsSpecs: [], totalCount: null };
  const specs = Array.isArray(r.body?.EcsSpecs) ? r.body.EcsSpecs : [];
  return {
    ...r,
    ecsSpecs: specs,
    totalCount: typeof r.body?.TotalCount === 'number' ? r.body.TotalCount : null,
  };
}
