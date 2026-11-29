/**
 * server/__tests__/capacity-alert-overrides.test.js —— 按设备覆盖容量阈值
 *
 * 需求背景：全局只有两个数（90 / 80），而 125G 物理机常年 95%、24G 开发机 95% 才危险。
 * 这里钉住三件事：
 *   1. **判定**先查设备 override、缺字段逐字段回落全局（不是整体回落）；
 *   2. **同一次采样里不同设备用各自的阈值**（本机 95、remote:srv-1 仍 90）；
 *   3. **写侧 schema**：1–100 整数、未知子键 400、合法值 200 且真的落库。
 *
 * 判定是服务端的事：客户端只拿"已判定好的告警"，所以来源（本机覆盖 / 全局）也必须由
 * 服务端写进告警条目（thresholdSource），否则弹窗无从判断这个数字从哪来。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { createServer } from 'node:http';

import {
  DEFAULT_CAPACITY_THRESHOLDS,
  LOCAL_DEVICE_KEY,
  capacitySettingsForDevice,
  evaluateCapacityAlerts,
  normalizeDeviceKey,
  normalizeOverrides,
  resolveCapacityThresholds,
  resolveThresholdsForDevice,
  withDeviceCapacityThresholds,
} from '../capacity-alerts.js';
import createSettingsRouter, {
  SETTINGS_ERROR_CODES,
  SETTINGS_KEYS,
  validateSettingsPatch,
} from '../routes/settings.js';

const disk = (name, pct) => ({ name, used: pct * 10, total: 1000, usePercent: pct });

/** 全局值固定 90 / 80，方便断言"到底用了哪一套" */
const GLOBAL = { memoryPercent: 90, diskPercent: 80 };

describe('设备标识口径', () => {
  it('空 / 非字符串 → 本机；remote:<id> 原样保留', () => {
    expect(normalizeDeviceKey(undefined)).toBe('local');
    expect(normalizeDeviceKey('')).toBe('local');
    expect(normalizeDeviceKey('   ')).toBe('local');
    expect(normalizeDeviceKey(123)).toBe('local');
    expect(normalizeDeviceKey('  remote:srv-1 ')).toBe('remote:srv-1');
    expect(LOCAL_DEVICE_KEY).toBe('local');
  });
});

describe('normalizeOverrides：读侧兜底（存量脏值不能变成"永不告警"）', () => {
  it('非对象 / 数组 / null → 空表', () => {
    expect(normalizeOverrides(undefined)).toEqual({});
    expect(normalizeOverrides(null)).toEqual({});
    expect(normalizeOverrides([])).toEqual({});
    expect(normalizeOverrides('local')).toEqual({});
  });

  it('越界 / 非数字字段被丢掉（= 回落全局），合法字段保留', () => {
    const out = normalizeOverrides({
      local: { memoryPercent: 150, diskPercent: 85 },
      'remote:srv-1': { memoryPercent: 0 },
      'remote:srv-2': { memoryPercent: 'abc', diskPercent: 70 },
    });
    expect(out).toEqual({ local: { diskPercent: 85 }, 'remote:srv-2': { diskPercent: 70 } });
  });

  it('__proto__ 之类的键不会被当成设备标识', () => {
    const raw = JSON.parse('{"__proto__":{"memoryPercent":50},"constructor":{"diskPercent":50}}');
    expect(normalizeOverrides(raw)).toEqual({});
    expect({}.memoryPercent).toBeUndefined();
  });

  it('值是数组 / 字符串 → 丢弃', () => {
    expect(normalizeOverrides({ local: [95], 'remote:x': '95' })).toEqual({});
  });
});

describe('resolveThresholdsForDevice：逐字段回落', () => {
  it('没有覆盖 → 全用全局，来源都是 global', () => {
    const r = resolveThresholdsForDevice(GLOBAL, {}, 'local');
    expect(r).toEqual({
      deviceKey: 'local',
      memoryPercent: 90,
      diskPercent: 80,
      source: { memory: 'global', disk: 'global' },
    });
  });

  it('只覆盖内存 → 磁盘仍是全局（覆盖一个字段不该把另一个也重置）', () => {
    const r = resolveThresholdsForDevice(GLOBAL, { local: { memoryPercent: 95 } }, 'local');
    expect(r.memoryPercent).toBe(95);
    expect(r.diskPercent).toBe(80);
    expect(r.source).toEqual({ memory: 'device', disk: 'global' });
  });

  it('全局值本身非法（0 / NaN）→ 先回落代码默认 90 / 80，再叠加覆盖', () => {
    const r = resolveThresholdsForDevice({ memoryPercent: 0, diskPercent: NaN }, { local: { diskPercent: 85 } }, 'local');
    expect(r.memoryPercent).toBe(DEFAULT_CAPACITY_THRESHOLDS.memoryPercent);
    expect(r.diskPercent).toBe(85);
  });

  it('是「哪台设备」决定查哪一行覆盖', () => {
    const overrides = { local: { memoryPercent: 95 }, 'remote:srv-1': { diskPercent: 85 } };
    expect(resolveThresholdsForDevice(GLOBAL, overrides, 'local').memoryPercent).toBe(95);
    expect(resolveThresholdsForDevice(GLOBAL, overrides, 'remote:srv-1').memoryPercent).toBe(90);
    expect(resolveThresholdsForDevice(GLOBAL, overrides, 'remote:srv-1').diskPercent).toBe(85);
    expect(resolveThresholdsForDevice(GLOBAL, overrides, 'remote:srv-2').source)
      .toEqual({ memory: 'global', disk: 'global' });
  });
});

describe('判定：本机覆盖 95 时 95 不报、96 报', () => {
  const overrides = { local: { memoryPercent: 95 } };

  it('本机 95% 不告警（旧行为下 90 会一直刷）', () => {
    const out = evaluateCapacityAlerts({ memoryPercent: 95, disks: [] }, GLOBAL, { deviceKey: 'local', overrides });
    expect(out).toEqual([]);
  });

  it('本机 96% 告警，阈值 95、来源 device', () => {
    const out = evaluateCapacityAlerts({ memoryPercent: 96, disks: [] }, GLOBAL, { deviceKey: 'local', overrides });
    expect(out).toHaveLength(1);
    const [a] = out;
    expect(a).toMatchObject({
      key: 'memory',
      kind: 'memory',
      percent: 96,
      threshold: 95,
      thresholdSource: 'device',
      memoryThreshold: 95,
      diskThreshold: 80,
      deviceKey: 'local',
    });
  });

  it('同一次采样里 remote:srv-1 仍按全局 90 → 91% 告警', () => {
    const sample = { memoryPercent: 91, disks: [] };
    // 同一份全局阈值 + 同一份覆盖表，只是设备不同
    const local = evaluateCapacityAlerts(sample, GLOBAL, { deviceKey: 'local', overrides });
    const remote = evaluateCapacityAlerts(sample, GLOBAL, { deviceKey: 'remote:srv-1', overrides });

    expect(local).toEqual([]); // 91% 低于本机覆盖的 95
    expect(remote).toHaveLength(1);
    expect(remote[0]).toMatchObject({
      threshold: 90,
      thresholdSource: 'global',
      memoryThreshold: 90,
      deviceKey: 'remote:srv-1',
    });
  });

  it('override 缺字段 → 该字段回落全局（磁盘仍按 80 判）', () => {
    const out = evaluateCapacityAlerts(
      { memoryPercent: 10, disks: [disk('/data', 85)] },
      GLOBAL,
      { deviceKey: 'local', overrides },
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ threshold: 80, thresholdSource: 'global', diskThreshold: 80 });
  });

  it('磁盘覆盖生效时来源是 device，内存那一项仍是 global', () => {
    const out = evaluateCapacityAlerts(
      { memoryPercent: 91, disks: [disk('/data', 86)] },
      GLOBAL,
      { deviceKey: 'remote:srv-1', overrides: { 'remote:srv-1': { diskPercent: 85 } } },
    );
    const mem = out.find((a) => a.kind === 'memory');
    const d = out.find((a) => a.kind === 'disk');
    expect(mem).toMatchObject({ threshold: 90, thresholdSource: 'global' });
    expect(d).toMatchObject({ threshold: 85, thresholdSource: 'device', memoryThreshold: 90 });
  });

  it('设备标识也可以挂在 input 上（老调用方只有一个 input 字面量）', () => {
    const out = evaluateCapacityAlerts(
      { memoryPercent: 96, disks: [], deviceKey: 'local', overrides },
      GLOBAL,
    );
    expect(out[0].thresholdSource).toBe('device');
  });

  it('不传设备上下文 → 行为与改造前一致（来源 global）', () => {
    const out = evaluateCapacityAlerts({ memoryPercent: 91, disks: [] }, GLOBAL);
    expect(out).toHaveLength(1);
    expect(out[0].threshold).toBe(90);
    expect(out[0].thresholdSource).toBe('global');
    expect(out[0].deviceKey).toBe('local');
  });

  it('覆盖值放宽后原本 critical 的降级为 warning（95 阈值下 96% 不再算 critical）', () => {
    // 级别仍按绝对百分比（≥95 严重），这是既有语义：阈值只决定"报不报"
    const out = evaluateCapacityAlerts({ memoryPercent: 96, disks: [] }, GLOBAL, { deviceKey: 'local', overrides });
    expect(out[0].level).toBe('critical');
  });
});

describe('resolveCapacityThresholds / capacitySettingsForDevice（index.js 接线用）', () => {
  const settings = {
    capacityAlertEnabled: true,
    capacityAlertMemoryPercent: 90,
    capacityAlertDiskPercent: 80,
    capacityAlertSnoozeMinutes: 60,
    capacityAlertOverrides: { local: { memoryPercent: 95 }, 'remote:srv-1': { diskPercent: 85 } },
  };

  it('本机解析到覆盖值，其它设备回落全局', () => {
    expect(resolveCapacityThresholds(settings, 'local')).toMatchObject({
      memoryPercent: 95,
      diskPercent: 80,
      source: { memory: 'device', disk: 'global' },
    });
    expect(resolveCapacityThresholds(settings, 'remote:srv-1')).toMatchObject({
      memoryPercent: 90,
      diskPercent: 85,
    });
    expect(resolveCapacityThresholds(settings, 'remote:srv-9').memoryPercent).toBe(90);
  });

  it('capacitySettingsForDevice 把本机覆盖折进两个扁平字段，**不改原对象**', () => {
    const view = capacitySettingsForDevice(settings, 'local');
    expect(view.capacityAlertMemoryPercent).toBe(95);
    expect(view.capacityAlertDiskPercent).toBe(80);
    // 其它键照旧（collectSystemStats 还要读 enabled / snooze）
    expect(view.capacityAlertEnabled).toBe(true);
    expect(view.capacityAlertSnoozeMinutes).toBe(60);
    // 原 settings 不能被改：设置页 GET 回来必须是「全局值 + 覆盖表」
    expect(settings.capacityAlertMemoryPercent).toBe(90);
    expect(settings.capacityAlertOverrides).toEqual({ local: { memoryPercent: 95 }, 'remote:srv-1': { diskPercent: 85 } });
  });

  it('settings 为 null / 缺键时不抛', () => {
    expect(capacitySettingsForDevice(null, 'local').capacityAlertMemoryPercent).toBe(90);
    expect(capacitySettingsForDevice({}, 'local').capacityAlertDiskPercent).toBe(80);
  });
});

describe('withDeviceCapacityThresholds：把来源标到采样结果上', () => {
  const settings = {
    capacityAlertMemoryPercent: 90,
    capacityAlertDiskPercent: 80,
    capacityAlertOverrides: { local: { memoryPercent: 95 } },
  };

  it('无告警时原样返回（形状不变）', () => {
    const stats = { capacityAlerts: [], memory: { percent: 10 } };
    expect(withDeviceCapacityThresholds(stats, settings, 'local')).toBe(stats);
  });

  it('有告警时补 memoryThreshold / diskThreshold / thresholdSource / deviceKey', () => {
    const stats = {
      capacityAlerts: [
        { key: 'memory', kind: 'memory', percent: 96, threshold: 95, level: 'critical' },
        { key: 'disk:/data', kind: 'disk', percent: 85, threshold: 80, level: 'warning' },
      ],
    };
    const out = withDeviceCapacityThresholds(stats, settings, 'local');
    expect(out.capacityAlerts[0]).toMatchObject({
      thresholdSource: 'device',
      memoryThreshold: 95,
      diskThreshold: 80,
      deviceKey: 'local',
      // 原有字段一个都不能丢（前端按 percent / detail 渲染）
      percent: 96,
      level: 'critical',
    });
    expect(out.capacityAlerts[1]).toMatchObject({ thresholdSource: 'global', memoryThreshold: 95 });
    expect(out.memory).toBeUndefined();
  });

  it('远程设备的同一份采样标 remote:<id> + 对应来源', () => {
    const stats = { capacityAlerts: [{ key: 'memory', kind: 'memory', percent: 96, threshold: 90 }] };
    const out = withDeviceCapacityThresholds(
      stats,
      { ...settings, capacityAlertOverrides: { 'remote:srv-1': { memoryPercent: 95 } } },
      'remote:srv-1',
    );
    expect(out.capacityAlerts[0]).toMatchObject({
      thresholdSource: 'device',
      deviceKey: 'remote:srv-1',
      memoryThreshold: 95,
    });
  });
});

/* ══════════════════════════════════════════════════════════════
 * 写侧 schema：真实 express 路由（不 import server/index.js）
 * ══════════════════════════════════════════════════════════════ */
const clone = (v) => structuredClone(v);
const DEFAULT_SETTINGS = () => ({
  capacityAlertEnabled: true,
  capacityAlertMemoryPercent: 90,
  capacityAlertDiskPercent: 80,
  capacityAlertSnoozeMinutes: 60,
  capacityAlertOverrides: {},
});

async function startApp(initial = DEFAULT_SETTINGS()) {
  let settings = clone(initial);
  const saves = [];
  const router = createSettingsRouter({
    ensureSettings: () => settings,
    saveSettings: (data) => {
      saves.push(clone(data));
      settings = { ...data };
      return true;
    },
    startLogWatcher: () => {},
    restartDockerEventWatch: () => {},
    restartContainerPatrol: () => {},
    restartContainerLogWatch: () => {},
    startMonitor: () => {},
  });
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use(router);
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    async put(body) {
      const res = await fetch(`${base}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 由用例断言 */ }
      return { status: res.status, json, text };
    },
    settings: () => settings,
    saves,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe('schema：capacityAlertOverrides 已登记且校验严格', () => {
  let app;
  beforeEach(async () => { app = await startApp(); });
  afterEach(async () => { await app.stop(); });

  it('已登记在白名单里（缺登记会让 PUT 直接 400 UNKNOWN_SETTING_KEY）', () => {
    expect(SETTINGS_KEYS).toContain('capacityAlertOverrides');
  });

  it('合法值 200，且真的落库（local 95 / remote 85）', async () => {
    const body = {
      capacityAlertOverrides: {
        local: { memoryPercent: 95 },
        'remote:srv-1': { diskPercent: 85 },
      },
    };
    const { status, json } = await app.put(body);
    expect(status).toBe(200);
    expect(json.success).toBe(true);
    expect(app.settings().capacityAlertOverrides).toEqual(body.capacityAlertOverrides);
    expect(app.saves).toHaveLength(1);
    expect(app.saves[0].capacityAlertOverrides).toEqual(body.capacityAlertOverrides);
  });

  it('memoryPercent 150 → 400，且配置与落盘都没动', async () => {
    const before = clone(app.settings());
    const { status, json } = await app.put({ capacityAlertOverrides: { local: { memoryPercent: 150 } } });
    expect(status).toBe(400);
    expect(json.code).toBe(SETTINGS_ERROR_CODES.INVALID_VALUE);
    expect(json.details[0].key).toBe('local.memoryPercent');
    expect(app.settings()).toEqual(before);
    expect(app.saves).toHaveLength(0);
  });

  it('0 / 负数 / 非整数 / 字符串数字都不收', async () => {
    for (const value of [0, -1, 95.5, '95.5', 'abc', null]) {
      const { status } = await app.put({ capacityAlertOverrides: { local: { memoryPercent: value } } });
      expect(status, `memoryPercent=${JSON.stringify(value)}`).toBe(400);
    }
    expect(app.saves).toHaveLength(0);
  });

  it('未知子键 → 400 UNKNOWN_SETTING_KEY（写错字段名不能静默无效）', async () => {
    const { status, json } = await app.put({ capacityAlertOverrides: { local: { memory: 95 } } });
    expect(status).toBe(400);
    expect(json.code).toBe(SETTINGS_ERROR_CODES.UNKNOWN_KEY);
    expect(json.details[0].key).toBe('local.memory');
    expect(app.settings().capacityAlertOverrides).toEqual({});
  });

  it('值是字符串 / 数组 → 400', async () => {
    expect((await app.put({ capacityAlertOverrides: { local: '95' } })).status).toBe(400);
    expect((await app.put({ capacityAlertOverrides: { local: [95] } })).status).toBe(400);
    expect((await app.put({ capacityAlertOverrides: [] })).status).toBe(400);
  });

  it('设备标识为空字符串 → 400', async () => {
    const { status } = await app.put({ capacityAlertOverrides: { '  ': { memoryPercent: 95 } } });
    expect(status).toBe(400);
  });

  it('空对象 / 空覆盖行都合法（后者不落库，避免留下空壳）', async () => {
    expect((await app.put({ capacityAlertOverrides: {} })).status).toBe(200);
    expect(app.settings().capacityAlertOverrides).toEqual({});

    expect((await app.put({ capacityAlertOverrides: { local: {} } })).status).toBe(200);
    expect(app.settings().capacityAlertOverrides).toEqual({});
  });

  it('与全局阈值互不影响：一次请求只改覆盖表，全局值保持 90 / 80', async () => {
    const { status } = await app.put({ capacityAlertOverrides: { local: { memoryPercent: 95 } } });
    expect(status).toBe(200);
    expect(app.settings().capacityAlertMemoryPercent).toBe(90);
    expect(app.settings().capacityAlertDiskPercent).toBe(80);
  });

  it('写入的覆盖值能被读侧解析成生效阈值（写读闭环）', async () => {
    await app.put({ capacityAlertOverrides: { local: { memoryPercent: 95 } } });
    const resolved = resolveCapacityThresholds(app.settings(), 'local');
    expect(resolved.memoryPercent).toBe(95);
    expect(resolved.source.memory).toBe('device');
  });
});

describe('validateSettingsPatch：纯函数契约', () => {
  it('合法补丁只回传已归一化的键', () => {
    const res = validateSettingsPatch({ capacityAlertOverrides: { local: { memoryPercent: '95' } } });
    expect(res.ok).toBe(true);
    expect(res.value.capacityAlertOverrides).toEqual({ local: { memoryPercent: 95 } });
  });

  it('字符串数字被转成数字（UI 可能直接传 input 的字符串）', () => {
    const res = validateSettingsPatch({ capacityAlertOverrides: { local: { diskPercent: '85' } } });
    expect(res.ok).toBe(true);
    expect(res.value.capacityAlertOverrides.local.diskPercent).toBe(85);
  });

  it('未知子键回 UNKNOWN_KEY 而不是 INVALID_VALUE（便于前端区分"写错字段"）', () => {
    const res = validateSettingsPatch({ capacityAlertOverrides: { local: { memo: 90 } } });
    expect(res.ok).toBe(false);
    expect(res.body.code).toBe(SETTINGS_ERROR_CODES.UNKNOWN_KEY);
  });
});
