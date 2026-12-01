/**
 * 阿里云 OpenAPI RPC 签名（HMAC-SHA1）—— 零依赖实现。
 *
 * 为什么不直接用 `@alicloud/pop-core`：
 *   1. 项目目前只有 @kubernetes/client-node 一个重依赖，为一个签名算法再引一套 SDK 不划算；
 *   2. 签名算法是公开且稳定的（RPC 风格，2014 年至今未变），自己写 60 行即可；
 *   3. 自写可以用官方 SDK 交叉验证（见 __tests__），比"相信库"更可信。
 *
 * 算法（阿里云 RPC 签名 v1.0）：
 *   1. 所有请求参数（含公共参数）按 key 升序排列
 *   2. 每个 key / value 做 RFC3986 编码（encodeURIComponent 的变体：! ' ( ) * 也要编码）
 *   3. 拼成 `GET&%2F&` + percentEncode(规范化查询串)
 *   4. Signature = Base64(HMAC-SHA1(AccessKeySecret + "&", StringToSign))
 *   5. 最终查询串追加 `&Signature=` + percentEncode(Signature)
 *
 * ⚠️ 三个常见的翻车点（都会返回 InvalidSignature，且报错不指向原因）：
 *   · 空格要编码成 %20（不是 +）
 *   · `! ' ( ) *` 必须编码（encodeURIComponent 不会）
 *   · StringToSign 里的 `/` 要编码成 %2F，而查询串本身不编码
 */
import { createHmac } from 'node:crypto';

/** RFC3986 编码：在 encodeURIComponent 基础上补编码 ! ' ( ) * */
export function percentEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/**
 * 生成签名查询串。
 *
 * @param {object} params 业务参数 + 公共参数（不含 Signature）
 * @param {{ method?: string, accessKeySecret: string }} opts
 * @returns {string} 可直接拼到 URL 后面的查询串（含 Signature）
 */
export function signRpcRequest(params, { method = 'GET', accessKeySecret } = {}) {
  if (!accessKeySecret) throw new Error('accessKeySecret 必填');
  const keys = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null)
    .sort();

  const canonical = keys
    .map((k) => `${percentEncode(k)}=${percentEncode(params[k])}`)
    .join('&');

  const stringToSign = `${method.toUpperCase()}&${percentEncode('/')}&${percentEncode(canonical)}`;
  const signature = createHmac('sha1', `${accessKeySecret}&`)
    .update(stringToSign, 'utf8')
    .digest('base64');

  return `${canonical}&Signature=${percentEncode(signature)}`;
}

/** 公共参数（每个请求都要带） */
export function commonParams({ action, version, accessKeyId, regionId, securityToken, extra } = {}) {
  const params = {
    Action: action,
    Version: version,
    Format: 'JSON',
    AccessKeyId: accessKeyId,
    SignatureMethod: 'HMAC-SHA1',
    SignatureVersion: '1.0',
    SignatureNonce: cryptoRandomNonce(),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    ...(regionId ? { RegionId: regionId } : {}),
    ...(securityToken ? { SecurityToken: securityToken } : {}),
    ...(extra || {}),
  };
  return params;
}

/** 32 位十六进制随机串（阿里云要求每次请求唯一） */
function cryptoRandomNonce() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
