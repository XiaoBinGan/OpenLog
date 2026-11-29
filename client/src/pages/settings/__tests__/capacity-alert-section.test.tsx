// @vitest-environment jsdom
/**
 * CapacityAlertSection —— 「按设备覆盖」区块的交互测试（jsdom）。
 *
 * 钉住的是两件容易出错、且出错后用户看不出来的事：
 *   1. **非法输入不提交**：>100 / <1 / 非数字时既不 onPatch 也不 PUT，
 *      并在行内给中文提示 —— 否则一个 0 或 NaN 落库就等于「这台机器永远告警」或
 *      「永远不告警」，而设置页看起来一切正常；
 *   2. **合法输入落库**：覆盖表是行内即时保存的（父组件的 handleSave 不下发这个键），
 *      所以断言的是「PUT 真的发了、payload 就是这一行」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../api/client', () => ({
  apiFetch: vi.fn(),
  apiJson: vi.fn(),
}));

import { apiFetch, apiJson } from '../../../api/client';
import CapacityAlertSection from '../CapacityAlertSection';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

const flush = async () => {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};

const mount = async (props: Record<string, unknown> = {}) => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(createElement(CapacityAlertSection, {
      capacityAlertEnabled: true,
      capacityAlertMemoryPercent: 90,
      capacityAlertDiskPercent: 80,
      capacityAlertSnoozeMinutes: 60,
      onPatch: vi.fn(),
      ...props,
    } as never));
  });
  await flush();
};

const unmount = async () => {
  if (root) await act(async () => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
};

const rowFor = (deviceKey: string) => document.querySelector(
  `[data-testid="capacity-override-row"][data-device-key="${deviceKey}"]`,
) as HTMLElement | null;

const cellIn = (deviceKey: string, field: 'memory' | 'disk') => rowFor(deviceKey)
  ?.querySelector(`[data-testid="capacity-override-${field}"]`) as HTMLInputElement | null;

/** React 受控输入：必须走原生 setter + input 事件，才能触发 onChange */
const typeInto = async (el: HTMLInputElement | null, value: string) => {
  expect(el).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el!, value);
    el!.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

/** React 18 的 onBlur 走 focusout 委托 */
const blurOut = async (el: HTMLInputElement | null) => {
  expect(el).not.toBeNull();
  await act(async () => {
    el!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
  await flush();
};

beforeEach(() => {
  vi.mocked(apiFetch).mockResolvedValue({ servers: [] });
  vi.mocked(apiJson).mockResolvedValue({ success: true, settings: {} });
});

afterEach(async () => {
  await unmount();
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

describe('设备列表与行渲染', () => {
  it('本机一行 + 父组件注入的远程设备各一行，设备标识与 monitorDeviceKey 同口径', async () => {
    await mount({ remoteServers: [{ id: 'srv-1', name: '开发机', host: '10.0.0.5' }] });
    expect(rowFor('local')).not.toBeNull();
    expect(rowFor('remote:srv-1')).not.toBeNull();
    expect(rowFor('remote:srv-1')!.textContent).toContain('开发机');
    expect(rowFor('local')!.textContent).toContain('本机');
  });

  it('父组件没注入设备列表 → 自己拉 /api/remote/servers', async () => {
    vi.mocked(apiFetch).mockResolvedValue({ servers: [{ id: 'srv-2', name: '243', host: '10.0.0.9' }] });
    await mount();
    expect(apiFetch).toHaveBeenCalledWith('/api/remote/servers');
    expect(rowFor('remote:srv-2')).not.toBeNull();
  });

  it('已保存的覆盖值回填到输入框', async () => {
    await mount({ capacityAlertOverrides: { local: { memoryPercent: 95 } } });
    expect(cellIn('local', 'memory')!.value).toBe('95');
    expect(cellIn('local', 'disk')!.value).toBe('');
  });
});

describe('非法输入：不提交 + 行内中文提示', () => {
  it('150（>100）不提交', async () => {
    const onPatch = vi.fn();
    await mount({ onPatch });
    await typeInto(cellIn('local', 'memory'), '150');
    await blurOut(cellIn('local', 'memory'));

    expect(rowFor('local')!.textContent).toContain('超出范围 1–100');
    expect(onPatch).not.toHaveBeenCalled();
    expect(apiJson).not.toHaveBeenCalled();
  });

  it('0（<1）与负数不提交', async () => {
    const onPatch = vi.fn();
    await mount({ onPatch });
    await typeInto(cellIn('local', 'disk'), '0');
    await blurOut(cellIn('local', 'disk'));
    expect(rowFor('local')!.textContent).toContain('超出范围 1–100');

    await typeInto(cellIn('local', 'disk'), '-5');
    await blurOut(cellIn('local', 'disk'));
    expect(rowFor('local')!.textContent).toContain('只接受 1–100 的整数');
    expect(onPatch).not.toHaveBeenCalled();
    expect(apiJson).not.toHaveBeenCalled();
  });

  it('非数字 / 小数不提交', async () => {
    const onPatch = vi.fn();
    await mount({ onPatch });
    await typeInto(cellIn('local', 'memory'), 'abc');
    await blurOut(cellIn('local', 'memory'));
    expect(rowFor('local')!.textContent).toContain('只接受 1–100 的整数');

    await typeInto(cellIn('local', 'memory'), '95.5');
    await blurOut(cellIn('local', 'memory'));
    expect(rowFor('local')!.textContent).toContain('只接受 1–100 的整数');
    expect(onPatch).not.toHaveBeenCalled();
    expect(apiJson).not.toHaveBeenCalled();
  });

  it('非法值改成合法值后提示消失并提交', async () => {
    const onPatch = vi.fn();
    await mount({ onPatch });
    await typeInto(cellIn('local', 'memory'), '150');
    await blurOut(cellIn('local', 'memory'));
    expect(rowFor('local')!.textContent).toContain('超出范围 1–100');

    await typeInto(cellIn('local', 'memory'), '95');
    await blurOut(cellIn('local', 'memory'));
    expect(rowFor('local')!.textContent).not.toContain('超出范围 1–100');
    expect(onPatch).toHaveBeenCalledWith({ capacityAlertOverrides: { local: { memoryPercent: 95 } } });
  });
});

describe('合法输入：行内即时落库', () => {
  it('本机内存 95 → onPatch + PUT 只带这一个键', async () => {
    const onPatch = vi.fn();
    await mount({ onPatch });
    await typeInto(cellIn('local', 'memory'), '95');
    await blurOut(cellIn('local', 'memory'));

    const expected = { capacityAlertOverrides: { local: { memoryPercent: 95 } } };
    expect(onPatch).toHaveBeenCalledWith(expected);
    expect(apiJson).toHaveBeenCalledWith('/api/settings', 'PUT', expected);
    expect(document.body.textContent).toContain('覆盖值已保存');
  });

  it('远程设备只覆盖磁盘 → 键是 remote:<id>', async () => {
    const onPatch = vi.fn();
    await mount({ onPatch, remoteServers: [{ id: 'srv-1', name: '开发机' }] });
    await typeInto(cellIn('remote:srv-1', 'disk'), '85');
    await blurOut(cellIn('remote:srv-1', 'disk'));

    expect(onPatch).toHaveBeenCalledWith({
      capacityAlertOverrides: { 'remote:srv-1': { diskPercent: 85 } },
    });
    expect(apiJson).toHaveBeenCalledWith('/api/settings', 'PUT', {
      capacityAlertOverrides: { 'remote:srv-1': { diskPercent: 85 } },
    });
  });

  it('留空 = 用全局值：清掉已保存的覆盖', async () => {
    const onPatch = vi.fn();
    await mount({ onPatch, capacityAlertOverrides: { local: { memoryPercent: 95 } } });
    await typeInto(cellIn('local', 'memory'), '');
    await blurOut(cellIn('local', 'memory'));

    expect(onPatch).toHaveBeenCalledWith({ capacityAlertOverrides: {} });
    expect(apiJson).toHaveBeenCalledWith('/api/settings', 'PUT', { capacityAlertOverrides: {} });
  });

  it('PUT 失败 → 提示保存失败（值留在输入框里，不用重打）', async () => {
    const onPatch = vi.fn();
    vi.mocked(apiJson).mockRejectedValueOnce(new Error('500'));
    await mount({ onPatch });
    await typeInto(cellIn('local', 'memory'), '95');
    await blurOut(cellIn('local', 'memory'));

    expect(document.body.textContent).toContain('覆盖值保存失败');
    expect(cellIn('local', 'memory')!.value).toBe('95');
  });
});

describe('手动添加设备标识（拿不到设备列表时的入口）', () => {
  it('输入 srv-9 → 生成 remote:srv-9 行，并且可以给它填值', async () => {
    const onPatch = vi.fn();
    await mount({ onPatch });

    const manual = document.querySelector('[data-testid="capacity-override-manual"]') as HTMLInputElement;
    await typeInto(manual, 'srv-9');
    await act(async () => {
      (document.querySelector('[data-testid="capacity-override-add"]') as HTMLButtonElement).click();
    });

    expect(rowFor('remote:srv-9')).not.toBeNull();
    await typeInto(cellIn('remote:srv-9', 'memory'), '97');
    await blurOut(cellIn('remote:srv-9', 'memory'));
    expect(onPatch).toHaveBeenCalledWith({
      capacityAlertOverrides: { 'remote:srv-9': { memoryPercent: 97 } },
    });
  });
});
