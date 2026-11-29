/**
 * routes/infra.js + routes/monitor.js —— 「路由内自捕获 5xx」的错误契约回归。
 *
 * 背景：v1.7.2 的全局错误中间件只接管**未捕获**的异常；infra/monitor 里有 17 处
 * 自己 try/catch 后就地 `res.status(5xx).json(...)` 的点位。这些点位此前只回
 * `{ error: '执行失败：<底层 message>' }`：
 *   · 没有稳定 machine code，前端只能解析中文；
 *   · 底层 message（含 apiserver / kubeconfig / TLS 的原文）混在给用户看的文案里，
 *     既不好读，也容易把内部路径、地址、SQL 之类的东西直接漏出去。
 *
 * 本文件锁死新契约：`{ error, code, detail? }`
 *   · code   —— `/^[A-Z][A-Z0-9_]+$/`，infra 前缀 INFRA_ / monitor 前缀 MONITOR_
 *   · error  —— 中文业务描述，不含 `at ` 调用帧 / `node:internal` / node_modules
 *   · detail —— errorMessage(err) 摘要，≤200 字，单行，不含 stack
 * 同时断言既有 4xx 业务 code（CAPACITY_INSUFFICIENT / SNAPSHOT_OUT_OF_RANGE …）
 * **一个都没被改名**——这批 code 前端已在用，改名等于破坏契约。
 *
 * mock 边界：settings / kubeconfig / apiserver client / db 全部打桩，
 * 不碰真集群；apply / bench 用「必抛错」的实现，专门走到 catch 分支。
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import { readFileSync } from 'node:fs';

const h = vi.hoisted(() => ({
  settings: { k8sClusters: [] },
  kv: {},
  failStore: false,
  failClientCreate: false,
  failNodes: false,
  failDep: false,
  savedSettings: null,
}));

/* ────────────────────────── 打桩 ────────────────────────── */

vi.mock('../k8s/store.js', () => ({
  getClusterRecord: (settings, id) => {
    if (h.failStore) throw new Error('settings 反序列化失败：infraServices 不是数组');
    const list = Array.isArray(settings?.k8sClusters) ? settings.k8sClusters : [];
    return list.find((r) => r.id === id) || null;
  },
  listClusters: (settings) => (Array.isArray(settings?.k8sClusters) ? settings.k8sClusters : []),
  toView: (r) => ({ id: r.id, name: r.name, enabled: r.enabled !== false, hasKubeconfig: Boolean(r.kubeconfig) }),
}));

vi.mock('../k8s/kubeconfig.js', () => ({
  parseKubeconfig: () => ({ server: 'https://127.0.0.1:6443', namespace: 'default', authType: 'token', token: 'T' }),
  describeKubeconfig: () => ({}),
}));

vi.mock('../k8s/client.js', () => ({
  createK8sClient: () => {
    if (h.failClientCreate) throw new Error('tls: failed to verify certificate: x509: certificate signed by unknown authority');
    return {
      getJson: async (path) => {
        if (h.failNodes && path === '/api/v1/nodes') {
          const err = new Error('apiserver 返回 403：nodes is forbidden');
          err.status = 403;
          throw err;
        }
        if (path === '/api/v1/nodes') {
          return {
            items: [{
              metadata: { name: 'node1', labels: { 'kubernetes.io/hostname': 'node1' }, annotations: {} },
              status: { allocatable: {}, addresses: [{ type: 'InternalIP', address: '10.0.0.1' }] },
            }],
          };
        }
        if (path === '/api/v1/pods') return { items: [] };
        if (h.failDep && path.includes('/deployments/')) {
          const err = new Error('apiserver 返回 403：deployments is forbidden');
          err.status = 403;
          throw err;
        }
        // 其余一律 404（= 对象不存在），与真集群口径一致
        const err = new Error(`资源不存在（404）：${path}`);
        err.status = 404;
        throw err;
      },
      postJson: async () => ({}),
      patchJson: async () => ({}),
      deleteJson: async () => ({}),
    };
  },
}));

vi.mock('../db/index.js', () => ({
  getKv: (key) => h.kv[key] ?? null,
  setKv: (key, value) => { h.kv[key] = value; return Promise.resolve(); },
}));

// 执行器 / 压测：一律抛错，专门验证路由 catch 分支的响应体
vi.mock('../infra/apply.js', () => ({
  applyService: async () => { throw new Error('apiserver 写入超时：etcdserver: request timed out'); },
  rollbackService: async () => { throw new Error('恢复 Deployment/qwen 失败：the object has been modified'); },
}));

vi.mock('../infra/bench.js', () => ({
  runBenchmark: async () => { throw new Error('压测目标不可达：connect ECONNREFUSED 127.0.0.1:8000'); },
}));

// 审计存储未实现 createAuditStore → getAuditStore() 返回 null → 503
// （注意必须显式声明这个 key：vitest 的 mock 代理在访问未声明导出时会直接抛错）
vi.mock('../infra/audit-store.js', () => ({ createAuditStore: undefined }));

const siMock = vi.hoisted(() => ({
  currentLoad: vi.fn(async () => ({ currentLoad: 12.5, cpus: [{ load: 10 }, { load: 15 }] })),
  mem: vi.fn(async () => ({ used: 2e9, total: 8e9, free: 6e9 })),
  fsSize: vi.fn(async () => [{ fs: '/dev/sda3', used: 1e9, size: 4e9, use: 25 }]),
  networkStats: vi.fn(async () => [{ iface: 'eth0', rx_sec: 1000, tx_sec: 500 }]),
  processes: vi.fn(async () => ({ list: [{ pid: 1, name: 'init', cpu: 1, mem: 1 }] })),
  time: vi.fn(() => ({ uptime: 86400 })),
}));
vi.mock('systeminformation', () => ({ default: siMock, ...siMock }));

vi.mock('../gpu-host-ssh.js', () => ({ queryHostGpu: vi.fn(async () => []) }));

// 本机可能真的装了 nvidia-smi：这里固定抛错，走「无 GPU」降级分支
vi.mock('child_process', () => ({
  execFileSync: vi.fn(() => { throw new Error('nvidia-smi not found'); }),
}));
vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(() => { throw new Error('nvidia-smi not found'); }),
}));

import { createInfraRouter } from '../routes/infra.js';
import createMonitorRouter from '../routes/monitor.js';

/* ────────────────────────── 夹具 ────────────────────────── */

const CLUSTER = { id: 'c-243', name: '243', enabled: true, kubeconfig: 'server: https://127.0.0.1:6443' };

function service(overrides = {}) {
  return {
    name: 'qwen-test',
    namespace: 'infra-test',
    model: { source: 'hostPath', path: '/data/models/x' },
    engine: { type: 'vllm', image: 'vllm/vllm-openai:v0.6.3' },
    resources: { accelerators: 1, memoryMiB: 4096, coresPercent: 30 },
    replicas: 1,
    ports: [{ name: 'http', containerPort: 8000 }],
    health: { path: '/health' },
    ...overrides,
  };
}

async function startRouter(router) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

async function post(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/**
 * 统一的契约断言：状态码 5xx、code 形状、error 中文且不含任何内部痕迹、
 * detail 有长度上限且不是 stack。
 */
function expect5xxContract({ status, body }, code) {
  expect(status, JSON.stringify(body)).toBeGreaterThanOrEqual(500);
  expect(status).toBeLessThan(600);

  expect(body).toBeTruthy();
  expect(body.code, JSON.stringify(body)).toBe(code);
  expect(body.code).toMatch(/^[A-Z][A-Z0-9_]+$/);

  // error 是给人看的中文业务描述
  expect(typeof body.error).toBe('string');
  expect(body.error, JSON.stringify(body)).toMatch(/[\u4e00-\u9fa5]/);
  expect(body.error).not.toMatch(/\n\s+at\s+\w/);
  expect(body.error).not.toMatch(/\bat\s+\S+:\d+:\d+/);
  expect(body.error).not.toContain('node:internal');
  expect(body.error).not.toContain('node_modules');
  expect(body.error).not.toContain('Error:'); // 不能把 `Error: xxx` 原样贴出来

  if (body.detail !== undefined) {
    expect(typeof body.detail).toBe('string');
    expect(body.detail.length).toBeLessThanOrEqual(200);
    expect(body.detail).not.toContain('node:internal');
    expect(body.detail).not.toContain('node_modules');
    expect(body.detail).not.toMatch(/\n\s+at\s+\w/); // 单行摘要，不是 stack
  }
  expect(body).not.toHaveProperty('stack');
}

/* ────────────────────────── 生命周期 ────────────────────────── */

let infraServer;   // 注入了 saveSettings 的 router
let infraNoSave;   // 没注入 saveSettings 的 router（触发 503）

beforeAll(async () => {
  infraServer = await startRouter(createInfraRouter({
    ensureSettings: () => h.settings,
    saveSettings: (next) => { h.savedSettings = next; h.settings = next; },
    applyOptions: { sleep: async () => {}, rolloutTimeoutMs: 50, pollIntervalMs: 1 },
  }));
  infraNoSave = await startRouter(createInfraRouter({ ensureSettings: () => h.settings }));
});

afterAll(async () => {
  if (infraServer) await infraServer.close();
  if (infraNoSave) await infraNoSave.close();
});

beforeEach(() => {
  delete process.env.OPENLOG_DEMO;
  process.env.OPENLOG_K8S_INFRA = '1';
  process.env.NODE_ENV = 'test';
  h.settings = { k8sClusters: [CLUSTER] };
  h.kv = {};
  h.failStore = false;
  h.failClientCreate = false;
  h.failNodes = false;
  h.failDep = false;
  h.savedSettings = null;
  siMock.mem.mockReset();
  siMock.mem.mockImplementation(async () => ({ used: 2e9, total: 8e9, free: 6e9 }));
});

afterEach(() => {
  delete process.env.OPENLOG_K8S_INFRA;
});

/* ────────────────────────── HTTP 契约 ────────────────────────── */

describe('infra：路由内自捕获的 5xx 一律带 code + 中文 error + 可选 detail', () => {
  it('读集群现状失败（非 404）→ 502 INFRA_CLUSTER_STATE_FAILED', async () => {
    h.failDep = true;
    const res = await post(infraServer.base, '/api/infra/services/qwen-test/preview', { service: service() });

    expect5xxContract(res, 'INFRA_CLUSTER_STATE_FAILED');
    expect(res.body.error).toContain('读取集群现状失败');
    expect(res.body.error).not.toContain('403');            // 技术细节只在 detail
    expect(res.body.detail).toContain('403');
  });

  it('apply 读不到现状 → 502 同一 code，但 error 说明「已拒绝写入」', async () => {
    h.failDep = true;
    const res = await post(infraServer.base, '/api/infra/services/qwen-test/apply', { service: service() });

    expect5xxContract(res, 'INFRA_CLUSTER_STATE_FAILED');
    expect(res.body.error).toContain('无法确认对象归属');
  });

  it('执行抛错 → 500 INFRA_APPLY_FAILED（保留 ok:false，底层原因在 detail）', async () => {
    const res = await post(infraServer.base, '/api/infra/services/qwen-test/apply', { service: service() });

    expect5xxContract(res, 'INFRA_APPLY_FAILED');
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBe('执行失败');
    expect(res.body.detail).toContain('etcdserver');
  });

  it('回滚抛错 → 500 INFRA_ROLLBACK_FAILED', async () => {
    h.kv.infra_snapshots = {
      'infra-test/qwen-test': [{ at: new Date().toISOString(), snapshot: { objects: [] } }],
    };
    const res = await post(infraServer.base, '/api/infra/services/qwen-test/rollback', {});

    expect5xxContract(res, 'INFRA_ROLLBACK_FAILED');
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBe('回滚失败');
    expect(res.body.detail).toContain('the object has been modified');
  });

  it('压测抛错 → 500 INFRA_BENCH_FAILED', async () => {
    const res = await post(infraServer.base, '/api/infra/bench', {
      target: { url: 'http://127.0.0.1:8000', model: 'qwen' },
      // 给了实测显存就不去 SSH 读 GPU 进程（测试里没有远端）
      gpuMemPeakMiB: 2048,
    });

    expect5xxContract(res, 'INFRA_BENCH_FAILED');
    expect(res.body.error).toBe('基准失败');
    expect(res.body.detail).toContain('ECONNREFUSED');
  });

  it('建客户端失败（connectCluster 的 502 分支）→ INFRA_CLUSTER_CONNECT_FAILED', async () => {
    h.failClientCreate = true;
    const res = await post(infraServer.base, '/api/infra/services/qwen-test/preview', { service: service() });

    expect5xxContract(res, 'INFRA_CLUSTER_CONNECT_FAILED');
    expect(res.body.error).toContain('创建 Kubernetes 客户端失败');
    expect(res.body.detail).toContain('certificate');
  });

  it('读集群记录抛错 → 500 INFRA_CLUSTER_RECORD_FAILED', async () => {
    h.failStore = true;
    const res = await post(infraServer.base, '/api/infra/services/qwen-test/preview', { service: service() });

    expect5xxContract(res, 'INFRA_CLUSTER_RECORD_FAILED');
    expect(res.body.error).toContain('读取 Kubernetes 集群记录失败');
    expect(res.body.detail).toContain('infraServices');
  });

  it('审计存储未就绪 → 503 INFRA_AUDIT_NOT_READY，且空态字段原样保留', async () => {
    const res = await fetch(`${infraServer.base}/api/infra/audit`);
    const body = await res.json();

    expect5xxContract({ status: res.status, body }, 'INFRA_AUDIT_NOT_READY');
    expect(body.items).toEqual([]);
    expect(body.total).toBe(0);
  });

  it('实例不支持 saveSettings → 503 INFRA_SETTINGS_UNSUPPORTED', async () => {
    const res = await post(infraNoSave.base, '/api/infra/services/qwen-test/definition', { service: service() });

    expect5xxContract(res, 'INFRA_SETTINGS_UNSUPPORTED');
    expect(res.body.error).toContain('saveSettings');
  });

  it('monitor：采集抛错 → 500 MONITOR_STATS_FAILED，X-Cache 仍是 miss', async () => {
    siMock.mem.mockRejectedValueOnce(new Error('mem boom'));
    const app = await startRouter(createMonitorRouter({ monitorHistory: [] }));
    try {
      const r = await fetch(`${app.base}/api/monitor/stats`);
      const body = await r.json();
      expect5xxContract({ status: r.status, body }, 'MONITOR_STATS_FAILED');
      expect(r.headers.get('x-cache')).toBe('miss');
      expect(body.detail).toContain('mem boom');
    } finally {
      await app.close();
    }
  });
});

/* ────────────────────────── 源码契约（防回潮 / 防误伤） ────────────────────────── */

const INFRA_SRC = readFileSync(new URL('../routes/infra.js', import.meta.url), 'utf8');
const MONITOR_SRC = readFileSync(new URL('../routes/monitor.js', import.meta.url), 'utf8');

describe('infra.js 源码契约：所有字面量 5xx 都走 serverErrorBody', () => {
  it('16 处 res.status(5xx).json 全部走 serverErrorBody（没有裸的 { error } 回潮）', () => {
    const lines = INFRA_SRC.split('\n');
    const fiveHundred = lines.filter((line) => /res\.status\(5\d\d\)\.json/.test(line));

    expect(fiveHundred).toHaveLength(16);
    for (const line of fiveHundred) {
      expect(line, line).toContain('serverErrorBody(');
    }
  });

  it('3 处 connectCluster 的动态状态分支：5xx 补 code，4xx 维持原样', () => {
    const hits = INFRA_SRC.split('\n').filter((line) => line.includes('.json(infraConnectErrorBody(err))'));
    expect(hits).toHaveLength(3);
    // 4xx（kubeconfig 缺失/解析失败，400）不应该被塞进 INFRA_ 业务码
    expect(INFRA_SRC).toContain('status >= 500');
    expect(INFRA_SRC).not.toContain("'INFRA_KUBECONFIG'");
  });

  it('detail 摘要折成单行且有 200 字上限', () => {
    expect(INFRA_SRC).toContain('ERROR_DETAIL_MAX = 200');
    expect(INFRA_SRC).toContain('.replace(/\\s+/g, \' \')');
    expect(INFRA_SRC).toContain('function summarizeErrorDetail');
  });

  it('能力层缺失类的 503 code 全都在位（运行时无法安全伪造模块缺失，这里锁源码）', () => {
    for (const code of [
      'INFRA_MODULE_NOT_READY',
      'INFRA_SETTINGS_UNSUPPORTED',
      'INFRA_AUDIT_NOT_READY',
      'INFRA_AUTOSCALE_NOT_READY',
      'INFRA_MODEL_CACHE_NOT_READY',
    ]) {
      expect(INFRA_SRC, code).toContain(`'${code}'`);
    }
  });

  it('既有 4xx 业务 code 一个都没被改名（前端按这些 code 分流）', () => {
    const businessCodes = [
      'NOT_MANAGED',
      'CAPACITY_INSUFFICIENT',
      'AUTOSCALE_BUDGET_EXCEEDED',
      'INVALID_AUTOSCALE',
      'MODEL_PATH_OUTSIDE_CACHE',
      'MODEL_FOOTPRINT_EXCEEDED',
      'GATE_MISSING',
      'GATE_FAILED',
      'SNAPSHOT_OUT_OF_RANGE',
      'ROLLBACK_TARGET_NOT_OLDER',
      'INVALID_SERVICE',
    ];
    for (const code of businessCodes) {
      expect(INFRA_SRC, code).toContain(`code: '${code}'`);
      // 不许被套上 INFRA_ 前缀"顺手统一"
      expect(INFRA_SRC, code).not.toContain(`'INFRA_${code}'`);
    }
  });

  it('monitor.js 的 500 也走 serverErrorBody（一个点位）', () => {
    const lines = MONITOR_SRC.split('\n');
    const fiveHundred = lines.filter((line) => /res\.status\(5\d\d\)\.json/.test(line));
    expect(fiveHundred).toHaveLength(1);
    expect(fiveHundred[0]).toContain('serverErrorBody(');
    expect(MONITOR_SRC).toContain("'MONITOR_STATS_FAILED'");
    // 工程口径：不允许把 errorMessage 重新拼进给用户看的 error 里
    expect(MONITOR_SRC).not.toMatch(/error: `[^`]*\$\{errorMessage\(err\)\}/);
  });
});
