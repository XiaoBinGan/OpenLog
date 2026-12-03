/**
 * PAI-DSW 客户端入口。
 *
 * 历史上这个文件自己实现了一套 RPC 签名（query 带 Signature）。
 * 实测发现 pai-dsw 用的是 **V3 签名（ACS3-HMAC-SHA256）+ ROA 风格**，
 * RPC 签名打过去会返回 `InvalidAction.NotFound`，报错说「api is not found」——
 * 看起来像接口不存在，实际是签名风格不对。
 *
 * 完整实现已迁到 `./dsw.js`（含 dryRun、WorkspaceId 注入、percentEncode、错误映射、
 * 以及 15 个接口的实测记录）。这里保留薄转导出，理由：
 *   · `server/routes/cloud.js` 已经在 import 这里的 listInstances / getIdleInstanceCuller
 *   · 两个函数的参数键与 dsw.js 完全兼容（{credentials, regionId, instanceId}）
 *   · 删文件会让调用方改 import，收益为零
 *
 * ⚠️ 不要在这里再写 RPC 签名实现 —— 那是已经验证走不通的路径。
 */
export * from './dsw.js';
