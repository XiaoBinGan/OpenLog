// @vitest-environment jsdom
/**
 * 顶栏 / 仪表盘 CPU 同源（243 报告 P3-5）
 *
 * 线上现象：同一屏顶栏 `CPU: 4.5%`，仪表盘卡片 `2.7%`。
 * 根因是两份数据 —— 两处各自每 5s 请求一次 /api/monitor/stats，采样时刻不同。
 *
 * 这里把「同源」钉成可执行断言：
 *   1. 同一份 stats 下，两处渲染出的百分比完全相同；
 *   2. 两处的 data-sampled-at 相同（同一次采样的 key）；
 *   3. 本机 stats 只有顶栏在请求（卡片不再自己采样，双请求消失）；
 *   4. 下一次采样（5s 后）两处一起变 —— 不会出现「一边动了另一边没动」。
 *
 * Dashboard / GlobalStatusBar 的依赖全部打桩（apiFetch / Device / Toast / 通知中心 /
 * recharts），只断言数值与请求次数。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  device: {
    selectedDevice: { id: 'local', name: '本机设备', host: 'localhost', status: 'connected' },
    setSelectedDevice: () => {},
    devices: [{ id: 'local', name: '本机设备', host: 'localhost', status: 'connected' }],
    isRemote: false,
    getDeviceStatusColor: () => 'bg-green-500',
  },
}));

vi.mock('../../api/client', () => ({
  apiFetch: h.apiFetch,
  ApiError: class ApiError extends Error {},
}));
vi.mock('../../contexts/DeviceContext', () => ({ useDevice: () => h.device }));
vi.mock('../../contexts/ToastContext', () => ({
  useToast: () => ({ warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() }),
}));
// 通知中心/图表与本次口径无关：换成空实现，避免把 router / 布局依赖带进来
vi.mock('../../components/NotificationCenter', () => ({ default: () => null }));
vi.mock('recharts', () => {
  const Stub = () => null;
  return {
    LineChart: Stub, Line: Stub, AreaChart: Stub, Area: Stub,
    XAxis: Stub, YAxis: Stub, Tooltip: Stub, ResponsiveContainer: Stub,
  };
});

const { default: GlobalStatusBar } = await import('../../components/GlobalStatusBar');
// store 已从组件文件拆到 utils（组件文件只该导出组件，否则 react-refresh 会告警）
const { __resetMonitorSnapshotForTests } = await import('../../utils/monitorSnapshot');
const { default: Dashboard } = await import('../Dashboard');

/** jsdom 的 WebSocket 连不上真实服务端，换成一个什么都不做的假实现 */
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  close() {}
}

/** 服务端采样值：每条用例自己改，模拟「下一次采样」 */
let cpuLoad = 4.5;

function monitorStatsResponse() {
  return {
    cpu: { load: cpuLoad, cores: [10, 20] },
    memory: { used: 40, total: 100 },
    disk: [{ name: '/', used: 40, total: 100, usePercent: 40 }],
    network: [],
    processes: [],
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

describe('顶栏 / 仪表盘 CPU 口径（P3-5 同源）', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  function el<T extends HTMLElement>(testid: string): T {
    const node = container.querySelector(`[data-testid="${testid}"]`);
    if (!node) throw new Error(`missing [data-testid="${testid}"]`);
    return node as T;
  }

  function mountBoth() {
    root = createRoot(container);
    return act(async () => {
      root!.render(createElement('div', null,
        createElement(GlobalStatusBar),
        createElement(Dashboard),
      ));
      await flushMicrotasks();
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    FakeWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;

    cpuLoad = 4.5;
    __resetMonitorSnapshotForTests();
    h.apiFetch.mockReset();
    h.apiFetch.mockImplementation((url: string) => {
      if (url.startsWith('/api/monitor/stats')) return Promise.resolve(monitorStatsResponse());
      if (url.startsWith('/api/monitor/history')) return Promise.resolve([]);
      if (url.startsWith('/api/logs')) return Promise.resolve({ logs: [] });
      return Promise.resolve({});
    });

    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount(); });
      root = null;
    }
    container.remove();
    vi.useRealTimers();
  });

  it('同一份 stats 下，顶栏与卡片渲染出的百分比相同（且采样时间戳相同）', async () => {
    await mountBoth();

    // 顶栏 CPU 数字（"CPU:4.5%"）
    expect(el('global-status-cpu').textContent).toContain('4.5%');
    // 卡片 CPU 数字
    expect(el('dashboard-cpu').textContent).toContain('4.5%');

    // 同一次采样的 key 必须一致 —— 这就是「同一次渲染里一致」的断言
    const topbarKey = el('global-status-cpu').getAttribute('data-sampled-at');
    const cardKey = el('dashboard-cpu').getAttribute('data-sampled-at');
    expect(topbarKey).toBeTruthy();
    expect(cardKey).toBe(topbarKey);
  });

  it('本机 stats 只由顶栏请求一次（卡片不再自己采样）', async () => {
    await mountBoth();

    const statsCalls = h.apiFetch.mock.calls
      .filter(call => String(call[0]).startsWith('/api/monitor/stats'));
    expect(statsCalls).toHaveLength(1);

    // 卡片自己的数据（历史曲线 / 最近日志）照常拉，不受影响
    const historyCalls = h.apiFetch.mock.calls
      .filter(call => String(call[0]).startsWith('/api/monitor/history'));
    expect(historyCalls).toHaveLength(1);
  });

  it('下一次采样（5s 后）两处一起变，不会一边动一边不动', async () => {
    await mountBoth();
    expect(el('dashboard-cpu').textContent).toContain('4.5%');

    cpuLoad = 2.7;
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await flushMicrotasks();
    });

    expect(el('global-status-cpu').textContent).toContain('2.7%');
    expect(el('dashboard-cpu').textContent).toContain('2.7%');
    expect(el('dashboard-cpu').getAttribute('data-sampled-at'))
      .toBe(el('global-status-cpu').getAttribute('data-sampled-at'));
  });
});
