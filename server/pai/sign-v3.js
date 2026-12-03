/**
 * 阿里云 ACS3-HMAC-SHA256 签名（V3）。
 *
 * 为什么需要这一套：`pai-dsw` 这类 2020 年后的新产品**不接受**老的 RPC 签名
 * （query 参数里带 `Signature=...`）—— 那种请求会返回 `InvalidAction.NotFound`，
 * 报错说「api is not found」，看起来像接口不存在，实际是签名风格不对。
 * 判据：API Explorer 的请求头里出现 `x-acs-accesskey-id` / `x-acs-version`，
 * 就说明走的是 V3（header 签名）。
 *
 * 算法（四步，全部确定性，可用固定向量测）：
 *   1. CanonicalRequest = METHOD \n URI \n Query \n Headers \n SignedHeaders \n HashedPayload
 *   2. StringToSign     = "ACS3-HMAC-SHA256" \n Hex(SHA256(CanonicalRequest))
 *   3. Signature        = Hex(HMAC-SHA256(AccessKeySecret, StringToSign))
 *   4. Authorization    = "ACS3-HMAC-SHA256 Credential=<AK>,SignedHeaders=<...>,Signature=<...>"
 *
 * 三个易错点：
 *   · CanonicalQueryString 里 key 与 value 都要 URI 编码，且按编码后的 key 排序
 *   · SignedHeaders 必须与 CanonicalHeaders 完全对应（多一个少一个都会 SignatureDoesNotMatch）
 *   · `x-acs-content-sha256` 必须是 body 的 SHA256；GET 空 body 时是空串的 hash
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';

/** RFC3986 编码（阿里云 V3 要求：! ' ( ) * 也要编码） */
export function uriEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

const sha256Hex = (data) => createHash('sha256').update(data, 'utf8').digest('hex');
const hmac256Hex = (key, data) => createHmac('sha256', key).update(data, 'utf8').digest('hex');

/** 空 body 的 SHA256（常量，省一次计算） */
export const EMPTY_SHA256 = sha256Hex('');

/**
 * 构造一个已签名的 V3 请求。
 *
 * @param {object} opts
 * @param {string} opts.action        Action 名，如 'ListInstances'
 * @param {string} opts.version       产品版本，如 '2022-01-01'
 * @param {string} opts.action        （必填）
 * @param {Record<string, string|number>} [opts.params]  业务参数（放 query）
 * @param {{accessKeyId:string, accessKeySecret:string, securityToken?:string}} opts.credentials
 * @param {string} opts.host          如 'pai-dsw.cn-wulanchabu.aliyuncs.com'
 * @param {string} [opts.method]      'GET' | 'POST'
 * @param {string} [opts.body]        POST 时的 body（JSON 字符串或 form）
 * @param {Record<string,string>} [opts.extraHeaders]
 * @param {Date}   [opts.now]         便于测试注入固定时间
 * @returns {{url: string, method: string, headers: Record<string,string>, body?: string}}
 */
export function signV3Request({
  action, version, params = {}, credentials, host, method = 'GET',
  body = '', extraHeaders = {}, now = new Date(),
  // ROA 风格要求 CanonicalURI 是真实路径（`/api/v2/instances`），不是 `/`。
  // RPC 风格才是 `/`。这个参数把两者统一：默认 `/` 保持 RPC 兼容，
  // ROA 调用时传 pathname。
  pathname = '/',
}) {
  if (!credentials?.accessKeyId || !credentials?.accessKeySecret) {
    throw new Error('缺少 AccessKeyId / AccessKeySecret');
  }
  if (!action || !version || !host) throw new Error('action / version / host 必填');

  // ── 查询串：按编码后的 key 排序，与参数顺序无关 ──
  const queryPairs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');

  // ── 必带 header ──
  const headers = {
    host,
    'x-acs-action': action,
    'x-acs-version': version,
    'x-acs-date': now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    'x-acs-signature-nonce': randomUUID(),
    'x-acs-content-sha256': body ? sha256Hex(body) : EMPTY_SHA256,
    ...(credentials.securityToken ? { 'x-acs-security-token': credentials.securityToken } : {}),
    ...extraHeaders,
  };

  // ── 规范化 header：name 小写、value trim、按 name 排序 ──
  const signedKeys = Object.keys(headers).map((k) => k.toLowerCase()).sort();
  const canonicalHeaders = signedKeys
    .map((k) => {
      const orig = Object.keys(headers).find((h) => h.toLowerCase() === k);
      return `${k}:${String(headers[orig]).trim()}`;
    })
    .join('\n');
  const signedHeaders = signedKeys.join(';');

  const canonicalUri = pathname.startsWith('/') ? pathname : `/${pathname}`;
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    `${canonicalHeaders}\n`,
    signedHeaders,
    headers['x-acs-content-sha256'],
  ].join('\n');

  const stringToSign = `ACS3-HMAC-SHA256\n${sha256Hex(canonicalRequest)}`;
  const signature = hmac256Hex(credentials.accessKeySecret, stringToSign);

  const authorization = `ACS3-HMAC-SHA256 Credential=${credentials.accessKeyId},`
    + `SignedHeaders=${signedHeaders},Signature=${signature}`;

  const url = `https://${host}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  return {
    url,
    method: method.toUpperCase(),
    headers: {
      ...headers,
      authorization,
      ...(body ? { 'content-type': extraHeaders['content-type'] || 'application/json' } : {}),
    },
    ...(body ? { body } : {}),
  };
}
