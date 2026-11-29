/**
 * routes/logs.js —— POST /api/logs/generate-sample 的 `count` 参数（243 生产报告 P3-4）
 *
 * 线上/联调现象：请求体 `{count: 500}` 仍然只拿到 5 条。
 * 根因是路由里写死 `Math.floor(Math.random() * 10) + 5`，count 被完全忽略。
 *
 * 这里断言的不是「有没有回 200」，而是**实际生成条数**（saveLog / broadcast 的调用次数，
 * 以及响应里的 count 是否等于它）：
 *   · 1–1000 生效；>1000 截断到 1000 且 truncated: true
 *   · 缺失 / 'abc' / 0 / -5 → 回退随机 5–14（**不** 500）
 *   · body 优先于 query；只给 query 也生效
 *   · 日志行格式与级别分布不被改坏（前端/其它测试按它断言）
 *
 * 注意：临时 app 必须挂 express.json() —— 否则 req.body 是 undefined，
 * 「body 优先」根本无从验证。
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';

const { default: createLogsRouter, sampleCountParam, SAMPLE_COUNT_MAX } =
  await import('../routes/logs.js');

/** 起一个只挂 logs 路由的临时 app（写法与 logs-route-params.test.js 一致）。 */
async function startApp() {
  const app = express();
  app.use(express.json());
  const saveLog = vi.fn();
  const broadcast = vi.fn();
  app.use(
    createLogsRouter({
      logs: [],
      ensureSettings: () => ({}),
      saveLog,
      broadcast,
    }),
  );
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    saveLog,
    broadcast,
    close: () => new Promise((r) => server.close(r)),
  };
}

/** 发 POST（可带 body / query），返回状态码与解析后的 JSON。 */
async function postSample(base, { body, query = '' } = {}) {
  const init = { method: 'POST' };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${base}/api/logs/generate-sample${query}`, init);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

// 演示模式会短路成 409（写操作禁用），测试里必须关掉。
beforeAll(() => {
  delete process.env.OPENLOG_DEMO;
});

let ctx;
beforeEach(async () => {
  if (ctx) await ctx.close();
  ctx = await startApp();
});

describe('sampleCountParam —— count 收敛 helper', () => {
  it('整数 1–1000 原样生效，requested 与 count 一致', () => {
    expect(sampleCountParam(500, undefined)).toEqual({
      count: 500,
      truncated: false,
      requested: 500,
    });
    expect(sampleCountParam(1, undefined)).toEqual({ count: 1, truncated: false, requested: 1 });
    expect(sampleCountParam(1000, undefined)).toEqual({
      count: 1000,
      truncated: false,
      requested: 1000,
    });
    // query 里的字符串形态也要吃得下（表单/curl 场景）
    expect(sampleCountParam(undefined, '42')).toEqual({
      count: 42,
      truncated: false,
      requested: 42,
    });
  });

  it('>1000 截断到上限并标记 truncated', () => {
    expect(sampleCountParam(2000, undefined)).toEqual({
      count: SAMPLE_COUNT_MAX,
      truncated: true,
      requested: 2000,
    });
    expect(sampleCountParam('999999', undefined)).toEqual({
      count: 1000,
      truncated: true,
      requested: 999999,
    });
  });

  it('缺失 / 非整数 / ≤0 回退随机 5–14，requested 为 null', () => {
    for (const bad of [undefined, null, 'abc', '', '  ', 0, -5, '0', '-5', 1.5, '5abc', NaN, {}]) {
      const r = sampleCountParam(bad, undefined);
      expect(r.truncated).toBe(false);
      expect(r.requested).toBeNull();
      expect(r.count).toBeGreaterThanOrEqual(5);
      expect(r.count).toBeLessThanOrEqual(14);
      expect(Number.isInteger(r.count)).toBe(true);
    }
  });

  it('body 优先于 query；body 非法时不回头读 query', () => {
    expect(sampleCountParam(12, '77').count).toBe(12);
    // 「以哪个为准」而不是「哪个能用用哪个」：非法 body 不该静默变成 77
    const r = sampleCountParam('abc', '77');
    expect(r.requested).toBeNull();
    expect(r.count).toBeGreaterThanOrEqual(5);
    expect(r.count).toBeLessThanOrEqual(14);
  });
});

describe('POST /api/logs/generate-sample', () => {
  it('{count: 500} → 实际 500 条，响应 count === 500', async () => {
    const { status, body } = await postSample(ctx.base, { body: { count: 500 } });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.count).toBe(500);
    expect(body.truncated).toBe(false);
    // 实际生成条数：写入缓冲（saveLog）与推送（broadcast）各 500 次
    expect(ctx.saveLog).toHaveBeenCalledTimes(500);
    expect(ctx.broadcast).toHaveBeenCalledTimes(500);
  });

  it('{count: 2000} → 1000 条 + truncated: true', async () => {
    const { status, body } = await postSample(ctx.base, { body: { count: 2000 } });
    expect(status).toBe(200);
    expect(body.count).toBe(SAMPLE_COUNT_MAX);
    expect(body.count).toBe(1000);
    expect(body.truncated).toBe(true);
    expect(body.requested).toBe(2000);
    expect(ctx.saveLog).toHaveBeenCalledTimes(1000);
    expect(ctx.broadcast).toHaveBeenCalledTimes(1000);
  });

  it('{} → 回退随机 5–14 条，且响应 count 与实际一致', async () => {
    const { status, body } = await postSample(ctx.base, { body: {} });
    expect(status).toBe(200);
    expect(body.count).toBeGreaterThanOrEqual(5);
    expect(body.count).toBeLessThanOrEqual(14);
    expect(body.truncated).toBe(false);
    expect(ctx.saveLog).toHaveBeenCalledTimes(body.count);
    expect(ctx.broadcast).toHaveBeenCalledTimes(body.count);
  });

  it("非法 count（'abc' / 0 / -5）回退随机 5–14，不报 500", async () => {
    for (const bad of ['abc', 0, -5]) {
      ctx.saveLog.mockClear();
      ctx.broadcast.mockClear();
      const { status, body } = await postSample(ctx.base, { body: { count: bad } });
      expect(status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.count).toBeGreaterThanOrEqual(5);
      expect(body.count).toBeLessThanOrEqual(14);
      expect(body.truncated).toBe(false);
      expect(body.requested).toBeNull();
      expect(ctx.saveLog).toHaveBeenCalledTimes(body.count);
      expect(ctx.broadcast).toHaveBeenCalledTimes(body.count);
    }
  });

  it('query 传参也生效（?count=42）', async () => {
    const { status, body } = await postSample(ctx.base, { query: '?count=42' });
    expect(status).toBe(200);
    expect(body.count).toBe(42);
    expect(ctx.saveLog).toHaveBeenCalledTimes(42);
  });

  it('body 与 query 同时给时 body 优先', async () => {
    const { body } = await postSample(ctx.base, { body: { count: 7 }, query: '?count=200' });
    expect(body.count).toBe(7);
    expect(ctx.saveLog).toHaveBeenCalledTimes(7);
  });

  it('生成的日志行保持原格式：id/timestamp/level/message/source/metadata + enabled 级别', async () => {
    const levels = ['INFO', 'WARN', 'ERROR', 'DEBUG'];
    const sources = ['app.log', 'access.log', 'error.log', 'system.log'];
    const { body } = await postSample(ctx.base, { body: { count: 600 } });
    expect(body.count).toBe(600);
    expect(ctx.saveLog).toHaveBeenCalledTimes(600);

    const generated = ctx.saveLog.mock.calls.map((c) => c[0]);
    for (const log of generated) {
      expect(Object.keys(log).sort()).toEqual([
        'id',
        'level',
        'message',
        'metadata',
        'source',
        'timestamp',
      ]);
      expect(levels).toContain(log.level);
      expect(sources).toContain(log.source);
      // message 仍是「固定模板 + [随机后缀]」
      expect(log.message).toMatch(/ \[[0-9a-z]+\]$/);
      // 时间戳仍是合法 ISO 且落在最近一小时窗口内
      expect(Number.isNaN(Date.parse(log.timestamp))).toBe(false);
      expect(Date.now() - Date.parse(log.timestamp)).toBeLessThanOrEqual(3600000 + 5000);
      expect(log.metadata).toBe(JSON.stringify({ generated: true }));
      expect(typeof log.id).toBe('string');
      expect(log.id.length).toBeGreaterThan(0);
    }
    // 级别分布沿用随机抽取：600 条里至少出现 3 种（不是全部压成一种）
    expect(new Set(generated.map((l) => l.level)).size).toBeGreaterThanOrEqual(3);
  });

  it('id 不重复（1000 条仍是 uuid，不是循环复用）', async () => {
    await postSample(ctx.base, { body: { count: 1000 } });
    const ids = ctx.saveLog.mock.calls.map((c) => c[0].id);
    expect(ids).toHaveLength(1000);
    expect(new Set(ids).size).toBe(1000);
  });

  it('演示模式仍是 409（本次改动不碰写保护）', async () => {
    process.env.OPENLOG_DEMO = '1';
    try {
      const { status } = await postSample(ctx.base, { body: { count: 500 } });
      expect(status).toBe(409);
      expect(ctx.saveLog).not.toHaveBeenCalled();
    } finally {
      delete process.env.OPENLOG_DEMO;
    }
  });
});
