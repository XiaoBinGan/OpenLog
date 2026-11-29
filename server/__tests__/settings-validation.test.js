/**
 * settings-validation.test.js — PUT /api/settings 的写入白名单 / 类型校验 / 原型污染防护
 *
 * 对应 P2-4（243 实测三条真机复现）：
 *   PUT {"logPersistenceLevels":["NOT_A_LEVEL",123,null]}  → 曾经的 200 且原样落库
 *   PUT {"__proto__":{...},"qaArbitraryKey":{...}}         → 曾经的 200，任意键合并进内存设置
 *   PUT {"refreshInterval":"abc"}                          → 曾经的 200 接受（→ setInterval(fn, NaN)）
 *
 * 这里用**真实 express 路由 + 内存 settings**（不 import server/index.js —— 它一 import 就起服务），
 * 因此断言的是「HTTP 状态码 → 内存配置 / 落盘调用」的完整链路，
 * 而不是只测纯函数：三条复现的关键都在「200 之后配置真的被改了」。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import createSettingsRouter, {
  SETTINGS_SCHEMA,
  SETTINGS_KEYS,
  SETTINGS_ERROR_CODES,
  ASSISTANT_CONTEXT_DERIVED_KEYS,
  findForbiddenKeyPaths,
  normalizeStoredLevels,
  validateSettingsPatch,
} from '../routes/settings.js';
import { LEVELS as LOG_LEVELS } from '../log-level.js';
import { CONTEXT_DEFAULTS } from '../routes/context-config.js';

/** 与 server/index.js 的 defaultSettings 同形的测试默认值（只取本路由会读到的键）。 */
const DEFAULT_SETTINGS = () => ({
  openaiApiKey: '',
  openaiBaseUrl: 'http://localhost:11434/v1',
  model: 'qwen3.5:9b',
  thinkingEnabled: false,
  logPath: '/tmp/logs',
  watchFiles: '*.log',
  refreshInterval: '5000',
  autoAnalysis: true,
  watchSources: [{ id: 'default', name: '默认服务', path: '/tmp/logs', pattern: '*.log', enabled: true, autoAnalysis: true }],
  logPersistence: false,
  logPersistenceLevels: ['ERROR', 'FATAL', 'WARN'],
  logPersistenceMaxAge: 7,
  dockerSources: [{ id: 'local', name: '本地 Docker', socketPath: '/var/run/docker.sock', host: 'localhost', port: 2375, tls: false, enabled: false, autoAnalysis: true, projects: [] }],
  dockerEventNotify: true,
  containerPatrolEnabled: true,
  containerPatrolInterval: '300000',
  containerPatrolLevels: ['ERROR', 'FATAL', 'WARN'],
  containerLogWatchEnabled: true,
  containerLogWatchInterval: 5000,
  containerLogWatchLevels: ['ERROR', 'FATAL'],
  containerHealthStaleHours: 24,
  containerHealthIgnoreUnobserved: true,
  capacityAlertEnabled: true,
  capacityAlertMemoryPercent: 90,
  capacityAlertDiskPercent: 80,
  capacityAlertSnoozeMinutes: 60,
  assistantContext: {
    windowTokens: 65536,
    budgetTokens: 48000,
    maxOutputTokens: 4096,
    autoCompact: true,
    compactAt: 0.85,
    warnAt: 0.7,
    maxRounds: 30,
    maxWallMs: 600000,
    toolResultChars: 6000,
  },
  k8sClusters: [{ id: 'c1', name: 'prod', kubeconfig: 'apiVersion: v1\nkind: Config\n', enabled: true }],
});

const clone = (v) => structuredClone(v);

/** 起一个真实 HTTP 服务：内存 settings + 记录 saveSettings 调用 + 统计副作用触发次数。 */
async function startApp(initial = DEFAULT_SETTINGS()) {
  let settings = { ...clone(initial) };
  const saves = [];
  const calls = {
    logWatcher: 0,
    dockerEventWatch: 0,
    containerPatrol: 0,
    containerLogWatch: 0,
    monitor: 0,
  };

  const router = createSettingsRouter({
    ensureSettings: () => settings,
    saveSettings: (data) => {
      saves.push(clone(data));
      settings = { ...data }; // 与 index.js 一致：落盘后替换内存绑定
      return true;
    },
    startLogWatcher: () => { calls.logWatcher += 1; },
    restartDockerEventWatch: () => { calls.dockerEventWatch += 1; },
    restartContainerPatrol: () => { calls.containerPatrol += 1; },
    restartContainerLogWatch: () => { calls.containerLogWatch += 1; },
    startMonitor: () => { calls.monitor += 1; },
  });

  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use(router);

  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    /** body 可以是对象（自动 JSON）或原始字符串（用来构造 __proto__ 这种无法用字面量表达的自有键） */
    async put(body) {
      const raw = typeof body === 'string' ? body : JSON.stringify(body);
      const res = await fetch(`${base}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: raw,
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON 响应由用例自行断言 */ }
      return { status: res.status, json, text };
    },
    async get() {
      const res = await fetch(`${base}/api/settings`);
      return { status: res.status, json: await res.json() };
    },
    settings: () => settings,
    saves,
    calls,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

let app;
beforeEach(async () => { app = await startApp(); });
afterEach(async () => { await app.stop(); });

/* ══════════════════════════════════════════════════════════════
 * 1. 三条真机复现
 * ══════════════════════════════════════════════════════════════ */
describe('243 真机复现：非法写入必须变成 400 且不留痕', () => {
  it('logPersistenceLevels 里塞未知等级 / 数字 / null → 400，配置与落盘都没变', async () => {
    const before = clone(app.settings());
    const { status, json } = await app.put({ logPersistenceLevels: ['NOT_A_LEVEL', 123, null] });

    expect(status).toBe(400);
    expect(json.code).toBe(SETTINGS_ERROR_CODES.INVALID_VALUE);
    expect(json.details.map((d) => d.key)).toContain('logPersistenceLevels');
    expect(app.settings().logPersistenceLevels).toEqual(before.logPersistenceLevels);
    expect(app.saves).toHaveLength(0);
  });

  it('__proto__ + 任意键 → 400 PROTO_POLLUTION，内存设置里没有 qaArbitraryKey，原型没被污染', async () => {
    const before = clone(app.settings());
    // 必须用原始 JSON 字符串：对象字面量里的 __proto__ 会设置原型而不是产生自有键
    const { status, json } = await app.put('{"__proto__":{"polluted":"yes"},"qaArbitraryKey":{"a":1}}');

    expect(status).toBe(400);
    expect(json.code).toBe(SETTINGS_ERROR_CODES.PROTO_POLLUTION);
    expect(Object.hasOwn(app.settings(), 'qaArbitraryKey')).toBe(false);
    expect(Object.hasOwn(app.settings(), 'polluted')).toBe(false);
    expect({}.polluted).toBeUndefined();
    expect(app.settings()).toEqual(before);
    expect(app.saves).toHaveLength(0);

    // 后续 GET 也读不到脏键
    const got = await app.get();
    expect(got.json).not.toHaveProperty('qaArbitraryKey');
  });

  it('refreshInterval: "abc" → 400（曾经 200 → setInterval(fn, NaN) 忙轮询）', async () => {
    const { status, json } = await app.put({ refreshInterval: 'abc' });

    expect(status).toBe(400);
    expect(json.code).toBe(SETTINGS_ERROR_CODES.INVALID_VALUE);
    expect(app.settings().refreshInterval).toBe('5000');
    expect(app.saves).toHaveLength(0);
  });
});

/* ══════════════════════════════════════════════════════════════
 * 2. 原型污染：任何层级
 * ══════════════════════════════════════════════════════════════ */
describe('原型污染防护（任意层级）', () => {
  const cases = [
    ['顶层 __proto__', '{"__proto__":{"x":1}}'],
    ['顶层 constructor', '{"constructor":{"prototype":{"x":1}}}'],
    ['顶层 prototype', '{"prototype":{"x":1}}'],
    ['数组元素里的 __proto__', '{"dockerSources":[{"id":"x","__proto__":{"pwned":1}}]}'],
    ['嵌套对象里的 __proto__', '{"assistantContext":{"__proto__":{"pwned":1}}}'],
    ['深两层的 __proto__', '{"dockerSources":[{"id":"x","via":{"__proto__":{"pwned":1}}}]}'],
    ['数组元素里的 constructor', '{"watchSources":[{"id":"a","constructor":{"prototype":{"pwned":1}}}]}'],
  ];

  for (const [label, rawBody] of cases) {
    it(`${label} → 400 PROTO_POLLUTION`, async () => {
      const before = clone(app.settings());
      const { status, json } = await app.put(rawBody);
      expect(status).toBe(400);
      expect(json.code).toBe(SETTINGS_ERROR_CODES.PROTO_POLLUTION);
      expect(app.settings()).toEqual(before);
      expect(app.saves).toHaveLength(0);
      expect({}.pwned).toBeUndefined();
      expect({}.x).toBeUndefined();
    });
  }

  it('findForbiddenKeyPaths 能报出所有命中路径（供排障用）', () => {
    const body = JSON.parse('{"a":{"__proto__":{"b":1}},"constructor":1}');
    const hits = findForbiddenKeyPaths(body);
    expect(hits).toContain('constructor');
    expect(hits).toContain('a.__proto__');
  });
});

/* ══════════════════════════════════════════════════════════════
 * 2.5 存量脏数据的只读修复（给 index.js 的 saveLog 接线用）
 * ══════════════════════════════════════════════════════════════ */
describe('normalizeStoredLevels：已污染存量数据的过滤（读侧）', () => {
  it('未知等级 / 非字符串被丢掉，合法值大写去重', () => {
    expect(normalizeStoredLevels(['ERROR', 'NOT_A_LEVEL', 123, null, 'warn', 'ERROR', 'FATAL']))
      .toEqual(['ERROR', 'WARN', 'FATAL']);
  });

  it('非数组才用 fallback；空数组不回落（空 = 显式「一个都不落库」）', () => {
    expect(normalizeStoredLevels(undefined, ['ERROR'])).toEqual(['ERROR']);
    expect(normalizeStoredLevels('ERROR', ['ERROR'])).toEqual(['ERROR']);
    expect(normalizeStoredLevels([], ['ERROR'])).toEqual([]);
    expect(normalizeStoredLevels(['NOPE'], ['ERROR'])).toEqual([]);
  });
});

/* ══════════════════════════════════════════════════════════════
 * 3. 合法写入仍然成功 + 脱敏
 * ══════════════════════════════════════════════════════════════ */
describe('合法写入仍然成功，且响应沿用脱敏', () => {
  it('合法键写入 200，settings 里真的生效', async () => {
    const { status, json } = await app.put({ model: 'qwen3.5:32b', openaiBaseUrl: 'https://api.example.com/v1' });

    expect(status).toBe(200);
    expect(json.success).toBe(true);
    expect(app.settings().model).toBe('qwen3.5:32b');
    expect(app.settings().openaiBaseUrl).toBe('https://api.example.com/v1');
    expect(app.saves).toHaveLength(1);
  });

  it('openaiApiKey 落库为明文，响应里打码，GET 与 PUT 形态一致', async () => {
    const plaintext = 'sk-test-abcdefghijklmnop';
    const { status, json, text } = await app.put({ openaiApiKey: plaintext });

    expect(status).toBe(200);
    expect(text).not.toContain(plaintext); // 响应体里绝不能出现明文
    expect(json.settings.openaiApiKey).toBe('sk-t***mnop');
    expect(app.settings().openaiApiKey).toBe(plaintext);

    const got = await app.get();
    expect(got.json.openaiApiKey).toBe(json.settings.openaiApiKey);
  });

  it('把打码值原样写回 → 忽略（保持服务端旧值），不是 400', async () => {
    await app.put({ openaiApiKey: 'sk-real-abcdefghijklmnop' });
    const { status } = await app.put({ openaiApiKey: 'sk-r***mnop' });

    expect(status).toBe(200);
    expect(app.settings().openaiApiKey).toBe('sk-real-abcdefghijklmnop');
  });

  it('k8sClusters 回写的打码 kubeconfig 不会清空服务端凭据', async () => {
    const before = app.settings().k8sClusters[0].kubeconfig;
    const { status } = await app.put({
      k8sClusters: [{ id: 'c1', name: 'prod-renamed', kubeconfig: '***kubeconfig***', enabled: true }],
    });

    expect(status).toBe(200);
    expect(app.settings().k8sClusters[0].kubeconfig).toBe(before);
    expect(app.settings().k8sClusters[0].name).toBe('prod-renamed');
  });

  it('空对象是合法 no-op（不报错、不改键）', async () => {
    const { status, json } = await app.put({});
    expect(status).toBe(200);
    expect(json.success).toBe(true);
  });
});

/* ══════════════════════════════════════════════════════════════
 * 4. logPersistenceLevels：非法元素永不进存盘
 * ══════════════════════════════════════════════════════════════ */
describe('logPersistenceLevels 只接受真实日志等级', () => {
  it('合法等级（大小写混写）被归一化成大写并存盘', async () => {
    const { status } = await app.put({ logPersistenceLevels: ['error', 'WARN', 'error', 'fatal'] });
    expect(status).toBe(200);
    // 去重 + 大写：saveLog 用 includes(log.level) 比较，大小写不一致就静默不落库
    expect(app.settings().logPersistenceLevels).toEqual(['ERROR', 'WARN', 'FATAL']);
  });

  it('空数组合法（UI 允许全不选；语义 = 不持久化任何等级）', async () => {
    const { status } = await app.put({ logPersistenceLevels: [] });
    expect(status).toBe(200);
    expect(app.settings().logPersistenceLevels).toEqual([]);
  });

  it('只要有一个非法元素就整体 400，存盘里不会出现「过滤后」的数组', async () => {
    const before = clone(app.settings().logPersistenceLevels);
    const { status, json } = await app.put({ logPersistenceLevels: ['ERROR', 'NOT_A_LEVEL'] });

    expect(status).toBe(400);
    expect(json.error).toContain('NOT_A_LEVEL');
    expect(app.settings().logPersistenceLevels).toEqual(before);
    expect(app.saves).toHaveLength(0);
  });

  it('非字符串元素（数字 / null / 对象）逐个拒绝', async () => {
    for (const badValue of [[123], [null], [{}], [{ level: 'ERROR' }], 'ERROR']) {
      const { status } = await app.put({ logPersistenceLevels: badValue });
      expect(status, JSON.stringify(badValue)).toBe(400);
    }
  });

  it('containerPatrolLevels / containerLogWatchLevels 用同一套等级白名单', async () => {
    const okRes = await app.put({ containerPatrolLevels: ['error', 'fatal'], containerLogWatchLevels: ['warn'] });
    expect(okRes.status).toBe(200);
    expect(app.settings().containerPatrolLevels).toEqual(['ERROR', 'FATAL']);
    expect(app.settings().containerLogWatchLevels).toEqual(['WARN']);

    const badRes = await app.put({ containerPatrolLevels: ['LOUD'] });
    expect(badRes.status).toBe(400);
    expect(app.settings().containerPatrolLevels).toEqual(['ERROR', 'FATAL']);
  });

  it('等级白名单与 log-level.js 的 LEVELS 完全一致（不允许两边各写一份）', async () => {
    for (const level of LOG_LEVELS) {
      const { status } = await app.put({ logPersistenceLevels: [level] });
      expect(status, level).toBe(200);
    }
    const { status: unknownStatus } = await app.put({ logPersistenceLevels: ['VERBOSE'] });
    // VERBOSE 只是 log-level 的**别名**入口，存进设置会让 includes() 静默失效，所以拒绝
    expect(unknownStatus).toBe(400);
  });
});

/* ══════════════════════════════════════════════════════════════
 * 5. 部分合法 + 部分非法 → 整体拒绝
 * ══════════════════════════════════════════════════════════════ */
describe('部分合法 + 部分非法：整体拒绝（不做半写）', () => {
  it('合法键也不写入，配置保持原样', async () => {
    const before = clone(app.settings());
    const { status, json } = await app.put({
      model: 'should-not-land',
      refreshInterval: 'abc',
      logPersistence: true,
    });

    expect(status).toBe(400);
    expect(json.details.map((d) => d.key)).toEqual(['refreshInterval']);
    expect(app.settings().model).toBe(before.model);
    expect(app.settings().refreshInterval).toBe(before.refreshInterval);
    expect(app.settings().logPersistence).toBe(before.logPersistence);
    expect(app.settings()).toEqual(before);
    expect(app.saves).toHaveLength(0);
    // 副作用一个都不该触发（否则「拒绝」却是半生效）
    expect(app.calls).toEqual({ logWatcher: 0, dockerEventWatch: 0, containerPatrol: 0, containerLogWatch: 0, monitor: 0 });
  });

  it('响应 details 里列出全部违规键，便于一次性改完重试', async () => {
    const { status, json } = await app.put({
      refreshInterval: 'abc',
      autoAnalysis: 'yes',
      openaiBaseUrl: 'ftp://x',
      logPersistenceLevels: ['NOPE'],
    });

    expect(status).toBe(400);
    expect(json.details.map((d) => d.key).sort()).toEqual(
      ['autoAnalysis', 'logPersistenceLevels', 'openaiBaseUrl', 'refreshInterval'].sort(),
    );
  });
});

/* ══════════════════════════════════════════════════════════════
 * 6. 未知键
 * ══════════════════════════════════════════════════════════════ */
describe('未知键默认 400', () => {
  it('qaArbitraryKey → 400 UNKNOWN_SETTING_KEY，错误文案带上键名', async () => {
    const { status, json } = await app.put({ qaArbitraryKey: { anything: true } });

    expect(status).toBe(400);
    expect(json.code).toBe(SETTINGS_ERROR_CODES.UNKNOWN_KEY);
    expect(json.error).toBe('不支持的设置项: qaArbitraryKey');
    expect(Object.hasOwn(app.settings(), 'qaArbitraryKey')).toBe(false);
    expect(app.saves).toHaveLength(0);
  });

  it('assistantContext 里的未知子键也 400，并给出完整路径', async () => {
    const { status, json } = await app.put({ assistantContext: { windowTokens: 32000, qaNestedKey: 1 } });

    expect(status).toBe(400);
    expect(json.code).toBe(SETTINGS_ERROR_CODES.UNKNOWN_KEY);
    expect(json.error).toBe('不支持的设置项: assistantContext.qaNestedKey');
    expect(app.settings().assistantContext.windowTokens).toBe(65536);
  });

  it('未知键与合法键同时出现 → 整体 400，合法键不落盘', async () => {
    const { status, json } = await app.put({ model: 'nope', qaArbitraryKey: 1 });
    expect(status).toBe(400);
    expect(json.details).toHaveLength(1);
    expect(json.details[0].key).toBe('qaArbitraryKey');
    expect(app.settings().model).toBe('qwen3.5:9b');
  });

  it('assistantContext 的派生字段（compactAtTokens/warnAtTokens）被忽略而不是 400', async () => {
    // Assistant.tsx 的齿轮面板会把 /api/chat/context-config 的整份响应（含派生值）写回来，
    // 这是代码里真实存在的兼容场景；把它们当未知键拒绝会让「保存齿轮配置」直接失败。
    const payload = { assistantContext: { windowTokens: 32000, autoCompact: true } };
    for (const key of ASSISTANT_CONTEXT_DERIVED_KEYS) payload.assistantContext[key] = 123;

    const { status, json } = await app.put(payload);

    expect(status).toBe(200);
    expect(json.success).toBe(true);
    expect(app.settings().assistantContext.windowTokens).toBe(32000);
    for (const key of ASSISTANT_CONTEXT_DERIVED_KEYS) {
      expect(Object.hasOwn(app.settings().assistantContext, key)).toBe(false);
    }

    const validated = validateSettingsPatch(payload);
    expect(validated.ok).toBe(true);
    expect(validated.ignored).toEqual(
      ASSISTANT_CONTEXT_DERIVED_KEYS.map((k) => `assistantContext.${k}`),
    );
  });
});

/* ══════════════════════════════════════════════════════════════
 * 7. 逐键类型 / 范围
 * ══════════════════════════════════════════════════════════════ */
describe('布尔类只接受 boolean（字符串 "true"/"false" 严格转换）', () => {
  it('"true"/"false" 被严格转换成布尔', async () => {
    const { status } = await app.put({ autoAnalysis: 'true', logPersistence: 'false', thinkingEnabled: false });
    expect(status).toBe(200);
    expect(app.settings().autoAnalysis).toBe(true);
    expect(app.settings().logPersistence).toBe(false);
  });

  it('"yes" / 1 / 0 / null / "1" 一律 400', async () => {
    for (const badValue of ['yes', 1, 0, null, '1', [], {}]) {
      const { status } = await app.put({ autoAnalysis: badValue });
      expect(status, JSON.stringify(badValue)).toBe(400);
    }
    expect(app.settings().autoAnalysis).toBe(true);
  });
});

describe('refreshInterval 范围 1000–600000', () => {
  it('数字与数字字符串都接受，统一存成字符串', async () => {
    expect((await app.put({ refreshInterval: 2500 })).status).toBe(200);
    expect(app.settings().refreshInterval).toBe('2500');

    expect((await app.put({ refreshInterval: ' 7000 ' })).status).toBe(200);
    expect(app.settings().refreshInterval).toBe('7000');
  });

  it('越界 / 非整数 / 空串都 400', async () => {
    for (const badValue of [999, 600001, '1000.5', '', ' ', true, null, [5000], { v: 5000 }]) {
      const { status } = await app.put({ refreshInterval: badValue });
      expect(status, JSON.stringify(badValue)).toBe(400);
    }
    // 全是非法值 → 一个都没写进去，仍是默认值
    expect(app.settings().refreshInterval).toBe('5000');
  });

  it('边界值 1000 / 600000 接受', async () => {
    expect((await app.put({ refreshInterval: '1000' })).status).toBe(200);
    expect((await app.put({ refreshInterval: 600000 })).status).toBe(200);
  });
});

describe('openaiBaseUrl 必须是 http(s) URL', () => {
  it('http / https 接受', async () => {
    expect((await app.put({ openaiBaseUrl: 'http://localhost:11434/v1' })).status).toBe(200);
    expect((await app.put({ openaiBaseUrl: 'https://api.deepseek.com/v1' })).status).toBe(200);
  });

  it('ftp:// / 无协议 / 带空格的伪 URL 全 400', async () => {
    for (const badValue of ['ftp://x/y', 'localhost:11434', 'not a url', 'javascript:alert(1)', '//host/v1', 42, {}]) {
      const { status } = await app.put({ openaiBaseUrl: badValue });
      expect(status, String(badValue)).toBe(400);
    }
    expect(app.settings().openaiBaseUrl).toBe('http://localhost:11434/v1');
  });

  it('空字符串允许（= 回落到代码默认值）', async () => {
    const { status } = await app.put({ openaiBaseUrl: '' });
    expect(status).toBe(200);
    expect(app.settings().openaiBaseUrl).toBe('');
  });
});

describe('数组类键的元素形状', () => {
  it('k8sClusters 缺 id → 400', async () => {
    const { status, json } = await app.put({ k8sClusters: [{ name: 'no-id' }] });
    expect(status).toBe(400);
    expect(json.error).toContain('id');
    expect(app.settings().k8sClusters).toHaveLength(1);
  });

  it('dockerSources 缺 id / 非对象元素 → 400', async () => {
    expect((await app.put({ dockerSources: [{ host: 'h' }] })).status).toBe(400);
    expect((await app.put({ dockerSources: ['local'] })).status).toBe(400);
    expect((await app.put({ dockerSources: { id: 'local' } })).status).toBe(400);
    // 原值不受影响
    expect(app.settings().dockerSources[0].id).toBe('local');
  });

  it('watchSources 缺 id → 400；合法的部分字段写入成功', async () => {
    expect((await app.put({ watchSources: [{ path: '/x', pattern: '*.log' }] })).status).toBe(400);

    const { status } = await app.put({
      watchSources: [{ id: 'a', name: 'A', path: '/x', pattern: '*.log', enabled: true, autoAnalysis: false }],
    });
    expect(status).toBe(200);
    expect(app.settings().watchSources).toEqual([
      { id: 'a', name: 'A', path: '/x', pattern: '*.log', enabled: true, autoAnalysis: false },
    ]);
  });

  it('dockerSources 的嵌套 via 必须是对象且带 serverId', async () => {
    expect((await app.put({ dockerSources: [{ id: 'd1', via: 'server-1' }] })).status).toBe(400);
    const { status } = await app.put({
      dockerSources: [{ id: 'd1', name: 'ssh', enabled: true, autoAnalysis: true, projects: [], via: { serverId: 'srv-1' } }],
    });
    expect(status).toBe(200);
    expect(app.settings().dockerSources[0].via.serverId).toBe('srv-1');
  });

  it('dockerSources 的 projects/logPaths 必须是字符串数组', async () => {
    expect((await app.put({ dockerSources: [{ id: 'd1', projects: [1, 2] }] })).status).toBe(400);
    const { status } = await app.put({ dockerSources: [{ id: 'd1', projects: ['p1'], logPaths: ['/app/logs'] }] });
    expect(status).toBe(200);
    expect(app.settings().dockerSources[0].projects).toEqual(['p1']);
  });
});

describe('数值类键的范围', () => {
  it('容量告警阈值 1–100、静默分钟数 0–10080', async () => {
    expect((await app.put({ capacityAlertMemoryPercent: 95, capacityAlertSnoozeMinutes: 30 })).status).toBe(200);
    expect((await app.put({ capacityAlertMemoryPercent: 0 })).status).toBe(400);
    expect((await app.put({ capacityAlertDiskPercent: 101 })).status).toBe(400);
    expect((await app.put({ capacityAlertSnoozeMinutes: -1 })).status).toBe(400);
    expect((await app.put({ capacityAlertSnoozeMinutes: 10081 })).status).toBe(400);
    expect(app.settings().capacityAlertMemoryPercent).toBe(95);
  });

  it('containerLogWatchInterval 1000–3600000，存成数字', async () => {
    expect((await app.put({ containerLogWatchInterval: '2000' })).status).toBe(200);
    expect(app.settings().containerLogWatchInterval).toBe(2000);
    expect((await app.put({ containerLogWatchInterval: 999 })).status).toBe(400);
  });

  it('containerPatrolInterval 1000–86400000，存成字符串', async () => {
    expect((await app.put({ containerPatrolInterval: 60000 })).status).toBe(200);
    expect(app.settings().containerPatrolInterval).toBe('60000');
    expect((await app.put({ containerPatrolInterval: '10' })).status).toBe(400);
  });

  it('containerHealthStaleHours 0–8760', async () => {
    expect((await app.put({ containerHealthStaleHours: 0 })).status).toBe(200);
    expect((await app.put({ containerHealthStaleHours: 8761 })).status).toBe(400);
  });

  it('logPersistenceMaxAge 0–3650', async () => {
    expect((await app.put({ logPersistenceMaxAge: 0 })).status).toBe(200);
    expect((await app.put({ logPersistenceMaxAge: -1 })).status).toBe(400);
  });
});

describe('assistantContext：类型严格、范围交给 clamp（不 400）', () => {
  it('越界值被夹紧而不是拒绝（前端齿轮依赖这个语义）', async () => {
    const { status, json } = await app.put({ assistantContext: { windowTokens: 9_999_999 } });
    expect(status).toBe(200);
    expect(app.settings().assistantContext.windowTokens).toBeLessThanOrEqual(1_048_576);
    expect(Array.isArray(json.contextWarnings)).toBe(true);
    expect(json.contextWarnings.length).toBeGreaterThan(0);
  });

  it('只传部分字段时其它字段保留（与现值合并）', async () => {
    const before = clone(app.settings().assistantContext);
    await app.put({ assistantContext: { maxRounds: 12 } });
    const after = app.settings().assistantContext;
    expect(after.maxRounds).toBe(12);
    expect(after.windowTokens).toBe(before.windowTokens);
    expect(after.compactAt).toBe(before.compactAt);
  });

  it('非数字/非布尔类型 400', async () => {
    expect((await app.put({ assistantContext: { windowTokens: 'abc' } })).status).toBe(400);
    expect((await app.put({ assistantContext: { autoCompact: 'yes' } })).status).toBe(400);
    // 数组不是对象
    expect((await app.put({ assistantContext: [1, 2] })).status).toBe(400);
    expect(app.settings().assistantContext.windowTokens).toBe(65536);
  });
});

/* ══════════════════════════════════════════════════════════════
 * 8. 副作用只在写入成功后触发
 * ══════════════════════════════════════════════════════════════ */
describe('副作用（定时器重启）只在成功写入后触发', () => {
  it('refreshInterval 成功 → startMonitor 被调一次', async () => {
    await app.put({ refreshInterval: '8000' });
    expect(app.calls.monitor).toBe(1);
  });

  it('dockerSources 成功 → 事件监听/巡检/实时提醒都重建', async () => {
    await app.put({ dockerSources: [{ id: 'local', name: '本地', enabled: true, autoAnalysis: true, projects: [] }] });
    expect(app.calls.dockerEventWatch).toBeGreaterThanOrEqual(1);
    expect(app.calls.containerPatrol).toBeGreaterThanOrEqual(1);
    expect(app.calls.containerLogWatch).toBeGreaterThanOrEqual(1);
  });

  it('失败（400）时一个副作用都不触发', async () => {
    await app.put({ refreshInterval: 'abc', dockerSources: [{ id: 'local' }], watchSources: [] });
    expect(app.calls).toEqual({ logWatcher: 0, dockerEventWatch: 0, containerPatrol: 0, containerLogWatch: 0, monitor: 0 });
  });

  it('只写 model 不会触发定时器重启', async () => {
    await app.put({ model: 'x' });
    expect(app.calls).toEqual({ logWatcher: 0, dockerEventWatch: 0, containerPatrol: 0, containerLogWatch: 0, monitor: 0 });
  });
});

/* ══════════════════════════════════════════════════════════════
 * 9. 请求体本身不是 JSON 对象
 * ══════════════════════════════════════════════════════════════ */
describe('请求体形状', () => {
  it('数组 → 400 INVALID_BODY（路由自己的校验）', async () => {
    for (const raw of ['[]', '[1,2,3]']) {
      const { status, json } = await app.put(raw);
      expect(status, raw).toBe(400);
      expect(json.code).toBe(SETTINGS_ERROR_CODES.INVALID_BODY);
    }
  });

  it('字符串 / null / 数字 → 400（express.json strict 模式在路由之前就拒绝）', async () => {
    // 这条和路由无关但同样重要：body 不是对象/数组时 express.json({strict:true}) 抛 400，
    // 请求永远到不了 validateSettingsPatch —— 记录在案，免得以后有人以为这里是漏洞。
    for (const raw of ['"str"', 'null', '42']) {
      const { status } = await app.put(raw);
      expect(status, raw).toBe(400);
    }
    expect(app.saves).toHaveLength(0);
  });
});

/* ══════════════════════════════════════════════════════════════
 * 10. schema 完整性：index.js 的 defaultSettings 每个键都必须登记
 * ══════════════════════════════════════════════════════════════ */
describe('schema 覆盖度', () => {
  /**
   * 从 server/index.js 源码里抽出 `const defaultSettings = { ... }` 的**顶层**键。
   *
   * 为什么不 import index.js：它一 import 就会起 HTTP 服务 + 连数据库。
   * 这里只做源码静态扫描（跳过字符串与注释，只取深度 1 且后跟 `:` 的 token）。
   */
  function extractDefaultSettingsKeys() {
    const file = fileURLToPath(new URL('../index.js', import.meta.url));
    const src = readFileSync(file, 'utf8');
    const marker = src.indexOf('const defaultSettings = {');
    expect(marker, '未找到 defaultSettings 定义').toBeGreaterThan(-1);

    const open = src.indexOf('{', marker);
    const keys = [];
    let depth = 0;
    let inStr = null;
    let inLineComment = false;
    let inBlockComment = false;
    let prevSignificant = '';

    for (let p = open; p < src.length; p++) {
      const ch = src[p];
      const next = src[p + 1];

      if (inLineComment) { if (ch === '\n') inLineComment = false; continue; }
      if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; p++; } continue; }
      if (inStr) {
        if (ch === '\\') { p++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '/' && next === '/') { inLineComment = true; p++; continue; }
      if (ch === '/' && next === '*') { inBlockComment = true; p++; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }

      if (ch === '{' || ch === '[' || ch === '(') {
        depth++;
        prevSignificant = ch;
        continue;
      }
      if (ch === '}' || ch === ']' || ch === ')') {
        depth--;
        if (depth === 0) break;
        prevSignificant = ch;
        continue;
      }

      // 深度 1 且紧跟在 `{` 或 `,` 之后的标识符，若后面跟 `:` 就是键
      if (depth === 1 && /[A-Za-z_$]/.test(ch) && (prevSignificant === '{' || prevSignificant === ',')) {
        let end = p;
        while (end < src.length && /[\w$]/.test(src[end])) end++;
        const token = src.slice(p, end);
        let q = end;
        while (q < src.length && /\s/.test(src[q])) q++;
        if (src[q] === ':') keys.push(token);
        p = end - 1;
        prevSignificant = token;
        continue;
      }

      if (!/\s/.test(ch)) prevSignificant = ch;
    }
    return keys;
  }

  it('解析器能正确抽出顶层键（不把嵌套键当顶层）', () => {
    const keys = extractDefaultSettingsKeys();
    expect(keys).toContain('openaiApiKey');
    expect(keys).toContain('assistantContext');
    // 嵌套键不得出现在顶层
    for (const nested of Object.keys(CONTEXT_DEFAULTS)) {
      expect(keys, `${nested} 是嵌套键`).not.toContain(nested);
    }
  });

  it('defaultSettings 的每个键都在 schema 白名单里', () => {
    const keys = extractDefaultSettingsKeys();
    expect(keys.length).toBeGreaterThan(20);
    const missing = keys.filter((k) => !SETTINGS_KEYS.includes(k));
    expect(missing, `这些设置键没有登记 schema: ${missing.join(', ')}`).toEqual([]);
  });

  it('服务端自管（不在 defaultSettings 里）的键也已登记，不会因「未知」被误拒', () => {
    for (const key of ['k8sClusters', 'infra', 'infraServices']) {
      expect(SETTINGS_KEYS).toContain(key);
    }
  });

  it('每个 schema 条目都有可用的校验器', () => {
    const knownTypes = new Set([
      'string', 'stringArray', 'url', 'boolean', 'number', 'intString',
      'levelArray', 'object', 'objectArray', 'assistantContext',
    ]);
    for (const [key, rule] of Object.entries(SETTINGS_SCHEMA)) {
      expect(knownTypes.has(rule.type), `${key} 的 type=${rule.type} 没有校验器`).toBe(true);
    }
  });

  it('defaultSettings 的 logPersistenceLevels 默认值全部是真实等级', () => {
    for (const level of DEFAULT_SETTINGS().logPersistenceLevels) {
      expect(LOG_LEVELS).toContain(level);
    }
  });
});
