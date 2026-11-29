// @vitest-environment jsdom
/**
 * 仪表盘健康徽章三态（UAT-02）
 *
 * 线上现象：`Dashboard.tsx` 的状态徽章是写死的
 *   `{isRemote ? '远程已连接' : '系统正常'}`
 * —— 本机恒为绿色「系统正常」，而同屏的容量弹窗可能正写着「资源即将耗尽」。
 *
 * 这里把判定矩阵钉成可执行断言：
 *   critical 容量告警        → data-state="error"
 *   warning 容量告警         → data-state="degraded"
 *   无告警 + 健康检查正常     → data-state="ok"
 *   isRemote                → data-state="remote"（title 固定文案）
 *   /api/health 401          → 不判成 error（401 只是「没有凭证」，不是故障）
 *   dbReady=false            → degraded
 *   logPersistence.ok=false  → error
 *
 * 数据获取方式与真实运行时一致：本机 stats 由顶栏发布到共享快照
 * （`publishMonitorSnapshot`），Dashboard 只消费，不自己请求 /api/monitor/stats
 * —— 这条约束由 dashboard-topbar-cpu-shared.test.tsx 单独守着。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  device: {
    selectedDevice: { id: 'local', name: '本机设备', host: 'localhost', status: 'connected', logPath: '/var/log' },
    setSelectedDevice: () => {},
    devices: [],
    isRemote: false,
    getDeviceStatusColor: () => 'bg-green-500',
  },
}));

vi.mock('../../api/client', () => ({
  apiFetch: h.apiFetch,
  ApiError: class ApiError extends Error {
    status: number;
    constructor(message: string, status = 500) {
      super(message);
      this.status = status;
    }
  },
}));
vi.mock('../../contexts/DeviceContext', () => ({ useDevice: () => h.device }));
vi.mock('recharts', () => {
  const Stub = () => null;
  return {
    LineChart: Stub, Line: Stub, AreaChart: Stub, Area: Stub,
    XAxis: Stub, YAxis: Stub, Tooltip: Stub, ResponsiveContainer: Stub,
  };
});

const { default: Dashboard } = await import('../Dashboard');
const { __resetMonitorSnapshotForTests, publishMonitorSnapshot } = await import('../../utils/monitorSnapshot');

/** jsdom 自带 WebSocket 会真的去连 ws://localhost/ws，换成空实现 */
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) { FakeWebSocket.instances.push(this); }
  close() {}
}

/** 一条容量告警的最小形状（与 server/capacity-alerts.js 对齐） */
function alert(level: 'critical' | 'warning', key = 'memory', percent = 95.5) {
  return {
    key,
    kind: 'memory' as const,
    name: '内存',
    percent,
    threshold: level === 'critical' ? 90 : 80,
    level,
    title: '内存使用率偏高',
    detail: `当前 ${percent}%`,
  };
}

function statsPayload(capacityAlerts: unknown[]) {
  return {
    cpu: { load: 4.5, cores: [10, 20] },
    memory: { used: 40, total: 100 },
    disk: [{ name: '/', used: 40, total: 100, usePercent: 40 }],
    network: [],
    processes: [],
    capacityAlerts,
  };
}

/** /api/health 的两种结果：正常响应，或抛出一个带 status 的错误（模拟 401） */
let healthResponse: unknown = { ok: true, dbReady: true, logPersistence: { ok: true } };
let healthError: { status?: number; message?: string } | null = null;

async function flush() {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
}

describe('仪表盘健康徽章三态（UAT-02）', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  function badge(): HTMLElement {
    const node = container.querySelector('[data-testid="dashboard-health-badge"]');
    if (!node) throw new Error('missing [data-testid="dashboard-health-badge"]');
    return node as HTMLElement;
  }

  async function mountWith(alerts: unknown[], opts: { remote?: boolean } = {}) {
    const remote = opts.remote === true;
    h.device.isRemote = remote;
    h.device.selectedDevice = remote
      ? { id: 'r1', name: '远程服务器', host: '10.0.0.9', status: 'connected', logPath: '/var/log' }
      : { id: 'local', name: '本机设备', host: 'localhost', status: 'connected', logPath: '/var/log' };

    publishMonitorSnapshot({
      deviceKey: remote ? 'remote:r1' : 'local',
      cpu: 4.5,
      memory: 40,
      disk: 40,
      payload: statsPayload(alerts),
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(Dashboard));
      await flush();
    });
    await act(async () => { await flush(); });
  }

  beforeEach(() => {
    FakeWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;
    __resetMonitorSnapshotForTests();

    healthResponse = { ok: true, dbReady: true, logPersistence: { ok: true } };
    healthError = null;

    h.apiFetch.mockReset();
    h.apiFetch.mockImplementation((url: string) => {
      if (String(url).startsWith('/api/health')) {
        return healthError
          ? Promise.reject(Object.assign(new Error(healthError.message || 'health failed'), healthError))
          : Promise.resolve(healthResponse);
      }
      if (String(url).startsWith('/api/monitor/history')) return Promise.resolve([]);
      if (String(url).startsWith('/api/logs')) return Promise.resolve({ logs: [] });
      // 远程分支的文件 / 日志接口
      return Promise.resolve({});
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount(); });
      root = null;
    }
    container?.remove();
  });

  it('critical 容量告警 → data-state="error"，title 写明「1 条容量告警」', async () => {
    await mountWith([alert('critical')]);
    expect(badge().getAttribute('data-state')).toBe('error');
    expect(badge().getAttribute('title')).toContain('1 条容量告警');
    expect(badge().textContent).toContain('系统异常');
  });

  it('warning 容量告警 → data-state="degraded"', async () => {
    await mountWith([alert('warning', 'disk', 85.2)]);
    expect(badge().getAttribute('data-state')).toBe('degraded');
    expect(badge().getAttribute('title')).toContain('1 条容量告警');
    expect(badge().textContent).toContain('系统降级');
  });

  it('无告警 + 健康检查正常 → data-state="ok"', async () => {
    await mountWith([]);
    expect(badge().getAttribute('data-state')).toBe('ok');
    expect(badge().getAttribute('title')).toContain('容量告警 0 条');
    expect(badge().textContent).toContain('系统正常');
  });

  it('isRemote → data-state="remote" 且 title 固定为「远程设备不做本机健康判定」', async () => {
    await mountWith([alert('critical')], { remote: true });
    expect(badge().getAttribute('data-state')).toBe('remote');
    expect(badge().getAttribute('title')).toBe('远程设备不做本机健康判定');
    expect(badge().textContent).toContain('远程已连接');
  });

  it('/api/health 返回 401 → 不判成 error（保持 ok）', async () => {
    healthError = { status: 401, message: '401 Unauthorized' };
    await mountWith([]);
    expect(badge().getAttribute('data-state')).toBe('ok');
    expect(badge().getAttribute('title')).not.toContain('日志持久化失败');
  });

  it('/api/health 抛网络错误 → 同样不判成 error', async () => {
    healthError = { message: 'network down' };
    await mountWith([]);
    expect(badge().getAttribute('data-state')).toBe('ok');
  });

  it('/api/health 的 dbReady=false → degraded', async () => {
    healthResponse = { ok: true, dbReady: false, logPersistence: { ok: true } };
    await mountWith([]);
    expect(badge().getAttribute('data-state')).toBe('degraded');
    expect(badge().getAttribute('title')).toContain('dbReady=false');
  });

  it('/api/health 的 logPersistence.ok=false → error', async () => {
    healthResponse = { ok: true, dbReady: true, logPersistence: { ok: false, lastError: 'FOREIGN KEY constraint failed' } };
    await mountWith([]);
    expect(badge().getAttribute('data-state')).toBe('error');
    expect(badge().getAttribute('title')).toContain('日志持久化失败');
  });
});
