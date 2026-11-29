// @vitest-environment jsdom
/**
 * 停止 / 重启容器必须有二次确认（UAT-03）
 *
 * 线上现象：`ContainerActions.tsx` 里「删除」有 `confirm()`，而 `stop` / `restart`
 * 点一下就执行 —— 容器名可能就是 `openlog` 自己，误点一次全站失联。
 *
 * 断言：
 *   1. confirm 返回 false → onDoOp **一次都不许调用**；
 *   2. confirm 返回 true  → onDoOp 恰好调用一次，且 op 是 'stop' / 'restart'；
 *   3. 文案里带容器名与后果（停止：监控中断；重启：约 5-10 秒不可用）；
 *   4. `start`（恢复方向）不弹确认，直接执行。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ContainerRowItem } from '../types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: ContainerActions } = await import('../ContainerActions');

function containerFixture(overrides: Partial<ContainerRowItem> = {}): ContainerRowItem {
  return {
    id: 'c0ffee1234567890',
    shortId: 'c0ffee12',
    names: ['openlog'],
    image: 'sha256:9f2c1a7d4b6e8f0a1c3d5e7f9a2b4c6d8e0f1a3b5c7d9e1f3a5b7c9d1e3f5a7b',
    command: 'node server/index.js',
    created: '2026-11-01T00:00:00Z',
    state: 'running',
    status: 'Up 3 hours',
    exitCode: 0,
    exitType: null,
    ports: [],
    labels: {},
    _sourceId: 'local',
    _sourceName: '本机 Docker',
    ...overrides,
  } as ContainerRowItem;
}

describe('容器停止 / 重启的二次确认（UAT-03）', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  function button(label: string): HTMLButtonElement {
    const node = container.querySelector(`button[aria-label="${label}"]`);
    if (!node) throw new Error(`missing button[aria-label="${label}"]`);
    return node as HTMLButtonElement;
  }

  async function mount(props: {
    c?: ContainerRowItem;
    onDoOp: (sourceId: string, containerId: string, op: string, key: string) => void;
  }) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(ContainerActions, {
        container: props.c ?? containerFixture(),
        isExpanded: false,
        terminalOpen: false,
        traceActive: false,
        traceLoading: false,
        liveLogActive: false,
        liveLogConnecting: false,
        diagnoseActive: false,
        opStop: false,
        opStart: false,
        opRestart: false,
        opRemove: false,
        onToggleTerminal: () => {},
        onDoOp: props.onDoOp,
        onLoadTrace: () => {},
        onDiagnose: () => {},
        onToggleLiveLog: () => {},
        onToggleExpand: () => {},
      } as never));
    });
  }

  async function click(label: string) {
    await act(async () => {
      button(label).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
  }

  let confirmMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    confirmMock = vi.fn();
    vi.stubGlobal('confirm', confirmMock);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount(); });
      root = null;
    }
    container?.remove();
    vi.unstubAllGlobals();
  });

  it('停止：confirm 返回 false → 不执行任何容器操作', async () => {
    const onDoOp = vi.fn();
    confirmMock.mockReturnValue(false);
    await mount({ onDoOp });
    await click('停止容器');

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(onDoOp).not.toHaveBeenCalled();
  });

  it('停止：confirm 返回 true → 调用一次且 op 为 stop', async () => {
    const onDoOp = vi.fn();
    confirmMock.mockReturnValue(true);
    await mount({ onDoOp });
    await click('停止容器');

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(onDoOp).toHaveBeenCalledTimes(1);
    expect(onDoOp).toHaveBeenCalledWith('local', 'c0ffee1234567890', 'stop', 'local:c0ffee1234567890:stop');
  });

  it('停止：确认文案带容器名与后果（监控中断）', async () => {
    confirmMock.mockReturnValue(false);
    await mount({ onDoOp: vi.fn() });
    await click('停止容器');

    expect(confirmMock).toHaveBeenCalledWith('确定停止容器 "openlog"？监控将中断，直到手动启动。');
  });

  it('重启：confirm 返回 false → 不执行', async () => {
    const onDoOp = vi.fn();
    confirmMock.mockReturnValue(false);
    await mount({ onDoOp });
    await click('重启容器');

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(onDoOp).not.toHaveBeenCalled();
  });

  it('重启：confirm 返回 true → 调用一次且 op 为 restart，文案说明不可用时长', async () => {
    const onDoOp = vi.fn();
    confirmMock.mockReturnValue(true);
    await mount({ onDoOp });
    await click('重启容器');

    expect(confirmMock).toHaveBeenCalledWith('确定重启容器 "openlog"？期间约 5-10 秒不可用。');
    expect(onDoOp).toHaveBeenCalledTimes(1);
    expect(onDoOp).toHaveBeenCalledWith('local', 'c0ffee1234567890', 'restart', 'local:c0ffee1234567890:restart');
  });

  it('启动（恢复方向）：不弹确认，直接执行', async () => {
    const onDoOp = vi.fn();
    await mount({ c: containerFixture({ state: 'exited', status: 'Exited (0) 2 hours ago' }), onDoOp });
    await click('启动容器');

    expect(confirmMock).not.toHaveBeenCalled();
    expect(onDoOp).toHaveBeenCalledTimes(1);
    expect(onDoOp).toHaveBeenCalledWith('local', 'c0ffee1234567890', 'start', 'local:c0ffee1234567890:start');
  });

  it('删除仍保持既有确认（回归：本改动不能把它弄丢）', async () => {
    const onDoOp = vi.fn();
    confirmMock.mockReturnValue(false);
    await mount({ onDoOp });
    await click('删除容器');

    expect(confirmMock).toHaveBeenCalledWith('确定删除容器 "openlog"？此操作不可撤销。');
    expect(onDoOp).not.toHaveBeenCalled();
  });
});
