/**
 * /api/monitor/stats 的缓存与单飞（P2-1）
 *
 * 243 实测：这个端点每次请求都现采（本地 p50 661ms / p95 909ms / max 956ms；
 * 100 并发 11.9s ≈ 8 rps）。前端 5–10s 轮询、TSDB 秒级抓取，完全不需要每次都扫全机。
 *
 * 这里验证四件事：
 *   1. 连续两次请求只采一次，第二次带 `X-Cache: hit`；
 *   2. 5 个并发请求共享同一个 in-flight Promise（只采一次）；
 *   3. 失败**不**按 TTL 缓存：只做 500ms 短退避，退避过后立刻重试；
 *   4. 响应体形状完全不变（采集结果原样透传），并且不同 query 参数不共用缓存。
 *
 * 采集器与时钟都注入，测试不依赖真实硬件，也不用真的等 3 秒。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';

// 仍然打桩系统库：即使误走了默认采集器，也不会去读真机
const siMock = {
  currentLoad: vi.fn(),
  mem: vi.fn(),
  fsSize: vi.fn(),
  networkStats: vi.fn(),
  processes: vi.fn(),
  time: vi.fn(),
};
vi.mock('systeminformation', () => ({ default: siMock, ...siMock }));
vi.mock('../gpu-host-ssh.js', () => ({ queryHostGpu: vi.fn(async () => []) }));
const execFileSyncMock = vi.fn(() => { throw new Error('nvidia-smi not found'); });
vi.mock('node:child_process', () => ({ execFileSync: execFileSyncMock, default: { execFileSync: execFileSyncMock } }));

const {
  default: createMonitorRouter, createStatsCache, statsCacheKey,
  STATS_CACHE_TTL_MS, STATS_ERROR_BACKOFF_MS, STATS_CACHE_MAX_ENTRIES,
} = await import('../routes/monitor.js');

/** 一份「完整形状」的采集结果（与真实 collectSystemStats 的字段一致） */
const STATS_FIXTURE = {
  cpu: { load: 12.5, cores: [10, 15] },
  memory: { used: 2e9, total: 8e9, free: 6e9, percent: 25 },
  disk: [{ name: '/dev/sda3', used: 1e9, total: 4e9, usePercent: 25 }],
  network: [{ iface: 'eth0', rx: 1000, tx: 500 }],
  processes: [{ pid: 1, name: 'node', cpu: 1, mem: 2 }],
  gpus: [],
  capacityAlerts: [],
  capacityThresholds: { memoryPercent: 90, diskPercent: 80 },
  capacitySnoozeMinutes: 60,
  processCount: 15,
  uptime: 86400,
};

async function startApp({ statsCache } = {}) {
  const app = express();
  app.use(createMonitorRouter({ monitorHistory: [], ensureSettings: () => ({}), statsCache }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

/** 注入用：可手动推进的时钟 + 计数采集器 */
function makeHarness(impl = async () => STATS_FIXTURE) {
  const clock = { t: 1_000_000 };
  const collect = vi.fn(impl);
  const cache = createStatsCache({ collect, now: () => clock.t });
  return { clock, collect, cache };
}

beforeEach(() => {
  siMock.currentLoad.mockResolvedValue({ currentLoad: 1, cpus: [] });
  siMock.mem.mockResolvedValue({ used: 1, total: 2, free: 1 });
  siMock.fsSize.mockResolvedValue([]);
  siMock.networkStats.mockResolvedValue([]);
  siMock.processes.mockResolvedValue({ list: [], all: 0 });
  // si.time() 必须返回对象：collectSystemStats 会读 .uptime
  siMock.time.mockReturnValue({ uptime: 86400 });
});

describe('createStatsCache —— TTL 缓存', () => {
  it('TTL 常量在 2–5s 之间（太短没意义，太长界面会觉得数据不刷新）', () => {
    expect(STATS_CACHE_TTL_MS).toBeGreaterThanOrEqual(2000);
    expect(STATS_CACHE_TTL_MS).toBeLessThanOrEqual(5000);
    expect(STATS_ERROR_BACKOFF_MS).toBeLessThan(STATS_CACHE_TTL_MS);
  });

  it('第二次请求命中缓存（只采一次）', async () => {
    const { collect, cache } = makeHarness();
    const a = await cache.get('default', {});
    const b = await cache.get('default', {});
    expect(a.cache).toBe('miss');
    expect(b.cache).toBe('hit');
    expect(b.value).toBe(a.value);
    expect(collect).toHaveBeenCalledTimes(1);
  });

  it('超过 TTL 后重新采集', async () => {
    const { clock, collect, cache } = makeHarness();
    await cache.get('default', {});
    clock.t += STATS_CACHE_TTL_MS + 1;
    const r = await cache.get('default', {});
    expect(r.cache).toBe('miss');
    expect(collect).toHaveBeenCalledTimes(2);
  });

  it('不同 query 参数不共用缓存（无参数 = default）', async () => {
    const { collect, cache } = makeHarness();
    await cache.get(statsCacheKey(undefined), {});
    await cache.get(statsCacheKey({ fields: 'gpu' }), {});
    expect(collect).toHaveBeenCalledTimes(2);
  });

  it('缓存条目有硬上限（随机 query 不会把内存撑大）', async () => {
    const { cache } = makeHarness();
    for (let i = 0; i < STATS_CACHE_MAX_ENTRIES + 20; i += 1) {
      await cache.get(`k${i}`, {});
    }
    expect(cache.size()).toBe(STATS_CACHE_MAX_ENTRIES);
    // 最早写入的键已被淘汰
    expect(cache._entries.has('k0')).toBe(false);
    expect(cache._entries.has(`k${STATS_CACHE_MAX_ENTRIES + 19}`)).toBe(true);
  });

  it('statsCacheKey：无参=default，参数按名字排序，数组值可区分', () => {
    expect(statsCacheKey(undefined)).toBe('default');
    expect(statsCacheKey({})).toBe('default');
    expect(statsCacheKey({ b: 1, a: 2 })).toBe('a=2&b=1');
    expect(statsCacheKey({ ids: ['x', 'y'] })).toBe('ids=x,y');
  });
});

describe('createStatsCache —— 单飞（single-flight）', () => {
  it('并发 5 个请求只采一次，且都拿到同一份结果', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { collect, cache } = makeHarness(async () => { await gate; return STATS_FIXTURE; });

    const pending = Array.from({ length: 5 }, () => cache.get('default', {}));
    // 让 5 个 get 都进到「在途」分支
    await Promise.resolve();
    release();
    const results = await Promise.all(pending);

    expect(collect).toHaveBeenCalledTimes(1);
    for (const r of results) expect(r.value).toBe(STATS_FIXTURE);
    // 只有发起采集的那个是 miss，其余是 hit（没有重新采集）
    expect(results.filter(r => r.cache === 'miss')).toHaveLength(1);
    expect(results.filter(r => r.cache === 'hit')).toHaveLength(4);
  });
});

describe('createStatsCache —— 失败降级', () => {
  it('失败只做 500ms 短退避，不按 TTL 缓存 3 秒', async () => {
    const { clock, collect, cache } = makeHarness(async () => { throw new Error('collect boom'); });

    await expect(cache.get('default', {})).rejects.toThrow('collect boom');
    expect(collect).toHaveBeenCalledTimes(1);

    // 退避窗口内：不再打采集器，直接沿用同一个错误
    clock.t += STATS_ERROR_BACKOFF_MS - 1;
    await expect(cache.get('default', {})).rejects.toThrow('collect boom');
    expect(collect).toHaveBeenCalledTimes(1);

    // 退避过后立刻重试（而不是等满 TTL）
    clock.t += 2;
    await expect(cache.get('default', {})).rejects.toThrow('collect boom');
    expect(collect).toHaveBeenCalledTimes(2);
  });

  it('失败后恢复：立刻返回新数据，不会把旧错误留在缓存里', async () => {
    const clock = { t: 0 };
    let shouldFail = true;
    const collect = vi.fn(async () => {
      if (shouldFail) throw new Error('boom');
      return STATS_FIXTURE;
    });
    const cache = createStatsCache({ collect, now: () => clock.t });

    await expect(cache.get('default', {})).rejects.toThrow('boom');
    shouldFail = false;
    clock.t += STATS_ERROR_BACKOFF_MS + 1;
    const r = await cache.get('default', {});
    expect(r.cache).toBe('miss');
    expect(r.value).toBe(STATS_FIXTURE);
    // 恢复后再来一发就是命中
    expect((await cache.get('default', {})).cache).toBe('hit');
  });
});

describe('GET /api/monitor/stats —— HTTP 层', () => {
  it('连续两次请求只采一次，响应头 X-Cache 依次是 miss/hit，响应体形状不变', async () => {
    const { collect, cache } = makeHarness();
    const { base, close } = await startApp({ statsCache: cache });
    try {
      const r1 = await fetch(`${base}/api/monitor/stats`);
      const b1 = await r1.json();
      const r2 = await fetch(`${base}/api/monitor/stats`);
      const b2 = await r2.json();

      expect(r1.status).toBe(200);
      expect(r1.headers.get('x-cache')).toBe('miss');
      expect(r2.headers.get('x-cache')).toBe('hit');
      // 形状完全不变：采集结果原样透传
      expect(b1).toEqual(STATS_FIXTURE);
      expect(b2).toEqual(STATS_FIXTURE);
      expect(collect).toHaveBeenCalledTimes(1);
      // 依然禁止浏览器缓存（X-Cache 是服务端缓存标记，不是 HTTP 缓存）
      expect(r1.headers.get('cache-control')).toContain('no-store');
    } finally { await close(); }
  });

  it('并发 5 个 HTTP 请求只采一次', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { collect, cache } = makeHarness(async () => { await gate; return STATS_FIXTURE; });
    const { base, close } = await startApp({ statsCache: cache });
    try {
      const requests = Array.from({ length: 5 }, () => fetch(`${base}/api/monitor/stats`));
      await new Promise((r) => setTimeout(r, 30));
      release();
      const responses = await Promise.all(requests);
      const bodies = await Promise.all(responses.map(r => r.json()));
      expect(responses.every(r => r.status === 200)).toBe(true);
      expect(bodies.every(b => b.cpu.load === 12.5)).toBe(true);
      expect(collect).toHaveBeenCalledTimes(1);
    } finally { await close(); }
  });

  it('采集失败 → 500 + error，失败不缓存 5 秒（退避后恢复 200）', async () => {
    const clock = { t: 0 };
    let shouldFail = true;
    const collect = vi.fn(async () => {
      if (shouldFail) throw new Error('si 崩了');
      return STATS_FIXTURE;
    });
    const cache = createStatsCache({ collect, now: () => clock.t });
    const { base, close } = await startApp({ statsCache: cache });
    try {
      const fail = await fetch(`${base}/api/monitor/stats`);
      expect(fail.status).toBe(500);
      // v1.7.2 错误契约：error 是中文业务描述，底层原因挪到 detail
      const failBody = await fail.json();
      expect(failBody).toMatchObject({ code: 'MONITOR_STATS_FAILED' });
      expect(String(failBody.detail)).toContain('si 崩了');

      // 退避窗口内不重复采集
      await fetch(`${base}/api/monitor/stats`);
      expect(collect).toHaveBeenCalledTimes(1);

      // 500ms 后恢复：不是等 5 秒
      shouldFail = false;
      clock.t += STATS_ERROR_BACKOFF_MS + 1;
      const ok = await fetch(`${base}/api/monitor/stats`);
      expect(ok.status).toBe(200);
      expect((await ok.json()).cpu.load).toBe(12.5);
    } finally { await close(); }
  });

  it('未注入缓存时用默认采集器（打桩的 systeminformation），接口仍 200', async () => {
    siMock.currentLoad.mockResolvedValue({ currentLoad: 3.5, cpus: [{ load: 1 }, { load: 2 }] });
    siMock.mem.mockResolvedValue({ used: 2e9, total: 8e9, free: 6e9 });
    siMock.fsSize.mockResolvedValue([]);
    siMock.networkStats.mockResolvedValue([{ iface: 'eth0', rx_sec: 10, tx_sec: 20 }]);
    siMock.processes.mockResolvedValue({ list: [], all: 0 });
    siMock.time.mockReturnValue({ uptime: 86400 });

    const { base, close } = await startApp();
    try {
      const r = await fetch(`${base}/api/monitor/stats`);
      expect(r.status).toBe(200);
      expect(r.headers.get('x-cache')).toBe('miss');
      const b = await r.json();
      expect(b.cpu).toEqual({ load: 3.5, cores: [1, 2] });
      expect(b.network).toEqual([{ iface: 'eth0', rx: 10, tx: 20 }]);
    } finally { await close(); }
  });
});
