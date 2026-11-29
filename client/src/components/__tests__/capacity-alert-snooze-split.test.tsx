// @vitest-environment jsdom
/**
 * CapacityAlertModal —— UAT-10：两个出口不能是同一件事。
 *
 * 修复前的实际行为：「我知道了」和「稍后提醒」都走 `dismiss()`、都写
 * `capacitySnoozeMinutes`（默认 60），差别只剩一个没人用的回调 —— 点「稍后提醒」
 * 等于把提醒推迟一小时，"等一下"变成了"一小时后再说"。
 *
 * 这里钉住：
 *   1. 「稍后提醒」写的抑制到期时间明显早于「我知道了」（默认 60 vs 15，差 ≥30 分钟）；
 *   2. 「稍后提醒」的 title 写清「15 分钟后再次提醒」；
 *   3. 自定义 `capacitySnoozeMinutes`：ack 跟着配置，snooze 取 min(15, 配置)；
 *   4. 回调契约不变：`onAcknowledge` / `onSnooze` 仍然各自被调用；
 *   5. 行为验证：snooze 后 16 分钟就重新弹，ack 后 16 分钟仍安静。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../api/client', () => ({
  apiFetch: vi.fn().mockResolvedValue({ capacityAlerts: [] }),
}));

import CapacityAlertModal from '../CapacityAlertModal';
import {
  __resetSnoozeStorageForTests,
  STORAGE_KEY_V2,
  type CapacityAlert,
} from '../../utils/capacityAlert';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MIN = 60_000;
const T0 = 1_700_000_000_000;

const mem = (percent = 95.5): CapacityAlert => ({
  key: 'memory',
  kind: 'memory',
  name: '内存',
  percent,
  threshold: 90,
  level: percent >= 95 ? 'critical' : 'warning',
  title: '内存使用率过高',
  detail: `当前 ${percent}%`,
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

const modal = () => document.querySelector('[data-testid="capacity-alert-modal"]');
const button = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;

async function mount(props: ComponentProps<typeof CapacityAlertModal> = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root?.render(createElement(CapacityAlertModal, props)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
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

/** 读出抑制表里第一条记录（`at` = 点击时刻，`until` = 到期时刻） */
function firstRecord(): { at: number; until: number } {
  const raw = localStorage.getItem(STORAGE_KEY_V2);
  expect(raw).not.toBeNull();
  const parsed = JSON.parse(raw!) as { records: Array<{ at: number; until: number }> };
  expect(parsed.records.length).toBeGreaterThan(0);
  return parsed.records[0];
}

beforeEach(() => {
  localStorage.clear();
  __resetSnoozeStorageForTests();
  vi.useFakeTimers({ toFake: ['Date', 'setInterval'] });
  vi.setSystemTime(T0);
});

afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  __resetSnoozeStorageForTests();
});

describe('两个出口的时长必须不同', () => {
  it('「稍后提醒」15 分钟，「我知道了」60 分钟，相差 ≥ 30 分钟', async () => {
    // 先点「稍后提醒」
    await mount({ capacityAlerts: [mem()] });
    await click('capacity-alert-snooze');
    const short = firstRecord();
    await unmount();

    // 重置抑制表，再点「我知道了」
    localStorage.clear();
    __resetSnoozeStorageForTests();
    await mount({ capacityAlerts: [mem()] });
    await click('capacity-alert-ack');
    const long = firstRecord();

    expect(short.at).toBe(T0);
    expect(long.at).toBe(T0);
    expect(short.until - short.at).toBe(15 * MIN);
    expect(long.until - long.at).toBe(60 * MIN);
    expect(long.until - short.until).toBeGreaterThanOrEqual(30 * MIN);
  });

  it('「稍后提醒」的 title 写明「15 分钟后再次提醒」', async () => {
    await mount({ capacityAlerts: [mem()] });
    const snooze = button('capacity-alert-snooze')!;
    expect(snooze.title).toContain('15 分钟后再次提醒');
    // 无障碍名称也带上时长，读屏用户不用悬停才知道
    expect(snooze.getAttribute('aria-label')).toContain('15 分钟后再次提醒');
    await unmount();
  });

  it('自定义 capacitySnoozeMinutes=30：ack 30 分钟，snooze 仍取 15 分钟', async () => {
    await mount({ capacityAlerts: [mem()], capacitySnoozeMinutes: 30 });
    // title 要在点击之前读 —— 点完弹窗就关了
    expect(button('capacity-alert-snooze')!.title).toContain('15 分钟后再次提醒');
    await click('capacity-alert-snooze');
    expect(firstRecord().until - firstRecord().at).toBe(15 * MIN);
    await unmount();

    localStorage.clear();
    __resetSnoozeStorageForTests();
    await mount({ capacityAlerts: [mem()], capacitySnoozeMinutes: 30 });
    await click('capacity-alert-ack');
    expect(firstRecord().until - firstRecord().at).toBe(30 * MIN);
  });

  it('配置本来就短于 15 分钟（10）：snooze 跟着配置，不被拉长', async () => {
    await mount({ capacityAlerts: [mem()], capacitySnoozeMinutes: 10 });
    expect(button('capacity-alert-snooze')!.title).toContain('10 分钟后再次提醒');
    await click('capacity-alert-snooze');
    expect(firstRecord().until - firstRecord().at).toBe(10 * MIN);
  });
});

describe('回调契约不变（两个出口各调各的）', () => {
  it('ack → onAcknowledge 一次，onSnooze 不被调用', async () => {
    const onAcknowledge = vi.fn();
    const onSnooze = vi.fn();
    await mount({ capacityAlerts: [mem()], onAcknowledge, onSnooze });
    await click('capacity-alert-ack');

    expect(onAcknowledge).toHaveBeenCalledTimes(1);
    expect(onSnooze).not.toHaveBeenCalled();
    expect(onAcknowledge.mock.calls[0][0]).toHaveLength(1);
  });

  it('snooze → onSnooze 一次（until = 点击时刻 + 15 分钟）', async () => {
    const onAcknowledge = vi.fn();
    const onSnooze = vi.fn();
    await mount({ capacityAlerts: [mem()], onAcknowledge, onSnooze });
    await click('capacity-alert-snooze');

    expect(onSnooze).toHaveBeenCalledTimes(1);
    expect(onAcknowledge).not.toHaveBeenCalled();
    const [alerts, until] = onSnooze.mock.calls[0];
    expect((alerts as CapacityAlert[]).map((a) => a.key)).toEqual(['memory']);
    expect(until).toBe(T0 + 15 * MIN);
  });
});

describe('行为验证：snooze 真的更早弹回来', () => {
  it('「稍后提醒」后 16 分钟重新弹；「我知道了」后 16 分钟仍安静', async () => {
    await mount({ capacityAlerts: [mem()] });
    await click('capacity-alert-snooze');
    expect(modal()).toBeNull();
    await unmount();

    // 16 分钟后：snooze 已到期 → 又弹（未处理继续弹）
    vi.setSystemTime(T0 + 16 * MIN);
    await mount({ capacityAlerts: [mem()] });
    expect(modal()).not.toBeNull();
    await unmount();

    // 换成「我知道了」，同样的 16 分钟应该还在静音期
    localStorage.clear();
    __resetSnoozeStorageForTests();
    vi.setSystemTime(T0);
    await mount({ capacityAlerts: [mem()] });
    await click('capacity-alert-ack');
    await unmount();

    vi.setSystemTime(T0 + 16 * MIN);
    await mount({ capacityAlerts: [mem()] });
    expect(modal()).toBeNull();
    await unmount();

    // 到 61 分钟才回来
    vi.setSystemTime(T0 + 61 * MIN);
    await mount({ capacityAlerts: [mem()] });
    expect(modal()).not.toBeNull();
  });

  it('底部说明同时给出两个时长（不再含混地只说一个数）', async () => {
    await mount({ capacityAlerts: [mem()] });
    const text = modal()!.textContent || '';
    expect(text).toContain('我知道了');
    expect(text).toContain('60 分钟');
    expect(text).toContain('15 分钟');
  });
});
