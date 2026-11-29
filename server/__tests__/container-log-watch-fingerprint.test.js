/**
 * P2-8：容器日志告警的「消息指纹」归并。
 *
 * 243 生产实测：`docker logs openlog --since 24h` 里 197 条 ERROR/WARN，
 * 去掉重复只剩 4 条（consul RPC failed / memberlist receive / Coordinate.Update /
 * nginx 静态 404）。真正要看的告警被这 4 条热点淹没了。
 *
 * 这里覆盖三件事：
 *   1. 同一模板连发 5 次 → 只上报 1 次，窗口过后的第 2 次上报带 `suppressed: 4`；
 *   2. 不同容器的同一模板不合并（各报各的）；
 *   3. 指纹表有上限（600 个 → ≤ 500），且按最久未见淘汰（热点不会被挤掉）。
 */
import { describe, it, expect } from 'vitest';

const {
  collectAlerts, createSuppressionState, messageTemplate, messageFingerprint,
  ContainerLogWatcher, MAX_FINGERPRINTS, DEFAULT_SUPPRESS_WINDOW_MS,
  resolveSuppressWindowMs, normalizeSuppressWindowMs,
} = await import('../container-log-watch.js');

const WINDOW = DEFAULT_SUPPRESS_WINDOW_MS;
const at = (text, timestamp = '2026-10-26T18:35:14Z') => ({ timestamp, line: text });

/** 真实热点之一：同一句 RPC failed，只有 IP/端口/耗时在变 */
const rpcFailed = (ip, port, ms) =>
  `consul_dc_client [ERROR] agent.client: RPC failed to server: method=Catalog.Register `
  + `error="rpc error: dial tcp ${ip}:${port}: connect: connection refused" elapsed=${ms}ms`;

/** docker logs 的 8 字节帧格式（与 docker.js / 既有测试一致） */
function frame(text) {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

describe('messageTemplate / messageFingerprint —— 消息模板与指纹', () => {
  it('时间戳 / 数字 / 0x 十六进制 / 长十六进制 / UUID 都被归一成占位符', () => {
    const tpl = messageTemplate(
      '2026-10-26T18:35:14.532Z ERROR open /usr/share/nginx/html/metrics failed after 42 retries '
      + 'ptr=0x7f3a1b2c trace=3f2504e0-4f89-11d3-9a0c-0305e82c3301 req_ab12cd34',
    );
    expect(tpl).toContain('<ts>');
    expect(tpl).toContain('<n>');
    expect(tpl).toContain('<hex>');
    expect(tpl).toContain('<uuid>');
    expect(tpl).toContain('<reqid>');
    expect(tpl).not.toMatch(/\d/);
  });

  it('syslog / 只有时间的行也归一（同一句两边指纹相同）', () => {
    const a = messageFingerprint('Mon Oct 26 18:35:14 2026 ERROR memberlist: failed to receive');
    const b = messageFingerprint('Tue Oct 27 09:00:01 2026 ERROR memberlist: failed to receive');
    const c = messageFingerprint('18:35:14.532 ERROR memberlist: failed to receive');
    expect(a).toBe(b);
    expect(a).toBe(c);
  });

  it('真实热点：只差 IP/端口/耗时的两行是同一个指纹', () => {
    expect(messageFingerprint(rpcFailed('127.0.0.1', 8300, 12)))
      .toBe(messageFingerprint(rpcFailed('10.0.0.5', 8301, 987)));
  });

  it('不同消息模板的指纹不同', () => {
    expect(messageFingerprint('ERROR Coordinate.Update failed'))
      .not.toBe(messageFingerprint('ERROR memberlist: failed to receive'));
    expect(messageTemplate('ERROR Coordinate.Update failed'))
      .not.toBe(messageTemplate('ERROR memberlist: failed to receive'));
  });

  it('指纹定长 16 位 hex，空输入不炸', () => {
    expect(messageFingerprint(rpcFailed('1.2.3.4', 1, 1))).toMatch(/^[0-9a-f]{16}$/);
    expect(messageFingerprint('')).toMatch(/^[0-9a-f]{16}$/);
    expect(messageFingerprint(undefined)).toMatch(/^[0-9a-f]{16}$/);
    expect(messageTemplate(null)).toBe('');
  });
});

describe('collectAlerts —— 首次立即上报 + 窗口内只计数', () => {
  it('同一模板连发 5 次只上报 1 次，第 2 次上报带 suppressed: 4', () => {
    const state = createSuppressionState();
    const now = 1_700_000_000_000;

    const first = collectAlerts(
      Array.from({ length: 5 }, () => at(rpcFailed('127.0.0.1', 8300, 12))),
      state,
      { now, container: 'local:abc123' },
    );
    expect(first.events).toHaveLength(1);
    expect(first.dropped).toBe(4);
    expect(first.events[0].suppressed).toBe(0); // 首次出现：没有「之前被抑制」的计数
    expect(first.events[0].fingerprint).toMatch(/^[0-9a-f]{16}$/);

    // 窗口过后再来一条 → 第 2 次上报，把之前抑制的 4 条带上
    const second = collectAlerts(
      [at(rpcFailed('10.0.0.9', 8302, 44))],
      state,
      { now: now + WINDOW + 1, container: 'local:abc123' },
    );
    expect(second.events).toHaveLength(1);
    expect(second.events[0].suppressed).toBe(4);
  });

  it('窗口内多次到达的抑制数会累积到下一次上报', () => {
    const state = createSuppressionState();
    const now = 1_700_000_000_000;
    collectAlerts([at(rpcFailed('1.1.1.1', 1, 1))], state, { now, container: 'c' });
    // 窗口内 3 次（分 3 轮到达，模拟巡检间隔）
    for (let i = 0; i < 3; i++) {
      const r = collectAlerts([at(rpcFailed('1.1.1.1', 1, 2))], state, { now: now + 1000 + i, container: 'c' });
      expect(r.events).toHaveLength(0);
    }
    const next = collectAlerts([at(rpcFailed('1.1.1.1', 1, 3))], state, { now: now + WINDOW + 5, container: 'c' });
    expect(next.events).toHaveLength(1);
    expect(next.events[0].suppressed).toBe(3);
  });

  it('不同容器的同一模板不合并（各报各的）', () => {
    const state = createSuppressionState();
    const now = 1_700_000_000_000;
    const a = collectAlerts([at(rpcFailed('1.1.1.1', 1, 1))], state, { now, container: 'local:aaa' });
    const b = collectAlerts([at(rpcFailed('1.1.1.1', 1, 1))], state, { now: now + 1, container: 'local:bbb' });
    expect(a.events).toHaveLength(1);
    expect(b.events).toHaveLength(1);
    // 第二个容器不该被第一个容器「顺带」抑制
    expect(b.events[0].suppressed).toBe(0);
  });

  it('同一容器里的不同模板各报一次（不会把 4 条热点压成 1 条）', () => {
    const state = createSuppressionState();
    const lines = [
      at(rpcFailed('1.1.1.1', 1, 1)),
      at('consul_dc_client [ERROR] memberlist: failed to receive udp packet from 10.0.0.2:8301'),
      at('consul_dc_client [WARN] Coordinate.Update failed for node 10.0.0.3'),
      at('odysseus-releases [ERROR] open() "/usr/share/nginx/html/metrics" failed (2: No such file or directory)'),
    ];
    const { events } = collectAlerts(lines, state, {
      now: 1_700_000_000_000, container: 'local:abc', levels: ['ERROR', 'WARN'],
    });
    expect(events).toHaveLength(4);
    expect(new Set(events.map(e => e.fingerprint)).size).toBe(4);
  });

  it('既有字段形状不变，只新增 fingerprint / suppressed', () => {
    const { events } = collectAlerts([at('ERROR boom happened')], createSuppressionState(), { now: 1 });
    const ev = events[0];
    expect(ev).toMatchObject({ level: 'ERROR', content: 'boom happened' });
    expect(typeof ev.line).toBe('string');
    expect(typeof ev.signature).toBe('string');
    expect(ev.timestamp).toBe('2026-10-26T18:35:14Z');
    // 新增字段（可选，前端 toast 不依赖）
    expect(ev).toHaveProperty('fingerprint');
    expect(ev).toHaveProperty('suppressed', 0);
  });

  it('窗口配成 0 时关闭抑制（每条都上报）', () => {
    const state = createSuppressionState();
    const { events } = collectAlerts(
      Array.from({ length: 5 }, () => at('ERROR same template')),
      state,
      { now: 1000, suppressWindowMs: 0, container: 'c' },
    );
    expect(events).toHaveLength(5);
  });
});

describe('collectAlerts —— 指纹表上限与 LRU 淘汰', () => {
  /** 用两位字母造 600 个互不相同的模板（模板里不能带数字，会被归一化） */
  const word = (i) => String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26));

  it('塞 600 个指纹后长度 ≤ 500', () => {
    const state = createSuppressionState();
    for (let i = 0; i < 600; i++) {
      collectAlerts([at(`ERROR unique pattern ${word(i)}`)], state, { now: 1000 + i, container: 'c' });
    }
    expect(state.fingerprints.size).toBeLessThanOrEqual(MAX_FINGERPRINTS);
    expect(MAX_FINGERPRINTS).toBe(500);
  });

  it('按「最久未见」淘汰：热点指纹会留下，一次性噪声先出局', () => {
    const state = createSuppressionState();
    // 热点：一直出现
    collectAlerts([at('ERROR hot template')], state, { now: 1000, container: 'c' });
    // 500 条一次性噪声；每一轮都顺带摸一下热点，模拟它持续发生（时间戳严格比噪声新）
    for (let i = 0; i < 500; i++) {
      collectAlerts([at(`ERROR noise ${word(i)}`)], state, { now: 1100 + i * 2, container: 'c' });
      collectAlerts([at('ERROR hot template')], state, { now: 1100 + i * 2 + 1, container: 'c' });
    }
    expect(state.fingerprints.size).toBeLessThanOrEqual(MAX_FINGERPRINTS);
    // 指纹是对「去掉等级前缀后的正文」算的（parseLogLevel 的 content），所以这里用 'hot template'
    const hotFp = messageFingerprint('hot template');
    expect(state.fingerprints.has(`c\u0000${hotFp}`)).toBe(true);
  });

  it('自定义上限生效', () => {
    const state = createSuppressionState();
    for (let i = 0; i < 50; i++) {
      collectAlerts([at(`ERROR p ${word(i)}`)], state, { now: 1000 + i, maxFingerprints: 10 });
    }
    expect(state.fingerprints.size).toBe(10);
  });
});

describe('resolveSuppressWindowMs —— 窗口可配置', () => {
  it('默认 10 分钟', () => {
    expect(DEFAULT_SUPPRESS_WINDOW_MS).toBe(10 * 60 * 1000);
    expect(resolveSuppressWindowMs({})).toBe(DEFAULT_SUPPRESS_WINDOW_MS);
  });

  it('环境变量可覆盖；0 = 关闭抑制；非法值回落默认', () => {
    expect(resolveSuppressWindowMs({ OPENLOG_LOG_WATCH_SUPPRESS_MS: '60000' })).toBe(60000);
    expect(resolveSuppressWindowMs({ OPENLOG_LOG_WATCH_SUPPRESS_MS: '0' })).toBe(0);
    expect(resolveSuppressWindowMs({ OPENLOG_LOG_WATCH_SUPPRESS_MS: 'abc' })).toBe(DEFAULT_SUPPRESS_WINDOW_MS);
    expect(normalizeSuppressWindowMs(undefined)).toBe(DEFAULT_SUPPRESS_WINDOW_MS);
    expect(normalizeSuppressWindowMs(-5)).toBe(DEFAULT_SUPPRESS_WINDOW_MS);
  });
});

describe('ContainerLogWatcher —— 端到端归并', () => {
  const sources = (containers) => [{ sourceId: 'local', sourceName: '本地 Docker', config: {}, containers }];

  function makeWatcher({ containers, fetchLogs, onAlert, clock, suppressWindowMs }) {
    const w = new ContainerLogWatcher({
      listRunningSources: async () => sources(containers),
      fetchLogs,
      onAlert: (a) => onAlert(a),
      intervalMs: 1000,
      suppressWindowMs,
      clock,
    });
    // 不走 start()：测试只需要手动 tick，避免真实定时器与首轮 tick 互相干扰
    w.running = true;
    return w;
  }

  it('一轮里同一模板炸 58 次只推 1 条；下一轮窗口内静默；窗口后带 suppressed 再报', async () => {
    let now = 1_700_000_000_000;
    const alerts = [];
    const logs = Buffer.concat([
      // 58 条「同一句、只有 IP/端口/耗时在变」的 RPC failed
      ...Array.from({ length: 58 }, (_, i) =>
        frame(`2026-10-26T18:35:${String(i % 60).padStart(2, '0')}Z ${rpcFailed('127.0.0.1', 8300 + i, i)}\n`)),
    ]);
    const w = makeWatcher({
      containers: [{ id: 'abc123456789', shortId: 'abc123', name: 'consul_dc_client' }],
      fetchLogs: async () => logs,
      onAlert: (a) => alerts.push(a),
      clock: () => now,
    });

    await w.tick();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      sourceId: 'local', containerName: 'consul_dc_client', containerId: 'abc123', level: 'ERROR',
    });
    expect(alerts[0].content).toContain('RPC failed');
    expect(alerts[0].fingerprint).toMatch(/^[0-9a-f]{16}$/);

    // 下一轮（30s 后）同样的日志：窗口内，完全静默
    now += 30_000;
    await w.tick();
    expect(alerts).toHaveLength(1);

    // 窗口过后（10 分钟后）同样的日志：再报一次，并带上「同类已抑制 N 条」
    now += WINDOW;
    await w.tick();
    expect(alerts).toHaveLength(2);
    expect(alerts[1].suppressed).toBeGreaterThanOrEqual(58);
    w.stop();
  });

  it('不同容器的同一模板各自上报', async () => {
    const alerts = [];
    const now = 1_700_000_000_000;
    const logs = frame(`2026-10-26T18:35:14Z ${rpcFailed('127.0.0.1', 8300, 3)}\n`);
    const w = makeWatcher({
      containers: [
        { id: 'aaaaaaaaaaaa', shortId: 'aaaaaa', name: 'consul-a' },
        { id: 'bbbbbbbbbbbb', shortId: 'bbbbbb', name: 'consul-b' },
      ],
      fetchLogs: async () => logs,
      onAlert: (a) => alerts.push(a),
      clock: () => now,
    });
    await w.tick();
    expect(alerts.map(a => a.containerName).sort()).toEqual(['consul-a', 'consul-b']);
    expect(alerts.every(a => a.suppressed === 0)).toBe(true);
    // 指纹表：同一模板 × 2 个容器 = 2 条
    expect(w.fingerprintCount).toBe(2);
    w.stop();
  });

  it('容器消失再回来不会重新弹一遍（指纹表不随 checkpoint 清空）', async () => {
    let containers = [{ id: 'c1', shortId: 'c1', name: 'svc' }];
    let now = 1_700_000_000_000;
    const alerts = [];
    const logs = frame('2026-10-26T18:35:14Z ERROR nginx open /metrics failed\n');
    const w = new ContainerLogWatcher({
      listRunningSources: async () => sources(containers),
      fetchLogs: async () => logs,
      onAlert: (a) => alerts.push(a),
      intervalMs: 1000,
      suppressWindowMs: WINDOW,
      clock: () => now,
    });
    w.running = true;
    await w.tick();
    expect(alerts).toHaveLength(1);

    containers = []; // 容器消失 → checkpoint 被清理
    await w.tick();
    expect(w.checkpoints.size).toBe(0);

    containers = [{ id: 'c1', shortId: 'c1', name: 'svc' }]; // 又回来了
    now += 5000;
    await w.tick();
    expect(alerts).toHaveLength(1); // 窗口内不重复弹
    w.stop();
  });

  it('指纹表大小有界：600 个新模板跑完后 ≤ 500', async () => {
    const now = 1_700_000_000_000;
    const word = (i) => String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26));
    let batch = 0;
    const w = new ContainerLogWatcher({
      listRunningSources: async () => sources([{ id: 'c1', shortId: 'c1', name: 'svc' }]),
      fetchLogs: async () => {
        const lines = Array.from({ length: 20 }, (_, i) => frame(`ERROR pattern ${word(batch * 20 + i)}\n`));
        batch += 1;
        return Buffer.concat(lines);
      },
      onAlert: () => {},
      intervalMs: 1000,
      clock: () => now,
    });
    w.running = true;
    for (let i = 0; i < 30; i++) await w.tick();
    expect(batch).toBe(30);
    expect(w.fingerprintCount).toBeLessThanOrEqual(MAX_FINGERPRINTS);
    w.stop();
  });
});
