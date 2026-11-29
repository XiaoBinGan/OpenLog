/**
 * 243 生产测试报告的三条缺陷回归测试。
 *
 *   P0-1 多行追加只采最后一行 / 新建文件首段永不采集   → readFromOffset / drainFromOffset / chokidar 回调整链路
 *   P0-2 日志持久化被外键静默拒绝                      → machines 播种 + 失败可见（/api/health.logPersistence）+ 退避
 *   P1-2 限流按 IP、登录端点也吃配额、429 无 Retry-After → createRateLimiter
 *
 * 文件读取全部走**真实 fs**（临时目录），DB 走**真实 SQLite 适配层**：
 * 这几条 bug 都出在「真实现 + 真实时序」上，mock 掉 fs/db 就等于把要测的
 * 那几行代码一起 mock 掉了（旧实现被 mock 测试覆盖着，缺陷照样漏到线上）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'openlog-logpipe-'));
const DATA_DIR = path.join(TMP, 'data');
const LOG_DIR = path.join(TMP, 'logs');
const SETTINGS_FILE = path.join(TMP, 'settings.json');
const REMOTE_FILE = path.join(TMP, 'remote-servers.json');

// 准备数据/监听目录，并在**导入 server/index.js 之前**定好 env：
// 该模块在求值阶段就会 initDb + listen + startLogWatcher，env 之后再改已经晚了。
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });

// 首段日志（导入前就存在）—— 用来验证「初始扫描的 add 事件必须采首段」
fs.writeFileSync(path.join(LOG_DIR, 'pre.log'), 'P0 pre-existing first\nP1 pre-existing second\n');

// 打开持久化 + 采集所有级别 + 关掉自动分析（自动分析会去连 LLM）
fs.writeFileSync(SETTINGS_FILE, JSON.stringify({
  logPath: LOG_DIR,
  watchFiles: '*.log',
  refreshInterval: '60000',
  logPersistence: true,
  logPersistenceLevels: ['INFO', 'WARN', 'ERROR', 'FATAL', 'DEBUG', 'TRACE'],
  autoAnalysis: false,
}, null, 2));

process.env.OPENLOG_DATA_DIR = DATA_DIR;
process.env.OPENLOG_SETTINGS_PATH = SETTINGS_FILE;
process.env.REMOTE_CONFIG_PATH = REMOTE_FILE;
process.env.LOG_PATH = LOG_DIR;
// 端口随机化：alert.test.js 也 import 了 server/index.js（占用 vitest 配置里的 30999），
// 两个文件并发跑时抢同一端口会触发 uncaughtException → 进程被 shutdown。
process.env.PORT = String(32000 + Math.floor(Math.random() * 1500));
process.env.HOST = '127.0.0.1';
// 退避窗口压到 200ms 才能在一个用例里同时验证「失败后立刻跳过」和「窗口过后自动恢复」；
// 生产默认仍是 30s（见 index.js 的 LOG_PERSIST_RETRY_MS）。
process.env.OPENLOG_LOG_PERSIST_RETRY_MS = '200';

const idx = await import('../index.js');
const db = await import('../db/index.js');

const {
  readFromOffset, drainFromOffset, readInitialSegment,
  createRateLimiter, rateLimitKey, isRateLimitExempt,
  getLogPersistenceHealth, noteLogPersistenceFailure, persistLogRecord, ensureLogPersistenceMachine,
} = idx;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 轮询直到 fn 返回真值（真实 chokidar 事件是异步的，只能等） */
async function waitFor(fn, { timeout = 8000, interval = 50, label = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error(`等待超时: ${label}`);
    await sleep(interval);
  }
}

/**
 * 等待指定内容全部入库。
 *
 * 为什么需要「捅一下」：macOS 的 fsevents 偶尔把「创建 + 立即写入」合并成一次
 * 事件，甚至只给 add 不给 change。为了让用例不因平台事件合并而假红，
 * 每 3s 仍没等到就往文件尾追加一个换行（空行不入库，只制造一次 change 事件）。
 * 这不改变被测语义：无论走 add 还是 change，都必须是「从 offset 0 读整段」才对。
 */
async function waitForPersisted(file, lines, { timeout = 20000, pokeEvery = 3000 } = {}) {
  const start = Date.now();
  let nextPoke = start + pokeEvery;
  let pokes = 0;
  for (;;) {
    const contents = await persistedContents();
    if (lines.every((line) => contents.some((c) => c.includes(line)))) return true;
    if (Date.now() - start > timeout) {
      throw new Error(`等待超时：${lines.join(' / ')}（已入库 ${contents.length} 条）`);
    }
    if (Date.now() >= nextPoke && pokes < 3) {
      pokes += 1;
      nextPoke = Date.now() + pokeEvery;
      try { fs.appendFileSync(file, '\n'); } catch { /* 文件可能还没建好 */ }
    }
    await sleep(100);
  }
}

const tmpFile = (name, content = '') => {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, content);
  return p;
};

/** 持久化到 log_records 的日志内容（按 machine_id 过滤，避免别的用例干扰） */
async function persistedContents(machineId = 'default') {
  const rows = await db.listLogRecords({ machine_id: machineId, limit: 1000 });
  return rows.map((r) => String(r.content));
}

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

// ═══════════════════════════════════════════════════════════════════════════
// P0-1：增量读取契约
// ═══════════════════════════════════════════════════════════════════════════
describe('P0-1 readFromOffset —— 一次追加 N 行必须全部返回', () => {
  it('3 行一次追加 → 返回 3 行，nextOffset 停在最后一个换行之后', () => {
    const content = 'line1\nline2\nline3\n';
    const file = tmpFile('multi.log', content);
    const r = readFromOffset(file, 0);
    expect(r.lines).toEqual(['line1', 'line2', 'line3']);
    expect(r.nextOffset).toBe(Buffer.byteLength(content));
    expect(r.hasMore).toBe(false);
  });

  it('200 行突发追加 → 200 行全部返回（旧实现只回最后一行）', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `burst-${i}`);
    const file = tmpFile('burst.log', lines.join('\n') + '\n');
    const r = readFromOffset(file, 0);
    expect(r.lines).toHaveLength(200);
    expect(r.lines[0]).toBe('burst-0');
    expect(r.lines[199]).toBe('burst-199');
  });

  it('只返回新追加的部分（不重复消费已读字节）', () => {
    const file = tmpFile('incr.log', 'a\nb\n');
    const first = readFromOffset(file, 0);
    expect(first.lines).toEqual(['a', 'b']);
    fs.appendFileSync(file, 'c\n');
    const second = readFromOffset(file, first.nextOffset);
    expect(second.lines).toEqual(['c']);
  });

  it('CRLF 日志去掉 \\r，不把“看不见的尾巴”入库', () => {
    const file = tmpFile('crlf.log', 'x1\r\nx2\r\n');
    expect(readFromOffset(file, 0).lines).toEqual(['x1', 'x2']);
  });

  it('空行被丢弃，但不影响其它行', () => {
    const file = tmpFile('blank.log', 'k1\n\n   \nk2\n');
    expect(readFromOffset(file, 0).lines).toEqual(['k1', 'k2']);
  });
});

describe('P0-1 半行不消费（写入方还在写）', () => {
  it('末尾没有换行的半行 → 一条都不返回，偏移不动', () => {
    const file = tmpFile('half.log', 'full1\npartial-without-newline');
    const r = readFromOffset(file, 0);
    expect(r.lines).toEqual(['full1']);
    // 偏移必须停在第一个换行之后：半行留给下一轮，且下一轮不会重读 full1
    expect(r.nextOffset).toBe(Buffer.byteLength('full1\n'));
  });

  it('补上换行后 → 半行变成完整行入库，且只入库一次', () => {
    const file = tmpFile('half2.log', 'full1\npartial');
    const r1 = readFromOffset(file, 0);
    expect(r1.lines).toEqual(['full1']);
    fs.appendFileSync(file, '\n');
    const r2 = readFromOffset(file, r1.nextOffset);
    expect(r2.lines).toEqual(['partial']);
    // 再读一次：没有新内容
    const r3 = readFromOffset(file, r2.nextOffset);
    expect(r3.lines).toEqual([]);
    expect(r3.nextOffset).toBe(r2.nextOffset);
  });
});

describe('P0-1 预算截断不丢行', () => {
  it('maxLines 截断 → hasMore=true，剩余行下一轮读到', () => {
    const all = Array.from({ length: 10 }, (_, i) => `n${i}`);
    const file = tmpFile('cap.log', all.join('\n') + '\n');
    const r1 = readFromOffset(file, 0, { maxLines: 4 });
    expect(r1.lines).toEqual(['n0', 'n1', 'n2', 'n3']);
    expect(r1.hasMore).toBe(true);
    const r2 = readFromOffset(file, r1.nextOffset, { maxLines: 4 });
    expect(r2.lines).toEqual(['n4', 'n5', 'n6', 'n7']);
    expect(r2.hasMore).toBe(true);
    const r3 = readFromOffset(file, r2.nextOffset, { maxLines: 4 });
    expect(r3.lines).toEqual(['n8', 'n9']);
    expect(r3.hasMore).toBe(false);
  });

  it('drainFromOffset 多轮追平超过单轮预算的量（不积压）', () => {
    const all = Array.from({ length: 60 }, (_, i) => `d${i}`);
    const file = tmpFile('drain.log', all.join('\n') + '\n');
    // maxRounds 显式给足：默认 8 轮 × 5000 行是生产用的预算，
    // 这里为了用小 maxLines 也能验证「多轮累计」，把轮数放宽。
    const r = drainFromOffset(file, 0, { maxLines: 7, maxRounds: 20 });
    expect(r.lines).toHaveLength(60);
    expect(r.nextOffset).toBe(fs.statSync(file).size);
    expect(r.hasMore).toBe(false);
  });

  it('单轮预算用尽（轮数上限）时 hasMore 保持 true，偏移仍前进（后续事件继续消化，不丢）', () => {
    const all = Array.from({ length: 60 }, (_, i) => `e${i}`);
    const file = tmpFile('drain-cap.log', all.join('\n') + '\n');
    const r = drainFromOffset(file, 0, { maxLines: 7, maxRounds: 2 });
    expect(r.lines).toHaveLength(14);
    expect(r.hasMore).toBe(true);
    expect(r.nextOffset).toBeGreaterThan(0);
    // 从上次偏移继续，能把剩下的读完（证明「没丢，只是分批」）
    const rest = drainFromOffset(file, r.nextOffset, { maxLines: 7, maxRounds: 20 });
    expect(r.lines.length + rest.lines.length).toBe(60);
  });

  it('文件被截断/轮转 → rotated=true 并从头读，不会永久读空', () => {
    const file = tmpFile('rot.log', 'old1\nold2\n');
    const offset = fs.statSync(file).size;
    fs.writeFileSync(file, 'new\n'); // 变小 = 轮转
    const r = readFromOffset(file, offset);
    expect(r.rotated).toBe(true);
    expect(r.lines).toEqual(['new']);
  });
});

describe('P0-1 readInitialSegment —— 首段采集（含大小上限）', () => {
  it('回看末尾且跳过起点所在的半行（不能把一行的后半截当完整日志）', () => {
    const lines = Array.from({ length: 300 }, (_, i) => `L${String(i).padStart(3, '0')}-${'x'.repeat(40)}`);
    const file = tmpFile('tail.log', lines.join('\n') + '\n');
    const size = fs.statSync(file).size;
    const maxBytes = 1000; // 只回看末尾 1KB，起点必然落在某行中间
    const r = readInitialSegment(file, { maxBytes, maxLines: 1000 });

    expect(r.lines.length).toBeGreaterThan(0);
    // 每一行都必须是完整行（形如 L123-xxxx）
    for (const l of r.lines) expect(l).toMatch(/^L\d{3}-x+$/);
    // 偏移落在文件末尾（读完），文件本身不丢内容
    expect(r.nextOffset).toBe(size);
    // 只读末尾：行数远小于 300
    expect(r.lines.length).toBeLessThan(300);
  });

  it('maxLines 限制首段入库行数（避免首次挂载把海量行灌进内存/DB）', () => {
    const lines = Array.from({ length: 500 }, (_, i) => `M${i}`);
    const file = tmpFile('initcap.log', lines.join('\n') + '\n');
    const r = readInitialSegment(file, { maxBytes: 1024 * 1024, maxLines: 20 });
    expect(r.lines).toHaveLength(20);
    expect(r.hasMore).toBe(true); // 剩余行没丢，留给后续 change 事件
  });

  it('空文件不返回行、偏移为 0', () => {
    const file = tmpFile('empty.log', '');
    expect(readInitialSegment(file)).toMatchObject({ lines: [], nextOffset: 0 });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P0-1 端到端：chokidar 事件 → saveLog → log_records
// ═══════════════════════════════════════════════════════════════════════════
describe('P0-1 端到端：新建文件首段 + 多行追加都要入库', () => {
  let base = '';

  beforeAll(async () => {
    base = `http://127.0.0.1:${process.env.PORT}`;
    // /api/health 能通说明 listen 回调已跑到 startLogWatcher()（它是回调里第一句）
    await waitFor(async () => {
      try {
        const r = await fetch(`${base}/api/health`);
        return r.ok;
      } catch { return false; }
    }, { label: 'server 启动' });
  });

  it('导入前已存在的文件：初始扫描就把首段日志入库（旧实现完全不入库）', async () => {
    // 这条走的是「初始扫描的 add」，事件是确定性的，不加超时兜底
    await waitFor(async () => {
      const contents = await persistedContents();
      return contents.some((c) => c.includes('P0 pre-existing first'))
        && contents.some((c) => c.includes('P1 pre-existing second'));
    }, { label: 'pre.log 首段入库' });
  });

  it('新建文件首段入库；随后一次追加 3 行 → 3 条全部入库', async () => {
    const file = path.join(LOG_DIR, 'live.log');
    fs.writeFileSync(file, 'A1 created first\nA2 created second\n');
    await waitForPersisted(file, ['A1 created first', 'A2 created second']);

    fs.appendFileSync(file, 'B1 append one\nB2 append two\nB3 append three\n');
    await waitForPersisted(file, ['B1 append one', 'B2 append two', 'B3 append three']);
  });

  it('突发追加 20 行 → 20 条全部入库（不是 1 条）', async () => {
    const file = path.join(LOG_DIR, 'live.log');
    const lines = Array.from({ length: 20 }, (_, i) => `C${i} burst line`);
    fs.appendFileSync(file, lines.join('\n') + '\n');
    await waitForPersisted(file, lines, { timeout: 20000 });
  });

  it('不带换行的尾巴不入库；补上换行后才入库', async () => {
    const file = path.join(LOG_DIR, 'live.log');
    fs.appendFileSync(file, 'HALF no newline at eof');
    await sleep(600); // 给 chokidar 足够时间派发 change
    let contents = await persistedContents();
    expect(contents.some((c) => c.includes('HALF no newline at eof'))).toBe(false);

    fs.appendFileSync(file, '\n');
    await waitFor(async () => {
      const now = await persistedContents();
      return now.some((c) => c.includes('HALF no newline at eof'));
    }, { label: '补换行后半行入库' });
    // 只入库一次，没有重复
    contents = await persistedContents();
    expect(contents.filter((c) => c.includes('HALF no newline at eof'))).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P0-2：外键 / 失败可见 / 退避
// ═══════════════════════════════════════════════════════════════════════════
describe('P0-2 日志持久化外键', () => {
  it('machines 表自带 default 行（建库时播种），文件源写入不再撞外键', async () => {
    const machine = await db.getMachine('default');
    expect(machine).toBeTruthy();
    expect(String(machine.id)).toBe('default');
    expect(String(machine.name).length).toBeGreaterThan(0);
  });

  it('upsert 幂等：重复调用不报错、不产生重复行', async () => {
    await ensureLogPersistenceMachine('default');
    await ensureLogPersistenceMachine('default');
    const all = await db.listMachines();
    expect(all.filter((m) => String(m.id) === 'default')).toHaveLength(1);
  });

  it('machine_id 指向不存在的机器 → 外键真的会拒（证明这条约束是活的）', async () => {
    let caught = null;
    try {
      await db.insertLogRecord({
        id: `fk-probe-${Date.now()}`,
        machine_id: 'no-such-machine',
        source_type: 'file',
        source_name: 'x',
        content: 'should be rejected',
        severity: 'error',
        timestamp: Math.floor(Date.now() / 1000),
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeTruthy();
    expect(String(caught.message)).toMatch(/foreign key/i);
  });

  it('持久化失败必须可见：health 字段带上错误摘要与累计失败数', async () => {
    const err = new Error('FOREIGN KEY constraint failed');
    const health = noteLogPersistenceFailure(err);
    expect(health.ok).toBe(false);
    expect(health.failedCount).toBeGreaterThanOrEqual(1);
    expect(health.lastError).toContain('FOREIGN KEY');
    expect(health.lastErrorAt).toBeTruthy();

    // 通过 HTTP /api/health 也能读到（不只存在于进程内部变量）
    const base = `http://127.0.0.1:${process.env.PORT}`;
    const res = await fetch(`${base}/api/health`);
    const body = await res.json();
    expect(body.ok).toBe(true); // 原有字段语义不变
    expect(body).toHaveProperty('dbReady');
    expect(body.logPersistence).toMatchObject({ ok: false });
    expect(body.logPersistence.failedCount).toBeGreaterThanOrEqual(1);
  });

  it('退避：失败窗口内不再打 DB，窗口过后自动恢复', async () => {
    // 上一条刚置为失败 + retry=200ms
    const skipsBefore = getLogPersistenceHealth().skippedCount;
    const log = { id: `skip-${Date.now()}`, level: 'INFO', message: 'skip during backoff', timestamp: new Date().toISOString() };
    const skipped = await persistLogRecord(log, { id: 'default', name: '本地日志文件' });
    expect(skipped).toBe(false);
    expect(getLogPersistenceHealth().skippedCount).toBe(skipsBefore + 1);

    await sleep(260); // 退避窗口过去
    const ok = await persistLogRecord(
      { id: `after-retry-${Date.now()}`, level: 'INFO', message: 'after retry window', timestamp: new Date().toISOString() },
      { id: 'default', name: '本地日志文件' },
    );
    expect(ok).toBe(true);
    const health = getLogPersistenceHealth();
    expect(health.ok).toBe(true);
    expect(health.lastError).toBe(null);
    // 累计失败数不清零（用于看“坏过多少次”）
    expect(health.failedCount).toBeGreaterThanOrEqual(1);
  });

  it('自定义 watchSource id 也会自动补齐 machines 行（不只是 default）', async () => {
    const ok = await persistLogRecord(
      { id: `custom-${Date.now()}`, level: 'ERROR', message: 'custom source error', timestamp: new Date().toISOString() },
      { id: 'custom-source', name: '自定义源' },
    );
    expect(ok).toBe(true);
    const machine = await db.getMachine('custom-source');
    expect(machine).toBeTruthy();
  });

  it('播种 SQL 是方言化的「冲突即忽略」（三种库都能重复执行）', () => {
    expect(db.defaultMachineSeedSql('sqlite').sql).toContain('INSERT OR IGNORE');
    expect(db.defaultMachineSeedSql('postgres').sql).toMatch(/ON CONFLICT \(id\) DO NOTHING/);
    expect(db.defaultMachineSeedSql('mysql').sql).toContain('INSERT IGNORE');
    expect(db.defaultMachineSeedSql('sqlite').params).toEqual(['default', 'local', '本地日志文件']);
  });

  it('default 行被删掉（用户误删/恢复旧库）→ 失败可见，退避后自动补回并恢复写入', async () => {
    // 模拟线上事故：machines 里那行没了，但写入方还在写
    await db.deleteMachine('default');
    expect(await db.getMachine('default')).toBeFalsy(); // SQLite 适配层返回 undefined，PG 返回 null

    const failed = await persistLogRecord(
      { id: `gone-${Date.now()}`, level: 'ERROR', message: 'row deleted', timestamp: new Date().toISOString() },
      { id: 'default', name: '本地日志文件' },
    );
    expect(failed).toBe(false);
    expect(getLogPersistenceHealth().ok).toBe(false);
    expect(getLogPersistenceHealth().lastError).toMatch(/foreign key/i);

    await sleep(260); // 等退避窗口过去 → 重试时会重新 upsert machines 行
    const recovered = await persistLogRecord(
      { id: `recovered-${Date.now()}`, level: 'ERROR', message: 'recovered', timestamp: new Date().toISOString() },
      { id: 'default', name: '本地日志文件' },
    );
    expect(recovered).toBe(true);
    expect(await db.getMachine('default')).toBeTruthy();
    expect(getLogPersistenceHealth().ok).toBe(true);
    const contents = await persistedContents();
    expect(contents.some((c) => c.includes('recovered'))).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P1-2：限流
// ═══════════════════════════════════════════════════════════════════════════
function makeReq({ p = '/api/logs', auth, ip = '203.0.113.7' } = {}) {
  return {
    path: p,
    ip,
    socket: { remoteAddress: ip },
    headers: auth ? { authorization: `Bearer ${auth}` } : {},
  };
}

function makeRes() {
  return {
    headers: {},
    statusCode: 200,
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

function hit(mw, req) {
  const res = makeRes();
  let passed = false;
  mw(req, res, () => { passed = true; });
  return { res, passed };
}

describe('P1-2 限流键：优先 token，没 token 才按 IP', () => {
  it('rateLimitKey：同一 token → 同一个键；不同 token → 不同键；键里不含 token 明文', () => {
    const k1 = rateLimitKey(makeReq({ auth: 'secret-token-aaa' }));
    const k1b = rateLimitKey(makeReq({ auth: 'secret-token-aaa', ip: '198.51.100.9' }));
    const k2 = rateLimitKey(makeReq({ auth: 'secret-token-bbb' }));
    expect(k1).toBe(k1b);
    expect(k1).not.toBe(k2);
    expect(k1).not.toContain('secret-token-aaa');
    expect(k1).toMatch(/^token:[0-9a-f]{16}$/);
  });

  it('无 token 时按键退回 IP', () => {
    expect(rateLimitKey(makeReq())).toBe('ip:203.0.113.7');
    expect(rateLimitKey(makeReq({ ip: '::ffff:203.0.113.7' }))).toBe('ip:203.0.113.7');
  });

  it('不同 token 不共享配额（NAT 后面互不误伤）', () => {
    const mw = createRateLimiter({ max: 2, windowMs: 60_000, now: () => 1000 });
    const a = makeReq({ auth: 'token-a' });
    const b = makeReq({ auth: 'token-b' });

    expect(hit(mw, a).passed).toBe(true);
    expect(hit(mw, a).passed).toBe(true);
    expect(hit(mw, a).passed).toBe(false); // a 用完了
    expect(hit(mw, b).passed).toBe(true);  // b 完全不受影响
    expect(hit(mw, b).passed).toBe(true);
    expect(hit(mw, b).passed).toBe(false);
  });

  it('无 token 的请求仍按 IP 计（同一 IP 共享配额）', () => {
    const mw = createRateLimiter({ max: 1, windowMs: 60_000, now: () => 1000 });
    const ip = '198.51.100.20';
    expect(hit(mw, makeReq({ ip })).passed).toBe(true);
    expect(hit(mw, makeReq({ ip })).passed).toBe(false);
    // 同一 IP 带上不同 token → 换桶，不再受限
    expect(hit(mw, makeReq({ ip, auth: 'tok' })).passed).toBe(true);
  });

  it('窗口过期后额度重置', () => {
    let now = 1000;
    const mw = createRateLimiter({ max: 1, windowMs: 60_000, now: () => now });
    const req = makeReq({ auth: 'tok' });
    expect(hit(mw, req).passed).toBe(true);
    expect(hit(mw, req).passed).toBe(false);
    now += 60_001;
    expect(hit(mw, req).passed).toBe(true);
  });

  it('回环地址不限速（本地拨测/开发不受影响）', () => {
    const mw = createRateLimiter({ max: 1, windowMs: 60_000, now: () => 1000 });
    const req = makeReq({ ip: '127.0.0.1' });
    for (let i = 0; i < 5; i++) expect(hit(mw, req).passed).toBe(true);
  });
});

describe('P1-2 429 响应与豁免路径', () => {
  it('429 带 Retry-After / X-RateLimit-*，文案中文且保留 error 字段', () => {
    let now = 1_000_000;
    const mw = createRateLimiter({ max: 1, windowMs: 60_000, now: () => now });
    const req = makeReq({ auth: 'tok-429' });
    hit(mw, req);
    now += 5_000;
    const { res, passed } = hit(mw, req);

    expect(passed).toBe(false);
    expect(res.statusCode).toBe(429);
    expect(res.headers['Retry-After']).toBe('55'); // 还剩 55s
    expect(res.headers['X-RateLimit-Limit']).toBe('1');
    expect(res.headers['X-RateLimit-Remaining']).toBe('0');
    expect(res.body.error).toMatch(/请求过于频繁，请 55 秒后重试/);
    expect(res.body.retryAfter).toBe(55);
  });

  it('通过时也带 X-RateLimit-Remaining（客户端能提前退避）', () => {
    const mw = createRateLimiter({ max: 3, windowMs: 60_000, now: () => 1000 });
    const { res, passed } = hit(mw, makeReq({ auth: 'tok-remain' }));
    expect(passed).toBe(true);
    expect(res.headers['X-RateLimit-Limit']).toBe('3');
    expect(res.headers['X-RateLimit-Remaining']).toBe('2');
  });

  it('登录端点 / 健康检查 / 静态资源豁免（登录页刷新不会把自己锁死）', () => {
    const mw = createRateLimiter({ max: 1, windowMs: 60_000, now: () => 1000 });
    const paths = ['/api/auth/token', '/api/health', '/assets/index-abc123.js', '/', '/favicon.ico'];
    for (const p of paths) {
      for (let i = 0; i < 5; i++) {
        expect(hit(mw, makeReq({ p, ip: '203.0.113.99' })).passed).toBe(true);
      }
    }
    expect(isRateLimitExempt(makeReq({ p: '/api/auth/token' }))).toBe(true);
    expect(isRateLimitExempt(makeReq({ p: '/api/logs' }))).toBe(false);
  });
});
