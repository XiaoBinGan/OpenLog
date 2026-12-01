/**
 * PAI-DSW OpenAPI 客户端（RPC 风格，只依赖 fetch + 自写签名）。
 *
 * 端点规则：`pai-dsw.<regionId>.aliyuncs.com`（regional 产品，必须带区域）。
 * 版本固定 `2022-01-01`（由官方 SDK `@alicloud/pai-dsw20220101` 确认）。
 *
 * 错误处理原则：阿里云把"参数写错"和"权限不足"都返回 400，但 code 完全不同。
 * 这里把最常见的几类翻译成中文可操作提示 —— 否则用户只会看到 InvalidSignature
 * 而不知道该改什么（签名、AK、区域、版本，四种原因都返回这一个码）。
 */
import { signRpcRequest, commonParams } from './sign.js';

export const PAI_DSW_VERSION = '2022-01-01';
export const DEFAULT_TIMEOUT_MS = 8000;

/** 阿里云错误码 → 中文可操作提示 */
const ERROR_HINTS = {
  InvalidSignature: '签名不匹配。检查 AccessKeySecret 是否有空格、是否用了 STS 但漏传 SecurityToken',
  InvalidAccessKeyId: 'AccessKeyId 不存在或已被删除',
  InvalidAccessKeyIdNotFound: 'AccessKeyId 找不到，确认是否属于本账号',
  InvalidVersion: `Version 不被支持。PAI-DSW 需要 ${PAI_DSW_VERSION}`,
  InvalidRegionId: '区域 ID 不合法（例如应为 cn-wulanchabu）',
  Forbidden: '权限不足：该 AK 没有 pai-dsw 的对应权限',
  'Forbidden.RAM': '权限不足：RAM 策略里缺 pai-dsw 的 Action',
  Throttling: '请求过于频繁，请降低采集频率',
  ServiceUnavailable: '阿里云服务暂时不可用，稍后重试',
};

/** 把原始错误码翻译成中文；未知码原样返回 */
export function explainErrorCode(code) {
  return ERROR_HINTS[code] || null;
}

/**
 * 调用一个 PAI-DSW 的 Action。
 *
 * @param {object} opts
 * @param {string} opts.action 例如 'ListInstances'
 * @param {object} [opts.params] 业务参数
 * @param {{ accessKeyId: string, accessKeySecret: string, securityToken?: string }} opts.credentials
 * @param {string} opts.regionId 例如 'cn-wulanchabu'
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ok: boolean, status: number, body: any, error?: string, hint?: string, code?: string}>}
 */
export async function callPaiDsw({ action, params = {}, credentials, regionId, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (!credentials?.accessKeyId || !credentials?.accessKeySecret) {
    throw new Error('缺少 AccessKeyId / AccessKeySecret');
  }
  if (!regionId) throw new Error('缺少 regionId（例如 cn-wulanchabu）');

  const all = commonParams({
    action,
    version: PAI_DSW_VERSION,
    accessKeyId: credentials.accessKeyId,
    regionId,
    securityToken: credentials.securityToken,
    extra: params,
  });
  // 去掉空值：阿里云对空字符串参数会报 InvalidParameter
  for (const key of Object.keys(all)) {
    if (all[key] === undefined || all[key] === null || all[key] === '') delete all[key];
  }

  const query = signRpcRequest(all, { method: 'GET', accessKeySecret: credentials.accessKeySecret });
  const url = `https://pai-dsw.${regionId}.aliyuncs.com/?${query}`;

  let res;
  try {
    res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json' },
    });
  } catch (err) {
    const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      body: null,
      error: timeout ? `请求超时（${timeoutMs}ms）` : `网络错误：${err?.message || err}`,
    };
  }

  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 500) }; }

  if (res.ok) return { ok: true, status: res.status, body };

  const code = body?.Code || body?.code || null;
  return {
    ok: false,
    status: res.status,
    body,
    code,
    error: body?.Message || body?.message || `HTTP ${res.status}`,
    hint: code ? explainErrorCode(code) : null,
  };
}

/**
 * 便捷方法：列出 DSW 实例。
 * @param {{credentials: object, regionId: string, pageSize?: number, pageNumber?: number}} opts
 */
export async function listInstances({ credentials, regionId, pageSize = 100, pageNumber = 1 }) {
  return callPaiDsw({
    action: 'ListInstances',
    params: { PageSize: pageSize, PageNumber: pageNumber },
    credentials,
    regionId,
  });
}

/**
 * 便捷方法：读某个实例的闲置清理器配置。
 * 这是判断「这个实例有没有被保护」的唯一权威来源。
 */
export async function getIdleInstanceCuller({ credentials, regionId, instanceId }) {
  return callPaiDsw({
    action: 'GetIdleInstanceCuller',
    params: { InstanceId: instanceId },
    credentials,
    regionId,
  });
}
