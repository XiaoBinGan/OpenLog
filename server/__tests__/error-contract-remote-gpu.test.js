/**
 * server/__tests__/error-contract-remote-gpu.test.js
 *
 * 统一的 `/api/*` 错误契约（v1.7.2）：`{ error, code, detail? }`。
 *
 * 全局错误中间件只兜「未捕获」的异常；remote.js / gpu.js 里有 30+ 个
 * `try { … } catch (err) { res.status(500).json({ error: errorMessage(err) }) }`
 * 点位绕过了它 —— 英文底层信息进 `error`、没有 `code`，客户端无法分支。
 *
 * 这个文件逐点验证（每个 catch / result.error 分支至少一次）：
 *   1. 状态码没变（500/502/503 保持原值）；
 *   2. 响应含 `code`，且匹配 /^[A-Z][A-Z0-9_]+$/、带正确的前缀（REMOTE_ / GPU_）；
 *   3. `error` 是中文业务描述，不含堆栈痕迹（`at xxx (`）、`node:internal`、
 *      `ECONNREFUSED` 之类的底层码；
 *   4. `detail` 若存在，是 errorMessage() 的摘要且 ≤200 字（超长被截断）。
 *
 * 所有依赖（server/remote.js、server/gpu.js、SSH、openai）全部 mock —— 本文件
 * 永远不建真实连接、不读真实配置。
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';

// ─────────────────────────────────────────────────────────────
// mock 定义（vi.mock 会被提升，工厂里不引用外部变量）
// ─────────────────────────────────────────────────────────────
vi.mock('../demo/mode.js', () => ({
  isDemoMode: () => false,
  DEMO_DISABLED: { error: '演示模式下写操作已禁用', code: 'DEMO_DISABLED' },
}));
vi.mock('../demo/fixtures.js', () => ({}));

vi.mock('../remote.js', () => ({
  getServers: vi.fn(),
  addServer: vi.fn(),
  updateServer: vi.fn(),
  deleteServer: vi.fn(),
  connectServer: vi.fn(),
  disconnectServer: vi.fn(),
  testConnection: vi.fn(),
  listRemoteFiles: vi.fn(),
  readRemoteFile: vi.fn(),
  searchRemoteLogs: vi.fn(),
  readRemoteFileRaw: vi.fn(),
  writeRemoteFile: vi.fn(),
  remoteFileOp: vi.fn(),
  uploadRemoteFile: vi.fn(),
  initChunkedUpload: vi.fn(),
  uploadChunk: vi.fn(),
  completeChunkedUpload: vi.fn(),
  cancelChunkedUpload: vi.fn(),
  getRemoteSystemStats: vi.fn(),
  getServersWithEncryptedPasswords: vi.fn(),
  execRemoteCommand: vi.fn(),
  execShellCommand: vi.fn(),
}));

vi.mock('../gpu.js', () => ({
  getLocalGPUs: vi.fn(),
  getRemoteGPUs: vi.fn(),
  getGPUs: vi.fn(),
  getGPUSummary: vi.fn(() => ({})),
  buildRemoteGPUPayload: vi.fn(() => ({ devices: [], summary: {} })),
  loadGPUConfigs: vi.fn(() => []),
  saveGPUConfigs: vi.fn(),
  mergeGpuConfigs: vi.fn(() => []),
  maskGpuConfigs: vi.fn((v) => v),
}));

vi.mock('../gpu-host-ssh.js', () => ({ queryHostGpu: vi.fn(async () => []) }));
vi.mock('../gpu-mfu.js', () => ({ getRemoteMfu: vi.fn(async () => ({ available: false })) }));

// 安全策略：真实模块在加载时读 OPENLOG_ENABLE_REMOTE_EXEC，测试里要能走到 exec/shell 分支
vi.mock('../security/shell-command-policy.js', () => ({
  hasShellMetaChars: (c) => /[;`|&<>\n\r]|\$\(|\$\{/.test(String(c)),
  rejectUnlessRemoteExecEnabled: () => false,
  READONLY_COMMANDS: ['ls', 'cat', 'head', 'tail', 'grep', 'df', 'free', 'ps', 'uptime'],
  commandBaseName: (c) => String(c).trim().split(/\s+/)[0].split('/').pop(),
}));

// openai：只用来覆盖 aishell 的两个 5xx 分支
const openaiState = vi.hoisted(() => ({ create: null }));
vi.mock('openai', () => ({
  default: class FakeOpenAI {
    constructor(opts) {
      this.opts = opts;
      this.chat = { completions: { create: (...args) => openaiState.create(...args) } };
    }
  },
}));

// 被测模块（在 mock 之后导入）
const remoteMock = await import('../remote.js');
const gpuMock = await import('../gpu.js');
const { default: createRemoteRouter, errorDetail } = await import('../routes/remote.js');
const { default: gpuRouter } = await import('../routes/gpu.js');

// ─────────────────────────────────────────────────────────────
// 断言工具
// ─────────────────────────────────────────────────────────────

/** 堆栈 / 底层错误码 / SQL 之类不该出现在 `error` 里的痕迹 */
const LEAK_PATTERNS = [
  / at [A-Za-z0-9_$.]+ \(/,   // 堆栈帧
  /node:internal/,
  /\.js:\d+:\d+/,             // 文件名:行:列
  /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|EAI_AGAIN/,
  /AggregateError|TypeError|ReferenceError|SyntaxError/,
  /SELECT |INSERT |UPDATE |sqlite/i,
];

const BOTTOM_LAYER = new Error(
  'connect ECONNREFUSED 10.0.0.9:22\n    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1602:16)'
);
BOTTOM_LAYER.code = 'ECONNREFUSED';

function assertErrorBody(body, code, status) {
  expect(body.code).toBe(code);
  expect(code).toMatch(/^[A-Z][A-Z0-9_]+$/);
  expect(code).toMatch(/^(REMOTE|GPU)_/);
  expect(typeof body.error).toBe('string');
  expect(body.error.trim().length).toBeGreaterThan(0);
  // 必须是中文业务描述
  expect(body.error).toMatch(/[\u4e00-\u9fff]/);
  expect(body.error).not.toMatch(/\n/);
  for (const p of LEAK_PATTERNS) expect(body.error).not.toMatch(p);
  if ('detail' in body && body.detail !== undefined) {
    expect(typeof body.detail).toBe('string');
    expect(body.detail.length).toBeLessThanOrEqual(200);
    for (const p of [/node:internal/, /\.js:\d+:\d+/, / at [A-Za-z0-9_$.]+ \(/]) {
      expect(body.detail).not.toMatch(p);
    }
  }
  expect([500, 502, 503]).toContain(status);
}

// ─────────────────────────────────────────────────────────────
// 应用装配
// ─────────────────────────────────────────────────────────────

const statsScheduler = {
  freshValue: false,
  ensure: vi.fn(async () => {}),
  snapshot: vi.fn(() => ({ servers: [], meta: {} })),
  isFresh: () => statsScheduler.freshValue,
  get: () => null,
};

function buildApp({ withScheduler = true } = {}) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  // /api/remote/import 的外层 catch 只有在 req.body 取值抛错时才可达，
  // 用一层中间件塞一个会抛错的 getter（真实场景：body 解析出来的结构异常）。
  app.use((req, res, next) => {
    if (req.path === '/api/remote/import') {
      req.body = { get configs() { throw new Error('配置文件结构异常'); } };
    }
    next();
  });
  const ensureSettings = vi.fn(() => ({
    openaiApiKey: 'test-key',
    openaiBaseUrl: 'http://localhost:11434/v1',
    model: 'test-model',
  }));
  app.use(createRemoteRouter({
    ensureSettings,
    stripThinking: (s) => String(s ?? ''),
    statsScheduler: withScheduler ? statsScheduler : null,
  }));
  app.use(gpuRouter);
  return app;
}

let server;
let baseUrl;
let serverNoScheduler;
let baseUrlNoScheduler;

beforeAll(async () => {
  const app = buildApp();
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  serverNoScheduler = http.createServer(buildApp({ withScheduler: false }));
  await new Promise((r) => serverNoScheduler.listen(0, '127.0.0.1', r));
  baseUrlNoScheduler = `http://127.0.0.1:${serverNoScheduler.address().port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => serverNoScheduler.close(r));
});

beforeEach(() => {
  vi.clearAllMocks();
  statsScheduler.freshValue = false;
  statsScheduler.ensure.mockResolvedValue(undefined);
  statsScheduler.snapshot.mockReturnValue({ servers: [], meta: {} });
  openaiState.create = vi.fn(async () => ({
    choices: [{ message: { content: '模型这次没有按 JSON 回答' } }],
  }));
  // 默认实现：一切正常（各用例只把要触发的那一个改成失败）
  remoteMock.getServers.mockReturnValue([{ id: 'srv-1', name: '测试服务器', host: '10.0.0.9', username: 'root' }]);
  remoteMock.getServersWithEncryptedPasswords.mockReturnValue([{ id: 'srv-1', password: 'x' }]);
  remoteMock.deleteServer.mockReturnValue(true);
  remoteMock.disconnectServer.mockResolvedValue(undefined);
  remoteMock.listRemoteFiles.mockResolvedValue({ files: [], dirs: [], currentPath: '/' });
  remoteMock.readRemoteFile.mockResolvedValue({ logs: [] });
  remoteMock.searchRemoteLogs.mockResolvedValue({ results: [] });
  remoteMock.readRemoteFileRaw.mockResolvedValue({ content: '' });
  remoteMock.writeRemoteFile.mockResolvedValue({ success: true });
  remoteMock.remoteFileOp.mockResolvedValue({ success: true });
  remoteMock.uploadRemoteFile.mockResolvedValue({ success: true });
  remoteMock.initChunkedUpload.mockResolvedValue({ uploadId: 'u1' });
  remoteMock.uploadChunk.mockResolvedValue({ ok: true });
  remoteMock.completeChunkedUpload.mockResolvedValue({ success: true });
  remoteMock.cancelChunkedUpload.mockResolvedValue(undefined);
  remoteMock.getRemoteSystemStats.mockResolvedValue({ cpu: {} });
  remoteMock.execRemoteCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
  remoteMock.execShellCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

  gpuMock.getLocalGPUs.mockResolvedValue([]);
  gpuMock.getRemoteGPUs.mockResolvedValue([]);
  gpuMock.getGPUs.mockResolvedValue([]);
  gpuMock.getGPUSummary.mockReturnValue({ count: 0 });
  gpuMock.buildRemoteGPUPayload.mockReturnValue({ devices: [], summary: {} });
  gpuMock.loadGPUConfigs.mockReturnValue([]);
  gpuMock.mergeGpuConfigs.mockReturnValue([]);
  gpuMock.maskGpuConfigs.mockImplementation((v) => v);
  gpuMock.saveGPUConfigs.mockImplementation(() => {});
});

async function call(method, path, body, base = baseUrl) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, body: json };
}

// ─────────────────────────────────────────────────────────────
// remote.js —— 每个 5xx 点位一条
// ─────────────────────────────────────────────────────────────
describe('remote.js 5xx → { error: 中文, code: REMOTE_*, detail? }', () => {
  it('503 状态采集器未启动 → REMOTE_STATS_SCHEDULER_UNAVAILABLE（无 detail 也不会空 error）', async () => {
    const r = await call('GET', '/api/remote/servers/stats', undefined, baseUrlNoScheduler);
    expect(r.status).toBe(503);
    assertErrorBody(r.body, 'REMOTE_STATS_SCHEDULER_UNAVAILABLE', r.status);
    expect(r.body.detail).toBeUndefined();
  });

  it('状态快照采集抛出 AggregateError → REMOTE_STATS_SNAPSHOT_FAILED，底层码只进 detail', async () => {
    const agg = new AggregateError([new Error('connect ECONNREFUSED 10.0.0.9:22')], '');
    statsScheduler.ensure.mockRejectedValueOnce(agg);
    const r = await call('GET', '/api/remote/servers/stats?refresh=1');
    assertErrorBody(r.body, 'REMOTE_STATS_SNAPSHOT_FAILED', r.status);
    expect(r.status).toBe(500);
    expect(r.body.detail).toContain('ECONNREFUSED');
    expect(r.body.error).not.toContain('ECONNREFUSED');
  });

  it('服务器列表读取失败 → REMOTE_SERVERS_LIST_FAILED', async () => {
    remoteMock.getServers.mockImplementationOnce(() => { throw BOTTOM_LAYER; });
    const r = await call('GET', '/api/remote/servers');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_SERVERS_LIST_FAILED', r.status);
    expect(r.body.detail).toContain('ECONNREFUSED');
  });

  it('删除服务器失败 → REMOTE_SERVER_DELETE_FAILED', async () => {
    remoteMock.deleteServer.mockImplementationOnce(() => { throw BOTTOM_LAYER; });
    const r = await call('DELETE', '/api/remote/servers/srv-1');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_SERVER_DELETE_FAILED', r.status);
  });

  it('断开连接失败 → REMOTE_DISCONNECT_FAILED', async () => {
    remoteMock.disconnectServer.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('POST', '/api/remote/servers/srv-1/disconnect');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_DISCONNECT_FAILED', r.status);
  });

  it('FinalShell 导入的外层异常 → REMOTE_IMPORT_FAILED', async () => {
    const r = await call('POST', '/api/remote/import', {});
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_IMPORT_FAILED', r.status);
    expect(r.body.detail).toBe('配置文件结构异常');
  });

  it('导出配置失败 → REMOTE_EXPORT_FAILED', async () => {
    remoteMock.getServersWithEncryptedPasswords.mockImplementationOnce(() => { throw BOTTOM_LAYER; });
    const r = await call('GET', '/api/remote/export');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_EXPORT_FAILED', r.status);
  });

  it('列目录失败 → REMOTE_LIST_FILES_FAILED', async () => {
    remoteMock.listRemoteFiles.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('GET', '/api/remote/servers/srv-1/files?path=/var/log');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_LIST_FILES_FAILED', r.status);
  });

  it('读日志 tail 失败 → REMOTE_READ_LOG_FAILED', async () => {
    remoteMock.readRemoteFile.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('GET', '/api/remote/servers/srv-1/logs?file=/var/log/app.log');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_READ_LOG_FAILED', r.status);
  });

  it('搜索日志失败 → REMOTE_SEARCH_LOGS_FAILED', async () => {
    remoteMock.searchRemoteLogs.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('GET', '/api/remote/servers/srv-1/search?q=ERROR');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_SEARCH_LOGS_FAILED', r.status);
  });

  it('读原始文件失败 → REMOTE_READ_FILE_FAILED', async () => {
    remoteMock.readRemoteFileRaw.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('GET', '/api/remote/servers/srv-1/file/read?path=/etc/app.conf');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_READ_FILE_FAILED', r.status);
  });

  it('写文件失败 → REMOTE_WRITE_FILE_FAILED', async () => {
    remoteMock.writeRemoteFile.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('POST', '/api/remote/servers/srv-1/file/write', { path: '/tmp/a.conf', content: 'x' });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_WRITE_FILE_FAILED', r.status);
  });

  it('文件操作失败 → REMOTE_FILE_OP_FAILED', async () => {
    remoteMock.remoteFileOp.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('POST', '/api/remote/servers/srv-1/file/op', { op: 'mkdir', path: '/tmp/newdir' });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_FILE_OP_FAILED', r.status);
  });

  it('上传：远程返回 { error } → REMOTE_UPLOAD_FAILED，原 error 文案降级为 detail', async () => {
    remoteMock.uploadRemoteFile.mockResolvedValueOnce({
      error: '连接失败: Error: connect ECONNREFUSED 10.0.0.9:22',
    });
    const r = await call('POST', '/api/remote/servers/srv-1/file/upload', { path: '/tmp/a.bin', content: 'aGk=' });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_UPLOAD_FAILED', r.status);
    expect(r.body.error).toBe('上传远程文件失败');
    expect(r.body.detail).toContain('ECONNREFUSED');
  });

  it('上传：抛异常 → REMOTE_UPLOAD_EXCEPTION', async () => {
    remoteMock.uploadRemoteFile.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('POST', '/api/remote/servers/srv-1/file/upload', { path: '/tmp/a.bin', content: 'aGk=' });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_UPLOAD_EXCEPTION', r.status);
  });

  it('分片初始化：远程返回 { error } → REMOTE_UPLOAD_INIT_FAILED', async () => {
    remoteMock.initChunkedUpload.mockResolvedValueOnce({ error: '上传会话不存在或已过期' });
    const r = await call('POST', '/api/remote/servers/srv-1/file/upload/init', { path: '/tmp/a.bin', fileSize: 10 });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_UPLOAD_INIT_FAILED', r.status);
    expect(r.body.detail).toBe('上传会话不存在或已过期');
  });

  it('分片初始化：抛异常 → REMOTE_UPLOAD_INIT_EXCEPTION', async () => {
    remoteMock.initChunkedUpload.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('POST', '/api/remote/servers/srv-1/file/upload/init', { path: '/tmp/a.bin', fileSize: 10 });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_UPLOAD_INIT_EXCEPTION', r.status);
  });

  it('分片上传：远程返回 { error } → REMOTE_UPLOAD_CHUNK_FAILED', async () => {
    remoteMock.uploadChunk.mockResolvedValueOnce({ error: '连接失败: Error: read ECONNRESET' });
    const r = await call('POST', '/api/remote/servers/srv-1/file/upload/chunk', { uploadId: 'u1', chunkIndex: 0, data: 'aGk=' });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_UPLOAD_CHUNK_FAILED', r.status);
  });

  it('分片上传：抛异常 → REMOTE_UPLOAD_CHUNK_EXCEPTION', async () => {
    remoteMock.uploadChunk.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('POST', '/api/remote/servers/srv-1/file/upload/chunk', { uploadId: 'u1', chunkIndex: 0, data: 'aGk=' });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_UPLOAD_CHUNK_EXCEPTION', r.status);
  });

  it('分片合并：远程返回 { error } → REMOTE_UPLOAD_COMPLETE_FAILED', async () => {
    remoteMock.completeChunkedUpload.mockResolvedValueOnce({ error: '合并失败: cat exited 1' });
    const r = await call('POST', '/api/remote/servers/srv-1/file/upload/complete', { uploadId: 'u1', totalChunks: 1 });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_UPLOAD_COMPLETE_FAILED', r.status);
  });

  it('分片合并：抛异常 → REMOTE_UPLOAD_COMPLETE_EXCEPTION', async () => {
    remoteMock.completeChunkedUpload.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('POST', '/api/remote/servers/srv-1/file/upload/complete', { uploadId: 'u1', totalChunks: 1 });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_UPLOAD_COMPLETE_EXCEPTION', r.status);
  });

  it('取消分片上传失败 → REMOTE_UPLOAD_CANCEL_FAILED', async () => {
    remoteMock.cancelChunkedUpload.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('POST', '/api/remote/servers/srv-1/file/upload/cancel', { uploadId: 'u1' });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_UPLOAD_CANCEL_FAILED', r.status);
  });

  it('单机系统状态失败 → REMOTE_STATS_FAILED（「服务器未连接」仍然离线化，不走 5xx）', async () => {
    remoteMock.getRemoteSystemStats.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('GET', '/api/remote/servers/srv-1/stats');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_STATS_FAILED', r.status);
  });

  it('命令执行失败 → REMOTE_EXEC_FAILED', async () => {
    remoteMock.execRemoteCommand.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('POST', '/api/remote/servers/srv-1/exec', { command: 'ls /tmp' });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_EXEC_FAILED', r.status);
  });

  it('shell 执行失败 → REMOTE_SHELL_FAILED（保留 success:false，补 code/detail）', async () => {
    remoteMock.execShellCommand.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('POST', '/api/remote/servers/srv-1/shell', { command: 'ls /tmp' });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_SHELL_FAILED', r.status);
    expect(r.body.success).toBe(false);
  });

  it('AI 返回非 JSON → REMOTE_AI_SHELL_PARSE_FAILED（raw 保留，error 仍是中文）', async () => {
    openaiState.create.mockResolvedValueOnce({ choices: [{ message: { content: '这不是 JSON 也不是命令' } }] });
    const r = await call('POST', '/api/remote/srv-1/aishell', { prompt: '看看磁盘占用' });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_AI_SHELL_PARSE_FAILED', r.status);
    expect(r.body.raw).toBe('这不是 JSON 也不是命令');
  });

  it('AI Shell 整体异常 → REMOTE_AI_SHELL_FAILED', async () => {
    // getServers 正常，openai 客户端构造/调用抛错
    openaiState.create.mockRejectedValueOnce(new Error('Request failed with status code 500'));
    const r = await call('POST', '/api/remote/srv-1/aishell', { prompt: '看看磁盘占用' });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_AI_SHELL_FAILED', r.status);
    expect(r.body.detail).toContain('500');
  });
});

// ─────────────────────────────────────────────────────────────
// gpu.js
// ─────────────────────────────────────────────────────────────
describe('gpu.js → { error, code: GPU_* }', () => {
  it('本地 GPU 读取失败 → GPU_LOCAL_QUERY_FAILED', async () => {
    gpuMock.getLocalGPUs.mockRejectedValueOnce(new Error('nvidia-smi: command not found'));
    const r = await call('GET', '/api/gpu/local');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'GPU_LOCAL_QUERY_FAILED', r.status);
    expect(r.body.detail).toContain('nvidia-smi');
  });

  it('远程服务器 GPU 查询失败 → GPU_REMOTE_SERVER_QUERY_FAILED', async () => {
    remoteMock.execRemoteCommand.mockResolvedValueOnce({ error: '连接失败: Error: connect ECONNREFUSED 10.0.0.9:22' });
    const r = await call('GET', '/api/gpu/remote-server/srv-1');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'GPU_REMOTE_SERVER_QUERY_FAILED', r.status);
    expect(r.body.detail).toContain('ECONNREFUSED');
  });

  it('缺少 host/sshUser → 400 GPU_HOST_REQUIRED（4xx 也带 code，状态码不变）', async () => {
    const r = await call('GET', '/api/gpu/remote');
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('GPU_HOST_REQUIRED');
    expect(r.body.code).toMatch(/^[A-Z][A-Z0-9_]+$/);
    expect(r.body.error).toMatch(/[\u4e00-\u9fff]/);
    for (const p of LEAK_PATTERNS) expect(r.body.error).not.toMatch(p);
  });

  it('远程 GPU 读取失败 → GPU_REMOTE_QUERY_FAILED', async () => {
    gpuMock.getRemoteGPUs.mockRejectedValueOnce(BOTTOM_LAYER);
    const r = await call('GET', '/api/gpu/remote?host=10.0.0.9&sshUser=root');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'GPU_REMOTE_QUERY_FAILED', r.status);
  });

  it('通用 GPU 查询失败 → GPU_QUERY_FAILED', async () => {
    gpuMock.getGPUs.mockRejectedValueOnce(new Error('spawn nvidia-smi ENOENT'));
    const r = await call('POST', '/api/gpu/query', { remote: false });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'GPU_QUERY_FAILED', r.status);
  });

  it('保存 GPU 配置失败 → GPU_CONFIG_SAVE_FAILED', async () => {
    gpuMock.saveGPUConfigs.mockImplementationOnce(() => { throw new Error('EACCES: permission denied, open gpu-configs.json'); });
    const r = await call('POST', '/api/gpu/configs', { configs: [] });
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'GPU_CONFIG_SAVE_FAILED', r.status);
    expect(r.body.detail).toContain('EACCES');
  });
});

// ─────────────────────────────────────────────────────────────
// detail 的收敛规则
// ─────────────────────────────────────────────────────────────
describe('detail —— errorMessage 摘要，≤200 字，超长截断', () => {
  it('超长底层消息被截到 200 字以内并以省略号结尾', async () => {
    const long = 'x'.repeat(500);
    remoteMock.listRemoteFiles.mockRejectedValueOnce(new Error(long));
    const r = await call('GET', '/api/remote/servers/srv-1/files?path=/');
    expect(r.status).toBe(500);
    assertErrorBody(r.body, 'REMOTE_LIST_FILES_FAILED', r.status);
    expect(r.body.detail).toBeDefined();
    expect(r.body.detail.length).toBeLessThanOrEqual(200);
    expect(r.body.detail.endsWith('…')).toBe(true);
  });

  it('多行底层消息压成单行（换行不进 detail/error）', async () => {
    remoteMock.readRemoteFile.mockRejectedValueOnce(new Error('first line\nsecond line\n\tthird'));
    const r = await call('GET', '/api/remote/servers/srv-1/logs?file=/var/log/app.log');
    assertErrorBody(r.body, 'REMOTE_READ_LOG_FAILED', r.status);
    expect(r.body.detail).not.toMatch(/\n/);
    expect(r.body.detail).toBe('first line second line third');
  });

  it('errorDetail() 对空抛出物也返回稳定值（不代表成功）', () => {
    expect(errorDetail(undefined)).toBe('未知错误');
    expect(errorDetail('   ')).toBeUndefined();
    expect(errorDetail('a'.repeat(201)).length).toBe(200);
  });
});
