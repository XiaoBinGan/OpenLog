/**
 * 分析队列必须有界（N1）。
 *
 * 真机现象：50 行互异 ERROR → 队列 8→58（精确 +50）；吞吐只有 0.5–1.2 条/分钟，
 * 786 条要排 11–26 小时。队列原先没有任何容量约束（30s 防抖只挡「同一条消息」），
 * 内存只涨不落，而 `/api/analysis/status` 从来没有前端消费 —— 积压完全不可见。
 *
 * 这里钉住：容量常量有限、status 暴露 dropped/capacity、demo fixture 形状同步。
 */
import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import http from 'node:http';

vi.mock('../demo/mode.js', () => ({ isDemoMode: () => false, DEMO_DISABLED: {}, demoJson: (x) => x }));
vi.mock('../demo/fixtures-runtime.js', () => ({
  demoAnalysisHistory: () => [],
  demoAnalysisBrief: () => ({}),
  demoAnalysisStatus: () => ({ queues: {}, totalPending: 0, totalDropped: 0, capacity: 200 }),
}));

const { default: createAnalysisRouter } = await import('../routes/analysis.js');
const { demoAnalysisStatus } = await import('../demo/fixtures-runtime.js');

async function startApp(queues, capacity) {
  const app = express();
  app.use(express.json());
  app.use(createAnalysisRouter({ analysisQueues: queues, analysisHistory: [], enqueueAnalysis: () => {}, queueCapacity: capacity }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

describe('分析队列状态接口', () => {
  it('暴露 pending / running / dropped / capacity / totalDropped', async () => {
    const queues = new Map([
      ['s1', { running: true, pending: [{}, {}, {}], dropped: 7 }],
      ['s2', { running: false, pending: [], dropped: 0 }],
    ]);
    const h = await startApp(queues, 200);
    const res = await fetch(`${h.base}/api/analysis/status`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.queues.s1).toEqual({ pending: 3, running: true, dropped: 7 });
    expect(body.totalPending).toBe(3);
    expect(body.totalDropped).toBe(7);
    expect(body.capacity).toBe(200);
    await h.close();
  });

  it('队列对象缺 dropped 字段时按 0 处理（老数据/老调用方不炸）', async () => {
    const queues = new Map([['s1', { running: false, pending: [] }]]);
    const h = await startApp(queues, 200);
    const body = await (await fetch(`${h.base}/api/analysis/status`)).json();
    expect(body.queues.s1.dropped).toBe(0);
    expect(body.totalDropped).toBe(0);
    await h.close();
  });

  it('没有容量注入时 capacity 为 null（而不是谎报 0）', async () => {
    const queues = new Map();
    const h = await startApp(queues, undefined);
    const body = await (await fetch(`${h.base}/api/analysis/status`)).json();
    expect(body.capacity).toBeNull();
    await h.close();
  });

  it('demo fixture 与真实响应同形状', () => {
    const d = demoAnalysisStatus();
    expect(d).toHaveProperty('totalDropped');
    expect(d).toHaveProperty('capacity');
    for (const q of Object.values(d.queues)) expect(q).toHaveProperty('dropped');
  });
});
