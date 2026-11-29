// @vitest-environment jsdom
/**
 * 远程设备：顶栏 / 仪表盘 CPU 同源（P3-5 后半）
 *
 * v1.7.2 只让**本机**口径同源（GlobalStatusBar 是 /api/monitor/stats 的唯一生产者）。
 * 远程设备当时还是两份采样：顶栏打 `/api/remote/servers/:id/stats`，Dashboard 远程
 * 分支自己也打一次 → 同屏两个数。
 *
 * 这里把「远程也同源」钉成可执行断言：
 *   1. 远程设备选中时，顶栏与卡片渲染出的 CPU/内存/磁盘完全相同，
 *      且 `data-sampled-at` 相同（同一次采样的 key）；
 *   2. 远程 stats 只被请求 1 次（Dashboard 不再自采样）；
 *   3. 切设备瞬间（快照 deviceKey 还是上一台）卡片显示「—」，不显示旧数字；
 *   4. 快照为空时卡片显示「—」而不是 0.0%（否则「看起来一切正常」）。
 *
 * 依赖全部打桩（apiFetch / Device / Toast / 通知中心 / recharts），只断言数字与请求次数。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  device: {
    selectedDevice: {
      id: 'srv-1',
      name: '远程 A',
      host: '10.0.0.1',
      status: 'connected',
      logPath: '/var/log',
    },
    setSelectedDevice: () => {},
    devices: [
      { id: 'local', name: '本机设备', host: 'localhost', status: 'connected' },
      { id: 'srv-1', name: '远程 A', host: '10.0.0.1', status: 'connected' },
    ],
    isRemote: true,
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
// 通知中心 / 图表与本次口径无关：换成空实现，避免把 router / 布局依赖带进来
vi.mock('../../components/NotificationCenter', () => ({ default: () => null }));
vi.mock('recharts', () => {
  const Stub = () => null;
  return {
    LineChart: Stub, Line: Stub, AreaChart: Stub, Area: Stub,
    XAxis: Stub, YAxis: Stub, Tooltip: Stub, ResponsiveContainer: Stub,
  };
});

const { default: GlobalStatusBar } = await import('../../components/GlobalStatusBar');
const {
  __resetMonitorSnapshotForTests,
  publishMonitorSnapshot,
} = await import('../../utils/monitorSnapshot');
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

/** 远程 /api/remote/servers/:id/stats 的结构化响应 */
function remoteStatsResponse(cpuLoad = 12.5) {
  return {
    cpu: { load: cpuLoad, cores: [1, 2] },
    memory: { used: 60, total: 100, free: 40 },
    disk: [{ name: '/dev/sda1', used: 40, total: 100, usePercent: 40 }],
    network: [{ iface: 'eth0', rx: 100, tx: 50 }],
  };
}

/** 手动控制「采样什么时候回来」，用于模拟切设备瞬间 / 采样未到 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function flushMicrotasks() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

const STATS_URL = '/api/remote/servers/srv-1/stats';

describe('远程设备：顶栏 / 仪表盘 CPU 口径（P3-5 同源）', () => {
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

  /** 只让 stats 走指定实现，其余（files / logs）保持即时返回 */
  function mockApi(statsImpl: () => Promise<unknown>) {
    h.apiFetch.mockImplementation((url: string) => {
      if (String(url).startsWith(STATS_URL)) return statsImpl();
      if (String(url).includes('/files')) return Promise.resolve({ files: [] });
      if (String(url).includes('/logs')) return Promise.resolve({ logs: [] });
      return Promise.resolve({});
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    FakeWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;

    __resetMonitorSnapshotForTests();
    h.apiFetch.mockReset();
    h.device.isRemote = true;
    h.device.selectedDevice = {
      id: 'srv-1',
      name: '远程 A',
      host: '10.0.0.1',
      status: 'connected',
      logPath: '/var/log',
    };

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

  it('远程设备选中时，顶栏与卡片显示同一份数字，且 data-sampled-at 相同', async () => {
    mockApi(async () => remoteStatsResponse(12.5));
    await mountBoth();

    // CPU / 内存 / 磁盘三张卡片与顶栏是同一个快照对象
    expect(el('global-status-cpu').textContent).toContain('12.5%');
    expect(el('dashboard-cpu').textContent).toContain('12.5%');

    expect(el('dashboard-memory').textContent).toContain('60.0%');
    expect(el('dashboard-disk').textContent).toContain('40.0%');

    // 同一次采样的 key 必须一致 —— 「同一次渲染里一致」的断言
    const topbarKey = el('global-status-cpu').getAttribute('data-sampled-at');
    expect(topbarKey).toBeTruthy();
    expect(el('dashboard-cpu').getAttribute('data-sampled-at')).toBe(topbarKey);
    expect(el('dashboard-memory').getAttribute('data-sampled-at')).toBe(topbarKey);
    expect(el('dashboard-disk').getAttribute('data-sampled-at')).toBe(topbarKey);
  });

  it('远程 stats 只被请求 1 次（Dashboard 不再自己采样）', async () => {
    mockApi(async () => remoteStatsResponse());
    await mountBoth();

    const statsCalls = h.apiFetch.mock.calls
      .filter((call) => String(call[0]).startsWith(STATS_URL));
    expect(statsCalls).toHaveLength(1);

    // 卡片自己的数据（远程日志）照常拉，不受影响
    const filesCalls = h.apiFetch.mock.calls
      .filter((call) => String(call[0]).includes('/files'));
    expect(filesCalls).toHaveLength(1);
  });

  it('切设备瞬间（快照仍是上一台）卡片显示「—」，不显示旧设备的数字', async () => {
    // 上一台设备（srv-2）留下的快照：CPU 99%
    publishMonitorSnapshot({
      deviceKey: 'remote:srv-2',
      cpu: 99,
      memory: 88,
      disk: 77,
      payload: remoteStatsResponse(99),
    });

    // srv-1 的采样还没回来
    const pending = deferred<unknown>();
    mockApi(() => pending.promise as Promise<unknown>);
    await mountBoth();

    expect(el('dashboard-cpu').textContent).toContain('—');
    expect(el('dashboard-cpu').textContent).not.toContain('99.0%');
    expect(el('dashboard-memory').textContent).toContain('—');
    expect(el('dashboard-memory').textContent).not.toContain('88.0%');
    expect(el('dashboard-disk').textContent).toContain('—');
    expect(el('dashboard-disk').textContent).not.toContain('77.0%');
    // 顶栏同一时刻也不显示上一台设备的数字（两边判据一致）
    expect(el('global-status-cpu').textContent).not.toContain('99.0%');
    expect(el('global-status-cpu').getAttribute('data-sampled-at')).toBeNull();
    // 还没有属于本设备的采样 → 没有 sampledAt
    expect(el('dashboard-cpu').getAttribute('data-sampled-at')).toBeNull();

    // 下一次采样（srv-1）到了：两处一起变成同一个数
    await act(async () => {
      pending.resolve(remoteStatsResponse(12.5));
      await flushMicrotasks();
    });

    expect(el('global-status-cpu').textContent).toContain('12.5%');
    expect(el('dashboard-cpu').textContent).toContain('12.5%');
    expect(el('dashboard-cpu').getAttribute('data-sampled-at'))
      .toBe(el('global-status-cpu').getAttribute('data-sampled-at'));
  });

  it('快照为空时卡片显示「—」而不是 0.0%', async () => {
    // 全新 store（deviceKey 为空），远程采样还没回来
    const pending = deferred<unknown>();
    mockApi(() => pending.promise as Promise<unknown>);
    await mountBoth();

    for (const testid of ['dashboard-cpu', 'dashboard-memory', 'dashboard-disk']) {
      expect(el(testid).textContent).toContain('—');
      expect(el(testid).textContent).not.toContain('0.0%');
    }
    expect(el('dashboard-cpu').getAttribute('data-sampled-at')).toBeNull();

    await act(async () => {
      pending.resolve(remoteStatsResponse());
      await flushMicrotasks();
    });
  });
});
