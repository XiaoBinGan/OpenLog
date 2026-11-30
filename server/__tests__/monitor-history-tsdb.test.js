/**
 * `/api/monitor/history` 的长窗口回读（#7 的接口层）。
 *
 * 语义：
 *   - 不传 `?range` → 读内存数组（原行为，零额外开销）；
 *   - 传 `range` 且 TSDB 有数据 → 返回 TSDB 结果（长窗口）；
 *   - 传 `range` 但 TSDB 空 / 抛错 → **回退内存数组**，不能返回空数组
 *     让前端以为「历史没了」；
 *   - `range` 非法 → 当没传。
 */
import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import http from 'node:http';

vi.mock('../demo/mode.js', () => ({ isDemoMode: () => false, DEMO_DISABLED: {}, demoJson: (x) => x }));
vi.mock('../demo/fixtures-runtime.js', () => ({ demoMonitorHistory: () => [] }));

const { default: createMonitorRouter } = await import('../routes/monitor.js');

const MEMORY = [
  { timestamp: '2026-11-30T00:00:00.000Z', cpu: 10 },
  { timestamp: '2026-11-29T23:59:30.000Z', cpu: 20 },
];

async function startApp({ queryTsdbHistory } = {}) {
  const app = express();
  app.use(createMonitorRouter({
    monitorHistory: MEMORY,
    ensureSettings: () => ({}),
    statsCache: null,
    ...(queryTsdbHistory ? { queryTsdbHistory } : {}),
  }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

describe('/api/monitor/history 的 range 支持', () => {
  it('不传 range → 读内存数组（原行为）', async () => {
    const h = await startApp();
    const r = await (await fetch(`${h.base}/api/monitor/history`)).json();
    expect(r).toEqual(MEMORY);
    await h.close();
  });

  it('传 range 且 TSDB 有数据 → 返回 TSDB 结果', async () => {
    const queryTsdbHistory = vi.fn(async () => [
      { timestamp: '2026-11-22T00:00:00.000Z', cpu: 99 },
    ]);
    const h = await startApp({ queryTsdbHistory });
    const r = await (await fetch(`${h.base}/api/monitor/history?range=7d&limit=50`)).json();
    expect(r).toEqual([{ timestamp: '2026-11-22T00:00:00.000Z', cpu: 99 }]);
    expect(queryTsdbHistory).toHaveBeenCalledWith({ rangeMs: 7 * 86_400_000, limit: 50 });
    await h.close();
  });

  it('TSDB 返回空 → 回退内存数组（不是空数组）', async () => {
    const h = await startApp({ queryTsdbHistory: async () => [] });
    const r = await (await fetch(`${h.base}/api/monitor/history?range=7d`)).json();
    expect(r).toEqual(MEMORY);
    await h.close();
  });

  it('TSDB 抛错 → 回退内存数组（接口不 500）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = await startApp({ queryTsdbHistory: async () => { throw new Error('db 未就绪'); } });
    const res = await fetch(`${h.base}/api/monitor/history?range=7d`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(MEMORY);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('回退内存数组'));
    warn.mockRestore();
    await h.close();
  });

  it('range 非法 → 当没传（读内存）', async () => {
    const queryTsdbHistory = vi.fn();
    const h = await startApp({ queryTsdbHistory });
    for (const bad of ['abc', '7x', '-1d', '0h']) {
      const r = await (await fetch(`${h.base}/api/monitor/history?range=${bad}`)).json();
      expect(r).toEqual(MEMORY);
    }
    expect(queryTsdbHistory).not.toHaveBeenCalled();
    await h.close();
  });

  it('limit 仍然生效且封顶 5000', async () => {
    const queryTsdbHistory = vi.fn(async () => []);
    const h = await startApp({ queryTsdbHistory });
    await fetch(`${h.base}/api/monitor/history?range=1d&limit=999999`);
    expect(queryTsdbHistory).toHaveBeenCalledWith({ rangeMs: 86_400_000, limit: 5000 });
    await h.close();
  });
});
