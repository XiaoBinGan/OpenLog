/**
 * TSDB 存储概况（`stats()`）的估算/缓存/单飞测试 —— P2-7。
 *
 * 背景：`/api/tsdb/status` 的 storage 段原本每条请求都跑
 * `SELECT COUNT(*) , MIN(ts_ms), MAX(ts_ms) FROM ts_sample`。生产库
 * 555,950,080 B / 4,956,370 行时单次 1138ms（阈值 200ms），反复出现在慢查询里。
 *
 * 这些用例锁三件不能退化的事：
 *   1. **采样表上不许出现 count(*)**——按方言改走 reltuples / MAX(rowid)；
 *   2. 时间边界走 `ORDER BY ts_ms [ASC|DESC] LIMIT 1`（索引定位），不是聚合；
 *   3. 30–60s 的 TTL 缓存 + 单飞，否则并发请求会把全表扫打成连击。
 *
 * 为什么另开文件而不是追加到 tsdb-store.test.js：本文件只测「这条路径的性能
 * 契约」，与存储层功能测试的关注点不同；分开也避免和其他并行改动撞同一个文件。
 */
import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createTsdbStore, STATS_CACHE_TTL_MS } from '../tsdb/store.js';

// ── 测试脚手架 ────────────────────────────────────────────────────────

/**
 * 记录型 db 适配层。
 *
 * handlers 是 [正则, 返回值|函数]，**按顺序**匹配 get 的 SQL。
 * runs 单独记录，因为 ensureSchema 会先跑一堆 DDL —— 断言时必须把它们
 * 和真正的统计查询分开看，否则「SQL 里不含 count(*)」会被 DDL 干扰。
 */
function makeMockDb(handlers = []) {
  const gets = [];
  const runs = [];
  const db = {
    async run(sql, ...params) {
      runs.push(sql);
      return { changes: 0, lastID: 1 };
    },
    async get(sql, ...params) {
      gets.push(sql);
      for (const [re, val] of handlers) {
        if (re.test(sql)) return typeof val === 'function' ? val(sql, params) : val;
      }
      return undefined;
    },
    async all() { return []; },
  };
  const matched = (re) => gets.filter((q) => re.test(q));
  return { db, gets, runs, matched };
}

/** 与项目里一致的「估算反正则」：采样表上的 count(*) */
const SAMPLE_COUNT_RE = /count\(\*\)[\s\S]*from\s+ts_sample/i;

function makeStore(db, dbType = 'sqlite', now = () => 1_700_000_000_000) {
  return createTsdbStore({ getDb: () => db, getDbType: () => dbType, now });
}

/** 标准的 PG 目录表数据集 */
const PG_HANDLERS = () => [
  [/from pg_class/i, { n: '4956370' }], // pg 的 bigint 走驱动是字符串
  [/from ts_series/i, { n: 12 }],
  [/order by ts_ms asc limit 1/i, { ts_ms: '1700000000000' }],
  [/order by ts_ms desc limit 1/i, { ts_ms: '1700000900000' }],
];

const SQLITE_HANDLERS = () => [
  [/max\(rowid\)/i, { n: 4956370 }],
  [/from ts_series/i, { n: 12 }],
  [/order by ts_ms asc limit 1/i, { ts_ms: 1700000000000 }],
  [/order by ts_ms desc limit 1/i, { ts_ms: 1700000900000 }],
];

// ── Postgres 分支 ────────────────────────────────────────────────────

describe('stats() —— Postgres 分支用 reltuples 估算', () => {
  it('走 pg_class.reltuples，不跑 count(*)', async () => {
    const { db, gets, matched } = makeMockDb(PG_HANDLERS());
    const s = await makeStore(db, 'postgres').stats();

    // 关键断言：采样表的行数来自目录表，而不是全表计数
    expect(matched(/from pg_class/i)).toHaveLength(1);
    expect(matched(/from pg_class/i)[0]).toContain("relname = 'ts_sample'");
    // 逐条看：采样表的行数绝不能来自一条 count(*) 语句
    expect(gets.filter((q) => SAMPLE_COUNT_RE.test(q))).toHaveLength(0);
    expect(gets.some((q) => /count\(\*\)/i.test(q) && /ts_sample/i.test(q))).toBe(false);

    expect(s.sampleCount).toBe(4_956_370); // 字符串 '4956370' 已被转成 number
    expect(s.estimated).toBe(true);
    expect(s.seriesCount).toBe(12);
    expect(s.ready).toBe(true);
  });

  it('时间边界用索引正/反序取一条，不用 MIN/MAX 聚合', async () => {
    const { db, gets, matched } = makeMockDb(PG_HANDLERS());
    const s = await makeStore(db, 'postgres').stats();

    expect(matched(/order by ts_ms asc limit 1/i)).toHaveLength(1);
    expect(matched(/order by ts_ms desc limit 1/i)).toHaveLength(1);
    // 聚合写法必须绝迹：它就是慢查询本身
    expect(gets.join('\n')).not.toMatch(/min\(ts_ms\)|max\(ts_ms\)/i);

    expect(s.oldestMs).toBe(1_700_000_000_000);
    expect(s.newestMs).toBe(1_700_000_900_000);
  });

  it('reltuples = -1（从未 analyze）时退回精确 count 并标 estimated:false', async () => {
    const { db, gets } = makeMockDb([
      [/from pg_class/i, { n: '-1' }],
      [/count\(\*\)[\s\S]*from ts_sample/i, { n: 7 }],
      [/from ts_series/i, { n: 2 }],
      [/order by ts_ms asc limit 1/i, { ts_ms: 100 }],
      [/order by ts_ms desc limit 1/i, { ts_ms: 200 }],
    ]);
    const s = await makeStore(db, 'postgres').stats();

    expect(s.sampleCount).toBe(7);
    expect(s.estimated).toBe(false);
    // 只在这种情况下才允许 count(*) 采样表（表必然极小）
    expect(gets.filter((q) => SAMPLE_COUNT_RE.test(q))).toHaveLength(1);
  });

  it('pg_class 里查不到这一行（表还没建）→ 0 行，仍标估算', async () => {
    const { db } = makeMockDb([
      [/from pg_class/i, undefined],
      [/count\(\*\)[\s\S]*from ts_sample/i, { n: 0 }],
      [/from ts_series/i, { n: 0 }],
      [/order by ts_ms asc limit 1/i, undefined],
      [/order by ts_ms desc limit 1/i, undefined],
    ]);
    const s = await makeStore(db, 'postgres').stats();
    expect(s.sampleCount).toBe(0);
    expect(s.estimated).toBe(false);
    expect(s.oldestMs).toBeNull();
    expect(s.newestMs).toBeNull();
  });
});

// ── SQLite 分支 ──────────────────────────────────────────────────────

describe('stats() —— SQLite 分支用 MAX(rowid) 近似', () => {
  it('走 max(rowid)，返回 estimated: true', async () => {
    const { db, gets, matched } = makeMockDb(SQLITE_HANDLERS());
    const s = await makeStore(db, 'sqlite').stats();

    expect(matched(/max\(rowid\)/i)).toHaveLength(1);
    expect(gets.filter((q) => SAMPLE_COUNT_RE.test(q))).toHaveLength(0);
    expect(s.sampleCount).toBe(4_956_370);
    expect(s.estimated).toBe(true);
  });

  it('空表 → 0 行（MAX(rowid) 是 NULL），estimated 仍为 true', async () => {
    const { db } = makeMockDb([
      [/max\(rowid\)/i, { n: null }],
      [/from ts_series/i, { n: 0 }],
      [/order by ts_ms asc limit 1/i, undefined],
      [/order by ts_ms desc limit 1/i, undefined],
    ]);
    const s = await makeStore(db, 'sqlite').stats();
    expect(s.sampleCount).toBe(0);
    expect(s.estimated).toBe(true);
    expect(s.oldestMs).toBeNull();
  });

  it('真库：无删除时 MAX(rowid) 与真实行数一致，边界取到首尾点', async () => {
    const sqlite = new Database(':memory:');
    const adapter = {
      async run(sql, ...p) {
        const flat = p.length === 1 && Array.isArray(p[0]) ? p[0] : p;
        return sqlite.prepare(sql).run(...flat);
      },
      async get(sql, ...p) {
        const flat = p.length === 1 && Array.isArray(p[0]) ? p[0] : p;
        return sqlite.prepare(sql).get(...flat);
      },
      async all(sql, ...p) {
        const flat = p.length === 1 && Array.isArray(p[0]) ? p[0] : p;
        return sqlite.prepare(sql).all(...flat);
      },
    };
    let clock = 1_700_000_000_000;
    const store = createTsdbStore({
      getDb: () => adapter,
      getDbType: () => 'sqlite',
      now: () => clock,
    });
    await store.writeSamples([
      { name: 'm', labels: {}, value: 1, timestamp: clock },
      { name: 'm', labels: {}, value: 2, timestamp: clock + 1000 },
      { name: 'm', labels: {}, value: 3, timestamp: clock + 2000 },
    ]);

    const s = await store.stats();
    expect(s.sampleCount).toBe(3);
    expect(s.estimated).toBe(true);
    expect(s.oldestMs).toBe(clock);
    expect(s.newestMs).toBe(clock + 2000);
    // 序列数仍然是精确的
    expect(s.seriesCount).toBe(1);

    // 误差演示：删一行后 MAX(rowid) 不回落（rowid 不连续），
    // 这就是 estimated:true 必须存在的原因 —— 前端应显示「约 N 行」
    sqlite.prepare('DELETE FROM ts_sample WHERE ts_ms = ?').run(clock + 1000);
    const real = sqlite.prepare('SELECT COUNT(*) n FROM ts_sample').get().n;
    store.invalidateStatsCache();
    const s2 = await store.stats();
    expect(real).toBe(2);
    expect(s2.sampleCount).toBe(3); // 估算值 ≥ 真实行数，方向已知（偏大）
    expect(s2.estimated).toBe(true);

    sqlite.close();
  });

  it('真库：采样表上确实有 (ts_ms) 索引（边界查询的性能前提）', async () => {
    const sqlite = new Database(':memory:');
    const adapter = {
      async run(sql, ...p) {
        const flat = p.length === 1 && Array.isArray(p[0]) ? p[0] : p;
        return sqlite.prepare(sql).run(...flat);
      },
      async get(sql, ...p) {
        const flat = p.length === 1 && Array.isArray(p[0]) ? p[0] : p;
        return sqlite.prepare(sql).get(...flat);
      },
      async all() { return []; },
    };
    const store = createTsdbStore({ getDb: () => adapter, getDbType: () => 'sqlite' });
    await store.ensureSchema();

    const plan = sqlite
      .prepare('EXPLAIN QUERY PLAN SELECT ts_ms FROM ts_sample ORDER BY ts_ms DESC LIMIT 1')
      .all()
      .map((r) => r.detail)
      .join(' ');
    // SQLite 必须走索引而不是「SCAN ts_sample」+ 排序
    expect(plan).toMatch(/idx_ts_sample_ts/);

    const idx = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='ts_sample'")
      .all()
      .map((r) => r.name);
    expect(idx).toContain('idx_ts_sample_ts');
    sqlite.close();
  });
});

// ── 缓存 ─────────────────────────────────────────────────────────────

describe('stats() —— TTL 缓存', () => {
  it('TTL 常量在 30–60s 区间内', () => {
    expect(STATS_CACHE_TTL_MS).toBeGreaterThanOrEqual(30_000);
    expect(STATS_CACHE_TTL_MS).toBeLessThanOrEqual(60_000);
  });

  it('连续两次调用只查一次库', async () => {
    const { db, gets, matched } = makeMockDb(SQLITE_HANDLERS());
    let clock = 1_700_000_000_000;
    const store = makeStore(db, 'sqlite', () => clock);

    const first = await store.stats();
    const afterFirst = gets.length;
    clock += 5_000; // 5s 后（远小于 TTL）
    const second = await store.stats();

    expect(gets.length).toBe(afterFirst); // 第二次一条 SQL 都没发
    expect(matched(/max\(rowid\)/i)).toHaveLength(1);
    expect(second.sampleCount).toBe(first.sampleCount);
  });

  it('超过 TTL 后重新查库', async () => {
    const { db, matched } = makeMockDb(SQLITE_HANDLERS());
    let clock = 1_700_000_000_000;
    const store = makeStore(db, 'sqlite', () => clock);

    await store.stats();
    clock += STATS_CACHE_TTL_MS + 1;
    await store.stats();

    expect(matched(/max\(rowid\)/i)).toHaveLength(2);
  });

  it('缓存只冻结查库字段：cachedSeries 这类内存字段每次现算', async () => {
    const { db, matched } = makeMockDb([
      // 顺序敏感：按指纹取 id 的查询要先被认出来，否则会被下面的计数分支吃掉
      [/from ts_series\s+where\s+fingerprint/i, { id: 7 }],
      ...SQLITE_HANDLERS(),
    ]);
    const store = makeStore(db, 'sqlite');
    const before = (await store.stats()).cachedSeries;

    await store.writeSamples([{ name: 'm', labels: {}, value: 1, timestamp: 1_700_000_000_000 }]);
    const after = (await store.stats()).cachedSeries;

    expect(after).toBe(before + 1); // 缓存命中也不能把缓存大小冻住
    expect(matched(/max\(rowid\)/i)).toHaveLength(1);
  });

  it('失败不缓存：一次抖动后下一次会重试', async () => {
    let fail = true;
    const db = {
      async run() { return { changes: 0 }; },
      async get(sql) {
        if (/max\(rowid\)/i.test(sql) && fail) throw new Error('db is locked');
        if (/max\(rowid\)/i.test(sql)) return { n: 42 };
        if (/from ts_series/i.test(sql)) return { n: 1 };
        return undefined;
      },
      async all() { return []; },
    };
    const store = makeStore(db, 'sqlite');

    const bad = await store.stats();
    expect(bad.error).toMatch(/locked/);
    expect(bad.sampleCount).toBeNull();

    fail = false;
    const good = await store.stats();
    expect(good.error).toBeNull();
    expect(good.sampleCount).toBe(42);
  });

  it('清理采样点会作废缓存（面板立刻反映删除）', async () => {
    const { db, matched } = makeMockDb(SQLITE_HANDLERS());
    const store = makeStore(db, 'sqlite');

    await store.stats();
    await store.pruneSamples(3_600_000);
    await store.stats();

    expect(matched(/max\(rowid\)/i)).toHaveLength(2); // 作废后重新查了
  });
});

// ── 单飞 ─────────────────────────────────────────────────────────────

describe('stats() —— 并发单飞', () => {
  it('并发两次只查一次库', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const gets = [];
    const db = {
      async run() { return { changes: 0 }; },
      async get(sql) {
        gets.push(sql);
        if (/max\(rowid\)/i.test(sql)) {
          await gate; // 把 in-flight 窗口拉开，确保两次调用真的重叠
          return { n: 100 };
        }
        if (/from ts_series/i.test(sql)) return { n: 3 };
        return undefined;
      },
      async all() { return []; },
    };
    const store = makeStore(db, 'sqlite');

    const p1 = store.stats();
    const p2 = store.stats();
    release();
    const [a, b] = await Promise.all([p1, p2]);

    expect(gets.filter((q) => /max\(rowid\)/i.test(q))).toHaveLength(1);
    expect(gets.filter((q) => /from ts_series/i.test(q))).toHaveLength(1);
    expect(a).toEqual(b);
    expect(a.sampleCount).toBe(100);
  });

  it('并发三次也只有一个 in-flight（不同 await 时机）', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const gets = [];
    const db = {
      async run() { return { changes: 0 }; },
      async get(sql) {
        gets.push(sql);
        if (/max\(rowid\)/i.test(sql)) { await gate; return { n: 9 }; }
        if (/from ts_series/i.test(sql)) return { n: 1 };
        return undefined;
      },
      async all() { return []; },
    };
    const store = makeStore(db, 'sqlite');

    const p1 = store.stats();
    const p2 = store.stats();
    const p3 = store.stats();
    release();
    const rs = await Promise.all([p1, p2, p3]);

    expect(gets.filter((q) => /max\(rowid\)/i.test(q))).toHaveLength(1);
    expect(rs.map((r) => r.sampleCount)).toEqual([9, 9, 9]);
  });

  it('in-flight 结束后失败不留死锁：后续调用能正常查库', async () => {
    let n = 0;
    const db = {
      async run() { return { changes: 0 }; },
      async get(sql) {
        if (/max\(rowid\)/i.test(sql)) {
          n += 1;
          if (n === 1) throw new Error('boom');
          return { n: 5 };
        }
        if (/from ts_series/i.test(sql)) return { n: 1 };
        return undefined;
      },
      async all() { return []; },
    };
    const store = makeStore(db, 'sqlite');
    const [a, b] = await Promise.all([store.stats(), store.stats()]);
    expect(a.error).toMatch(/boom/);
    expect(b.error).toMatch(/boom/);
    const c = await store.stats();
    expect(c.error).toBeNull();
    expect(c.sampleCount).toBe(5);
  });
});

// ── 契约 ─────────────────────────────────────────────────────────────

describe('stats() —— 对外契约', () => {
  it('字段名保持不变，只新增 estimated', async () => {
    const { db } = makeMockDb(SQLITE_HANDLERS());
    const s = await makeStore(db, 'sqlite').stats();
    expect(Object.keys(s).sort()).toEqual([
      'cachedSeries', 'dbType', 'error', 'estimated',
      'newestMs', 'oldestMs', 'ready', 'sampleCount', 'seriesCount',
    ]);
  });

  it('未就绪时也带 estimated 字段（前端不用判空）', async () => {
    const s = await createTsdbStore({ getDb: () => null }).stats();
    expect(s.ready).toBe(false);
    expect(s.estimated).toBe(false);
    expect(s.sampleCount).toBeNull();
  });

  it('invalidateStatsCache 可手动作废', async () => {
    const { db, matched } = makeMockDb(SQLITE_HANDLERS());
    const store = makeStore(db, 'sqlite');
    await store.stats();
    store.invalidateStatsCache();
    await store.stats();
    expect(matched(/max\(rowid\)/i)).toHaveLength(2);
  });

  it('两个 store 实例的缓存互不影响（缓存是实例级，不是模块级）', async () => {
    const a = makeMockDb(SQLITE_HANDLERS());
    const b = makeMockDb(SQLITE_HANDLERS());
    const sa = makeStore(a.db, 'sqlite');
    const sb = makeStore(b.db, 'sqlite');
    await sa.stats();
    await sb.stats();
    expect(a.matched(/max\(rowid\)/i)).toHaveLength(1);
    expect(b.matched(/max\(rowid\)/i)).toHaveLength(1);
  });
});

// ── 慢查询回归 ───────────────────────────────────────────────────────

describe('慢查询回归：这条路径不再产生全表扫', () => {
  it('整轮 stats() 的 SQL 里没有 ts_sample 上的 count(*)', async () => {
    for (const [type, handlers] of [['postgres', PG_HANDLERS()], ['sqlite', SQLITE_HANDLERS()]]) {
      const { db, gets } = makeMockDb(handlers);
      await makeStore(db, type).stats();
      expect(gets.filter((q) => SAMPLE_COUNT_RE.test(q)), `${type} 分支`).toHaveLength(0);
    }
  });

  it('缓存窗口内的重复请求发出 0 条 SQL', async () => {
    const { db, gets } = makeMockDb(SQLITE_HANDLERS());
    const store = makeStore(db, 'sqlite');
    await store.stats();
    const baseline = gets.length;
    for (let i = 0; i < 20; i += 1) await store.stats(); // 面板 + 自采集 + 告警轮询
    expect(gets.length).toBe(baseline);
  });

  it('ensureSchema 之后每轮最多 4 条统计查询', async () => {
    const { db, matched } = makeMockDb(PG_HANDLERS());
    const store = makeStore(db, 'postgres');
    await store.ensureSchema();
    await store.stats();
    const statsQueries = [
      /from pg_class/i, /from ts_series/i,
      /order by ts_ms asc limit 1/i, /order by ts_ms desc limit 1/i,
    ].reduce((n, re) => n + matched(re).length, 0);
    expect(statsQueries).toBe(4);
  });
});

// 防止 vi 未使用告警（脚手架保留给后续调试用）
void vi;
