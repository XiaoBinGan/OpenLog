/**
 * routes/logs.js —— query 数字参数的收敛（243 生产报告 P1-1）
 *
 * 线上现象：
 *   GET /api/logs/history?limit=abc
 *     · 本地 SQLite: 500 {"error":"datatype mismatch"}
 *     · 243 Postgres: 500 {"error":"invalid input syntax for type bigint: \"NaN\""}
 *   根因是 `parseInt('abc')` → NaN 被当成 LIMIT 参数直接下发。
 *
 * 这里断言的不是「不再 500」这么粗，而是**实际传给 db 层的参数值**：
 *   · 非数字 / 缺失 → 回退默认值（history 200、内存缓冲 100、offset 0）
 *   · 越界 → 截断到 [1, 5000]（limit）/ [0, MAX]（offset）
 *   · 正常值 → 原样透传（不能被 helper 「顺手」改坏）
 *   · 非法值**不返回 4xx**：前端 30 秒轮询不能因为参数写错就断流
 *
 * 同时覆盖 startDate/endDate 的 NaN 与 DELETE 的 maxAgeDays（同类问题）。
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';

// db 层整体打桩：本用例只关心「路由算出来的参数」，不连真库。
const dbMock = vi.hoisted(() => ({
  listLogRecords: vi.fn(async () => []),
  run: vi.fn(async () => ({ changes: 3 })),
}));

vi.mock('../db/index.js', () => ({
  listLogRecords: dbMock.listLogRecords,
  getDb: () => ({ run: dbMock.run }),
}));

const { default: createLogsRouter, intParam, timestampParam } = await import('../routes/logs.js');

/** 起一个只挂 logs 路由的临时 app（与 monitor-route.test.js 同一套写法）。 */
async function startApp({ logs = [], settings = {} } = {}) {
  const app = express();
  app.use(createLogsRouter({
    logs,
    ensureSettings: () => settings,
    saveLog: vi.fn(),
    broadcast: vi.fn(),
  }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

/** 发请求并解析 JSON，顺带把状态码带出来给断言用。 */
async function req(base, path, init) {
  const res = await fetch(`${base}${path}`, init);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

/** 造 n 条内存日志（message 可区分序号，方便断言分页）。 */
function makeLogs(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `log-${i}`,
    timestamp: new Date(1700000000000 + i * 1000).toISOString(),
    level: i % 2 === 0 ? 'INFO' : 'ERROR',
    message: `message-${i}`,
    source: 'app.log',
  }));
}

// 演示模式会短路掉所有真实分支（也读不到 db mock），测试里必须关掉。
beforeAll(() => {
  delete process.env.OPENLOG_DEMO;
});

beforeEach(() => {
  dbMock.listLogRecords.mockReset();
  dbMock.listLogRecords.mockImplementation(async () => []);
  dbMock.run.mockReset();
  dbMock.run.mockImplementation(async () => ({ changes: 3 }));
});

describe('intParam —— 数字参数收敛 helper', () => {
  it('非数字 / 缺失 / 空串 → 回退默认值', () => {
    expect(intParam('abc', 200)).toBe(200);
    expect(intParam('', 200)).toBe(200);
    expect(intParam(undefined, 200)).toBe(200);
    expect(intParam(null, 200)).toBe(200);
    expect(intParam(NaN, 200)).toBe(200);
  });

  it('负数不是「非法」而是「越界」：截到 min（LIMIT -1 在部分驱动里等于不限量）', () => {
    expect(intParam('-1', 200, { min: 1, max: 5000 })).toBe(1);
    expect(intParam('-999', 200, { min: 1, max: 5000 })).toBe(1);
  });

  it('超过上限截到 max', () => {
    expect(intParam('999999', 200, { min: 1, max: 5000 })).toBe(5000);
    expect(intParam('5001', 200, { min: 1, max: 5000 })).toBe(5000);
  });

  it('正常值原样透传（含 0 与前后缀数字）', () => {
    expect(intParam('42', 200, { min: 1, max: 5000 })).toBe(42);
    expect(intParam('0', 0)).toBe(0);
    expect(intParam('12abc', 200)).toBe(12); // parseInt 语义：取前缀数字
    expect(intParam(7, 200)).toBe(7); // 已经是数字也不出错
  });
});

describe('timestampParam —— 时间参数解析', () => {
  it('解析不出时间就当没传（不能变成「恒空列表」）', () => {
    expect(timestampParam('abc')).toBeNull();
    expect(timestampParam('')).toBeNull();
    expect(timestampParam(undefined)).toBeNull();
  });

  it('有效时间 → 秒级时间戳', () => {
    expect(timestampParam('2024-01-01T00:00:00.000Z')).toBe(1704067200);
  });
});

describe('GET /api/logs/history —— limit / offset 收敛', () => {
  it('limit=abc → 回退 200，且响应字段形状不变', async () => {
    const { base, close } = await startApp();
    try {
      const { status, body } = await req(base, '/api/logs/history?limit=abc');
      expect(status).toBe(200); // 非法参数不返回 4xx/5xx
      expect(dbMock.listLogRecords).toHaveBeenCalledTimes(1);
      const args = dbMock.listLogRecords.mock.calls[0][0];
      expect(args.limit).toBe(200);
      expect(args.offset).toBe(0);
      // 前端按这三个字段渲染，形状不能变
      expect(Array.isArray(body.logs)).toBe(true);
      expect(body.total).toBe(0);
      expect(body.source).toBe('database');
    } finally {
      await close();
    }
  });

  it('limit=-1 → 截到 1', async () => {
    const { base, close } = await startApp();
    try {
      const { status } = await req(base, '/api/logs/history?limit=-1');
      expect(status).toBe(200);
      expect(dbMock.listLogRecords.mock.calls[0][0].limit).toBe(1);
    } finally {
      await close();
    }
  });

  it('limit=999999 → 截到上限 5000', async () => {
    const { base, close } = await startApp();
    try {
      const { status } = await req(base, '/api/logs/history?limit=999999');
      expect(status).toBe(200);
      expect(dbMock.listLogRecords.mock.calls[0][0].limit).toBe(5000);
    } finally {
      await close();
    }
  });

  it('正常值透传：limit=42&offset=7', async () => {
    const { base, close } = await startApp();
    try {
      await req(base, '/api/logs/history?limit=42&offset=7');
      const args = dbMock.listLogRecords.mock.calls[0][0];
      expect(args.limit).toBe(42);
      expect(args.offset).toBe(7);
    } finally {
      await close();
    }
  });

  it('缺失参数 → 默认 200 / 0（与原来的默认值一致）', async () => {
    const { base, close } = await startApp();
    try {
      await req(base, '/api/logs/history');
      const args = dbMock.listLogRecords.mock.calls[0][0];
      expect(args.limit).toBe(200);
      expect(args.offset).toBe(0);
    } finally {
      await close();
    }
  });

  it('offset=abc → 回退 0，不把 NaN 传进 OFFSET', async () => {
    const { base, close } = await startApp();
    try {
      await req(base, '/api/logs/history?offset=abc&limit=10');
      expect(dbMock.listLogRecords.mock.calls[0][0].offset).toBe(0);
    } finally {
      await close();
    }
  });

  it('startDate/endDate 非法时不过滤（原来 NaN 会让结果恒空）', async () => {
    const records = [
      { id: 'a', timestamp: 1700000000 },
      { id: 'b', timestamp: 1700000100 },
    ];
    dbMock.listLogRecords.mockResolvedValue(records);
    const { base, close } = await startApp();
    try {
      const { status, body } = await req(base, '/api/logs/history?startDate=abc&endDate=not-a-date');
      expect(status).toBe(200);
      expect(body.logs.map((r) => r.id)).toEqual(['a', 'b']);
    } finally {
      await close();
    }
  });

  it('startDate/endDate 有效时按时间窗过滤（原语义保持）', async () => {
    dbMock.listLogRecords.mockResolvedValue([
      { id: 'old', timestamp: 1600000000 },
      { id: 'mid', timestamp: 1700000050 },
      { id: 'new', timestamp: 1800000000 },
    ]);
    const { base, close } = await startApp();
    try {
      const { body } = await req(
        base,
        '/api/logs/history?startDate=2023-11-14T22:00:00.000Z&endDate=2023-11-15T00:00:00.000Z',
      );
      expect(body.logs.map((r) => r.id)).toEqual(['mid']);
    } finally {
      await close();
    }
  });
});

describe('GET /api/logs —— 内存缓冲的分页同样收敛', () => {
  it('limit=abc → 回退 100（原来 slice(NaN, NaN) 永远空列表）', async () => {
    const { base, close } = await startApp({ logs: makeLogs(300) });
    try {
      const { status, body } = await req(base, '/api/logs?limit=abc');
      expect(status).toBe(200);
      expect(body.logs).toHaveLength(100);
      expect(body.total).toBe(300);
      expect(body.logs[0].id).toBe('log-0');
    } finally {
      await close();
    }
  });

  it('limit=999999 → 截到 5000（不会一次拉爆内存）', async () => {
    const { base, close } = await startApp({ logs: makeLogs(6000) });
    try {
      const { body } = await req(base, '/api/logs?limit=999999');
      expect(body.logs).toHaveLength(5000);
    } finally {
      await close();
    }
  });

  it('正常值透传：limit=5&offset=2 从第 2 条开始', async () => {
    const { base, close } = await startApp({ logs: makeLogs(10) });
    try {
      const { body } = await req(base, '/api/logs?limit=5&offset=2');
      expect(body.logs.map((l) => l.id)).toEqual(['log-2', 'log-3', 'log-4', 'log-5', 'log-6']);
      expect(body.total).toBe(10);
    } finally {
      await close();
    }
  });

  it('offset=abc → 回退 0；level/search 过滤语义不变', async () => {
    const { base, close } = await startApp({ logs: makeLogs(10) });
    try {
      const { body } = await req(base, '/api/logs?offset=abc&level=ERROR&limit=3');
      expect(body.logs.map((l) => l.id)).toEqual(['log-1', 'log-3', 'log-5']);
      expect(body.total).toBe(5);
    } finally {
      await close();
    }
  });
});

describe('DELETE /api/logs/history —— maxAgeDays 同类收敛', () => {
  it('maxAgeDays=abc → 回退配置值（默认 7 天）', async () => {
    const { base, close } = await startApp({ settings: {} });
    try {
      const before = Math.floor(Date.now() / 1000);
      const { status, body } = await req(base, '/api/logs/history?maxAgeDays=abc', { method: 'DELETE' });
      const after = Math.floor(Date.now() / 1000);
      expect(status).toBe(200);
      expect(body.deleted).toBe(3);
      const cutoff = Math.floor(new Date(body.cutoffDate).getTime() / 1000);
      expect(cutoff).toBeGreaterThanOrEqual(before - 7 * 86400);
      expect(cutoff).toBeLessThanOrEqual(after - 7 * 86400);
      expect(dbMock.run.mock.calls[0][1]).toBe(cutoff);
    } finally {
      await close();
    }
  });

  it('maxAgeDays=-5 → 截到 1 天（原来会把 cutoff 推到未来、清空整表）', async () => {
    const { base, close } = await startApp({ settings: {} });
    try {
      const before = Math.floor(Date.now() / 1000);
      const { body } = await req(base, '/api/logs/history?maxAgeDays=-5', { method: 'DELETE' });
      const cutoff = Math.floor(new Date(body.cutoffDate).getTime() / 1000);
      expect(cutoff).toBeGreaterThanOrEqual(before - 86400 - 1);
      expect(cutoff).toBeLessThanOrEqual(before - 86400 + 1);
    } finally {
      await close();
    }
  });

  it('maxAgeDays=abc 且配置里写了 14 → 用配置值', async () => {
    const { base, close } = await startApp({ settings: { logPersistenceMaxAge: 14 } });
    try {
      const before = Math.floor(Date.now() / 1000);
      const { body } = await req(base, '/api/logs/history?maxAgeDays=abc', { method: 'DELETE' });
      const cutoff = Math.floor(new Date(body.cutoffDate).getTime() / 1000);
      expect(cutoff).toBeLessThanOrEqual(before - 14 * 86400 + 1);
      expect(cutoff).toBeGreaterThanOrEqual(before - 14 * 86400 - 1);
    } finally {
      await close();
    }
  });
});
