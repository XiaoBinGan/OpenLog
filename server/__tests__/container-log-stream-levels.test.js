/**
 * container-log-stream-levels.test.js — 「入流级别」从硬编码变成设置项
 *
 * 事故背景（v1.7.2 遗留 1 / 243 实测）：
 *   `container-log-watch` 的**入流**级别在 index.js 里写死成
 *   `streamLevels: ['ERROR', 'FATAL', 'WARN']`。而 `containerLogWatchLevels`
 *   这个设置键的语义是「**弹窗**级别」（默认两级 ERROR/FATAL）—— 两个概念混在一个
 *   常量里，结果是「日志页能看到哪些级别」不可配置，改一次要改代码 + 发版。
 *
 * 这里钉住五件事：
 *   1. 新增设置键 `containerLogStreamLevels`（入流），默认 ['ERROR','FATAL','WARN']；
 *   2. `createContainerLogWatcher()` 传给 watcher 的 `streamLevels` **就是**这个设置值
 *      （spy 子类捕获真实构造参数，同时保留真类跑行为断言）；
 *   3. 改成 ['ERROR'] 后 WARN 真的不进日志流（与 container-log-to-stream.test.js 同口径）；
 *   4. 非法等级写侧 400（settings schema 的 levelArray），读侧对存量脏值回退默认三级；
 *   5. 弹窗级别（containerLogWatchLevels）与入流级别（containerLogStreamLevels）互不影响。
 *
 * 为什么 import 真实 server/index.js：本任务改的就是「index.js 的接线」，
 * 用假 settings 对象测会让「读的是哪个键」这件事故本身失去回归能力。
 * 与其他 import index.js 的用例一致：独立临时目录 + 随机端口，避免互相污染。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 捕获 index.js 传给 ContainerLogWatcher 的构造参数。
 * 用「继承真类的子类」而不是纯 fake：同一个对象既能断传参，又能直接 tick() 跑真实入流逻辑。
 */
const spy = vi.hoisted(() => ({ captured: [] }));

vi.mock('../container-log-watch.js', async (importOriginal) => {
  const actual = await importOriginal();
  class SpyContainerLogWatcher extends actual.ContainerLogWatcher {
    constructor(opts) {
      super(opts);
      spy.captured.push(opts);
    }
  }
  return { ...actual, ContainerLogWatcher: SpyContainerLogWatcher };
});

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'openlog-stream-levels-'));
const SETTINGS_FILE = path.join(TMP, 'settings.json');
const PORT = 34000 + Math.floor(Math.random() * 400);
const HOST = '127.0.0.1';
const BASE = `http://${HOST}:${PORT}`;

// 初始配置：**关掉**实时提醒后台定时器 —— 本用例手动调用工厂，
// 不想让 5s 一轮的 docker 轮询给断言引入噪声（也没有 docker 可连）。
fs.writeFileSync(SETTINGS_FILE, JSON.stringify({
  containerLogWatchEnabled: false,
  autoAnalysis: false,
}, null, 2));

process.env.OPENLOG_DATA_DIR = path.join(TMP, 'data');
process.env.OPENLOG_SETTINGS_PATH = SETTINGS_FILE;
process.env.REMOTE_CONFIG_PATH = path.join(TMP, 'remote-servers.json');
process.env.PORT = String(PORT);
process.env.HOST = HOST;
// 回环地址免鉴权（authMiddleware 只在非 production 放行），用例不必到处带 token
process.env.NODE_ENV = 'test';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** docker logs 的 8 字节帧格式 */
function frame(text) {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header.writeUInt32BE(1, 0); // stdout
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

let idx; // server/index.js 的导出
let ContainerLogWatcher; // 被 spy 包装过的真类

async function putSettings(body) {
  const res = await fetch(`${BASE}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function getSettings() {
  const res = await fetch(`${BASE}/api/settings`);
  expect(res.status).toBe(200);
  return res.json();
}

/** 用工厂给出的真实 opts 构造 watcher，只把 I/O 换成可控假数据，然后跑一轮 */
function runTickWith(opts, lines) {
  const alerts = [];
  const streamed = [];
  const errors = [];
  const clock = () => 1_700_000_000_000;
  const watcher = new ContainerLogWatcher({
    ...opts,
    listRunningSources: async () => ([{
      sourceId: 'local',
      sourceName: '本地 Docker',
      config: {},
      containers: [{ id: 'abc123456789', shortId: 'abc123', name: 'openlog' }],
    }]),
    fetchLogs: async () => Buffer.concat(lines.map((l) => frame(`2026-10-26T18:35:14Z ${l}\n`))),
    onAlert: (a) => alerts.push(a),
    onStreamLog: (e) => streamed.push(e),
    onError: (m) => errors.push(m),
    clock,
    // 关掉 toast 抑制，单独验证「入流等级白名单」
    suppressWindowMs: 0,
  });
  watcher.running = true; // 手动驱动 tick，不挂定时器
  return { watcher, alerts, streamed, errors };
}

beforeAll(async () => {
  idx = await import('../index.js');
  ({ ContainerLogWatcher } = await import('../container-log-watch.js'));

  const deadline = Date.now() + 45000;
  for (;;) {
    const res = await fetch(`${BASE}/api/health`).catch(() => null);
    const body = res && res.ok ? await res.json().catch(() => ({})) : {};
    if (body.dbReady === true) return;
    if (Date.now() > deadline) throw new Error('服务未能在 45s 内就绪（dbReady 一直为 false）');
    await sleep(250);
  }
}, 60000);

afterAll(() => {
  // 后台定时器都是 unref 的；这里显式停掉可能存在的实时提醒，避免影响后续用例
  try { idx?.stopContainerLogWatch?.(); } catch { /* 未导出也无需处理 */ }
});

describe('containerLogStreamLevels：默认值 = 三级，且真的传给 watcher', () => {
  it('defaultSettings 默认是 [ERROR, FATAL, WARN]（GET /api/settings 可见）', async () => {
    const settings = await getSettings();
    expect(settings.containerLogStreamLevels).toEqual(['ERROR', 'FATAL', 'WARN']);
  });

  it('createContainerLogWatcher() 传的 streamLevels 与设置值一致', async () => {
    const settings = await getSettings();
    const before = spy.captured.length;
    idx.createContainerLogWatcher();
    expect(spy.captured.length).toBe(before + 1);
    const opts = spy.captured[spy.captured.length - 1];
    expect(opts.streamLevels).toEqual(settings.containerLogStreamLevels);
    expect(opts.streamLevels).toEqual(['ERROR', 'FATAL', 'WARN']);
  });

  it('resolveContainerLogStreamLevels：非数组回落三级，大小写归一，脏值被丢掉', () => {
    expect(idx.resolveContainerLogStreamLevels(undefined)).toEqual(['ERROR', 'FATAL', 'WARN']);
    expect(idx.resolveContainerLogStreamLevels(null)).toEqual(['ERROR', 'FATAL', 'WARN']);
    expect(idx.resolveContainerLogStreamLevels('ERROR')).toEqual(['ERROR', 'FATAL', 'WARN']);
    // 保持原顺序、只做归一化与去重（不排序：设置的顺序就是用户看到的顺序）
    expect(idx.resolveContainerLogStreamLevels(['warn', 'error', 'error'])).toEqual(['WARN', 'ERROR']);
    // 全是脏值 → 归一化后为空 → 回落默认三级（不能变成「什么都不入流」）
    expect(idx.resolveContainerLogStreamLevels(['NOPE', 123])).toEqual(['ERROR', 'FATAL', 'WARN']);
    expect(idx.resolveContainerLogStreamLevels([])).toEqual(['ERROR', 'FATAL', 'WARN']);
  });
});

describe('改成 [ERROR] 后：WARN 不入流（行为与 container-log-to-stream 对齐）', () => {
  it('PUT containerLogStreamLevels: [ERROR] → 200，且工厂传参随之变化', async () => {
    const { status } = await putSettings({ containerLogStreamLevels: ['ERROR'] });
    expect(status).toBe(200);
    expect((await getSettings()).containerLogStreamLevels).toEqual(['ERROR']);

    idx.createContainerLogWatcher();
    expect(spy.captured[spy.captured.length - 1].streamLevels).toEqual(['ERROR']);
  });

  it('WARN 行：既不弹窗也不入流；ERROR 行：弹窗 + 入流', async () => {
    const opts = spy.captured[spy.captured.length - 1];
    const warn = runTickWith(opts, ['nginx [WARN] upstream timed out (110)']);
    await warn.watcher.tick();
    expect(warn.alerts, 'WARN 不该弹 toast（弹窗级别只有 ERROR/FATAL）').toHaveLength(0);
    expect(warn.streamed, 'WARN 不在入流级别里，不该进日志流').toHaveLength(0);

    const err = runTickWith(opts, ['vllm [ERROR] engine crashed: CUDA out of memory']);
    await err.watcher.tick();
    expect(err.alerts, 'ERROR 该弹 toast').toHaveLength(1);
    expect(err.streamed, 'ERROR 该入日志流').toHaveLength(1);
    expect(err.streamed[0].level).toBe('ERROR');
  });

  it('WARN 恢复进白名单后又入流（证明是设置生效，不是采集坏了）', async () => {
    expect((await putSettings({ containerLogStreamLevels: ['ERROR', 'WARN'] })).status).toBe(200);
    idx.createContainerLogWatcher();
    const opts = spy.captured[spy.captured.length - 1];
    expect(opts.streamLevels).toEqual(['ERROR', 'WARN']);
    const { watcher, alerts, streamed } = runTickWith(opts, ['nginx [WARN] upstream timed out (110)']);
    await watcher.tick();
    expect(alerts).toHaveLength(0);
    expect(streamed).toHaveLength(1);
    expect(streamed[0].level).toBe('WARN');
  });
});

describe('非法等级：写侧 400、读侧回退默认（两条路都有）', () => {
  it('PUT [NOPE] → 400 INVALID_SETTING_VALUE，且一个键都没写进去', async () => {
    const before = await getSettings();
    const { status, json } = await putSettings({ containerLogStreamLevels: ['NOPE'] });
    expect(status).toBe(400);
    expect(json.code).toBe('INVALID_SETTING_VALUE');
    // 文案用 schema 里的中文 label，details[0].key 才是稳定的键名（客户端按它定位字段）
    expect(json.error).toContain('容器日志入流等级');
    expect(json.details[0].key).toBe('containerLogStreamLevels');
    // 全有或全无：失败请求不改动任何键
    const after = await getSettings();
    expect(after.containerLogStreamLevels).toEqual(before.containerLogStreamLevels);
  });

  it('非字符串元素 / 非数组也 400', async () => {
    for (const bad of [[1], 'ERROR', { level: 'ERROR' }]) {
      const { status } = await putSettings({ containerLogStreamLevels: bad });
      expect(status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('小写合法等级被归一化成大写存储（与 levelArray 校验器一致）', async () => {
    expect((await putSettings({ containerLogStreamLevels: ['error', 'fatal', 'warn'] })).status).toBe(200);
    expect((await getSettings()).containerLogStreamLevels).toEqual(['ERROR', 'FATAL', 'WARN']);
  });
});

describe('弹窗级别与入流级别互不影响', () => {
  it('改弹窗级别不动入流级别', async () => {
    expect((await putSettings({
      containerLogWatchLevels: ['WARN'],
      containerLogStreamLevels: ['ERROR'],
    })).status).toBe(200);

    idx.createContainerLogWatcher();
    const opts = spy.captured[spy.captured.length - 1];
    expect(opts.levels).toEqual(['WARN']);
    expect(opts.streamLevels).toEqual(['ERROR']);

    // 行为侧：WARN 弹窗，但不入流（streamLevels 里没有 WARN）
    const { watcher, alerts, streamed } = runTickWith(opts, ['nginx [WARN] upstream timed out (110)']);
    await watcher.tick();
    expect(alerts).toHaveLength(1);
    expect(streamed).toHaveLength(0);
  });

  it('改入流级别不动弹窗级别', async () => {
    expect((await putSettings({ containerLogStreamLevels: ['ERROR', 'FATAL', 'WARN'] })).status).toBe(200);
    idx.createContainerLogWatcher();
    const opts = spy.captured[spy.captured.length - 1];
    expect(opts.levels, '弹窗级别仍是上一条用例设的 [WARN]').toEqual(['WARN']);
    expect(opts.streamLevels).toEqual(['ERROR', 'FATAL', 'WARN']);
  });

  it('两个键各存各的：containerLogWatchLevels 默认仍是两级', async () => {
    expect((await putSettings({ containerLogWatchLevels: ['ERROR', 'FATAL'] })).status).toBe(200);
    const settings = await getSettings();
    expect(settings.containerLogWatchLevels).toEqual(['ERROR', 'FATAL']);
    expect(settings.containerLogStreamLevels).toEqual(['ERROR', 'FATAL', 'WARN']);
  });
});

describe('副作用：改入流级别会重建 watcher（否则要重启容器才生效）', () => {
  it('PUT containerLogStreamLevels 且实时提醒开启时，工厂被重新调用一次', async () => {
    // 一个请求里同时开开关 + 改级别：restartContainerLogWatch 必须被触发
    const before = spy.captured.length;
    expect((await putSettings({
      containerLogWatchEnabled: true,
      containerLogStreamLevels: ['ERROR', 'WARN'],
    })).status).toBe(200);
    expect(spy.captured.length).toBe(before + 1);
    expect(spy.captured[spy.captured.length - 1].streamLevels).toEqual(['ERROR', 'WARN']);

    // 立刻关掉，别让后台 docker 轮询影响后续断言
    expect((await putSettings({ containerLogWatchEnabled: false })).status).toBe(200);
  });
});
