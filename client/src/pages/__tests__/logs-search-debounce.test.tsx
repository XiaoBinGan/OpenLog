// @vitest-environment jsdom
/**
 * pages/Logs.tsx —— 搜索 / 级别筛选的 300ms 防抖（243 报告 P1-3）
 *
 * 线上现象：默认 `autoRefresh=true`（「实时」模式）时，输入关键字或切换级别，
 * 列表**完全不动** —— 既不请求也不过滤，必须按 Enter 或点刷新才生效。
 * 根因是 `fetchLocalLogs` 只在 `autoRefresh === false` 时被触发，且旧 effect
 * 的依赖里没有 `search`。
 *
 * 这里只用 fake timers 断言「什么时候发请求」，不去测 Tailwind 长什么样：
 *   1. 输入后 299ms 不发请求，300ms 时发一次（实时模式默认开启）；
 *   2. 快速连续输入只发最后一次；
 *   3. 级别切换走同一条防抖路径；
 *   4. 请求在飞时不闪白：上一批数据还在 + 「筛选中…」提示出现；
 *   5. 卸载时清掉定时器，不留悬挂的 setTimeout；
 *   6. 实时推送的 WS 行也受当前筛选条件约束（客户端兜底过滤）；
 *   7. 筛选范围提示（P3-8 之后改为「已按条件加载 N 条」）。
 *
 * 依赖全部打桩（apiFetch / Device / Remote），渲染方式沿用本目录已有测试的
 * `createRoot` + `act`，不用 testing-library（项目没有这个依赖）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// React 18 的 act 环境标记：不设会刷一堆警告
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ─── 三处打桩，都在 import 页面之前完成 ─────────────────────────────────
const h = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  device: {
    selectedDevice: { id: 'local', name: '本机设备', host: 'localhost', status: 'connected' },
    isRemote: false,
  },
  remote: {
    activeServer: null,
    loadFiles: vi.fn(),
    navigateDir: vi.fn(),
    goUp: vi.fn(),
    loadLogs: vi.fn(),
  },
}));

vi.mock('../../api/client', () => ({
  apiFetch: h.apiFetch,
  ApiError: class ApiError extends Error {},
}));
vi.mock('../../contexts/DeviceContext', () => ({ useDevice: () => h.device }));
vi.mock('../../contexts/RemoteContext', () => ({ useRemote: () => h.remote }));

const { default: Logs } = await import('../Logs');

// ─── jsdom 没有可用的 WS（真连会一直重试），换成一个可手动喂消息的假实现 ──
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  close() {}
  /** 模拟服务端推一条实时日志 */
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

/** 让下一次 apiFetch 挂起，直到测试手动 resolve（用来观察「请求进行中」的 UI）。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function makeLog(id: string, message: string, level = 'INFO') {
  return {
    id,
    timestamp: new Date(1700000000000).toISOString(),
    level,
    message,
    source: 'app.log',
  };
}

describe('Logs 页面：搜索/级别筛选 300ms 防抖', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  /** 按 data-testid 取节点，取不到就明确报错（比断言 null 好看） */
  function el<T extends HTMLElement>(testid: string): T {
    const node = container.querySelector(`[data-testid="${testid}"]`);
    if (!node) throw new Error(`missing [data-testid="${testid}"]`);
    return node as T;
  }

  /** 模拟用户在输入框里打字（React 受控组件要走原生 value setter） */
  function typeInto(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** 模拟切换级别下拉框 */
  function chooseLevel(select: HTMLSelectElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!;
    setter.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function mount() {
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(Logs));
    });
  }

  /** 把时间推进 ms 毫秒并把由此产生的 setState 一起 flush */
  async function tick(ms: number) {
    await act(async () => {
      vi.advanceTimersByTime(ms);
      // 让 apiFetch 的 then / finally 跑完（fake timers 不管微任务）
      await Promise.resolve();
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    FakeWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;

    h.apiFetch.mockReset();
    h.apiFetch.mockResolvedValue({ logs: [makeLog('first-row', 'first row message')], total: 1 });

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

  it('默认「实时」模式下：输入 search 后 299ms 不发请求，300ms 发一次', async () => {
    await mount();

    // 前提：默认就是实时模式（P1-3 的复现条件）
    expect(el('logs-realtime').getAttribute('data-active')).toBe('true');

    // 挂载时那一次立即请求已经跑过了，从这里开始计数
    h.apiFetch.mockClear();

    const input = el<HTMLInputElement>('logs-search');
    await act(async () => { typeInto(input, 'error'); });

    // 没按 Enter、没点刷新 —— 纯靠输入触发
    expect(h.apiFetch).not.toHaveBeenCalled();

    await tick(299);
    expect(h.apiFetch).not.toHaveBeenCalled();

    await tick(1);
    expect(h.apiFetch).toHaveBeenCalledTimes(1);
    const url = String(h.apiFetch.mock.calls[0][0]);
    expect(url).toContain('/api/logs?');
    expect(url).toContain('search=error');
    // P3-8 起改为分页：每页 100 条，防抖触发的是一次「重置到第一页」（offset=0），
    // 不再是原来写死的 limit=200
    expect(url).toContain('limit=100');
    expect(url).toContain('offset=0');
  });

  it('快速连续输入只发最后一次请求', async () => {
    await mount();
    h.apiFetch.mockClear();

    const input = el<HTMLInputElement>('logs-search');
    await act(async () => {
      typeInto(input, 'e');
      vi.advanceTimersByTime(100);
      typeInto(input, 'er');
      vi.advanceTimersByTime(100);
      typeInto(input, 'err');
    });

    // 前两次的定时器被清掉了，只剩最后一次
    expect(h.apiFetch).not.toHaveBeenCalled();

    await tick(300);
    expect(h.apiFetch).toHaveBeenCalledTimes(1);
    expect(String(h.apiFetch.mock.calls[0][0])).toContain('search=err');
  });

  it('级别切换走同一条防抖路径（实时模式下也生效）', async () => {
    await mount();
    h.apiFetch.mockClear();

    const select = el<HTMLSelectElement>('logs-level');
    await act(async () => { chooseLevel(select, 'ERROR'); });

    expect(h.apiFetch).not.toHaveBeenCalled();

    await tick(300);
    expect(h.apiFetch).toHaveBeenCalledTimes(1);
    const url = String(h.apiFetch.mock.calls[0][0]);
    expect(url).toContain('level=ERROR');
    // 级别变化不该顺带清掉搜索词（这里搜索为空，只验证参数形状）
    expect(url).not.toContain('search=');
  });

  it('请求在飞时不清空已有列表，只显示「筛选中…」细提示', async () => {
    await mount();
    // 挂载后的第一批数据已经渲染出来
    expect(container.textContent).toContain('first row message');

    const pending = deferred<{ logs: unknown[]; total: number }>();
    h.apiFetch.mockReset();
    h.apiFetch.mockReturnValue(pending.promise);

    const input = el<HTMLInputElement>('logs-search');
    await act(async () => { typeInto(input, 'xyz'); });
    await tick(300); // 定时器触发 → 请求发出但还没回来

    expect(h.apiFetch).toHaveBeenCalledTimes(1);
    // 上一批数据必须还在（不闪白）
    expect(container.textContent).toContain('first row message');
    expect(container.querySelectorAll('[data-testid="log-row"]').length).toBe(1);
    // 且明确告诉用户正在筛
    expect(el('logs-filtering').textContent).toContain('筛选中');

    // 响应回来：换成新数据，提示消失
    await act(async () => {
      pending.resolve({ logs: [makeLog('second-row', 'second row message')], total: 1 });
      await Promise.resolve();
    });

    expect(container.textContent).toContain('second row message');
    expect(container.textContent).not.toContain('first row message');
    expect(container.querySelector('[data-testid="logs-filtering"]')).toBeNull();
  });

  it('卸载时清掉防抖定时器，之后不再发请求（无悬挂 setTimeout）', async () => {
    await mount();
    h.apiFetch.mockClear();

    const input = el<HTMLInputElement>('logs-search');
    await act(async () => { typeInto(input, 'later'); });

    // 定时器还在等
    expect(h.apiFetch).not.toHaveBeenCalled();

    await act(async () => { root!.unmount(); });
    root = null;

    // 卸载后再推进时间：不应该有任何请求漏出去
    await tick(1000);
    expect(h.apiFetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('实时推送的 WS 行受当前筛选条件约束（本地兜底匹配）', async () => {
    await mount();
    h.apiFetch.mockClear();

    const select = el<HTMLSelectElement>('logs-level');
    await act(async () => { chooseLevel(select, 'ERROR'); });
    await tick(300); // 级别变化已经把请求发出去（返回什么都不影响这条用例）

    // 挂载时建立的 WS 连接（实时模式默认开启）
    const ws = FakeWebSocket.instances[0];
    expect(ws).toBeTruthy();

    await act(async () => {
      ws.emit({ type: 'log', data: makeLog('live-info', 'live info row', 'INFO') });
      ws.emit({ type: 'log', data: makeLog('live-err', 'live error row', 'ERROR') });
      await Promise.resolve();
    });

    // INFO 行不能插进「只看 ERROR」的列表；匹配的行照常出现
    expect(container.textContent).not.toContain('live info row');
    expect(container.textContent).toContain('live error row');
  });

  it('筛选生效时给出「当前按条件加载了多少条」的诚实提示', async () => {
    await mount();
    const input = el<HTMLInputElement>('logs-search');
    await act(async () => { typeInto(input, 'error'); });
    await tick(300);

    const note = el('logs-filter-scope');
    // P3-8：有了分页就不再是「仅过滤最近 200 条」，而是说清「已按条件加载 N 条」，
    // 并指向「加载更多」（否则用户会以为只有这一屏可看）
    expect(note.textContent).toContain('已按条件加载');
    expect(note.textContent).toContain('加载更多');
    // 不能暗示「服务端全量搜索」
    expect(note.textContent).not.toContain('全部日志');
  });
});
