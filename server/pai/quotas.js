/**
 * 阿里云**配额中心**（quotas `2020-05-10`）客户端 —— 只用探明可用的接口。
 *
 * ── 协议：RPC，不是 V3 / ROA（实测） ─────────────────────────────────────
 * 请求形态是「查询串 = 表单体」：`Action=...&Version=2020-05-10&...&Signature=...`
 * 以 `application/x-www-form-urlencoded` POST 到全局域名 `quotas.aliyuncs.com`。
 * 判定依据（都实测过）：
 *   · `GET /?Action=ListProducts&...`            → 200，能拿数据（RPC 通了）
 *   · `POST /`（参数进 body）                    → 200，能拿数据
 *   · `GET /?Action=GetQuotaUtilizationOverview` → 403 `UnsupportedHTTPMethod`
 *     （该动作是 POST-only，GET 连参数校验都进不去 —— 说明它按 POST 定义）
 * 所以：**RPC 签名 + POST + form body**。不要用 sign-v3.js —— 那套 ACS3 header
 * 签名发给 quotas 会被当成缺签名参数，报错也指向不了原因。
 *
 * ── 域名 ────────────────────────────────────────────────────────────────
 * `quotas.aliyuncs.com` 是**全局**域名（官方元数据里所有 regionId 的 endpoint
 * 都是它）。传 `RegionId` 只是业务参数，不改变路由；`quotas.<region>.aliyuncs.com`
 * 这种地域域名对这两个接口会直接 503 ServiceUnavailable，不要用。
 *
 * ── 哪些接口真实可用（同一把 AK 全量扫过 31 个 action） ──────────────────
 *   ✅ ListProducts            200   （产品清单，含 PAI=`learn`、灵骏=`bccluster`）
 *   ✅ ListProductQuotas       200   （按产品列配额，支持 NextToken 翻页）
 *   ⛔ GetQuotaUtilizationOverview 400 `RAM.PERMISSION.DENIED`
 *        AccessDeniedDetail: NoPermissionType=ExplicitDeny,
 *        AuthAction=quotas:GetQuotaUtilizationOverview
 *   ⛔ ListQuotaUtilizationReport  400 `RAM.PERMISSION.DENIED`（同上，ExplicitDeny）
 *   ⛔ StartQuotaUtilizationReport 400 `RAM.PERMISSION.DENIED`（同上）
 *   其余 alarm / application / template 系列一律 ExplicitDeny。
 *
 * 注意「换 AK 重测」这件事的结论：**换了新 AK 依然 ExplicitDeny**。ExplicitDeny
 * 的含义是「有一条 deny 策略显式命中」，不是「策略还没授权」，所以靠换 AK 或
 * 加白名单都绕不过去，得改 RAM 策略（见 QUOTA_UTILIZATION_SUPPORT.fallback）。
 *
 * ── 一个坑：PAI 的配额不在 CommonQuota 分类下 ───────────────────────────
 * `ListProductQuotas{ProductCode:'learn'}` 会返回 400 `PARAMETER.ILLEGALL`
 * （和传一个不存在的产品码时**一模一样**，很容易误判成"PAI 没有配额"）。
 * 加 `QuotaCategory=FlowControl` 就正常了：TotalCount 7047，全是「接口流控配额」
 * （apiName + apiVersion + regionId 维度，指标落在 acs_quotas_flowcontrol）。
 * 也就是说 PAI 在配额中心里**没有 GPU/节点这类 CommonQuota**，只有流控。
 */
import { signRpcRequest, commonParams } from './sign.js';

export const QUOTAS_HOST = 'quotas.aliyuncs.com';
export const QUOTAS_VERSION = '2020-05-10';

/** 供应商错误码 → 归一化错误码。配额中心把权限失败散成好几种写法。 */
const FORBIDDEN_CODES = new Set([
  'RAM.PERMISSION.DENIED',
  'Forbidden.RAM',
  'NoPermission',
  'InvalidAccount.PermissionDenied',
]);

/** 归一化之后的权限错误码（调用方只需要认这一个） */
export const FORBIDDEN = 'Forbidden.RAM';

/** 网络层失败（DNS/超时/连接重置）的归一化错误码 */
export const NETWORK_ERROR = 'network_error';

/** 产品码：PAI 在配额中心叫 `learn`，灵骏叫 `bccluster`（实测 ListProducts 得出） */
export const PRODUCT_CODE = {
  pai: 'learn',
  lingjun: 'bccluster',
  ecs: 'ecs',
  cms: 'cms',
};

/**
 * 配额使用率三件套的**能力声明**。
 *
 * 探测结论写死在这里，是为了让上层（面板/健康检查）不用真发请求就知道要不要降级：
 * 这 3 个接口在当前账号上是 ExplicitDeny，且换 AK 无效（deny 策略命中）。
 * 真发请求也仍然会走 `getQuotaUtilizationOverview()` —— 万一哪天策略改了能自动恢复。
 */
export const QUOTA_UTILIZATION_SUPPORT = Object.freeze({
  supported: false,
  blockedBy: 'RAM.PERMISSION.DENIED',
  denyType: 'ExplicitDeny',
  actions: [
    'quotas:GetQuotaUtilizationOverview',
    'quotas:ListQuotaUtilizationReport',
    'quotas:StartQuotaUtilizationReport',
  ],
  /** 降级方案：用云监控的配额指标算使用率（cms.js 已实现） */
  fallback: {
    module: 'server/pai/cms.js',
    namespace: 'acs_pai_quota',
    metrics: [
      'QUOTA_GPU_ACCELERATOR_REQUEST', // 已分配卡数
      'QUOTA_GPU_ACCELERATOR_TOTAL', // 配额总卡数
      'QUOTA_GPU_ACCELERATOR_DUTTY_UTIL', // 配额 GPU 利用率
    ],
    howTo: 'utilization = QUOTA_GPU_ACCELERATOR_REQUEST / QUOTA_GPU_ACCELERATOR_TOTAL',
  },
  /** 真要打开，需要在 RAM 里放行（而不是换 AK） */
  toEnable: '给该 RAM 用户授予 AliyunQuotasReadOnlyAccess，并删掉命中的 deny 策略',
});

/** 探测日志：HTTP 状态 + 错误码，方便回溯“当初为什么这么写” */
export const QUOTAS_PROBE_LOG = Object.freeze([
  { action: 'ListProducts', http: 200, code: 'OK', note: '全局域名，无需 RegionId' },
  { action: 'ListProductQuotas', http: 200, code: 'OK', note: 'ProductCode=ecs / bccluster 正常' },
  { action: 'ListProductQuotas', http: 400, code: 'PARAMETER.ILLEGALL', note: 'ProductCode=learn 且 QuotaCategory 缺省' },
  { action: 'ListProductQuotas', http: 200, code: 'OK', note: 'ProductCode=learn&QuotaCategory=FlowControl' },
  { action: 'GetQuotaUtilizationOverview', http: 400, code: 'RAM.PERMISSION.DENIED', note: 'ExplicitDeny' },
  { action: 'ListQuotaUtilizationReport', http: 400, code: 'RAM.PERMISSION.DENIED', note: 'ExplicitDeny' },
  { action: 'StartQuotaUtilizationReport', http: 400, code: 'RAM.PERMISSION.DENIED', note: 'ExplicitDeny' },
  { action: 'GetProductQuota', http: 400, code: 'RAM.PERMISSION.DENIED', note: 'ImplicitDeny（ecs 除外，ecs 能过鉴权）' },
]);

/**
 * 调一个配额中心接口（RPC + POST form）。
 *
 * @param {object} opts
 * @param {string} opts.action                      如 'ListProductQuotas'
 * @param {Record<string, any>} [opts.params]       业务参数
 * @param {{accessKeyId:string, accessKeySecret:string, securityToken?:string}} opts.credentials
 * @param {string} [opts.regionId]                  可选；域名是全局的，一般不用传
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ok: true, status: number, body: any}
 *   | {ok: false, status?: number, code: string, vendorCode?: string, error: string, requestId?: string, denied?: object}>}
 */
export async function callQuotas({ action, params = {}, credentials, regionId, timeoutMs = 10000 }) {
  if (!action) throw new Error('action 必填');
  if (!credentials?.accessKeyId || !credentials?.accessKeySecret) {
    throw new Error('缺少 AccessKeyId / AccessKeySecret');
  }

  const all = commonParams({
    action,
    version: QUOTAS_VERSION,
    accessKeyId: credentials.accessKeyId,
    regionId,
    securityToken: credentials.securityToken,
    extra: params,
  });
  for (const k of Object.keys(all)) {
    if (all[k] === undefined || all[k] === null || all[k] === '') delete all[k];
  }
  // RPC 签名：签的是「method + 规范化查询串」，POST 时同一串直接当 form body
  const form = signRpcRequest(all, { method: 'POST', accessKeySecret: credentials.accessKeySecret });

  let res;
  try {
    res = await fetch(`https://${QUOTAS_HOST}/`, {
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

  if (!res.ok) return normalizeQuotasError(res.status, body);
  return { ok: true, status: res.status, body };
}

/**
 * 把阿里云的错误体归一化成 `{ok:false, code, vendorCode, error, requestId, denied}`。
 *
 * 关键点：权限失败一律归成 `Forbidden.RAM`，原始码留在 `vendorCode` 里 ——
 * 上层只想判断"是不是权限问题"时不用维护一张码表，排查时又没丢信息。
 *
 * @param {number} status
 * @param {any} body
 */
export function normalizeQuotasError(status, body) {
  const vendorCode = body?.Code;
  const detail = body?.AccessDeniedDetail;
  const forbidden = FORBIDDEN_CODES.has(vendorCode);

  const out = {
    ok: false,
    status,
    code: forbidden ? FORBIDDEN : (vendorCode || `HTTP_${status}`),
    error: body?.Message || `HTTP ${status}`,
    vendorCode,
    requestId: body?.RequestId,
    denied: detail
      ? {
        type: detail.NoPermissionType,
        action: detail.AuthAction,
        policyType: detail.PolicyType,
      }
      : undefined,
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

/** 把 ListProducts 的条目压成小对象 */
export function normalizeProduct(p = {}) {
  return {
    productCode: p.ProductCode,
    productName: p.ProductName,
    productNameEn: p.ProductNameEn,
    category: p.SecondCategoryName,
    categoryEn: p.SecondCategoryNameEn,
    dynamic: p.Dynamic,
    commonQuotaSupport: p.CommonQuotaSupport,
    flowControlSupport: p.FlowControlSupport,
    whiteListLabelQuotaSupport: p.WhiteListLabelQuotaSupport,
  };
}

/** 数字安全转 number（阿里云有时给字符串、有时给数字、有时给 null） */
const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * 把 ListProductQuotas 的条目压成小对象，并顺手算使用率。
 *
 * `usagePercent` 只在 TotalQuota > 0 时给值 —— 流控配额（FlowControl）没有
 * TotalUsage，硬算会得到 0%，那是假的。
 */
export function normalizeQuota(q = {}) {
  const totalQuota = num(q.TotalQuota);
  const totalUsage = num(q.TotalUsage);
  const usagePercent = totalQuota && totalQuota > 0 && totalUsage !== null
    ? Math.round((totalUsage / totalQuota) * 1000) / 10
    : null;

  return {
    quotaActionCode: q.QuotaActionCode,
    quotaName: q.QuotaName,
    productCode: q.ProductCode,
    quotaCategory: q.QuotaCategory,
    totalQuota,
    totalUsage,
    usagePercent,
    adjustable: q.Adjustable,
    consumable: q.Consumable,
    period: q.Period,
    expireTime: q.ExpireTime,
    dimensions: q.Dimensions ?? null,
    usageMetric: q.UsageMetric && Object.keys(q.UsageMetric).length ? q.UsageMetric : null,
    quotaArn: q.QuotaArn,
    description: q.QuotaDescription,
  };
}

/**
 * 拉全产品清单（自动翻页）。
 *
 * @returns {Promise<{ok:boolean, products:Array, totalCount?:number, pages:number, code?:string, error?:string}>}
 */
export async function listProducts({ credentials, maxPages = 10, timeoutMs } = {}) {
  const products = [];
  let token;
  let totalCount;
  let pages = 0;

  for (;;) {
    const r = await callQuotas({
      action: 'ListProducts',
      params: token ? { NextToken: token } : {},
      credentials,
      timeoutMs,
    });
    if (!r.ok) {
      return { ...r, ok: false, products, pages };
    }
    pages += 1;
    totalCount = num(r.body?.TotalCount) ?? totalCount;
    for (const p of r.body?.ProductInfo || []) products.push(normalizeProduct(p));
    token = r.body?.NextToken;
    if (!token || pages >= maxPages) break;
  }

  return { ok: true, products, totalCount, pages };
}

/**
 * 按产品列配额 —— **单页**。
 *
 * @param {object} opts
 * @param {string} opts.productCode    `learn`(PAI) / `bccluster`(灵骏) / `ecs` ...
 * @param {string} [opts.quotaCategory] 不传 = 服务端默认 CommonQuota；
 *                                      PAI 必须传 `FlowControl`，否则 400 PARAMETER.ILLEGALL
 * @param {number} [opts.maxResults]   服务端上限 100
 * @param {string} [opts.nextToken]
 * @param {string} [opts.regionId]
 */
export async function listProductQuotas({
  credentials, productCode, quotaCategory, maxResults = 100, nextToken, regionId, timeoutMs,
} = {}) {
  if (!productCode) {
    return { ok: false, code: 'MissingProductCode', error: 'productCode 必填', quotas: [] };
  }

  const params = { ProductCode: productCode, MaxResults: maxResults };
  if (quotaCategory) params.QuotaCategory = quotaCategory;
  if (nextToken) params.NextToken = nextToken;

  const r = await callQuotas({ action: 'ListProductQuotas', params, credentials, regionId, timeoutMs });
  if (!r.ok) return { ...r, quotas: [] };

  return {
    ok: true,
    quotas: (r.body?.Quotas || []).map(normalizeQuota),
    totalCount: num(r.body?.TotalCount),
    nextToken: r.body?.NextToken || null,
    maxResults: num(r.body?.MaxResults),
  };
}

/**
 * 按产品列配额 —— **自动翻页**，并给一份汇总。
 *
 * 灵骏（bccluster）目前只有网络类配额（网卡/子网/VPD/`q_cluster`），
 * 没有"GPU 节点数"这种配额 —— 别指望从这里拿算力容量。
 */
export async function collectProductQuotas({
  credentials, productCode, quotaCategory, maxResults = 100, maxPages = 20, regionId, timeoutMs,
} = {}) {
  const quotas = [];
  let token;
  let totalCount;
  let pages = 0;

  for (;;) {
    const r = await listProductQuotas({
      credentials, productCode, quotaCategory, maxResults, nextToken: token, regionId, timeoutMs,
    });
    if (!r.ok) return { ...r, ok: false, quotas, pages };
    pages += 1;
    quotas.push(...r.quotas);
    totalCount = r.totalCount ?? totalCount;
    token = r.nextToken;
    if (!token || pages >= maxPages) break;
  }

  return {
    ok: true,
    productCode,
    quotaCategory: quotaCategory || null,
    quotas,
    totalCount: totalCount ?? quotas.length,
    pages,
    summary: summarizeQuotas(quotas),
  };
}

/**
 * 配额表汇总：条数、有使用量数据的有几条、最高使用率。
 *
 * @param {Array<ReturnType<typeof normalizeQuota>>} quotas
 */
export function summarizeQuotas(quotas = []) {
  const withUsage = quotas.filter((q) => q.usagePercent !== null);
  const top = withUsage.slice().sort((a, b) => b.usagePercent - a.usagePercent)[0] || null;
  const byCategory = {};
  for (const q of quotas) {
    const k = q.quotaCategory || 'unknown';
    byCategory[k] = (byCategory[k] || 0) + 1;
  }
  return {
    count: quotas.length,
    measurable: withUsage.length,
    topUsage: top ? { quotaActionCode: top.quotaActionCode, usagePercent: top.usagePercent } : null,
    byCategory,
  };
}

/**
 * 配额使用率概览 —— **当前账号不可用**，详见 QUOTA_UTILIZATION_SUPPORT。
 *
 * 这里仍然真发请求（而不是直接返回假数据），原因：
 *   1. 万一哪天 RAM 策略改了，代码自动就能用，不用改一版；
 *   2. 失败时把 ExplicitDeny / AuthAction 原样带回，便于运维定位。
 *
 * @returns {Promise<{ok:false, code:string, error:string, requestId?:string, denied?:object,
 *   fallback?:object}|{ok:true, body:any}>}
 */
export async function getQuotaUtilizationOverview({ credentials, timeoutMs } = {}) {
  const r = await callQuotas({ action: 'GetQuotaUtilizationOverview', credentials, timeoutMs });
  if (r.ok) return r;
  return { ...r, fallback: QUOTA_UTILIZATION_SUPPORT.fallback };
}

/**
 * 使用率报告（分页） —— **当前账号不可用**，同上。
 */
export async function listQuotaUtilizationReport({
  credentials, maxResults = 100, nextToken, timeoutMs,
} = {}) {
  const params = { MaxResults: maxResults };
  if (nextToken) params.NextToken = nextToken;
  const r = await callQuotas({ action: 'ListQuotaUtilizationReport', params, credentials, timeoutMs });
  if (r.ok) {
    return {
      ok: true,
      reports: r.body?.QuotaUtilizationReports || r.body?.Reports || [],
      nextToken: r.body?.NextToken || null,
      totalCount: num(r.body?.TotalCount),
    };
  }
  return { ...r, reports: [], fallback: QUOTA_UTILIZATION_SUPPORT.fallback };
}
