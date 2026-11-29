/**
 * routes/logs.js —— POST /api/logs/generate-sample 的 `count` 参数（243 生产报告 P3-4）
 * 以及**批量写**（同一处 P3-4 的写放大）。
 *
 * 线上/联调现象 1：请求体 `{count: 500}` 仍然只拿到 5 条。
 *   根因是路由里写死 `Math.floor(Math.random() * 10) + 5`，count 被完全忽略。
 *
 * 线上/联调现象 2：`count=1000` 时 CPU 尖峰 + 事件循环阻塞。
 *   根因是循环里「逐条 saveLog()（= 逐条 unshift，满载时 O(n²)）+ 逐条同步 broadcast()」。
 *   现在：一次算完 N 条行 → 一次性并入内存缓冲 → 每 50 条一片、片间 setImmediate 广播。
 *
 * 这里断言的是**实际效果**，不是「有没有回 200」：
 *   · count 收敛（1–1000 生效；>1000 截断并标 truncated；缺失/非法回退随机 5–14）
 *   · 写放大消失：saveLog 不再被逐条调用；broadcast 仍然一条一个 `{type:'log', data}`
 *   · 内存缓冲：最终条数正确、顺序「最新在前」、上限 10000 不变
 *   · 日志行格式与级别分布不被改坏（前端/其它测试按它断言）
 *
 * 注意：临时 app 必须挂 express.json() —— 否则 req.body 是 undefined，
 * 「body 优先」根本无从验证。
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';

const {
  default: createLogsRouter,
  sampleCountParam,
  SAMPLE_COUNT_MAX,
  LOG_BUFFER_MAX,
  BROADCAST_SHARD_SIZE,
  shardEntries,
  bulkPrependLogs,
} = await import('../routes/logs.js');

/**
 * 起一个只挂 logs 路由的临时 app（写法与 logs-route-params.test.js 一致）。
 *
 * `logs` 由测试自己持有并注入 —— 路由必须**原地**修改它（index.js 里是同一个引用），
 * 所以这里可以直接对最终缓冲做断言。
 */
async function startApp({ preset = [], saveLogBatch } = {}) {
  const app = express();
  app.use(express.json());
  const saveLog = vi.fn();
  const broadcast = vi.fn();
  const logs = preset;
  app.use(
    createLogsRouter({
      logs,
      ensureSettings: () => ({}),
      saveLog,
      // v1.7.4：批量副作用入口（持久化 + ERROR 自动分析）。不传时必须保持旧行为。
      ...(saveLogBatch ? { saveLogBatch } : {}),
      broadcast,
    }),
  );
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    logs,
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

/** 等分片广播跑完（setImmediate 链），最多等 timeout 毫秒 */
async function waitFor(predicate, { timeout = 4000, step = 10 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return predicate();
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

// ─── 纯函数：分片 / 批量入缓冲 ────────────────────────────────────
describe('批量写的两个纯函数', () => {
  it('shardEntries：1000 条 → 20 片、每片 50、总条数不变', () => {
    const entries = Array.from({ length: 1000 }, (_, i) => ({ id: `e${i}` }));
    const shards = shardEntries(entries, BROADCAST_SHARD_SIZE);
    expect(BROADCAST_SHARD_SIZE).toBe(50);
    expect(shards).toHaveLength(20);
    expect(shards[0]).toHaveLength(50);
    expect(shards.at(-1)).toHaveLength(50);
    expect(shards.flat()).toHaveLength(1000);
    // 顺序不能被切片打乱
    expect(shards[0][0].id).toBe('e0');
    expect(shards[19][49].id).toBe('e999');
  });

  it('shardEntries：不足一片 / 空数组不产生空片', () => {
    expect(shardEntries([1, 2, 3], 50)).toEqual([[1, 2, 3]]);
    expect(shardEntries([], 50)).toEqual([]);
    // 非法片宽回落到默认值（不能因为片宽写成 0 就死循环）
    expect(shardEntries([1, 2], 0)[0]).toEqual([1, 2]);
  });

  it('bulkPrependLogs：等价于逐条 unshift（最新在前），且原地修改同一数组', () => {
    const buffer = [{ id: 'old1' }, { id: 'old2' }];
    const ref = buffer;
    bulkPrependLogs(buffer, [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }]);
    // 逐条 unshift 的结果：[e3, e2, e1, old1, old2]
    expect(buffer.map((x) => x.id)).toEqual(['e3', 'e2', 'e1', 'old1', 'old2']);
    // index.js 注入的就是这个引用，不能换成新数组
    expect(buffer).toBe(ref);
  });

  it('bulkPrependLogs：上限 10000 不变，超出部分从最老的开始丢', () => {
    const buffer = Array.from({ length: LOG_BUFFER_MAX }, (_, i) => ({ id: `old${i}` }));
    bulkPrependLogs(buffer, [{ id: 'new' }]);
    expect(buffer).toHaveLength(LOG_BUFFER_MAX);
    expect(buffer[0].id).toBe('new');
    expect(buffer.at(-1).id).toBe(`old${LOG_BUFFER_MAX - 2}`);
  });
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

describe('POST /api/logs/generate-sample —— count 语义', () => {
  it('{count: 500} → 响应 count === 500，缓冲里就是 500 条', async () => {
    const { status, body } = await postSample(ctx.base, { body: { count: 500 } });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.count).toBe(500);
    expect(body.truncated).toBe(false);
    expect(body.requested).toBe(500);
    expect(ctx.logs).toHaveLength(500);
  });

  it('{count: 2000} → 1000 条 + truncated: true', async () => {
    const { status, body } = await postSample(ctx.base, { body: { count: 2000 } });
    expect(status).toBe(200);
    expect(body.count).toBe(SAMPLE_COUNT_MAX);
    expect(body.count).toBe(1000);
    expect(body.truncated).toBe(true);
    expect(body.requested).toBe(2000);
    expect(ctx.logs).toHaveLength(1000);
  });

  it('{} → 回退随机 5–14 条，且响应 count 与实际一致', async () => {
    const { status, body } = await postSample(ctx.base, { body: {} });
    expect(status).toBe(200);
    expect(body.count).toBeGreaterThanOrEqual(5);
    expect(body.count).toBeLessThanOrEqual(14);
    expect(body.truncated).toBe(false);
    expect(ctx.logs).toHaveLength(body.count);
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
    }
  });

  it('query 传参也生效（?count=42）', async () => {
    const { status, body } = await postSample(ctx.base, { query: '?count=42' });
    expect(status).toBe(200);
    expect(body.count).toBe(42);
    expect(ctx.logs).toHaveLength(42);
  });

  it('body 与 query 同时给时 body 优先', async () => {
    const { body } = await postSample(ctx.base, { body: { count: 7 }, query: '?count=200' });
    expect(body.count).toBe(7);
    expect(ctx.logs).toHaveLength(7);
  });

  it('演示模式仍是 409（本次改动不碰写保护）', async () => {
    process.env.OPENLOG_DEMO = '1';
    try {
      const { status } = await postSample(ctx.base, { body: { count: 500 } });
      expect(status).toBe(409);
      expect(ctx.saveLog).not.toHaveBeenCalled();
      expect(ctx.broadcast).not.toHaveBeenCalled();
      expect(ctx.logs).toHaveLength(0);
    } finally {
      delete process.env.OPENLOG_DEMO;
    }
  });
});

describe('POST /api/logs/generate-sample —— 批量写（写放大回归）', () => {
  it('count=1000：saveLog 不再逐条调用（0 次 << 1000），缓冲一次成型', async () => {
    const { status, body } = await postSample(ctx.base, { body: { count: 1000 } });
    expect(status).toBe(200);
    expect(body.count).toBe(1000);

    // 改动前这里是 1000 次（逐条 unshift + 逐条入库判定）；现在走批量路径
    expect(ctx.saveLog.mock.calls.length).toBeLessThanOrEqual(Math.ceil(1000 / 50));
    expect(ctx.saveLog).not.toHaveBeenCalled();

    // 内存缓冲：一次性就位，不等广播跑完
    expect(ctx.logs).toHaveLength(1000);
    // id 仍然是逐条生成的 uuid（批量不等于复用对象）
    expect(new Set(ctx.logs.map((l) => l.id)).size).toBe(1000);
  });

  it('count=1000：广播仍是单条 `{type:"log", data:entry}`，共 1000 条（前端无需改）', async () => {
    const { body } = await postSample(ctx.base, { body: { count: 1000 } });
    expect(body.count).toBe(1000);

    // 分片是异步的：等它跑完
    const done = await waitFor(() => ctx.broadcast.mock.calls.length >= 1000);
    expect(done).toBe(true);
    const messages = ctx.broadcast.mock.calls.map((c) => c[0]);
    expect(messages).toHaveLength(1000);
    for (const msg of messages) {
      // 单条格式保持不变：前端按 type === 'log' 逐条渲染
      expect(Object.keys(msg).sort()).toEqual(['data', 'type']);
      expect(msg.type).toBe('log');
      expect(typeof msg.data.id).toBe('string');
      expect(typeof msg.data.message).toBe('string');
    }
    // 广播顺序 = 生成顺序（与缓冲的「最新在前」互为逆序）
    expect(ctx.logs[0].id).toBe(messages.at(-1).data.id);
    expect(ctx.logs.at(-1).id).toBe(messages[0].data.id);
  });

  it('广播按 50 条一片分片，片间用 setImmediate 让出事件循环（≤ 21 次调度）', async () => {
    const realSetImmediate = globalThis.setImmediate;
    /** 每次被调度时，已经广播了多少条 —— 片边界就落在 50 的整数倍上 */
    const marks = [];
    const spy = vi.spyOn(globalThis, 'setImmediate').mockImplementation((fn, ...args) => {
      marks.push(ctx.broadcast.mock.calls.length);
      return realSetImmediate(() => fn(...args));
    });

    try {
      await postSample(ctx.base, { body: { count: 1000 } });
      const done = await waitFor(() => ctx.broadcast.mock.calls.length >= 1000);
      expect(done).toBe(true);
    } finally {
      spy.mockRestore();
    }

    // 首片同步发出（50 条），之后每片一次 setImmediate：1000 条 = 20 片 → 19 次调度
    expect(marks.length).toBeLessThanOrEqual(21);
    const boundaries = [...new Set(marks.filter((n) => n > 0 && n % BROADCAST_SHARD_SIZE === 0))].sort(
      (a, b) => a - b,
    );
    // 20 片之间的 19 个边界都在，且每次正好 +50
    expect(boundaries).toEqual(
      Array.from({ length: 19 }, (_, i) => (i + 1) * BROADCAST_SHARD_SIZE),
    );
  });

  it('缓冲顺序「最新在前」：逐条 unshift 的语义不变', async () => {
    // 先放两条「旧日志」模拟已经跑了一段时间的实例
    const preset = [{ id: 'old-1' }, { id: 'old-2' }];
    await ctx.close();
    ctx = await startApp({ preset });

    const { body } = await postSample(ctx.base, { body: { count: 120 } });
    expect(body.count).toBe(120);
    expect(ctx.logs).toHaveLength(122);
    // 最老的留在末尾，最新的在最前
    expect(ctx.logs.at(-1).id).toBe('old-2');
    expect(ctx.logs.at(-2).id).toBe('old-1');

    await waitFor(() => ctx.broadcast.mock.calls.length >= 120);
    const generated = ctx.broadcast.mock.calls.map((c) => c[0].data.id);
    expect(generated).toHaveLength(120);
    // 生成顺序是 generated[0..119]；缓冲应当正好是它的逆序
    expect(ctx.logs.slice(0, 120).map((l) => l.id)).toEqual(generated.slice().reverse());
  });

  it('内存缓冲上限 10000 不变：超出的从最老端丢弃', async () => {
    // 预置 9990 条，再生成 20 条 → 10010 条应收敛到 10000
    const preset = Array.from({ length: 9990 }, (_, i) => ({ id: `old-${i}` }));
    await ctx.close();
    ctx = await startApp({ preset });

    const { body } = await postSample(ctx.base, { body: { count: 20 } });
    expect(body.count).toBe(20);
    expect(ctx.logs).toHaveLength(LOG_BUFFER_MAX);
    // 缓冲是「最新在前」：预置的 old-0 是原有最新的一条，末尾 old-9989 是最老的一条。
    // 10010 → 截到 10000，被丢掉的是最老的 10 条（old-9980 … old-9989）。
    expect(ctx.logs[20].id).toBe('old-0');
    expect(ctx.logs.at(-1).id).toBe('old-9979');
    expect(ctx.logs.some((l) => l.id === 'old-9989')).toBe(false);
  });

  it('生成的日志行保持原格式：id/timestamp/level/message/source/metadata + enabled 级别', async () => {
    const levels = ['INFO', 'WARN', 'ERROR', 'DEBUG'];
    const sources = ['app.log', 'access.log', 'error.log', 'system.log'];
    const { body } = await postSample(ctx.base, { body: { count: 600 } });
    expect(body.count).toBe(600);
    await waitFor(() => ctx.broadcast.mock.calls.length >= 600);

    const generated = ctx.broadcast.mock.calls.map((c) => c[0].data);
    expect(generated).toHaveLength(600);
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
});

// ─── v1.7.4：批量路径恢复副作用（持久化 + 自动分析）─────────────────────────
describe('generate-sample 的副作用（v1.7.4）', () => {
  it('注入了 saveLogBatch → 整批交给它一次，来源标成「演示数据」', async () => {
    const calls = [];
    const saveLogBatch = (entries, source) => {
      calls.push({ count: entries.length, source });
      return entries.length;
    };
    const h = await startApp({ saveLogBatch });
    const res = await postSample(h.base, { body: { count: 120 } });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].count).toBe(120);
    // 合成 ERROR 不能被当成真实故障分析：来源必须可区分
    expect(calls[0].source.name).toBe('演示数据');
    await h.close();
  });

  it('saveLogBatch 抛错不影响响应（数据已进内存缓冲）', async () => {
    const h = await startApp({ saveLogBatch: () => { throw new Error('db down'); } });
    const res = await postSample(h.base, { body: { count: 10 } });
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(10);
    expect(h.logs.length).toBe(10);
    await h.close();
  });

  it('不注入 saveLogBatch → 旧行为不变（只写内存 + 广播，不炸）', async () => {
    const h = await startApp();
    const res = await postSample(h.base, { body: { count: 5 } });
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(5);
    expect(h.saveLog).not.toHaveBeenCalled();
    await h.close();
  });
});
