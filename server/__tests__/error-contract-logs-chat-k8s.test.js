/**
 * 统一错误契约：logs / chat / assistant-memory / k8s* 的 5xx 形状（本轮改动）
 *
 * 契约（与 server/index.js 的 P2-6 同一份）：
 *   `{ error: '<中文>', code: '<PREFIX>_<WHAT>', detail?: '<摘要>' }`
 *   · `error`   —— 中文可读文案（前端直接 toast；**必须**能给人看）
 *   · `code`    —— 稳定标识，客户端据此分支（LOGS_* / CHAT_* / MEMORY_* / K8S_*）
 *   · `detail`  —— `errorMessage(err)` 的摘要：单行、≤200 字、**绝不含 stack**
 *   · 状态码不变；业务逻辑不变
 *
 * 另外单独钉 `k8s-ops.js` 的路由级错误中间件：它在**全局中间件之前**接管
 * `/api/k8s/ops/*` 的 body 解析错误，所以 `INVALID_JSON` / `PAYLOAD_TOO_LARGE`
 * 这两个 code 必须在这里补上（否则同一个「请求体写错」在 ops 路由上少一个 code）。
 *
 * 两段：
 *   1. 运行时：真的打这些端点，让它们各自 5xx，断言响应体形状；
 *   2. 源码：扫 7 个文件里的每一条 `res.status(5xx).json(...)`，确保没有漏网的裸 `{ error }`。
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ── 可变测试状态（vi.mock 工厂会提升，用 vi.hoisted）──────────────────
const h = vi.hoisted(() => ({
  /** 让 db 层的两个读入口都抛错（logs/history 的 500 分支） */
  dbError: null,
  /** 让 getDb().run() 抛错（DELETE logs/history 的 500 分支） */
  dbRunError: null,
  /** fs 三个入口的注入错误（assistant-memory 的 500 分支） */
  fsErrors: { readdirSync: null, writeFileSync: null, unlinkSync: null },
  /** 工具执行器抛的错误（chat/tool-retry 的 500 分支） */
  toolError: null,
}));

// logs.js 只从 db 层取这两个函数：换成可控假实现
vi.mock('../db/index.js', () => ({
  listLogRecords: async () => {
    if (h.dbError) throw h.dbError;
    return [];
  },
  getDb: () => ({
    run: async () => {
      if (h.dbRunError) throw h.dbRunError;
      return { changes: 0 };
    },
  }),
}));

// 模型客户端：构造出来就让它调用失败（logs/analyze、logs/fix 的 500 分支）
vi.mock('openai', () => ({
  default: class FakeOpenAI {
    constructor() {
      this.chat = {
        completions: {
          create: async () => {
            const err = new Error('connect ECONNREFUSED 127.0.0.1:11434');
            err.code = 'ECONNREFUSED';
            throw err;
          },
        },
      };
    }
  },
}));

const { default: createLogsRouter } = await import('../routes/logs.js');
const { default: createChatRouter } = await import('../routes/chat.js');
const { default: memoryRouter } = await import('../routes/assistant-memory.js');
const { default: createK8sRouter } = await import('../routes/k8s.js');
const { createK8sUsageRouter } = await import('../routes/k8s-usage.js');
const { createK8sAlertsRouter } = await import('../routes/k8s-alerts.js');
const { createK8sOpsRouter } = await import('../routes/k8s-ops.js');

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ── 小工具 ────────────────────────────────────────────────────────
/** 起一个只挂一条路由的临时 app（每个用例独立，避免互相污染状态） */
async function withApp(router, { json = true } = {}) {
  const app = express();
  if (json) app.use(express.json());
  app.use(router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    async request(pathname, init = {}) {
      const res = await fetch(`${base}${pathname}`, init);
      const text = await res.text();
      let body;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = undefined;
      }
      return { status: res.status, text, body, headers: res.headers };
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

function jsonPost(payload) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  };
}

/** 5xx 响应体必须满足契约；返回 body 便于继续断言 */
function expectErrorContract(body, prefix, { status } = {}) {
  expect(body, '5xx 必须是 JSON 对象').toBeTypeOf('object');
  expect(typeof body.error, 'error 必须是字符串').toBe('string');
  // 中文：前端把它直接放进 toast，英文原文只能出现在 detail 里
  expect(body.error).toMatch(/[\u4e00-\u9fa5]/);
  expect(body.error.trim()).not.toBe('');
  // 稳定 code：大写下划线，且带本域前缀
  expect(body.code).toMatch(/^[A-Z][A-Z0-9_]+$/);
  expect(body.code.startsWith(prefix), `code ${body.code} 应以 ${prefix} 开头`).toBe(true);
  // 绝不能把内部细节泄漏出去
  const raw = JSON.stringify(body);
  expect(raw).not.toContain('node:internal');
  expect(raw).not.toMatch(/\\n\s+at\s/);
  expect(body).not.toHaveProperty('stack');
  if (body.detail !== undefined) {
    expect(typeof body.detail).toBe('string');
    expect(body.detail.length).toBeLessThanOrEqual(200);
    expect(body.detail).not.toMatch(/\n\s+at\s/);
    expect(body.detail).not.toContain('node:internal');
  }
  if (status !== undefined) expect(body.code).toBeTruthy();
  return body;
}

beforeAll(() => {
  // 演示模式会把写操作短路成 409，本轮断言的是真实分支
  delete process.env.OPENLOG_DEMO;
});

afterEach(() => {
  h.dbError = null;
  h.dbRunError = null;
  h.fsErrors = { readdirSync: null, writeFileSync: null, unlinkSync: null };
  h.toolError = null;
  vi.restoreAllMocks();
});

// ── 1. logs.js ───────────────────────────────────────────────────
describe('logs.js 的 5xx 契约', () => {
  it('GET /api/logs/history 读库失败 → 500 + LOGS_HISTORY_FAILED', async () => {
    h.dbError = new Error('SQLITE_ERROR: no such table: log_records');
    const app = await withApp(createLogsRouter({
      logs: [], ensureSettings: () => ({}), saveLog: () => {}, broadcast: () => {},
    }));
    try {
      const res = await app.request('/api/logs/history');
      expect(res.status).toBe(500);
      const body = expectErrorContract(res.body, 'LOGS_');
      expect(body.code).toBe('LOGS_HISTORY_FAILED');
      // 原始报错进 detail（排障要靠它），但只允许摘要
      expect(String(body.detail)).toContain('log_records');
      expect(res.headers.get('content-type')).toContain('application/json');
    } finally {
      await app.close();
    }
  });

  it('DELETE /api/logs/history 清理失败 → 500 + LOGS_HISTORY_DELETE_FAILED', async () => {
    h.dbRunError = new Error('database is locked');
    const app = await withApp(createLogsRouter({
      logs: [], ensureSettings: () => ({ logPersistenceMaxAge: 7 }), saveLog: () => {}, broadcast: () => {},
    }));
    try {
      const res = await app.request('/api/logs/history', { method: 'DELETE' });
      expect(res.status).toBe(500);
      const body = expectErrorContract(res.body, 'LOGS_');
      expect(body.code).toBe('LOGS_HISTORY_DELETE_FAILED');
      expect(String(body.detail)).toContain('locked');
    } finally {
      await app.close();
    }
  });

  it('POST /api/logs/analyze 模型不可达 → 500 + LOGS_ANALYZE_FAILED（error 是中文人话）', async () => {
    const app = await withApp(createLogsRouter({
      logs: [], ensureSettings: () => ({}), saveLog: () => {}, broadcast: () => {},
    }));
    try {
      const res = await app.request('/api/logs/analyze', jsonPost({ logs: [] }));
      expect(res.status).toBe(500);
      const body = expectErrorContract(res.body, 'LOGS_');
      expect(body.code).toBe('LOGS_ANALYZE_FAILED');
      // 已知失败类型保留原有中文文案（前端一直按它提示）
      expect(body.error).toContain('API 服务器');
      // ECONNREFUSED 这类诊断信息不丢，只是挪到 detail
      expect(String(body.detail)).toContain('ECONNREFUSED');
    } finally {
      await app.close();
    }
  });

  it('POST /api/logs/fix 模型不可达 → 500 + LOGS_FIX_FAILED', async () => {
    const app = await withApp(createLogsRouter({
      logs: [], ensureSettings: () => ({}), saveLog: () => {}, broadcast: () => {},
    }));
    try {
      const res = await app.request('/api/logs/fix', jsonPost({ errorLog: 'boom' }));
      expect(res.status).toBe(500);
      const body = expectErrorContract(res.body, 'LOGS_');
      expect(body.code).toBe('LOGS_FIX_FAILED');
    } finally {
      await app.close();
    }
  });
});

// ── 2. chat.js ───────────────────────────────────────────────────
describe('chat.js 的 5xx 契约', () => {
  it('POST /api/chat/tool-retry 执行器抛错 → 500 + CHAT_TOOL_RETRY_FAILED', async () => {
    const app = await withApp(createChatRouter({
      ensureSettings: () => ({}),
      buildAssistantContext: () => '',
      executeAssistantTool: async () => { throw new Error('docker daemon 不可达: ECONNREFUSED'); },
    }));
    try {
      const res = await app.request('/api/chat/tool-retry', jsonPost({ tool: 'docker_list', args: {} }));
      expect(res.status).toBe(500);
      const body = expectErrorContract(res.body, 'CHAT_');
      expect(body.code).toBe('CHAT_TOOL_RETRY_FAILED');
      expect(String(body.detail)).toContain('ECONNREFUSED');
      // 原有字段保留（前端用它显示耗时）
      expect(typeof body.durationMs).toBe('number');
    } finally {
      await app.close();
    }
  });
});

// ── 3. assistant-memory.js ───────────────────────────────────────
describe('assistant-memory.js 的 5xx 契约', () => {
  const seed = (err) => {
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => { throw err; });
  };

  it('GET /api/assistant/memory 读目录失败 → 500 + MEMORY_LIST_FAILED', async () => {
    seed(new Error('EACCES: permission denied, scandir /srv/assistant_memory'));
    const app = await withApp(memoryRouter);
    try {
      const res = await app.request('/api/assistant/memory');
      expect(res.status).toBe(500);
      const body = expectErrorContract(res.body, 'MEMORY_');
      expect(body.code).toBe('MEMORY_LIST_FAILED');
      expect(String(body.detail)).toContain('EACCES');
    } finally {
      await app.close();
    }
  });

  it('POST /api/assistant/memory 写盘失败 → 500 + MEMORY_WRITE_FAILED', async () => {
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error('ENOSPC: no space left on device'); });
    const app = await withApp(memoryRouter);
    try {
      const res = await app.request('/api/assistant/memory', jsonPost({ name: 'contract-check', content: 'x' }));
      expect(res.status).toBe(500);
      const body = expectErrorContract(res.body, 'MEMORY_');
      expect(body.code).toBe('MEMORY_WRITE_FAILED');
      expect(String(body.detail)).toContain('ENOSPC');
    } finally {
      await app.close();
    }
  });

  it('DELETE /api/assistant/memory/:name 删盘失败 → 500 + MEMORY_DELETE_FAILED', async () => {
    vi.spyOn(fs, 'existsSync').mockImplementation(() => true);
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw new Error('EPERM: operation not permitted'); });
    const app = await withApp(memoryRouter);
    try {
      const res = await app.request('/api/assistant/memory/contract-check', { method: 'DELETE' });
      expect(res.status).toBe(500);
      const body = expectErrorContract(res.body, 'MEMORY_');
      expect(body.code).toBe('MEMORY_DELETE_FAILED');
      expect(String(body.detail)).toContain('EPERM');
    } finally {
      await app.close();
    }
  });
});

// ── 4. k8s*.js ──────────────────────────────────────────────────
describe('k8s 相关路由的 5xx 契约', () => {
  it('k8s.js GET /api/k8s/clusters 读配置失败 → 500 + K8S_*（中文 + detail）', async () => {
    const app = await withApp(createK8sRouter({
      ensureSettings: () => { throw new Error('settings.json is not readable'); },
      saveSettings: () => {},
    }));
    try {
      const res = await app.request('/api/k8s/clusters');
      expect(res.status).toBe(500);
      const body = expectErrorContract(res.body, 'K8S_');
      // 英文的上游/配置报错被补上中文前缀，原文进 detail
      expect(body.error).toContain('Kubernetes');
      expect(String(body.detail)).toContain('settings.json');
    } finally {
      await app.close();
    }
  });

  it('k8s-alerts.js 集群没有 kubeconfig → 502 + K8S_ALERTS_*', async () => {
    const app = await withApp(createK8sAlertsRouter({
      ensureSettings: () => ({ k8sClusters: [{ id: 'c1', name: '集群一' }] }),
      createClient: () => { throw new Error('should not be reached'); },
    }));
    try {
      const res = await app.request('/api/k8s/clusters/c1/warning-digest');
      expect(res.status).toBe(502);
      const body = expectErrorContract(res.body, 'K8S_');
      expect(body.code.startsWith('K8S_ALERTS_')).toBe(true);
      // 上游不可达的中文文案原样保留（前端/其他测试都按它断言）
      expect(body.error).toContain('kubeconfig');
    } finally {
      await app.close();
    }
  });

  it('k8s-usage.js 读配置失败 → 500 + K8S_USAGE_*', async () => {
    const app = await withApp(createK8sUsageRouter({
      ensureSettings: () => { throw new Error('EACCES: settings.json'); },
    }));
    try {
      const res = await app.request('/api/k8s/clusters/c1/usage');
      expect(res.status).toBe(500);
      const body = expectErrorContract(res.body, 'K8S_');
      expect(body.code.startsWith('K8S_USAGE_')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('k8s-ops.js 非法 JSON → 400 + INVALID_JSON（补上原来缺的 code）', async () => {
    // ⚠️ 关键：ops 路由自己挂了 `express.json({ limit: '256kb' })`（index.js 里也有一层，
    // 但这层才是生产上真正会先报错的那个 —— 它挂在**路由内部**，所以路由级错误中间件
    // 能接住它）。测试里不能再挂 app 级 json parser，否则解析错误在进入路由前就抛掉了。
    // 写开关默认关 → 闸门（在 body 解析之前）会先回 403，body 解析错误根本走不到
    process.env.OPENLOG_K8S_WRITE = '1';
    const app = await withApp(createK8sOpsRouter({
      ensureSettings: () => ({ k8sClusters: [] }),
    }), { json: false });
    try {
      const res = await app.request('/api/k8s/clusters/c1/workloads/default/deployments/web/scale', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{oops',
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(res.body).toEqual({ error: '请求体不是合法 JSON', code: 'INVALID_JSON' });
    } finally {
      delete process.env.OPENLOG_K8S_WRITE;
      await app.close();
    }
  });

  it('k8s-ops.js 超大 body → 413 + PAYLOAD_TOO_LARGE', async () => {
    // 写开关默认关 → 闸门（在 body 解析之前）会先回 403，body 解析错误根本走不到
    process.env.OPENLOG_K8S_WRITE = '1';
    const app = await withApp(createK8sOpsRouter({
      ensureSettings: () => ({ k8sClusters: [] }),
    }), { json: false });
    try {
      const res = await app.request('/api/k8s/clusters/c1/workloads/default/deployments/web/scale', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: `{"pad":"${'a'.repeat(256 * 1024)}"}`,
      });
      expect(res.status).toBe(413);
      expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
      expect(res.body.error).toContain('请求体');
    } finally {
      delete process.env.OPENLOG_K8S_WRITE;
      await app.close();
    }
  });
});

// ── 5. 源码契约：没有漏网的裸 `{ error }` 5xx ────────────────────
describe('源码契约：7 个文件的 5xx 分支都走统一形状', () => {
  const FILES = [
    ['logs.js', 'LOGS_'],
    ['chat.js', 'CHAT_'],
    ['assistant-memory.js', 'MEMORY_'],
    ['k8s.js', 'K8S_'],
    ['k8s-usage.js', 'K8S_'],
    ['k8s-alerts.js', 'K8S_'],
    ['k8s-ops.js', 'K8S_'],
  ];

  const sourceOf = (name) => fs.readFileSync(path.join(PROJECT_ROOT, 'server', 'routes', name), 'utf8');

  it('每条 res.status(5xx).json(...) 都是契约体（serverErrorBody / json5xx / 显式 code）', () => {
    for (const [name] of FILES) {
      const src = sourceOf(name);
      const re = /res\.status\((5\d\d)\)\.json\(/g;
      let match;
      let count = 0;
      while ((match = re.exec(src)) !== null) {
        count += 1;
        // 取这条语句的「尾巴」：到下一个 `});` 或 400 字符为止
        const tail = src.slice(match.index, match.index + 400);
        const contract = /serverErrorBody\(|json5xx\(/.test(tail) || /code:\s*'[A-Z][A-Z0-9_]*'/.test(tail);
        expect(contract, `${name} 的 res.status(${match[1]}) 没走统一错误契约`).toBe(true);
        // 绝不允许「裸 errorMessage」直接当 body
        expect(tail, `${name} 的 5xx 直接回了 { error: errorMessage(...) }`)
          .not.toMatch(/json\(\{\s*error:\s*errorMessage/);
      }
      if (count === 0) {
        // 有的文件把所有 5xx 都收敛进 sendError()：此时必须存在 5xx 分支映射（否则就是漏改）
        expect(src, `${name} 既没有字面 5xx 分支，也没有 5xx 映射`).toMatch(/if \(status >= 500\)/);
        // 契约体可以是 json5xx() helper，也可以是在 sendError 里内联拼 `{ error, code, detail? }`
        expect(src, `${name} 的 5xx 分支没有拼出 code`)
          .toMatch(/json5xx\(|code: stable/);
        expect(src, `${name} 缺少 5xx → code 映射表`).toMatch(/_5XX_CODE/);
      }
    }
  });

  it('每个文件都有把 5xx 映射成稳定 code 的地方，且前缀正确', () => {
    for (const [name, prefix] of FILES) {
      const src = sourceOf(name);
      const codes = src.match(new RegExp(`'${prefix}[A-Z0-9_]+'`, 'g')) || [];
      expect(codes.length, `${name} 缺少 ${prefix}* 错误码`).toBeGreaterThan(0);
      // 5xx helper 里不允许出现 stack（堆栈只进服务端日志）
      expect(src).not.toMatch(/res\.status\(5\d\d\)\.json\(\{[^}]*stack/);
    }
  });

  it('k8s-ops.js 的路由级中间件补齐了 INVALID_JSON / PAYLOAD_TOO_LARGE', () => {
    const src = sourceOf('k8s-ops.js');
    expect(src).toContain("'entity.parse.failed'");
    expect(src).toContain("code: 'INVALID_JSON'");
    expect(src).toContain("'entity.too.large'");
    expect(src).toContain("code: 'PAYLOAD_TOO_LARGE'");
  });

  it('detail 摘要实现统一：去掉堆栈行 + ≤200 字', () => {
    for (const [name] of FILES) {
      const src = sourceOf(name);
      expect(src, `${name} 缺少 detail 摘要实现`).toMatch(/ERROR_DETAIL_MAX|summarizeErrorDetail/);
    }
  });
});

afterAll(() => {
  // 恢复被打桩的 fs（vi.restoreAllMocks 已在 afterEach 做过，这里只是兜底）
  vi.restoreAllMocks();
});
