/**
 * PAI-DSW 完整客户端（V3 签名 + ROA 路径，零依赖，只依赖自写的 sign-v3.js）。
 *
 * 为什么单独一个文件而不是继续长在 client.js 里：client.js 用的是老的 RPC 签名
 * （query 里带 Signature=...），对 pai-dsw 会返回 `InvalidAction.NotFound`
 * （看起来像接口不存在，其实是签名风格不对）。DSW 全体接口都是
 * `ACS3-HMAC-SHA256` + 真实路径（`/api/v2/instances/{id}`），两套协议不能混在一个
 * 调用函数里。这里只做 V3/ROA 一套，client.js 可以随时改成 `export * from './dsw.js'`。
 *
 * ─────────────────────────────────────────────────────────────
 * 实测记录（2026-12-03，regionId=cn-wulanchabu，WorkspaceId=200001，
 * 用真实 AK 逐条打过；只写实际观测到的，没有观测到的不写）
 * ─────────────────────────────────────────────────────────────
 * 环境：host=pai-dsw.cn-wulanchabu.aliyuncs.com，Version=2022-01-01。
 *
 * 1) 所有请求必须带 WorkspaceId，否则 400：
 *      {"Code":"GetWorkspaceError","Message":"Error when get workspace: DefaultWorkspace"}
 *    —— 注意这条报错完全没提 WorkspaceId，很容易被误判成「AK 没有工作空间权限」。
 *    本文件因此把 WorkspaceId 放进 `dswRequest` 的公共 query，所有函数都无法漏带。
 *
 * 2) ListInstances  `GET /api/v2/instances?WorkspaceId=200001` → 200：
 *      {"Instances": [], "TotalCount": 0, "Success": true}
 *    加了 Status / InstanceName / InstanceId=* / SortBy+Order / 分页 等过滤参数后
 *    仍然是 200 且空数组 —— 不是分页问题，就是这个列表里看不到实例。
 *
 * 3) ListInstanceStatistics  `GET /api/v2/instancestatistics`：
 *    · 只带 WorkspaceId → 400 `MissingWorkspaceIds`（"WorkspaceIds is mandatory"）
 *      —— 这个接口要的是**复数** WorkspaceIds（逗号分隔），和别的接口不一样。
 *    · 带 `WorkspaceIds=200001` → 200：
 *        {"Statistics": {"200001": {"Running": 1, "Stopped": 1, "Total": 2}}}
 *    所以**统计里确实有 2 个实例（1 运行 / 1 已停止），但 ListInstances 返回 0 条**。
 *    两者矛盾，如实记录：结论只能是「这个工作空间里存在实例，但 ListInstances
 *    的返回口径看不到它们」，不能据此断言实例不存在。要拿 InstanceId 得另找来源
 *    （控制台 / 云监控 dimensions 的 instanceId）。
 *
 * 4) 拿不到任何 instanceId（见 3），所以 GetIdleInstanceCuller 只做了错误路径验证：
 *    用一个不存在的 id 打 `/api/v2/instances/<id>/idleinstanceculler` → 400
 *    `InstanceNotExistError`（"Instance not exist, instanceID: ..."）。
 *    即：路径与签名正确，服务端已进到「查实例」这一步，只是实例不存在。
 *
 * 5) 逐条探测到的必需参数 / 允许值（这些错都只在真打的时候才暴露）：
 *    · GetInstanceMetrics 需要 `MetricType`；缺 → 400 `MissingMetricType`。
 *      合法值只有：GpuCoreUsage, GpuMemoryUsage, CpuCoreUsage, MemoryUsage,
 *      DiskReadRate, DiskWriteRate, NetworkInputRate, NetworkOutputRate
 *      （给别的值 → `InvalidParameterErrorProblem`）。
 *    · GetMetrics（cms）先要 `Namespace`，再要 `MetricName`（单数），
 *      否则 `InvalidParameterErrorProblem: Invalid parameter Namespace/MetricName is required`。
 *    · GetInstance / GetInstanceEvents / GetInstanceShutdownTimer 对不存在 id 均返回
 *      400 `InstanceNotExistError`（说明路径正确）。
 *
 * 6) 写操作的路径验证（**全部打在不存在的实例 id 上**，服务端在「查实例」阶段就
 *    拒绝，任何写操作都不可能落地）：
 *      POST   /api/v2/instances/<id>/idleinstanceculler   → InstanceNotExistError
 *      DELETE /api/v2/instances/<id>/idleinstanceculler   → InstanceNotExistError
 *      PUT    /api/v2/instances/<id>/stop                 → InstanceNotExistError
 *      PUT    /api/v2/instances/<id>/start                → ValidationError "Id is illegal."
 *                                                           （start 会先校验 id 形态，先于存在性）
 *      DELETE /api/v2/instances/<id>                      → InstanceNotExistError
 *      POST   /api/v2/instances/<id>/shutdowntimer        → InstanceNotExistError
 *      DELETE /api/v2/instances/<id>/shutdowntimer        → InstanceNotExistError
 *
 * ─────────────────────────────────────────────────────────────
 * 返回形状（所有函数统一，包括 dryRun）
 * ─────────────────────────────────────────────────────────────
 *   { ok, status, body, code, error, hint }
 *   · ok     布尔；dryRun 时恒为 true（表示「预览成功」）
 *   · status HTTP 状态码；dryRun / 未发请求时为 0
 *   · body   解析后的响应体；无响应为 null
 *   · code   阿里云错误码（body.Code），成功为 null
 *   · error  人类可读错误 / null
 *   · hint   可操作的中文提示 / null
 *   额外附带：requestId（排障用）、request（仅 dryRun：{method,url,body}）、dryRun。
 *
 * 不打印、不缓存、不回传 AK/SK。dryRun 返回的 request 里**故意不含 headers**，
 * 避免把 Authorization（内含 AccessKeyId + 签名）漏进日志。
 *
 * 唯一会 throw 的情况：漏传 instanceId / action / path。那是调用方 bug（不是运行时
 * 状况），早失败比拿一个 status:0 的假错误去猜要好。
 */
import { signV3Request, uriEncode } from './sign-v3.js';

export const DSW_VERSION = '2022-01-01';
export const DSW_REGION_FALLBACK = 'cn-wulanchabu';
export const DEFAULT_TIMEOUT_MS = 15000;

/** 工作空间 ID：所有请求都要带，缺了就是 400 GetWorkspaceError（见实测记录 1） */
export const DEFAULT_WORKSPACE_ID = '200001';

/** 云监控 namespace（GetMetrics / cms/metrics 用） */
export const DSW_CMS_NAMESPACE = 'acs_pai_dsw';

/** GetInstanceMetrics 允许的 MetricType（实测枚举，见实测记录 5） */
export const METRIC_TYPES = Object.freeze([
  'GpuCoreUsage',
  'GpuMemoryUsage',
  'CpuCoreUsage',
  'MemoryUsage',
  'DiskReadRate',
  'DiskWriteRate',
  'NetworkInputRate',
  'NetworkOutputRate',
]);

/** DSW host（regional 产品：必须带区域） */
export const dswHost = (regionId = DSW_REGION_FALLBACK) => `pai-dsw.${regionId}.aliyuncs.com`;

/**
 * 错误码 → 中文可操作提示。
 * 这里只列**实测见过**的和官方文档里会遇到的；未知码返回 null，由调用方原样展示。
 */
const ERROR_HINTS = {
  GetWorkspaceError:
    '缺 WorkspaceId（或它不属于这个 AK）。要在 query 里带 WorkspaceId=200001；这条报错的文案不会提示你这一点',
  MissingWorkspaceIds: 'ListInstanceStatistics 要的是复数 WorkspaceIds（逗号分隔），不是 WorkspaceId',
  MissingMetricType: `GetInstanceMetrics 必须带 MetricType，合法值：${METRIC_TYPES.join(', ')}`,
  InstanceNotExistError: '实例不存在：确认 InstanceId 是否属于该 WorkspaceId、是否已被删除',
  InvalidParameterErrorProblem: '参数不合法：看看 Message 里点名的是哪个参数（Namespace / MetricName / MetricType 最常见）',
  ValidationError: '参数校验失败（Id 形态不对时 start 会先报这个）',
  SignatureDoesNotMatch: '签名不匹配：检查 AccessKeySecret 是否被裁剪、是否漏传 SecurityToken',
  InvalidAccessKeyIdNotFound: 'AccessKeyId 找不到，确认是否属于本账号',
  Forbidden: '权限不足：该 AK 没有 pai-dsw 的对应 Action 权限',
  'Forbidden.RAM': '权限不足：RAM 策略里缺 pai-dsw 的 Action',
  Throttling: '请求过于频繁（DSW 的写接口配额很紧），降低频率后重试',
  ServiceUnavailable: '阿里云服务暂时不可用，稍后重试',
};

/** 把错误码翻译成中文提示；未知码返回 null */
export function explainDswError(code) {
  return ERROR_HINTS[code] || null;
}

/**
 * 规范化一个实例 ID 路径段。
 *
 * 严格要求 1：路径里的 InstanceId 必须 percentEncode。原因很实际 —— InstanceId
 * 来自 API 返回值/用户输入，若含 `/`、空格、`?`、`#`，不编码就会改掉整个路径
 * （`dsw-a/b` 会变成两级路径，签名的 CanonicalURI 也会跟着错，于是
 * SignatureDoesNotMatch —— 报错完全不指向真正的原因）。
 */
export function instancePath(instanceId, { singular = false, suffix = '' } = {}) {
  const id = String(instanceId ?? '');
  if (!id) throw new Error('instanceId 必填');
  const base = singular ? '/api/v2/instance' : '/api/v2/instances';
  return `${base}/${uriEncode(id)}${suffix ? `/${suffix}` : ''}`;
}

/**
 * 把 query 参数序列化成规范查询串（RFC3986 + 按编码后的 key 排序）。
 * 与 sign-v3.js 内部的排序规则一致，所以 dryRun 预览出的 URL 与实际发出的 URL 相同
 * （V3 的签名在 header 里，不在 query 里）。
 */
export function encodeQuery(params = {}) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/** 统一返回形状 */
function result({ ok, status = 0, body = null, code = null, error = null, hint = null, requestId = null, request, dryRun }) {
  return {
    ok,
    status,
    body,
    code,
    error,
    hint,
    requestId,
    ...(request ? { request } : {}),
    ...(dryRun !== undefined ? { dryRun } : {}),
  };
}

/** 空值 query 参数一律丢掉：阿里云对空字符串会报 InvalidParameter */
function compact(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== '') out[k] = v;
  }
  return out;
}

/**
 * 发一个 DSW 请求（所有函数的唯一出口）。
 *
 * @param {object} opts
 * @param {string} opts.action        'ListInstances' 等；会写进 header `x-acs-action`
 * @param {string} [opts.method]      'GET' | 'POST' | 'PUT' | 'DELETE'
 * @param {string} opts.path          已构造好的路径（InstanceId 已编码）
 * @param {Record<string, any>} [opts.query] 业务 query（WorkspaceId 由这里统一补）
 * @param {string|object} [opts.body] 写操作的 body（对象会被 JSON.stringify）
 * @param {{accessKeyId:string, accessKeySecret:string, securityToken?:string}} [opts.credentials]
 * @param {string} [opts.regionId]
 * @param {string} [opts.workspaceId]
 * @param {number} [opts.timeoutMs]
 * @param {boolean} [opts.dryRun]     true 时只返回将要发送的请求，不调用 fetch
 * @returns {Promise<object>} 见文件头「返回形状」
 */
export async function dswRequest({
  action,
  method = 'GET',
  path,
  query = {},
  body,
  credentials,
  regionId = DSW_REGION_FALLBACK,
  workspaceId = DEFAULT_WORKSPACE_ID,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  dryRun = false,
}) {
  if (!action) throw new Error('action 必填');
  if (!path) throw new Error('path 必填');

  const method0 = String(method).toUpperCase();
  const bodyText = body === undefined || body === null || body === ''
    ? ''
    : (typeof body === 'string' ? body : JSON.stringify(body));

  // WorkspaceId 无条件注入，调用方无法漏带（实测记录 1）
  const allQuery = compact({ WorkspaceId: workspaceId, ...query });
  const host = dswHost(regionId);
  const qs = encodeQuery(allQuery);
  const unsignedUrl = `https://${host}${path}${qs ? `?${qs}` : ''}`;

  // ── dryRun：只预览，不发请求，也不需要凭证 ──
  // 这样干跑不会因为「临时没配 AK」而失效，也绝不会误碰线上实例。
  if (dryRun) {
    return result({
      ok: true,
      status: 0,
      body: null,
      code: null,
      error: null,
      hint: 'dryRun：请求未发送（headers 里含签名，故意不返回）',
      request: { method: method0, url: unsignedUrl, body: bodyText || null },
      dryRun: true,
    });
  }

  if (!credentials?.accessKeyId || !credentials?.accessKeySecret) {
    return result({
      ok: false,
      code: 'MissingCredentials',
      error: '缺少 AccessKeyId / AccessKeySecret',
      hint: '设置 ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET（绝不打印它们的值）',
    });
  }

  const signed = signV3Request({
    action,
    version: DSW_VERSION,
    params: allQuery,
    credentials,
    host,
    method: method0,
    pathname: path,
    body: bodyText,
  });

  let res;
  try {
    res = await fetch(signed.url, {
      method: signed.method,
      headers: { accept: 'application/json', ...signed.headers },
      ...(bodyText ? { body: bodyText } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return result({
      ok: false,
      status: 0,
      error: timeout ? `请求超时（${timeoutMs}ms）` : `网络错误：${err?.message || err}`,
      hint: timeout ? 'DSW 的响应偶尔超过 15s，可加大 timeoutMs 或稍后重试' : '检查出网/DNS/代理',
    });
  }

  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // 非 JSON（网关 HTML 错误页等）也要保留可读片段，否则排障时是空白
    parsed = { raw: text.slice(0, 500) };
  }

  if (res.ok) {
    return result({ ok: true, status: res.status, body: parsed, requestId: parsed?.RequestId ?? null });
  }

  const code = parsed?.Code ?? parsed?.code ?? null;
  return result({
    ok: false,
    status: res.status,
    body: parsed,
    code,
    error: parsed?.Message ?? parsed?.message ?? `HTTP ${res.status}`,
    hint: explainDswError(code),
    requestId: parsed?.RequestId ?? null,
  });
}

/* ══════════════════════════════════════════════════════════════
 * 读操作（无副作用，随时可调）
 * ══════════════════════════════════════════════════════════════ */

/**
 * ListInstances —— `GET /api/v2/instances`
 *
 * 实测：WorkspaceId=200001 时 200 且 `Instances: []`、`TotalCount: 0`，
 * 加任何过滤参数都一样（见实测记录 2）。
 */
export function listInstances({
  credentials, regionId, workspaceId, timeoutMs,
  pageSize = 100, pageNumber = 1, sortBy, order, status, instanceName,
} = {}) {
  return dswRequest({
    action: 'ListInstances',
    method: 'GET',
    path: '/api/v2/instances',
    query: {
      PageSize: pageSize,
      PageNumber: pageNumber,
      SortBy: sortBy,
      Order: order,
      Status: status,
      InstanceName: instanceName,
    },
    credentials, regionId, workspaceId, timeoutMs,
  });
}

/** GetInstance —— `GET /api/v2/instances/{InstanceId}` */
export function getInstance({ credentials, regionId, workspaceId, timeoutMs, instanceId } = {}) {
  return dswRequest({
    action: 'GetInstance',
    method: 'GET',
    path: instancePath(instanceId),
    credentials, regionId, workspaceId, timeoutMs,
  });
}

/** GetInstanceEvents —— `GET /api/v2/instances/{InstanceId}/events`（启停/异常事件流） */
export function getInstanceEvents({
  credentials, regionId, workspaceId, timeoutMs,
  instanceId, startTime, endTime, pageSize = 100, pageNumber = 1, sortBy, order,
} = {}) {
  return dswRequest({
    action: 'GetInstanceEvents',
    method: 'GET',
    path: instancePath(instanceId, { suffix: 'events' }),
    query: { StartTime: startTime, EndTime: endTime, PageSize: pageSize, PageNumber: pageNumber, SortBy: sortBy, Order: order },
    credentials, regionId, workspaceId, timeoutMs,
  });
}

/**
 * GetInstanceMetrics —— `GET /api/v2/instance/{InstanceId}/metrics`
 * 注意路径是**单数** `instance`，与 instances 系列不同（易错点）。
 * MetricType 必填，合法值见 METRIC_TYPES。
 */
export function getInstanceMetrics({
  credentials, regionId, workspaceId, timeoutMs,
  instanceId, metricType, startTime, endTime, period,
} = {}) {
  if (!metricType) {
    return Promise.resolve(result({
      ok: false,
      code: 'MissingMetricType',
      error: 'metricType 必填',
      hint: explainDswError('MissingMetricType'),
    }));
  }
  return dswRequest({
    action: 'GetInstanceMetrics',
    method: 'GET',
    path: instancePath(instanceId, { singular: true, suffix: 'metrics' }),
    query: { MetricType: metricType, StartTime: startTime, EndTime: endTime, Period: period },
    credentials, regionId, workspaceId, timeoutMs,
  });
}

/**
 * GetMetrics —— `GET /api/v2/instance/{InstanceId}/cms/metrics`
 * 走云监控取指标：Namespace 与 MetricName 都是必填（实测记录 5）。
 */
export function getMetrics({
  credentials, regionId, workspaceId, timeoutMs,
  instanceId, namespace = DSW_CMS_NAMESPACE, metricName, startTime, endTime, length, period,
} = {}) {
  if (!metricName) {
    return Promise.resolve(result({
      ok: false,
      code: 'InvalidParameterErrorProblem',
      error: 'metricName 必填（服务端报 MetricName is required）',
      hint: explainDswError('InvalidParameterErrorProblem'),
    }));
  }
  return dswRequest({
    action: 'GetMetrics',
    method: 'GET',
    path: instancePath(instanceId, { singular: true, suffix: 'cms/metrics' }),
    query: { Namespace: namespace, MetricName: metricName, StartTime: startTime, EndTime: endTime, Length: length, Period: period },
    credentials, regionId, workspaceId, timeoutMs,
  });
}

/** GetIdleInstanceCuller —— `GET /api/v2/instances/{InstanceId}/idleinstanceculler`（是否被闲置保护） */
export function getIdleInstanceCuller({ credentials, regionId, workspaceId, timeoutMs, instanceId } = {}) {
  return dswRequest({
    action: 'GetIdleInstanceCuller',
    method: 'GET',
    path: instancePath(instanceId, { suffix: 'idleinstanceculler' }),
    credentials, regionId, workspaceId, timeoutMs,
  });
}

/** GetInstanceShutdownTimer —— `GET /api/v2/instances/{InstanceId}/shutdowntimer`（是否设了定时关机） */
export function getInstanceShutdownTimer({ credentials, regionId, workspaceId, timeoutMs, instanceId } = {}) {
  return dswRequest({
    action: 'GetInstanceShutdownTimer',
    method: 'GET',
    path: instancePath(instanceId, { suffix: 'shutdowntimer' }),
    credentials, regionId, workspaceId, timeoutMs,
  });
}

/**
 * ListInstanceStatistics —— `GET /api/v2/instancestatistics`
 *
 * 实测（2026-12-03）：必须用**复数** `WorkspaceIds`，否则 400 MissingWorkspaceIds；
 * 带上后返回 `{Statistics: {200001: {Running: 1, Stopped: 1, Total: 2}}}`。
 * 所以在「ListInstances 返回 0 条」的情况下，这里仍能看出工作空间里有 2 个实例。
 */
export function listInstanceStatistics({
  credentials, regionId, workspaceId, timeoutMs, workspaceIds,
} = {}) {
  const ws = workspaceIds ?? workspaceId ?? DEFAULT_WORKSPACE_ID;
  return dswRequest({
    action: 'ListInstanceStatistics',
    method: 'GET',
    path: '/api/v2/instancestatistics',
    query: { WorkspaceIds: Array.isArray(ws) ? ws.join(',') : String(ws) },
    credentials, regionId, workspaceId, timeoutMs,
  });
}

/* ══════════════════════════════════════════════════════════════
 * 写操作（有副作用）—— 全部 `(dryRun, opts)` 签名
 *
 * 约定：
 *   · dryRun 是**第一个**可选参数。`true` 时只返回 {method,url,body}，不调用 fetch。
 *     第一个参数传对象时会被当作 opts 处理（dryRun=false），这只是便利写法。
 *   · 不做自动重试：停/删类操作重试没有意义（第一次可能已成功），
 *     而且会把「已经停下」的实例再停一遍，掩盖真实的失败点。
 *   · 参数校验在 dryRun 之前做，所以干跑同样能暴露「阈值填错」这类问题。
 * ══════════════════════════════════════════════════════════════ */

/** 支持 `fn(true, opts)` 与 `fn(opts)` 两种写法 */
function splitDryRun(dryRun, opts) {
  if (typeof dryRun === 'object' && dryRun !== null) return { dryRun: false, opts: dryRun };
  return { dryRun: dryRun === true, opts: opts || {} };
}

/**
 * CreateIdleInstanceCuller —— `POST /api/v2/instances/{InstanceId}/idleinstanceculler`
 *
 * 给实例挂上「闲置自动停止」。body 字段（服务端接受的 PascalCase，已实测路径可用）：
 *   CpuPercentThreshold / GpuPercentThreshold / MaxIdleTimeInMinutes
 * 入参用 camelCase，函数内做映射。
 *
 * @param {boolean} [dryRun=false]
 * @param {object} opts
 * @param {string} opts.instanceId
 * @param {number} opts.cpuPercentThreshold   0-100
 * @param {number} opts.gpuPercentThreshold   0-100
 * @param {number} opts.maxIdleTimeInMinutes  >0，单位分钟
 */
export function createIdleInstanceCuller(dryRun, opts) {
  const { dryRun: isDry, opts: o } = splitDryRun(dryRun, opts);
  const { instanceId, credentials, regionId, workspaceId, timeoutMs } = o;
  const cpu = Number(o.cpuPercentThreshold);
  const gpu = Number(o.gpuPercentThreshold);
  const maxIdle = Number(o.maxIdleTimeInMinutes);

  const bad = [];
  if (!Number.isFinite(cpu) || cpu < 0 || cpu > 100) bad.push('cpuPercentThreshold 需为 0-100');
  if (!Number.isFinite(gpu) || gpu < 0 || gpu > 100) bad.push('gpuPercentThreshold 需为 0-100');
  if (!Number.isFinite(maxIdle) || maxIdle <= 0) bad.push('maxIdleTimeInMinutes 需为正整数分钟');
  if (bad.length) {
    return Promise.resolve(result({
      ok: false,
      code: 'InvalidArgument',
      error: bad.join('；'),
      hint: '任意一项不合法就整条不发：DSW 对半对的 culler 配置会直接建出来，反而更危险',
    }));
  }

  return dswRequest({
    action: 'CreateIdleInstanceCuller',
    method: 'POST',
    path: instancePath(instanceId, { suffix: 'idleinstanceculler' }),
    body: {
      CpuPercentThreshold: cpu,
      GpuPercentThreshold: gpu,
      MaxIdleTimeInMinutes: Math.round(maxIdle),
    },
    credentials, regionId, workspaceId, timeoutMs,
    dryRun: isDry,
  });
}

/**
 * DeleteIdleInstanceCuller —— `DELETE /api/v2/instances/{InstanceId}/idleinstanceculler`
 * 删掉闲置保护后，实例闲置多久都不会被自动停止（等于放弃省钱保护）。
 */
export function deleteIdleInstanceCuller(dryRun, opts) {
  const { dryRun: isDry, opts: o } = splitDryRun(dryRun, opts);
  return dswRequest({
    action: 'DeleteIdleInstanceCuller',
    method: 'DELETE',
    path: instancePath(o.instanceId, { suffix: 'idleinstanceculler' }),
    credentials: o.credentials, regionId: o.regionId, workspaceId: o.workspaceId, timeoutMs: o.timeoutMs,
    dryRun: isDry,
  });
}

/**
 * StopInstance —— `PUT /api/v2/instances/{InstanceId}/stop`
 * 停机不销毁，数据和磁盘保留；但**正在跑的任务会被中断**。
 */
export function stopInstance(dryRun, opts) {
  const { dryRun: isDry, opts: o } = splitDryRun(dryRun, opts);
  return dswRequest({
    action: 'StopInstance',
    method: 'PUT',
    path: instancePath(o.instanceId, { suffix: 'stop' }),
    credentials: o.credentials, regionId: o.regionId, workspaceId: o.workspaceId, timeoutMs: o.timeoutMs,
    dryRun: isDry,
  });
}

/**
 * StartInstance —— `PUT /api/v2/instances/{InstanceId}/start`
 * 启动意味着开始计费；且实例 id 形态不合法时服务端先报 `ValidationError: Id is illegal.`（实测）。
 */
export function startInstance(dryRun, opts) {
  const { dryRun: isDry, opts: o } = splitDryRun(dryRun, opts);
  return dswRequest({
    action: 'StartInstance',
    method: 'PUT',
    path: instancePath(o.instanceId, { suffix: 'start' }),
    credentials: o.credentials, regionId: o.regionId, workspaceId: o.workspaceId, timeoutMs: o.timeoutMs,
    dryRun: isDry,
  });
}

/**
 * DeleteInstance —— `DELETE /api/v2/instances/{InstanceId}`
 *
 * ⚠️ **不可恢复**：DSW 实例删除后，工作目录（/mnt/workspace）与系统盘一起消失，
 * 没有回收站、没有撤销接口、也没有 API 层的软删除。本函数不会做任何二次确认
 * 或「保护期」——**调用方必须自己完成二次确认**（例如先跑 dryRun 展示目标、
 * 打印 InstanceName、要求用户输入实例名确认、或把删除放进需要审批的队列）。
 * 这里只保证：不会自动重试，dryRun 时不发请求。
 */
export function deleteInstance(dryRun, opts) {
  const { dryRun: isDry, opts: o } = splitDryRun(dryRun, opts);
  return dswRequest({
    action: 'DeleteInstance',
    method: 'DELETE',
    path: instancePath(o.instanceId),
    credentials: o.credentials, regionId: o.regionId, workspaceId: o.workspaceId, timeoutMs: o.timeoutMs,
    dryRun: isDry,
  });
}

/**
 * CreateInstanceShutdownTimer —— `POST /api/v2/instances/{InstanceId}/shutdowntimer`
 *
 * 定时关机：到点自动 stop（比「闲置多久才停」更确定，适合跑批）。
 * body: `{ DueTime }`，ISO8601 UTC。
 *
 * @param {boolean} [dryRun=false]
 * @param {{instanceId: string, dueTime: string}} opts
 */
export function createInstanceShutdownTimer(dryRun, opts) {
  const { dryRun: isDry, opts: o } = splitDryRun(dryRun, opts);
  const due = o.dueTime;
  const ts = due ? Date.parse(due) : NaN;
  if (!Number.isFinite(ts)) {
    return Promise.resolve(result({
      ok: false,
      code: 'InvalidArgument',
      error: 'dueTime 需为可解析的时间（ISO8601，如 2026-12-04T02:00:00Z）',
      hint: '服务端收的是 UTC 时间；本地时区要自己换算，否则会差 8 小时',
    }));
  }
  return dswRequest({
    action: 'CreateInstanceShutdownTimer',
    method: 'POST',
    path: instancePath(o.instanceId, { suffix: 'shutdowntimer' }),
    body: { DueTime: new Date(ts).toISOString() },
    credentials: o.credentials, regionId: o.regionId, workspaceId: o.workspaceId, timeoutMs: o.timeoutMs,
    dryRun: isDry,
  });
}

/** DeleteInstanceShutdownTimer —— `DELETE /api/v2/instances/{InstanceId}/shutdowntimer`（取消定时关机） */
export function deleteInstanceShutdownTimer(dryRun, opts) {
  const { dryRun: isDry, opts: o } = splitDryRun(dryRun, opts);
  return dswRequest({
    action: 'DeleteInstanceShutdownTimer',
    method: 'DELETE',
    path: instancePath(o.instanceId, { suffix: 'shutdowntimer' }),
    credentials: o.credentials, regionId: o.regionId, workspaceId: o.workspaceId, timeoutMs: o.timeoutMs,
    dryRun: isDry,
  });
}
