/**
 * 远程设备的容量告警（v1.7.5 接线）。
 *
 * 背景：容量告警原先只在本机路径产生（`/api/monitor/stats` 的采集处），
 * `routes/remote.js` 的 stats 从不判定 —— 于是 `capacityAlertOverrides` 里的
 * `remote:<id>` 只是「存得住、校验得住、UI 可编辑」，永远不会真的告警/静默。
 *
 * 这里钉住三件事：
 *   1. 远程 stats 返回时带上 `capacityAlerts` 与 `capacityThresholds`；
 *   2. 阈值优先取 `remote:<id>` 的覆盖，缺字段回落全局；
 *   3. 本机覆盖（`local`）不能影响远程判定（键必须精确匹配）。
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import http from 'node:http';

const h = vi.hoisted(() => ({
  settings: {
    capacityAlertEnabled: true,
    capacityAlertMemoryPercent: 90,
    capacityAlertDiskPercent: 80,
    capacityAlertSnoozeMinutes: 60,
    capacityAlertOverrides: {},
  },
  stats: null,
}));

vi.mock('../demo/mode.js', () => ({
  isDemoMode: () => false,
  DEMO_DISABLED: { error: '演示模式下写操作已禁用', code: 'DEMO_DISABLED' },
}));
vi.mock('../demo/fixtures.js', () => ({}));
vi.mock('../remote.js', () => ({
  getServers: vi.fn(),
  getRemoteSystemStats: vi.fn(async () => h.stats),
}));

const { default: createRemoteRouter } = await import('../routes/remote.js');

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(createRemoteRouter({
    ensureSettings: () => h.settings,
    stripThinking: (t) => t,
    statsScheduler: null,
  }));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
});

async function getStats(id) {
  const res = await fetch(`${base}/api/remote/servers/${id}/stats`);
  return { status: res.status, body: await res.json() };
}

describe('远程 stats 的容量告警', () => {
  it('内存 96% / 磁盘 92% 且用全局阈值(90/80) → 两条告警，来源 global', async () => {
    h.stats = {
      memory: { used: 96, total: 100 },
      disk: [{ name: '/', usePercent: 92 }],
    };
    const { status, body } = await getStats('srv-1');
    expect(status).toBe(200);
    expect(Array.isArray(body.capacityAlerts)).toBe(true);
    expect(body.capacityAlerts.length).toBeGreaterThanOrEqual(2);
    const mem = body.capacityAlerts.find((a) => a.kind === 'memory');
    expect(mem.memoryThreshold).toBe(90);
    expect(mem.thresholdSource).toBe('global');
    expect(mem.deviceKey).toBe('remote:srv-1');
  });

  it('remote:<id> 覆盖 99% → 96% 不再告警（阈值来自设备）', async () => {
    h.settings.capacityAlertOverrides = { 'remote:srv-1': { memoryPercent: 99 } };
    h.stats = { memory: { used: 96, total: 100 }, disk: [] };
    const { body } = await getStats('srv-1');
    expect(body.capacityThresholds.memoryPercent).toBe(99);
    expect(body.capacityAlerts.some((a) => a.kind === 'memory')).toBe(false);

    // 换一台设备仍用全局 → 同一个 96% 会告警
    const other = await getStats('srv-2');
    expect(other.body.capacityThresholds.memoryPercent).toBe(90);
    expect(other.body.capacityAlerts.some((a) => a.kind === 'memory')).toBe(true);
  });

  it('local 的覆盖不影响远程判定（键必须精确匹配）', async () => {
    h.settings.capacityAlertOverrides = { local: { memoryPercent: 99, diskPercent: 99 } };
    h.stats = { memory: { used: 95, total: 100 }, disk: [] };
    const { body } = await getStats('srv-1');
    expect(body.capacityThresholds.memoryPercent).toBe(90);
    expect(body.capacityAlerts.some((a) => a.kind === 'memory')).toBe(true);
  });

  it('离线时不判定，原样返回（不编造告警）', async () => {
    h.stats = { offline: true };
    const { status, body } = await getStats('srv-1');
    expect(status).toBe(200);
    expect(body.offline).toBe(true);
    expect(body.capacityAlerts).toBeUndefined();
  });

  it('远程内存是旧字符串格式时也能算（"96" / "95.5%"）', async () => {
    h.settings.capacityAlertOverrides = {};
    h.stats = { memory: '96', disk: [] };
    const { body } = await getStats('srv-1');
    expect(body.capacityThresholds.memoryPercent).toBe(90);
    expect(body.capacityAlerts.some((a) => a.kind === 'memory')).toBe(true);
  });
});
