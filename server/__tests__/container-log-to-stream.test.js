/**
 * P3-1：容器巡检告警行「入日志流」的回归测试
 *
 * 243 实测：日志流页面「共 0 条 / 暂无日志数据」，而 `docker logs openlog` 里
 * 有 197 条 ERROR/WARN —— 巡检抓到了、只推了 toast，这些行从来没进过日志流。
 *
 * 这里钉住四件事：
 *   1. 注入 `onStreamLog` 后，**同一行**被 5s 一轮的巡检反复拉到也只入流一次；
 *   2. 去重表有 500 条上限 + 30 分钟 TTL，且淘汰的是最旧的那条；
 *   3. 入流字段与文件采集一致（source_type/source_name/level/message/timestamp）；
 *   4. 不注入回调时完全向后兼容（只走原来的 toast 路径）。
 */
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const {
  ContainerLogWatcher,
  buildContainerStreamEntry,
  streamDedupeKey,
  MAX_STREAM_KEYS,
  STREAM_DEDUPE_TTL_MS,
} = await import('../container-log-watch.js');

/** docker logs 的 8 字节帧格式（与 container-log-watch.test.js 一致） */
function frame(text) {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header.writeUInt32BE(1, 0); // stdout
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

const LINE = 'vllm [ERROR] engine crashed: CUDA out of memory';

function makeSources(containers) {
  return [{ sourceId: 'local', sourceName: '本地 Docker', config: {}, containers }];
}

/** 一个可控时钟：所有窗口/TTL 判定都走它，避免用真实时间做等待 */
function makeClock(start = 1_700_000_000_000) {
  const state = { now: start };
  const clock = () => state.now;
  clock.advance = (ms) => { state.now += ms; };
  return clock;
}

/** 构造一个只吐固定日志的 watcher（手动 tick，不启定时器） */
function makeWatcher({ clock, logs = [LINE], opts = {} } = {}) {
  const alerts = [];
  const streamed = [];
  const errors = [];
  const watcher = new ContainerLogWatcher({
    listRunningSources: async () => makeSources([{ id: 'abc123456789', shortId: 'abc123', name: 'openlog' }]),
    fetchLogs: async () => Buffer.concat(logs.map((l) => frame(`2026-10-26T18:35:14Z ${l}\n`))),
    onAlert: (a) => alerts.push(a),
    onStreamLog: (e) => streamed.push(e),
    onError: (m) => errors.push(m),
    intervalMs: 5000,
    clock,
    ...opts,
  });
  // 手动驱动 tick（不调 start()：它会立刻跑一轮并挂定时器，让用例不稳定）
  watcher.running = true;
  return { watcher, alerts, streamed, errors };
}

describe('巡检告警 → 日志流：去重', () => {
  it('同一条重复 5 次拉取（抑制窗口关闭时 toast 报 5 次）只入流 1 次', async () => {
    const clock = makeClock();
    // suppressWindowMs: 0 = 关掉 toast 抑制，单独验证「入流去重」不依赖抑制窗口
    const { watcher, alerts, streamed } = makeWatcher({ clock, opts: { suppressWindowMs: 0 } });

    for (let i = 0; i < 5; i++) {
      await watcher.tick();
      clock.advance(5000); // 巡检间隔 5s
    }

    expect(alerts, 'toast 每次都要弹（抑制已关闭）').toHaveLength(5);
    expect(streamed, '日志流只该有 1 条').toHaveLength(1);
    expect(streamed[0].message).toContain('CUDA out of memory');
    expect(watcher.streamedKeyCount).toBe(1);
  });

  it('默认抑制窗口下同样只入流 1 次', async () => {
    const clock = makeClock();
    const { watcher, alerts, streamed } = makeWatcher({ clock });
    for (let i = 0; i < 5; i++) { await watcher.tick(); clock.advance(5000); }
    expect(alerts).toHaveLength(1);   // 10 分钟窗口内只报一次（既有行为）
    expect(streamed).toHaveLength(1);
  });

  it('单轮里同一行重复 5 遍：5 条 toast、1 条入流', async () => {
    const clock = makeClock();
    const { watcher, alerts, streamed } = makeWatcher({
      clock,
      logs: [LINE, LINE, LINE, LINE, LINE],
      opts: { suppressWindowMs: 0 },
    });
    await watcher.tick();
    expect(alerts).toHaveLength(5);
    expect(streamed).toHaveLength(1);
  });

  it('不同容器的同一条错误各自入流（不跨容器合并）', async () => {
    const clock = makeClock();
    const streamed = [];
    const watcher = new ContainerLogWatcher({
      listRunningSources: async () => makeSources([
        { id: 'aaaaaaaaaaaa', shortId: 'aaaa', name: 'svc-a' },
        { id: 'bbbbbbbbbbbb', shortId: 'bbbb', name: 'svc-b' },
      ]),
      fetchLogs: async () => frame(`2026-10-26T18:35:14Z ${LINE}\n`),
      onAlert: () => {},
      onStreamLog: (e) => streamed.push(e),
      intervalMs: 5000,
      clock,
    });
    watcher.running = true;
    await watcher.tick();
    expect(streamed.map((e) => e.source_name).sort()).toEqual(['svc-a', 'svc-b']);
  });

  it('TTL 30 分钟后同一条可以再次入流', async () => {
    const clock = makeClock();
    const { watcher, streamed } = makeWatcher({ clock, opts: { suppressWindowMs: 0 } });
    await watcher.tick();
    clock.advance(5000);
    await watcher.tick();
    expect(streamed).toHaveLength(1);

    // 刚好不到 TTL：仍然算重复
    clock.advance(STREAM_DEDUPE_TTL_MS - 5000 - 1);
    await watcher.tick();
    expect(streamed).toHaveLength(1);

    // 越过 TTL：允许再入一次（「同一个崩溃循环复发」要先看见）
    clock.advance(2);
    await watcher.tick();
    expect(streamed).toHaveLength(2);
  });

  it('去重表上限 500 条，超出淘汰最旧的那条', () => {
    const clock = makeClock();
    const watcher = new ContainerLogWatcher({
      listRunningSources: async () => [],
      fetchLogs: async () => Buffer.alloc(0),
      clock,
    });

    expect(MAX_STREAM_KEYS).toBe(500);
    for (let i = 0; i < MAX_STREAM_KEYS; i++) {
      expect(watcher.claimStreamSlot(`key-${i}`, clock.now)).toBe(true);
    }
    expect(watcher.streamedKeyCount).toBe(MAX_STREAM_KEYS);

    // 窗口内重复 → 拒绝
    expect(watcher.claimStreamSlot('key-0', clock.now)).toBe(false);
    expect(watcher.claimStreamSlot('key-499', clock.now)).toBe(false);

    // 第 501 条 → 淘汰最旧的 key-0，总量不涨
    expect(watcher.claimStreamSlot('key-500', clock.now)).toBe(true);
    expect(watcher.streamedKeyCount).toBe(MAX_STREAM_KEYS);
    expect(watcher.streamedKeyCount).toBeLessThanOrEqual(MAX_STREAM_KEYS);

    // key-0 已被淘汰 → 再次入流成功（并顺手淘汰 key-1）
    expect(watcher.claimStreamSlot('key-0', clock.now)).toBe(true);
    expect(watcher.streamedKeyCount).toBe(MAX_STREAM_KEYS);
    // 较新的 key 仍在表里
    expect(watcher.claimStreamSlot('key-400', clock.now)).toBe(false);
  });
});

describe('巡检告警 → 日志流：入流字段', () => {
  it('字段与文件采集对齐（source_type/source_name/level/message/timestamp）', async () => {
    const clock = makeClock();
    const { watcher, streamed } = makeWatcher({ clock });
    await watcher.tick();

    expect(streamed).toHaveLength(1);
    const entry = streamed[0];
    expect(entry).toMatchObject({
      source_type: 'container',
      source_name: 'openlog',           // 容器名（日志页按来源筛选用的就是这个）
      level: 'ERROR',                   // 从行内解析
      timestamp: '2026-10-26T18:35:14Z', // docker 自带时间戳
      source: '本地 Docker/openlog',     // 与文件源的「源名/文件名」同形
      containerName: 'openlog',
      sourceId: 'local',
    });
    // message 必须是**原文**（搜索命中靠它），不能是抹掉数字后的模板
    expect(entry.message).toBe(LINE);
    expect(entry.id).toBeTruthy();
    // metadata 保留原始行（与文件采集的 { raw } 同形）
    expect(JSON.parse(entry.metadata).raw).toBe(LINE);
    expect(entry.fingerprint).toBeTruthy();
  });

  it('WARN 行也入流，并且 level 保留 WARN', async () => {
    const clock = makeClock();
    const { watcher, streamed } = makeWatcher({
      clock,
      logs: ['nginx [WARN] upstream timed out (110)'],
      opts: { levels: ['ERROR', 'FATAL', 'WARN'] },
    });
    await watcher.tick();
    expect(streamed).toHaveLength(1);
    expect(streamed[0].level).toBe('WARN');
    expect(streamed[0].message).toContain('upstream timed out');
  });

  it('streamLevels 比 toast 宽一档：WARN 入流但不弹窗', async () => {
    // index.js 的真实配置就是这一组：toast=ERROR/FATAL，日志流=ERROR/FATAL/WARN。
    // 243 上「197 条 ERROR/WARN 页面显示 0 条」的修法就靠这条。
    const clock = makeClock();
    const { watcher, alerts, streamed } = makeWatcher({
      clock,
      logs: ['nginx [WARN] upstream timed out (110)'],
      opts: { levels: ['ERROR', 'FATAL'], streamLevels: ['ERROR', 'FATAL', 'WARN'] },
    });
    await watcher.tick();
    expect(alerts, 'WARN 不该弹 toast').toHaveLength(0);
    expect(streamed, 'WARN 应该进日志流').toHaveLength(1);
    expect(streamed[0].level).toBe('WARN');
  });

  it('不传 streamLevels 时默认等于 toast 等级（v1.7.1 行为不变）', async () => {
    const clock = makeClock();
    const { watcher, alerts, streamed } = makeWatcher({
      clock,
      logs: ['nginx [WARN] upstream timed out (110)'],
      opts: { levels: ['ERROR', 'FATAL'] },
    });
    await watcher.tick();
    expect(alerts).toHaveLength(0);
    expect(streamed, '默认不采 WARN').toHaveLength(0);
  });

  it('INFO 行永远不入流（直接调用也被等级白名单挡住）', async () => {
    const clock = makeClock();
    const { watcher } = makeWatcher({ clock, opts: { streamLevels: ['ERROR', 'FATAL', 'WARN'] } });
    expect(watcher.deliverStreamEntry({
      containerKey: 'local:abc',
      containerName: 'openlog',
      level: 'INFO',
      line: 'INFO all good',
      fingerprint: 'fp',
    })).toBeNull();
    expect(watcher.streamedKeyCount).toBe(0);
  });

  it('buildContainerStreamEntry 在缺少时间戳时回落到本轮时间', () => {
    const entry = buildContainerStreamEntry({
      sourceId: 'local',
      sourceName: 'docker',
      containerId: 'abc123',
      containerName: 'svc',
      level: 'fatal',
      line: 'FATAL boom',
      fingerprint: 'fp',
      now: Date.parse('2026-10-26T18:35:14Z'),
    });
    expect(entry.timestamp).toBe('2026-10-26T18:35:14.000Z');
    expect(entry.level).toBe('FATAL');
    expect(entry.source_name).toBe('svc');
  });
});

describe('巡检告警 → 日志流：向后兼容', () => {
  it('不注入 onStreamLog 时只走原来的 toast 路径，且不报错', async () => {
    const clock = makeClock();
    const alerts = [];
    const errors = [];
    const watcher = new ContainerLogWatcher({
      listRunningSources: async () => makeSources([{ id: 'abc123456789', shortId: 'abc123', name: 'openlog' }]),
      fetchLogs: async () => frame(`2026-10-26T18:35:14Z ${LINE}\n`),
      onAlert: (a) => alerts.push(a),
      onError: (m) => errors.push(m),
      intervalMs: 5000,
      clock,
    });
    watcher.running = true;
    await watcher.tick();

    expect(alerts).toHaveLength(1);
    expect(errors).toEqual([]);
    // 未注入回调 → 入流是空操作
    expect(watcher.deliverStreamEntry({
      containerKey: 'local:abc',
      containerName: 'openlog',
      level: 'ERROR',
      line: LINE,
      fingerprint: 'fp',
    })).toBeNull();
    expect(watcher.streamedKeyCount).toBe(0);
  });

  it('入流回调抛错不会打断巡检（后续容器照常上报）', async () => {
    const clock = makeClock();
    const alerts = [];
    const errors = [];
    const watcher = new ContainerLogWatcher({
      listRunningSources: async () => makeSources([
        { id: 'aaaaaaaaaaaa', shortId: 'aaaa', name: 'svc-a' },
        { id: 'bbbbbbbbbbbb', shortId: 'bbbb', name: 'svc-b' },
      ]),
      fetchLogs: async () => frame(`2026-10-26T18:35:14Z ${LINE}\n`),
      onAlert: (a) => alerts.push(a),
      onStreamLog: () => { throw new Error('日志流写坏了'); },
      onError: (m) => errors.push(m),
      intervalMs: 5000,
      clock,
    });
    watcher.running = true;
    await watcher.tick();
    expect(alerts).toHaveLength(2);
    expect(errors.join(' ')).toContain('日志流写坏了');
  });

  it('streamDedupeKey 对容器 / 指纹 / 原始行任一不同都给出不同 key', () => {
    const base = streamDedupeKey('local:abc', 'fp1', 'ERROR same');
    expect(streamDedupeKey('local:abc', 'fp1', 'ERROR same')).toBe(base);
    expect(streamDedupeKey('local:xyz', 'fp1', 'ERROR same')).not.toBe(base);
    expect(streamDedupeKey('local:abc', 'fp2', 'ERROR same')).not.toBe(base);
    expect(streamDedupeKey('local:abc', 'fp1', 'ERROR other')).not.toBe(base);
  });
});

describe('index.js 接线（与真实日志流共用同一套写入路径）', () => {
  it('容器告警经 saveLog + broadcast({type:"log"}) 进入日志流', () => {
    const src = fs.readFileSync(path.join(PROJECT_ROOT, 'server', 'index.js'), 'utf8');
    const start = src.indexOf('onStreamLog:');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('onError: (msg) =>', start);
    expect(end).toBeGreaterThan(start);
    const block = src.slice(start, end);

    // 必须走与文件采集同一套写入路径，否则日志页的筛选/搜索/持久化都用不上
    expect(block).toContain('saveLog(entry');
    expect(block).toContain("broadcast({ type: 'log'");
    // 容器错误已经有巡检告警链路，这里不应再排一次 AI 分析（LLM 成本翻倍）
    expect(block).toContain('autoAnalysis: false');
  });
});
