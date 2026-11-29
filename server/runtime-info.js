/**
 * runtime-info.js —— 「线上跑的到底是哪一版」与 gzip 判定。
 *
 * 为什么单独一个模块：这两样东西都要能被测试直接 import。
 * 从 `server/index.js` 导入会顺带启动 HTTP 服务、文件监听、DB 初始化
 * （实测测试输出里会看到 FSWatcher 与日志分析在跑）——单测不该付这个代价，
 * 也不该和其他用例抢端口。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** SSE 端点：一旦被 gzip 缓冲，token 就不再逐条吐出，助手会「生成完才一次性出现」。 */
export const SSE_PATH_PREFIXES = ['/api/chat', '/api/logs/stream', '/ws'];

/**
 * 哪些响应可以 gzip。
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export function shouldCompress(req, res) {
  const url = String(req?.originalUrl || req?.url || '');
  if (SSE_PATH_PREFIXES.some((prefix) => url.startsWith(prefix))) return false;
  const type = String(res?.getHeader?.('content-type') || '');
  if (type.includes('text/event-stream')) return false;
  return compression.filter(req, res);
}

/** 版本号取自 package.json —— 跟着镜像走，不手写（手写必然与 tag 漂移）。 */
export const APP_VERSION = (() => {
  try {
    const pkgPath = path.join(__dirname, '..', 'package.json');
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
})();

/** commit 允许构建期注入（Dockerfile 里 arg/env），未注入时为 null 而不是空串。 */
export const APP_COMMIT = String(process.env.OPENLOG_GIT_COMMIT || '').trim() || null;
