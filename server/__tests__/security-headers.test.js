/**
 * P2-3：安全响应头回归测试
 *
 * 243 实测（v1.7.1）：响应里缺 `X-Content-Type-Options` / `X-Frame-Options` /
 * `Content-Security-Policy` / `Referrer-Policy` / `Strict-Transport-Security`，
 * 却带着 `X-Powered-By: Express`。这里把「修好的状态」钉死，重点有三条：
 *
 *   1. 5 个安全头都在，`X-Powered-By` 不在；
 *   2. HSTS **只在 https** 下发 —— tailnet 是纯 http，无条件下发会让浏览器
 *      永久缓存 HSTS 并拒绝 http 访问，等于把人锁在门外；
 *   3. CSP 覆盖现有前端所需的来源（内联脚本/样式、ws、data:/blob:），
 *      否则页面会白屏 —— 这是「安全头不能打掉前端」的守门用例。
 *
 * 为什么要真的起服务：本项目的中间件栈有强顺序语义（cors → express.json →
 * 埋点 → gzip → 安全头 → 静态 → 路由），只测「中间件函数本身」测不出
 * body-parser 错误跳过安全头这类顺序缺陷（实测踩到过）。
 *
 * 与其它测试文件的端口隔离：本文件固定用 30977（dev）/ 30978（prod）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOKEN = 'security-headers-token';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const CLIENT_INDEX = path.join(PROJECT_ROOT, 'client', 'dist', 'index.html');
/** client/dist 是 gitignore 的构建产物：没有它时跳过「生产静态托管」那一组用例 */
const HAS_CLIENT_DIST = fs.existsSync(CLIENT_INDEX);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 起一个真实服务；返回 { proc, log }，log 是一个可读的日志缓冲对象 */
function spawnServer({ port, env = {} }) {
  const log = { text: '' };
  const proc = spawn('node', ['server/index.js'], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      OPENLOG_TOKEN: TOKEN,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => { log.text += d.toString(); });
  proc.stderr.on('data', (d) => { log.text += d.toString(); });
  return { proc, log };
}

/**
 * 等待服务就绪（含数据库就绪）。
 *
 * 只探「端口有应答」不够：端口被别的进程占着时，本次 spawn 的进程会 EADDRINUSE
 * 直接退出，而探测会命中那个陌生服务 —— 所有断言都会跑在错的对象上。
 * 所以先核对 /api/auth/token 返回的正是本次传入的 token。
 */
async function waitReady({ proc, log }, port, { needDb = true } = {}) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/auth/token`);
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        if (body.token !== TOKEN) {
          try { proc.kill('SIGKILL'); } catch { /* 已退出 */ }
          throw new Error(`端口 ${port} 上应答的服务不是本次启动的实例：\n${log.text}`);
        }
        if (!needDb) return;
        const health = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: AUTH }).catch(() => null);
        const hb = health && health.ok ? await health.json().catch(() => ({})) : {};
        if (hb.dbReady === true) return;
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('不是本次启动的实例')) throw err;
      /* 还没起来 */
    }
    await sleep(250);
  }
  try { proc.kill('SIGKILL'); } catch { /* 已退出 */ }
  throw new Error(`服务未能在 45s 内就绪:\n${log.text}`);
}

function stopServer(proc) {
  if (!proc) return;
  try { proc.kill('SIGTERM'); } catch { /* 已退出 */ }
  setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* 已退出 */ } }, 3000).unref?.();
}

/** 把 CSP 头解析成 `Map<指令, 来源数组>` */
function parseCsp(header) {
  const map = new Map();
  for (const part of String(header || '').split(';')) {
    const seg = part.trim();
    if (!seg) continue;
    const [name, ...sources] = seg.split(/\s+/);
    map.set(name, sources);
  }
  return map;
}

describe('安全响应头 — 常规响应（NODE_ENV=test，回环免鉴权）', () => {
  const PORT = 30977;
  const BASE = `http://127.0.0.1:${PORT}`;
  let proc;

  beforeAll(async () => {
    const started = spawnServer({ port: PORT });
    proc = started.proc;
    await waitReady(started, PORT);
  }, 60000);

  afterAll(() => stopServer(proc));

  it('5 个安全响应头全部存在且取值正确', async () => {
    const res = await fetch(`${BASE}/api/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    // 不能用 DENY：日志抽屉/文档预览是同源 iframe
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    // 现代浏览器已废弃，显式 0 避免旧浏览器错误拦截
    expect(res.headers.get('x-xss-protection')).toBe('0');
    expect(res.headers.get('content-security-policy')).toBeTruthy();
  });

  it('X-Powered-By 不再泄漏框架信息', async () => {
    const res = await fetch(`${BASE}/api/health`);
    expect(res.headers.get('x-powered-by')).toBeNull();
    // 兜底：整个响应头文本里也不该出现它（有的中间件会重新加回来）
    expect([...res.headers.keys()]).not.toContain('x-powered-by');
  });

  it('纯 http 请求不下发 HSTS（否则 tailnet 会被锁死）', async () => {
    const res = await fetch(`${BASE}/api/health`);
    expect(res.headers.get('strict-transport-security')).toBeNull();
  });

  it('X-Forwarded-Proto: https 时下发 HSTS', async () => {
    const res = await fetch(`${BASE}/api/health`, {
      headers: { ...AUTH, 'X-Forwarded-Proto': 'https' },
    });
    const hsts = res.headers.get('strict-transport-security');
    expect(hsts).toBeTruthy();
    expect(hsts).toMatch(/max-age=\d+/);
    // 故意不加 includeSubDomains：部署域名下可能还有 http 的内网子域
    expect(hsts).not.toContain('includeSubDomains');
  });

  it('CSP 指令齐全，且覆盖现有前端所需来源', async () => {
    const res = await fetch(`${BASE}/api/health`);
    const csp = parseCsp(res.headers.get('content-security-policy'));
    const sources = (name) => csp.get(name) || [];
    const has = (name, value) => expect(sources(name), `${name} 缺少 ${value}`).toContain(value);

    expect(csp.has('default-src')).toBe(true);
    has('default-src', "'self'");

    // Vite 产物里的内联启动脚本 / /api/docs 文档页
    has('script-src', "'self'");
    has('script-src', "'unsafe-inline'");

    // Tailwind 运行时样式 + React 内联 style
    has('style-src', "'self'");
    has('style-src', "'unsafe-inline'");

    has('img-src', "'self'");
    has('img-src', 'data:');
    has('img-src', 'blob:');

    // WebSocket（日志流/助手流式输出）+ 同源 API
    has('connect-src', "'self'");
    has('connect-src', 'ws:');
    has('connect-src', 'wss:');

    has('font-src', "'self'");
    has('font-src', 'data:');

    expect(sources('object-src')).toEqual(['\'none\'']);
    has('frame-ancestors', "'self'");

    // 文档页 / 导出预览依赖同源 + blob，不能被 object-src 误伤（object-src 只管 <object>）
    expect(csp.get('base-uri')).toBeTruthy();
  });

  it('CSP 没有被放宽成通配 / unsafe-eval', async () => {
    const res = await fetch(`${BASE}/api/health`);
    const csp = parseCsp(res.headers.get('content-security-policy'));
    const all = [...csp.entries()].flatMap(([, v]) => v);
    expect(all).not.toContain('*');
    expect(all).not.toContain('http:');
    expect(all).not.toContain('https:');
    // 前端没有 eval / new Function 调用，不需要给 eval 开口子
    expect(csp.get('script-src')).not.toContain("'unsafe-eval'");
  });

  it('错误响应（body-parser 400）同样带安全头', async () => {
    // 回归点：express.json 在安全头中间件之前执行，解析失败会直接跳错误中间件，
    // 实测 400 响应上曾经一个安全头都没有。
    const res = await fetch(`${BASE}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(res.headers.get('content-security-policy')).toBeTruthy();
    // 错误响应不该被缓存
    expect(res.headers.get('cache-control')).toContain('no-store');
  });

  it('404 JSON 也带安全头（中间件在路由之前）', async () => {
    const res = await fetch(`${BASE}/api/__no_such_endpoint__`);
    expect(res.status).toBe(404);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBeTruthy();
  });
});

describe.skipIf(!HAS_CLIENT_DIST)('安全响应头 — 生产模式静态托管', () => {
  const PORT = 30978;
  const BASE = `http://127.0.0.1:${PORT}`;
  let proc;

  beforeAll(async () => {
    const started = spawnServer({ port: PORT, env: { NODE_ENV: 'production' } });
    proc = started.proc;
    await waitReady(started, PORT);
  }, 60000);

  afterAll(() => stopServer(proc));

  it('SPA 深链仍返回 index.html，并带上安全头', async () => {
    // 深链由 app.get('*') 兜到 index.html —— 安全头中间件在它之前注册，
    // 所以静态托管出去的页面同样带这些头（曾经顺序放错就会漏）。
    const res = await fetch(`${BASE}/logs/deep/link`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('id="root"');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(res.headers.get('content-security-policy')).toBeTruthy();
    expect(res.headers.get('x-powered-by')).toBeNull();
    // index.html 决定引用哪个 hash 的 chunk，绝不能缓存
    expect(res.headers.get('cache-control')).toContain('no-cache');
  });

  it('静态资源（Vite 产物）也带 nosniff 与 CSP', async () => {
    // 任意一个真实存在的 assets 文件；没有就退回 favicon.svg
    const assetsDir = path.join(PROJECT_ROOT, 'client', 'dist', 'assets');
    const asset = fs.existsSync(assetsDir)
      ? fs.readdirSync(assetsDir).find((f) => f.endsWith('.js'))
      : null;
    const target = asset ? `/assets/${asset}` : '/favicon.svg';
    const res = await fetch(`${BASE}${target}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBeTruthy();
  });

  it('生产模式（真 https 反代）下 HSTS 仍然只跟随 X-Forwarded-Proto', async () => {
    const plain = await fetch(`${BASE}/api/health`, { headers: AUTH });
    expect(plain.headers.get('strict-transport-security')).toBeNull();
    const https = await fetch(`${BASE}/api/health`, {
      headers: { ...AUTH, 'X-Forwarded-Proto': 'https' },
    });
    expect(https.headers.get('strict-transport-security')).toBeTruthy();
  });
});
