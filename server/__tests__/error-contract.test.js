/**
 * P2-6：统一错误契约回归测试
 *
 * 修的是什么（243 实测）：
 *   · `PUT /api/settings` 发非法 JSON → **HTML** 400（Express 默认错误页），
 *     前端 `apiFetch` 无条件 `JSON.parse` 这段 HTML，报成 `Unexpected token <`；
 *   · 未知 `/api/*` → 有 JSON 404，但缺稳定 `code`，客户端只能靠匹配中文文案；
 *   · 429 的文案已经是中文了，但形状不统一（没有 `code`）。
 *
 * 契约：`/api/*` 与 `/ws*` 一律 JSON `{ error, code?, detail? }`；
 * 非 API 路径（SPA 深链、静态资源）保持原有 HTML 行为，不被 JSON 化。
 *
 * 端口固定 30976，避免与其它测试文件互抢。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOKEN = 'error-contract-token';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function spawnServer({ port }) {
  const log = { text: '' };
  // 注意：不设 NODE_ENV=production —— 回环地址免鉴权，用例不必到处带 token
  const proc = spawn('node', ['server/index.js'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), OPENLOG_TOKEN: TOKEN },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => { log.text += d.toString(); });
  proc.stderr.on('data', (d) => { log.text += d.toString(); });
  return { proc, log };
}

/** 读 index.js 源码（做「契约写在源码里」的静态锁定用例） */
function readIndexSource() {
  return fs.readFileSync(path.join(PROJECT_ROOT, 'server', 'index.js'), 'utf8');
}

describe('统一错误契约（/api/* 一律 JSON）', () => {
  const PORT = 30976;
  const BASE = `http://127.0.0.1:${PORT}`;
  let proc;

  beforeAll(async () => {
    const started = spawnServer({ port: PORT });
    proc = started.proc;
    const deadline = Date.now() + 45000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${BASE}/api/auth/token`);
        if (res.ok) {
          const body = await res.json().catch(() => ({}));
          if (body.token !== TOKEN) {
            try { proc.kill('SIGKILL'); } catch { /* 已退出 */ }
            throw new Error(`端口 ${PORT} 上应答的服务不是本次启动的实例:\n${started.log.text}`);
          }
          const health = await fetch(`${BASE}/api/health`, { headers: AUTH }).catch(() => null);
          const hb = health && health.ok ? await health.json().catch(() => ({})) : {};
          if (hb.dbReady === true) { ready = true; break; }
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('不是本次启动的实例')) throw err;
      }
      await sleep(250);
    }
    if (!ready) {
      try { proc.kill('SIGKILL'); } catch { /* 已退出 */ }
      throw new Error(`服务未能在 45s 内就绪:\n${started.log.text}`);
    }
  }, 60000);

  afterAll(() => {
    try { proc.kill('SIGTERM'); } catch { /* 已退出 */ }
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* 已退出 */ } }, 3000).unref?.();
  });

  it('非法 JSON → 400 + INVALID_JSON（而不是 HTML）', async () => {
    const res = await fetch(`${BASE}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json(); // 解析失败会抛错，这本身就是断言
    // error 字段必须保留：前端 apiFetch 就是按它取文案的
    expect(body.error).toBe('请求体不是合法 JSON');
    expect(body.code).toBe('INVALID_JSON');
    // 4xx 允许带 detail（body-parser 的定位信息，对调用方有用）
    expect(String(body.detail || '')).toMatch(/JSON/i);
    // 错误响应不能被缓存
    expect(res.headers.get('cache-control')).toContain('no-store');
  });

  it('超大 body → 413 + PAYLOAD_TOO_LARGE', async () => {
    // express.json({ limit: '10mb' })：发 11MB 必被拒
    const payload = `{"pad":"${'a'.repeat(11 * 1024 * 1024)}"}`;
    const res = await fetch(`${BASE}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    expect(res.status).toBe(413);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json();
    expect(body.code).toBe('PAYLOAD_TOO_LARGE');
    expect(body.error).toContain('请求体');
  });

  it('未知 API → 404 JSON + NOT_FOUND，且带上方法与路径', async () => {
    const res = await fetch(`${BASE}/api/__no_such_endpoint__`);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json();
    expect(body.code).toBe('NOT_FOUND');
    expect(body.error).toContain('接口不存在');
    expect(body.error).toContain('GET');
    expect(body.error).toContain('/api/__no_such_endpoint__');
  });

  it('裸 /api 与 /ws 也是 JSON 404（不是 HTML 首页）', async () => {
    for (const p of ['/api', '/ws']) {
      const res = await fetch(`${BASE}${p}`);
      expect(res.status, p).toBe(404);
      expect(res.headers.get('content-type'), p).toContain('application/json');
      expect((await res.json()).code, p).toBe('NOT_FOUND');
    }
  });

  it('形近路径（/api-docs、/apifoo）不被当成 API 而 JSON 化', async () => {
    for (const p of ['/api-docs', '/apifoo']) {
      const res = await fetch(`${BASE}${p}`);
      const type = res.headers.get('content-type') || '';
      expect(type, p).not.toContain('application/json');
      expect(await res.text(), p).not.toContain('接口不存在');
    }
  });

  it('5xx 响应是 JSON，且不含 stack / 内部调用帧', async () => {
    // 这条路由会稳定抛错（containers 不是可迭代对象）→ 500
    const res = await fetch(`${BASE}/api/docker/logs/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(res.status).toBeLessThan(600);
    expect(res.headers.get('content-type')).toContain('application/json');
    const raw = await res.text();
    // 不能把堆栈泄漏给调用方（只该出现在服务端日志里）
    expect(raw).not.toMatch(/\n\s+at\s+\w/);
    expect(raw).not.toContain('node:internal');
    expect(raw).not.toContain('node_modules');
    const body = JSON.parse(raw);
    expect(body).not.toHaveProperty('stack');
  });

  it('非 API 路径不被 JSON 化（SPA 深链保持 HTML 行为）', async () => {
    const res = await fetch(`${BASE}/deep/link/page`);
    const type = res.headers.get('content-type') || '';
    expect(type).toContain('text/html');
    expect(await res.text()).not.toContain('"code":"NOT_FOUND"');
  });

  it('非 API 路径上的 body-parser 错误也不被 JSON 化', async () => {
    // 错误中间件只接管 /api 与 /ws；其余交回 Express 默认处理器（浏览器拿到错误页）
    const res = await fetch(`${BASE}/not-an-api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{broken',
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type') || '').toContain('text/html');
    expect(await res.text()).not.toContain('INVALID_JSON');
  });

  it('源码契约：5xx 分支只回固定文案，不拼 err.stack / err.message', () => {
    const src = readIndexSource();
    const start = src.indexOf('function buildApiErrorBody');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('app.use((err, req, res, next)', start);
    expect(end).toBeGreaterThan(start);
    const builder = src.slice(start, end);

    // 5xx → 固定文案 + INTERNAL_ERROR
    expect(builder).toContain("error: '服务器内部错误'");
    expect(builder).toContain("code: 'INTERNAL_ERROR'");
    // 整个错误体构造函数里都不该出现 stack
    expect(builder).not.toContain('stack');
    // 5xx 分支不能直接回传底层 err.message（可能含 SQL / 路径）
    const fiveHundred = builder.slice(builder.indexOf('if (status >= 500)'));
    const fiveHundredBody = fiveHundred.slice(0, fiveHundred.indexOf('if (status === 429)'));
    expect(fiveHundredBody).not.toContain('err.message');
  });

  it('源码契约：429 在错误路径上也是 JSON 结构（code: RATE_LIMITED）', () => {
    const src = readIndexSource();
    expect(src).toContain("code: 'RATE_LIMITED'");
    // 限流器自己的中文文案不要被重复改动（A 代理 v1.7.1 已改过）
    expect(src).toContain('请求过于频繁，请');
  });
});
