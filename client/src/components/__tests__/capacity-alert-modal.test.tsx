// @vitest-environment jsdom
/**
 * CapacityAlertModal —— P3-6 回归测试（jsdom）。
 *
 * 要钉住的是用户真实抱怨的那句话：「关过也没用，每次进页面都弹」。
 * 所以这里的用例都按**组件重挂**来模拟进出页面 / 刷新，而不是只在同一个实例里断言：
 *
 *   1. 同一指纹第二次挂载（含 Layout 那种自己轮询的默认用法）→ 不再弹；
 *   2. snooze 过期 → 再次弹（未处理继续弹，不能一关了之）；
 *   3. warn → critical：1 分钟内不弹，10 分钟后弹（恶化才提醒 + 最小间隔）；
 *   4. 两个出口（「我知道了」/「稍后提醒」）和 Esc 都写 snooze，且 Esc 一定可关；
 *   5. localStorage 损坏 → 照常弹、不抛异常（按"从未 snooze 过"处理）；
 *   6. 内存与磁盘互不牵连（关掉内存不压住磁盘）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../api/client', () => ({
  apiFetch: vi.fn(),
}));

import { apiFetch } from '../../api/client';
import CapacityAlertModal from '../CapacityAlertModal';
import {
  __resetSnoozeStorageForTests,
  STORAGE_KEY_V2,
  type CapacityAlert,
} from '../../utils/capacityAlert';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

let container: HTMLDivElement | null = null;
let root: Root | null = null;

const modal = () => document.querySelector('[data-testid="capacity-alert-modal"]');
const button = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;

/** 把微任务 / 一轮 promise 冲干净：默认用法会真的发一次 apiFetch */
const flush = async () => {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};

async function mount(props: ComponentProps<typeof CapacityAlertModal> = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root?.render(createElement(CapacityAlertModal, props)); });
  await flush();
}

async function unmount() {
  if (root) await act(async () => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
}

const click = async (id: string) => {
  const btn = button(id);
  expect(btn).not.toBeNull();
  await act(async () => { btn!.click(); });
};

const pressEsc = async () => {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });
};

beforeEach(() => {
  localStorage.clear();
  __resetSnoozeStorageForTests();
  // 只假 Date + setInterval：时间旅行可控，组件里的 1 秒 tick 不会在断言之间乱跑
  vi.useFakeTimers({ toFake: ['Date', 'setInterval'] });
  vi.setSystemTime(T0);
  vi.mocked(apiFetch).mockResolvedValue({
    capacityAlerts: [mem(95.5, 'critical')],
    capacitySnoozeMinutes: 60,
  });
});

afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  __resetSnoozeStorageForTests();
});

describe('P3-6 根因：页面来回跳 / 刷新不该重复弹', () => {
  it('默认用法（Layout 自己轮询）：关闭后重新挂载不再弹', async () => {
    await mount(); // 无 props，等价 <CapacityAlertModal />
    expect(apiFetch).toHaveBeenCalledWith('/api/monitor/stats');
    expect(modal()).not.toBeNull();

    await click('capacity-alert-ack');
    expect(modal()).toBeNull();
    expect(localStorage.getItem(STORAGE_KEY_V2)).toContain('mem:90:critical');

    await unmount();
    await mount(); // ← 刷新 / 换页面后重新挂载
    expect(modal()).toBeNull();
  });

  it('同一指纹连续挂载三次（监视页 → 日志页 → 设置页）只弹第一次', async () => {
    await mount({ capacityAlerts: [mem(95.5, 'critical')] });
    expect(modal()).not.toBeNull();
    await click('capacity-alert-ack');
    await unmount();

    await mount({ capacityAlerts: [mem(95.6, 'critical')] });
    expect(modal()).toBeNull();
    await unmount();

    await mount({ capacityAlerts: [mem(95.2, 'critical')] });
    expect(modal()).toBeNull();
  });

  it('snooze 过期（61 分钟后）→ 再次弹', async () => {
    await mount({ capacityAlerts: [mem(95.5, 'critical')] });
    await click('capacity-alert-ack');
    await unmount();

    vi.setSystemTime(T0 + 59 * MIN);
    await mount({ capacityAlerts: [mem(95.5, 'critical')] });
    expect(modal()).toBeNull();
    await unmount();

    vi.setSystemTime(T0 + 61 * MIN);
    await mount({ capacityAlerts: [mem(95.5, 'critical')] });
    expect(modal()).not.toBeNull();
    // 明细还在，用户能看到是哪一项
    expect(document.querySelectorAll('[data-testid="capacity-alert-item"]')).toHaveLength(1);
  });
});

describe('恶化才提前弹，但有 10 分钟最小间隔', () => {
  it('warn → critical：1 分钟内不弹，10 分钟后弹', async () => {
    await mount({ capacityAlerts: [mem(92, 'warning')] });
    expect(modal()).not.toBeNull();
    await click('capacity-alert-ack');
    await unmount();

    vi.setSystemTime(T0 + MIN);
    await mount({ capacityAlerts: [mem(96, 'critical')] });
    expect(modal()).toBeNull();
    await unmount();

    vi.setSystemTime(T0 + 11 * MIN);
    await mount({ capacityAlerts: [mem(96, 'critical')] });
    expect(modal()).not.toBeNull();
  });

  it('同级别百分比继续恶化（95.5% → 98%）：1 分钟内不弹，11 分钟后弹', async () => {
    await mount({ capacityAlerts: [mem(95.5, 'critical')] });
    await click('capacity-alert-ack');
    await unmount();

    vi.setSystemTime(T0 + MIN);
    await mount({ capacityAlerts: [mem(98, 'critical')] });
    expect(modal()).toBeNull();
    await unmount();

    vi.setSystemTime(T0 + 11 * MIN);
    await mount({ capacityAlerts: [mem(98, 'critical')] });
    expect(modal()).not.toBeNull();
  });
});

describe('关闭出口：两个按钮 + Esc 都写 snooze', () => {
  it('「稍后提醒」也写 snooze，并把 until 交给 onSnooze（UAT-10：15 分钟，不是 60）', async () => {
    const onSnooze = vi.fn();
    await mount({ capacityAlerts: [mem(95.5, 'critical')], onSnooze });
    await click('capacity-alert-snooze');
    expect(modal()).toBeNull();
    expect(localStorage.getItem(STORAGE_KEY_V2)).toContain('mem:90:critical');
    expect(onSnooze).toHaveBeenCalledTimes(1);
    const [alerts, until] = onSnooze.mock.calls[0];
    expect((alerts as CapacityAlert[]).map((a) => a.key)).toEqual(['memory']);
    // 「稍后提醒」比「我知道了」更短：默认 15 分钟（详细对比见 capacity-alert-snooze-split.test.tsx）
    expect(until).toBe(T0 + 15 * MIN);
  });

  it('Esc 可关闭（焦点停主按钮但不会困死在弹窗里）', async () => {
    await mount({ capacityAlerts: [mem(95.5, 'critical')] });
    expect(document.activeElement).toBe(button('capacity-alert-ack'));

    await pressEsc();
    expect(modal()).toBeNull();
    expect(localStorage.getItem(STORAGE_KEY_V2)).toContain('mem:90:critical');

    await unmount();
    await mount({ capacityAlerts: [mem(95.5, 'critical')] });
    expect(modal()).toBeNull();
  });

  it('「我知道了」触发 onAcknowledge', async () => {
    const onAcknowledge = vi.fn();
    await mount({ capacityAlerts: [mem(95.5, 'critical')], onAcknowledge });
    await click('capacity-alert-ack');
    expect(onAcknowledge).toHaveBeenCalledTimes(1);
    expect(onAcknowledge.mock.calls[0][0]).toHaveLength(1);
  });
});

describe('健壮性', () => {
  it('localStorage 内容损坏 → 照常弹、不抛异常', async () => {
    localStorage.setItem(STORAGE_KEY_V2, '{"records": [oops');
    await mount({ capacityAlerts: [mem(95.5, 'critical')] });
    expect(modal()).not.toBeNull();
  });

  it('localStorage 里是数组 / 字符串之类的垃圾 → 照常弹', async () => {
    localStorage.setItem(STORAGE_KEY_V2, '[]');
    await mount({ capacityAlerts: [mem(95.5, 'critical')] });
    expect(modal()).not.toBeNull();
  });

  it('内存与磁盘互不牵连：关掉内存，磁盘照样提醒', async () => {
    await mount({ capacityAlerts: [mem(95.5, 'critical')] });
    await click('capacity-alert-ack');
    await unmount();

    await mount({ capacityAlerts: [mem(95.5, 'critical'), disk('/data', 85)] });
    expect(modal()).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="capacity-alert-item"]')).toHaveLength(1);
    expect(document.body.textContent).toContain('磁盘 /data');
  });

  it('capacitySnoozeMinutes 生效（30 分钟）', async () => {
    await mount({ capacityAlerts: [mem(95.5, 'critical')], capacitySnoozeMinutes: 30 });
    await click('capacity-alert-ack');
    const [record] = JSON.parse(localStorage.getItem(STORAGE_KEY_V2)!).records;
    expect(record.until - record.at).toBe(30 * MIN);

    await unmount();
    vi.setSystemTime(T0 + 31 * MIN);
    await mount({ capacityAlerts: [mem(95.5, 'critical')], capacitySnoozeMinutes: 30 });
    expect(modal()).not.toBeNull();
  });

  it('没有告警时不渲染任何 DOM', async () => {
    await mount({ capacityAlerts: [] });
    expect(modal()).toBeNull();
    expect(document.body.textContent).toBe('');
  });
});

/**
 * 生效阈值 + 来源（按设备覆盖阈值）
 *
 * 为什么要显示来源：阈值可以按设备覆盖（设置 → 容量告警 → 按设备覆盖）。
 * 只说「阈值 95%」时，用户会去设置页把全局值改成 95 却发现怎么改都没用 ——
 * 因为生效的是这台设备的覆盖。所以「本机覆盖 / 全局」这半句话是需求的一部分。
 */
describe('生效阈值与来源', () => {
  const memoryItem = () => document.querySelector('[data-testid="capacity-alert-threshold-source"]');

  it('本机覆盖：显示「内存 95%（本机覆盖）」', async () => {
    await mount({
      capacityAlerts: [{
        ...mem(96, 'critical'),
        threshold: 95,
        memoryThreshold: 95,
        diskThreshold: 80,
        thresholdSource: 'device',
        deviceKey: 'local',
      }],
    });
    expect(memoryItem()?.textContent).toContain('内存 95%');
    expect(memoryItem()?.textContent).toContain('本机覆盖');
  });

  it('全局：显示「内存 90%（全局）」', async () => {
    await mount({
      capacityAlerts: [{
        ...mem(96, 'critical'),
        threshold: 90,
        memoryThreshold: 90,
        diskThreshold: 80,
        thresholdSource: 'global',
        deviceKey: 'local',
      }],
    });
    expect(memoryItem()?.textContent).toContain('内存 90%');
    expect(memoryItem()?.textContent).toContain('全局');
    expect(memoryItem()?.textContent).not.toContain('覆盖');
  });

  it('远程设备覆盖：按 kind 取 diskThreshold，来源标成远程', async () => {
    await mount({
      capacityAlerts: [{
        ...disk('/data', 86),
        threshold: 85,
        memoryThreshold: 90,
        diskThreshold: 85,
        thresholdSource: 'device',
        deviceKey: 'remote:srv-1',
      }],
    });
    expect(memoryItem()?.textContent).toContain('磁盘 85%');
    expect(memoryItem()?.textContent).toContain('远程设备覆盖');
  });

  it('老服务端不带来源字段 → 退回 threshold，并标「全局」（不猜是覆盖）', async () => {
    await mount({ capacityAlerts: [mem(96, 'critical')] });
    expect(memoryItem()?.textContent).toContain('内存 90%');
    expect(memoryItem()?.textContent).toContain('全局');
  });

  it('一条内存 + 一条磁盘各自显示自己的生效阈值', async () => {
    await mount({
      capacityAlerts: [
        { ...mem(96, 'critical'), memoryThreshold: 95, diskThreshold: 85, thresholdSource: 'device', deviceKey: 'local' },
        { ...disk('/data', 86), memoryThreshold: 95, diskThreshold: 85, thresholdSource: 'device', deviceKey: 'local' },
      ],
    });
    const items = Array.from(document.querySelectorAll('[data-testid="capacity-alert-threshold-source"]'))
      .map((el) => el.textContent || '');
    expect(items.some((t) => t.includes('内存 95%'))).toBe(true);
    expect(items.some((t) => t.includes('磁盘 85%'))).toBe(true);
  });
});
