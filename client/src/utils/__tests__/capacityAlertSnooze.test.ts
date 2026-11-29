// @vitest-environment jsdom
/**
 * 容量告警抑制层 v2（指纹 + 节流 + 容错）单测。
 *
 * 对应 P3-6「每次进页面都弹」的回归点：
 *   1. 同一指纹在 snooze 期内只弹一次（不管组件重挂几次）；
 *   2. snooze 过期后必须重新弹（未处理继续弹）；
 *   3. 恶化（warn → critical / 百分比再涨）允许再弹，但有 10 分钟最小间隔；
 *   4. 指纹最多 20 条，旧的按时间淘汰（localStorage 不能无限长）；
 *   5. 存储损坏（非法 JSON / 数组 / 未来时间戳）→ 按"从未 snooze 过"处理，绝不抛异常；
 *   6. v1 老数据能迁移（升级瞬间不会重新挨一遍弹窗）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SNOOZE_MINUTES,
  MAX_SNOOZE_RECORDS,
  MIN_REPEAT_MINUTES,
  STORAGE_KEY_V2,
  alertFingerprint,
  __resetSnoozeStorageForTests,
  decideAlert,
  emptyStore,
  loadSnoozeStore,
  parseStore,
  pruneStore,
  recordAlerts,
  remainingMinutesFor,
  saveSnoozeStore,
  serializeStore,
  visibleAlertsV2,
  type CapacityAlert,
  type SnoozeStore,
} from '../capacityAlert';

const MIN = 60_000;
const T0 = 1_700_000_000_000;

const mem = (percent: number, level: 'warning' | 'critical' = percent >= 95 ? 'critical' : 'warning'): CapacityAlert => ({
  key: 'memory',
  kind: 'memory',
  name: '内存',
  percent,
  threshold: 90,
  level,
  title: '内存使用率过高',
  detail: `当前 ${percent}%`,
});

const disk = (name = '/data', percent = 85): CapacityAlert => ({
  key: `disk:${name}`,
  kind: 'disk',
  name,
  percent,
  threshold: 80,
  level: percent >= 90 ? 'critical' : 'warning',
  title: `磁盘 ${name} 空间不足`,
  detail: `当前 ${percent}%`,
});

/** 弹一次 → 模拟用户点「我知道了」 */
const acknowledge = (alerts: CapacityAlert[], store: SnoozeStore, at = T0): SnoozeStore =>
  recordAlerts(alerts, store, at, DEFAULT_SNOOZE_MINUTES);

beforeEach(() => {
  localStorage.clear();
  __resetSnoozeStorageForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  __resetSnoozeStorageForTests();
});

describe('alertFingerprint —— 指纹 = (kind, 阈值, 级别)', () => {
  it('内存 critical：mem:90:critical', () => {
    expect(alertFingerprint(mem(95.5, 'critical'))).toBe('mem:90:critical');
  });

  it('磁盘 warn：disk:80:warn（服务端叫 warning，指纹里缩写）', () => {
    expect(alertFingerprint(disk('/data', 85))).toBe('disk:80:warn');
  });

  it('**百分比不参与指纹**：95.5% 与 98% 是同一条告警', () => {
    expect(alertFingerprint(mem(95.5))).toBe(alertFingerprint(mem(98)));
  });

  it('阈值浮点噪声不分裂指纹（90.04 → 90）', () => {
    expect(alertFingerprint({ ...mem(95), threshold: 90.04 })).toBe('mem:90:critical');
  });

});

describe('decideAlert —— 同一指纹 snooze 期内只弹一次', () => {
  it('从未 snooze → show', () => {
    expect(decideAlert(mem(95.5), emptyStore(), T0)).toBe('show');
  });

  it('刚关过 → snoozed', () => {
    const store = acknowledge([mem(95.5)], emptyStore());
    expect(decideAlert(mem(95.6), store, T0 + MIN)).toBe('snoozed');
  });

  it('59 分钟仍 snoozed，61 分钟 → show（未处理继续弹）', () => {
    const store = acknowledge([mem(95.5)], emptyStore());
    expect(decideAlert(mem(95.5), store, T0 + 59 * MIN)).toBe('snoozed');
    expect(decideAlert(mem(95.5), store, T0 + 61 * MIN)).toBe('show');
  });

  it('**页面来回跳（多次 decide）不会改变结论**', () => {
    const store = acknowledge([mem(95.5)], emptyStore());
    const results = [0, 1, 2, 3].map((i) => decideAlert(mem(95.5), store, T0 + i * MIN));
    expect(results).toEqual(['snoozed', 'snoozed', 'snoozed', 'snoozed']);
  });

  it('不同 kind 互不影响（关掉内存不压住磁盘）', () => {
    const store = acknowledge([mem(95.5)], emptyStore());
    expect(decideAlert(disk('/data', 85), store, T0 + MIN)).toBe('show');
  });

  it('**两块盘指纹相同（disk:80:warn）也互不牵连**：关掉 /data 不压住 /', () => {
    const store = acknowledge([disk('/data', 85)], emptyStore());
    expect(decideAlert(disk('/data', 85), store, T0 + MIN)).toBe('snoozed');
    expect(decideAlert(disk('/', 85), store, T0 + MIN)).toBe('show');
  });

  it('**抖动不刷屏**：95.5% / 96.2% 来回跳，10 分钟内一直是 snoozed', () => {
    let store = acknowledge([mem(95.5, 'critical')], emptyStore());
    const decisions: string[] = [];
    for (let m = 1; m <= 9; m += 1) {
      const pct = m % 2 === 0 ? 96.2 : 95.5;
      const d = decideAlert(mem(pct, 'critical'), store, T0 + m * MIN);
      decisions.push(d);
      if (d === 'show') store = acknowledge([mem(pct, 'critical')], store, T0 + m * MIN);
    }
    expect(decisions).toEqual(new Array(9).fill('snoozed'));
  });

  it('无效告警不弹', () => {
    expect(decideAlert(null, emptyStore(), T0)).toBe('snoozed');
    expect(decideAlert({ ...mem(95), key: '' }, emptyStore(), T0)).toBe('snoozed');
  });
});

describe('decideAlert —— 恶化允许再弹，但有 10 分钟最小间隔', () => {
  it('warn → critical：5 分钟内不弹', () => {
    const store = acknowledge([mem(92, 'warning')], emptyStore());
    expect(decideAlert(mem(96, 'critical'), store, T0 + 5 * MIN)).toBe('snoozed');
  });

  it('warn → critical：满 10 分钟允许再弹一次', () => {
    const store = acknowledge([mem(92, 'warning')], emptyStore());
    expect(decideAlert(mem(96, 'critical'), store, T0 + MIN_REPEAT_MINUTES * MIN)).toBe('show');
  });

  it('同级别百分比继续恶化（95.5% → 98%）：5 分钟不弹、11 分钟弹', () => {
    const store = acknowledge([mem(95.5, 'critical')], emptyStore());
    expect(decideAlert(mem(98, 'critical'), store, T0 + 5 * MIN)).toBe('snoozed');
    expect(decideAlert(mem(98, 'critical'), store, T0 + 11 * MIN)).toBe('show');
  });

  it('同级别但没有明显恶化（+0.4pp）→ 等到 snooze 到期', () => {
    const store = acknowledge([mem(95.1, 'critical')], emptyStore());
    expect(decideAlert(mem(95.5, 'critical'), store, T0 + 30 * MIN)).toBe('snoozed');
  });

  it('恶化重弹后再关一次 → 重新计时', () => {
    const store0 = acknowledge([mem(92, 'warning')], emptyStore());
    const escalated = mem(96, 'critical');
    expect(decideAlert(escalated, store0, T0 + 11 * MIN)).toBe('show');
    const store1 = acknowledge([escalated], store0, T0 + 11 * MIN);
    expect(decideAlert(escalated, store1, T0 + 15 * MIN)).toBe('snoozed');
    expect(decideAlert(escalated, store1, T0 + 40 * MIN)).toBe('snoozed');
  });
});

describe('recordAlerts —— 写入与去重', () => {
  it('一次写两条，指纹各自独立', () => {
    const store = acknowledge([mem(95.5), disk('/data', 85)], emptyStore());
    expect(store.records.map((r) => r.fp).sort()).toEqual(['disk:80:warn', 'mem:90:critical']);
    expect(store.records.every((r) => r.until === T0 + DEFAULT_SNOOZE_MINUTES * MIN)).toBe(true);
  });

  it('同一指纹重复写 → 覆盖而不是堆记录', () => {
    const store1 = acknowledge([mem(95.5)], emptyStore());
    const store2 = acknowledge([mem(95.5)], store1, T0 + MIN);
    expect(store2.records).toHaveLength(1);
    expect(store2.records[0].at).toBe(T0 + MIN);
  });

  it('**最多保留 20 条指纹**，按最近弹窗时间保留最新的', () => {
    let store: SnoozeStore = emptyStore();
    for (let i = 0; i < MAX_SNOOZE_RECORDS + 5; i += 1) {
      store = recordAlerts([disk(`/d${i}`, 85)], store, T0 + i * MIN, DEFAULT_SNOOZE_MINUTES);
    }
    expect(store.records).toHaveLength(MAX_SNOOZE_RECORDS);
    const kept = store.records.map((r) => r.keys[0]);
    expect(kept).toContain('disk:/d24');
    expect(store.records.map((r) => r.at).sort((a, b) => b - a)[0]).toBe(T0 + 24 * MIN);
    // 最老的 5 条被淘汰
    expect(store.records.some((r) => r.keys[0] === 'disk:/d0')).toBe(false);
    expect(serializeStore(store).length).toBeLessThan(20_000);
  });

  it('空输入安全', () => {
    expect(recordAlerts([], emptyStore(), T0).records).toEqual([]);
    expect(recordAlerts(undefined, undefined, T0).records).toEqual([]);
  });
});

describe('pruneStore —— 只按时间清，绝不按"这一轮有没有告警"清', () => {
  it('过期且过了最小间隔 → 清掉', () => {
    const store = acknowledge([mem(95.5)], emptyStore());
    expect(pruneStore(store, T0 + 61 * MIN).records).toHaveLength(0);
  });

  it('未过期 → 保留', () => {
    const store = acknowledge([mem(95.5)], emptyStore());
    expect(pruneStore(store, T0 + 30 * MIN).records).toHaveLength(1);
  });

  it('过期但仍在最小间隔内（snooze 设得很短）→ 先留着', () => {
    const store = recordAlerts([mem(95.5)], emptyStore(), T0, 5);
    expect(pruneStore(store, T0 + 6 * MIN).records).toHaveLength(1);
    expect(pruneStore(store, T0 + 11 * MIN).records).toHaveLength(0);
  });

  it('空 store 安全', () => {
    expect(pruneStore(undefined, T0).records).toEqual([]);
    expect(pruneStore(emptyStore(), T0).records).toEqual([]);
  });
});

describe('parseStore —— 脏数据一律按"从未 snooze 过"处理', () => {
  it('非法 JSON / 空 / 非对象 → 空表且不抛', () => {
    expect(() => parseStore('{not json', T0)).not.toThrow();
    expect(parseStore('{not json', T0).records).toEqual([]);
    expect(parseStore(null, T0).records).toEqual([]);
    expect(parseStore('', T0).records).toEqual([]);
    expect(parseStore('[]', T0).records).toEqual([]);
    expect(parseStore('"str"', T0).records).toEqual([]);
    expect(parseStore('42', T0).records).toEqual([]);
    expect(parseStore('null', T0).records).toEqual([]);
  });

  it('记录字段坏掉 → 丢那一条，其余保留', () => {
    const raw = JSON.stringify({
      v: 2,
      records: [
        { fp: 'mem:90:critical', family: 'mem:90', level: 'critical', threshold: 90, percent: 95.5, keys: ['memory'], at: T0, until: T0 + MIN },
        { fp: '', at: T0, until: T0 + MIN },
        { fp: 'disk:80:warn', at: 'nope', until: T0 },
        null,
      ],
    });
    expect(parseStore(raw, T0 + MIN).records.map((r) => r.fp)).toEqual(['mem:90:critical']);
  });

  it('未来时间戳（时钟回拨/手改）→ 丢弃', () => {
    const raw = JSON.stringify({
      v: 2,
      records: [{ fp: 'mem:90:critical', family: 'mem:90', level: 'critical', threshold: 90, percent: 95, keys: ['memory'], at: T0 + 24 * 60 * MIN, until: T0 + 48 * 60 * MIN }],
    });
    expect(parseStore(raw, T0).records).toEqual([]);
  });

  it('until 远得离谱 → 收敛成默认窗口（否则永远不弹）', () => {
    const raw = JSON.stringify({
      v: 2,
      records: [{ fp: 'mem:90:critical', family: 'mem:90', level: 'critical', threshold: 90, percent: 95, keys: ['memory'], at: T0, until: T0 + 365 * 24 * 60 * MIN }],
    });
    const [rec] = parseStore(raw, T0).records;
    expect(rec.until).toBeLessThanOrEqual(T0 + 24 * 60 * MIN);
  });

  it('v1 老数据能迁移：升级瞬间不会重新挨一遍弹窗', () => {
    const legacy = JSON.stringify({ memory: T0, 'disk:/data': T0 });
    const store = parseStore(legacy, T0 + 10 * MIN);
    expect(store.records.map((r) => r.keys[0]).sort()).toEqual(['disk:/data', 'memory']);
    expect(decideAlert(mem(95.5), store, T0 + 10 * MIN)).toBe('snoozed');
    expect(decideAlert(disk('/data', 85), store, T0 + 10 * MIN)).toBe('snoozed');
  });
});

describe('localStorage 读写', () => {
  it('保存后能读回，且不再用 v1 键', () => {
    const store = acknowledge([mem(95.5)], emptyStore());
    saveSnoozeStore(store, T0);
    expect(localStorage.getItem(STORAGE_KEY_V2)).toContain('mem:90:critical');
    const loaded = loadSnoozeStore(T0 + MIN);
    expect(loaded.records).toHaveLength(1);
    expect(decideAlert(mem(95.5), loaded, T0 + MIN)).toBe('snoozed');
  });

  it('**存储内容损坏 → 不抛异常，按从未 snooze 过处理**', () => {
    localStorage.setItem(STORAGE_KEY_V2, '{"records": [oops');
    expect(() => loadSnoozeStore(T0)).not.toThrow();
    expect(loadSnoozeStore(T0).records).toEqual([]);
    expect(decideAlert(mem(95.5), loadSnoozeStore(T0), T0)).toBe('show');
  });

  it('localStorage 不可写（隐私模式/配额满）→ 静默降级到内存，同会话内仍只弹一次', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    const store = acknowledge([mem(95.5)], emptyStore());
    expect(() => saveSnoozeStore(store, T0)).not.toThrow();
    // 内存兜底：同一个页面会话（模块仍活着）里不会重复弹
    expect(decideAlert(mem(95.5), loadSnoozeStore(T0 + MIN), T0 + MIN)).toBe('snoozed');
  });
});

describe('visibleAlertsV2 / remainingMinutesFor', () => {
  it('只返回该弹的', () => {
    const store = acknowledge([mem(95.5)], emptyStore());
    const list = [mem(95.5), disk('/data', 85)];
    expect(visibleAlertsV2(list, store, T0 + MIN).map((a) => a.key)).toEqual(['disk:/data']);
  });

  it('剩余分钟：刚关 60 分钟、过一半 30 分钟、到期 0', () => {
    const store = acknowledge([mem(95.5)], emptyStore());
    expect(remainingMinutesFor(mem(95.5), store, T0)).toBe(60);
    expect(remainingMinutesFor(mem(95.5), store, T0 + 30 * MIN)).toBe(30);
    expect(remainingMinutesFor(mem(95.5), store, T0 + 61 * MIN)).toBe(0);
    expect(remainingMinutesFor(mem(95.5), emptyStore(), T0)).toBe(0);
  });
});
