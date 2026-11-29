// @vitest-environment jsdom
/**
 * pages/Logs.tsx —— 「跳到最早」（v1.7.5）
 *
 * 缺口：v1.7.2 的分页只给了「加载更多」，服务端缓冲最多 10000 条，用户想看一眼
 * 最老的日志得连点 99 次。这里补一个「跳到最早」按钮，语义是**整体替换**成最早
 * 的一页（offset = total - PAGE_SIZE），并且走和「重置」相同的代际机制 ——
 * 还在飞的「加载更多」/ 防抖搜索响应必须作废，不能把跳转结果顶掉。
 *
 * 钉住的行为（jsdom + fake timers，写法沿用 logs-pagination.test.tsx）：
 *   1. total=250 时点「跳到最早」→ 请求 offset=150&limit=100，列表**整体替换**为
 *      最早 100 条（150..249），不是追加；
 *   2. 跳到最早后：按钮 disabled、「加载更多」不可用、显示「已到最早（共 N 条）」；
 *   3. 「加载更多」在飞时点「跳到最早」→ 过期的分页响应被丢弃（代际），
 *      最终列表来自跳转请求；
 *   4. 切换 search 仍然回到 offset=0（既有防抖行为不被破坏），
 *      并且重新获得「跳到最早」的能力；
 *   5. 可访问性：按钮有 aria-label，且键盘（Enter/Space 触发的 click）可用。
 *
 * apiFetch / Device / Remote 全部打桩；断言只看请求参数与 DOM，不看 Tailwind。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// React 18 的 act 环境标记：不设会刷一堆警告
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

/** jsdom 的 WebSocket 连不上，换成可手动喂消息的假实现 */
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  close() {}
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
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

/** 造一页「服务端返回」的日志：`<prefix> row <offset+i>` */
function pageRows(prefix: string, offset: number, count: number) {
  return Array.from({ length: count }, (_, i) =>
    makeLog(`${prefix}-${offset + i}`, `${prefix} row ${offset + i}`));
}

interface PageRequest {
  offset: number;
  limit: number;
  search: string;
  level: string;
}

function parseRequest(url: string): PageRequest {
  const u = new URL(url, 'http://localhost');
  return {
    offset: Number(u.searchParams.get('offset') ?? 0),
    limit: Number(u.searchParams.get('limit') ?? 0),
    search: u.searchParams.get('search') ?? '',
    level: u.searchParams.get('level') ?? '',
  };
}

/** 默认服务端：不带 search 时共 250 条，带 search 时共 150 条 */
function defaultServerResponse(url: string) {
  const req = parseRequest(url);
  const prefix = req.search || 'log';
  const total = req.search ? 150 : 250;
  const count = Math.max(0, Math.min(req.limit, total - req.offset));
  return Promise.resolve({ logs: pageRows(prefix, req.offset, count), total });
}

/** 让下一次 apiFetch 挂起，直到测试手动 resolve */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe('Logs 页面：「跳到最早」（v1.7.5）', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  function el<T extends HTMLElement>(testid: string): T {
    const node = container.querySelector(`[data-testid="${testid}"]`);
    if (!node) throw new Error(`missing [data-testid="${testid}"]`);
    return node as T;
  }

  function maybeEl<T extends HTMLElement>(testid: string): T | null {
    return container.querySelector(`[data-testid="${testid}"]`) as T | null;
  }

  function rowTexts(): string[] {
    return Array.from(container.querySelectorAll('[data-testid="log-row"]'))
      .map(row => row.textContent || '');
  }

  function typeInto(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function mount() {
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(Logs));
      await flushMicrotasks();
    });
  }

  /** 推进假定时器并把微任务（apiFetch 的 then/finally）一起 flush 干净 */
  async function tick(ms: number) {
    await act(async () => {
      vi.advanceTimersByTime(ms);
      await flushMicrotasks();
    });
  }

  /** 等已经发出的请求把 setState 跑完（不推进定时器） */
  async function flush() {
    await act(async () => { await flushMicrotasks(); });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    FakeWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;

    h.apiFetch.mockReset();
    h.apiFetch.mockImplementation(defaultServerResponse);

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

  /** 初始状态：最新一页（offset=0，100 行），「跳到最早」可点 */
  async function mountAtNewestPage() {
    await mount();
    expect(rowTexts()).toHaveLength(100);
    expect(container.textContent).toContain('log row 0');
    const jump = el<HTMLButtonElement>('logs-jump-earliest');
    expect(jump.disabled).toBe(false);
    return jump;
  }

  it('total=250：点「跳到最早」→ 请求 offset=150&limit=100，列表整体替换成最早 100 条', async () => {
    const jump = await mountAtNewestPage();

    h.apiFetch.mockClear();
    await act(async () => { jump.click(); });
    await flush();

    const req = parseRequest(String(h.apiFetch.mock.calls[0][0]));
    expect(req.offset).toBe(150);
    expect(req.limit).toBe(100);
    // 跳转不能带上被打断的筛选条件（这里本来就没有）
    expect(req.search).toBe('');
    expect(req.level).toBe('');
    // 只发一次：是「整体替换」，不是「先重置再翻页」
    expect(h.apiFetch).toHaveBeenCalledTimes(1);

    const rows = rowTexts();
    // 整体替换：正好一页，不是 100 + 100 的追加
    expect(rows).toHaveLength(100);
    expect(container.textContent).toContain('log row 150');
    expect(container.textContent).toContain('log row 249');
    // 原来最新那批必须清掉（替换不是追加）
    expect(container.textContent).not.toContain('log row 0');
    expect(container.textContent).not.toContain('log row 99');
  });

  it('跳到最早后：按钮 disabled、「加载更多」不可用、显示「已到最早（共 N 条）」', async () => {
    const jump = await mountAtNewestPage();
    // 前提：还没到最早 → 「加载更多」在，且没有「已到最早」
    expect(maybeEl('logs-load-more')).not.toBeNull();

    await act(async () => { jump.click(); });
    await flush();

    const after = el<HTMLButtonElement>('logs-jump-earliest');
    expect(after.disabled).toBe(true);
    // 文案不变（置灰而不是变成别的动作），键盘用户也能判断状态
    expect(after.textContent).toContain('跳到最早');
    expect(after.getAttribute('aria-label')).toBeTruthy();

    // 往前没有更多：不再给「加载更多」按钮
    expect(maybeEl('logs-load-more')).toBeNull();

    const end = el('logs-end');
    expect(end.textContent).toContain('已到最早');
    expect(end.textContent).toContain('250');
    // 不能说成「已到末尾」（那是往下到底，语义不同）
    expect(end.textContent).not.toContain('已到末尾');

    // 再点一次（模拟脚本/双击）：disabled 的按钮不触发，也不会重发请求
    h.apiFetch.mockClear();
    await act(async () => { after.click(); });
    await flush();
    expect(h.apiFetch).not.toHaveBeenCalled();
  });

  it('「加载更多」在飞时点「跳到最早」：过期的分页响应被丢弃，列表来自跳转请求', async () => {
    await mountAtNewestPage();

    // 加载更多发出去但挂住（服务端慢）
    const slowMore = deferred<{ logs: unknown[]; total: number }>();
    h.apiFetch.mockReturnValueOnce(slowMore.promise);
    await act(async () => { el<HTMLButtonElement>('logs-load-more').click(); });
    await act(async () => { await Promise.resolve(); });
    expect(parseRequest(String(h.apiFetch.mock.calls[h.apiFetch.mock.calls.length - 1][0])).offset).toBe(100);

    // 分页还没回来，用户直接跳到最早（跳转不该被在飞的加载更多挡住）
    const jumpBtn = el<HTMLButtonElement>('logs-jump-earliest');
    expect(jumpBtn.disabled).toBe(false);
    await act(async () => { jumpBtn.click(); });
    await flush();

    // 跳转请求按最后一页发（total=250 → offset=150）
    const jumpCall = h.apiFetch.mock.calls
      .map(c => parseRequest(String(c[0])))
      .filter(r => r.offset === 150);
    expect(jumpCall).toHaveLength(1);
    expect(container.textContent).toContain('log row 150');
    expect(rowTexts()).toHaveLength(100);

    // 过期的加载更多响应现在才回来：必须被代际丢弃
    await act(async () => {
      slowMore.resolve({ logs: pageRows('log', 100, 100), total: 250 });
      await flushMicrotasks();
    });

    expect(rowTexts()).toHaveLength(100);
    expect(container.textContent).toContain('log row 150');
    // 旧响应里的第 2 页不能被追加进来
    expect(container.textContent).not.toContain('log row 100');
    // 而且跳转的结论还在：仍显示「已到最早」
    expect(el('logs-end').textContent).toContain('已到最早');
    // 过期请求的 loading 状态也要收尾，不能把分页区永久卡住
    expect(container.querySelector('[data-testid="logs-filtering"]')).toBeNull();
  });

  it('跳到最早后切换 search：仍然回到 offset=0（既有防抖行为不被破坏）', async () => {
    const jump = await mountAtNewestPage();
    await act(async () => { jump.click(); });
    await flush();
    expect(el('logs-end').textContent).toContain('已到最早');

    h.apiFetch.mockClear();
    await act(async () => { typeInto(el<HTMLInputElement>('logs-search'), 'error'); });
    // 299ms 不发请求（防抖仍在）
    await tick(299);
    expect(h.apiFetch).not.toHaveBeenCalled();

    await tick(1);
    expect(h.apiFetch).toHaveBeenCalledTimes(1);
    const req = parseRequest(String(h.apiFetch.mock.calls[0][0]));
    expect(req.offset).toBe(0);
    expect(req.search).toBe('error');
    expect(req.limit).toBe(100);

    // 旧筛选的最早页必须消失，且「到最早」标记复位 → 又能再跳一次
    expect(container.textContent).toContain('error row 0');
    expect(container.textContent).not.toContain('log row 150');
    expect(rowTexts()).toHaveLength(100);
    expect(maybeEl('logs-end')).toBeNull();
    expect(el<HTMLButtonElement>('logs-jump-earliest').disabled).toBe(false);

    // 新筛选下再点一次：150 条 → 最早一页 offset=50
    h.apiFetch.mockClear();
    await act(async () => { el<HTMLButtonElement>('logs-jump-earliest').click(); });
    await flush();
    const second = parseRequest(String(h.apiFetch.mock.calls[0][0]));
    expect(second.offset).toBe(50);
    expect(second.search).toBe('error');
    expect(container.textContent).toContain('error row 149');
  });

  it('跳到最早是整体替换：请求期间不清空旧列表（反闪白），且有 aria-label', async () => {
    const jump = await mountAtNewestPage();
    expect(jump.getAttribute('aria-label')).toBe('跳到最早的一页日志');

    const pending = deferred<{ logs: unknown[]; total: number }>();
    h.apiFetch.mockReturnValueOnce(pending.promise);
    await act(async () => { jump.click(); });

    // 请求在飞：旧列表留在原地，不闪白；按钮 disabled 防重复点击
    expect(container.textContent).toContain('log row 0');
    expect(rowTexts()).toHaveLength(100);
    expect(el<HTMLButtonElement>('logs-jump-earliest').disabled).toBe(true);

    await act(async () => {
      pending.resolve({ logs: pageRows('log', 150, 100), total: 250 });
      await flushMicrotasks();
    });

    expect(rowTexts()).toHaveLength(100);
    expect(container.textContent).toContain('log row 150');
    expect(container.textContent).not.toContain('log row 0');
  });

  it('总数不足一页（total=60）：从一开始就没有「更早」可跳，按钮 disabled 且文案不变', async () => {
    h.apiFetch.mockImplementation((url: string) => {
      const req = parseRequest(url);
      const total = 60;
      const count = Math.max(0, Math.min(req.limit, total - req.offset));
      return Promise.resolve({ logs: pageRows('log', req.offset, count), total });
    });
    await mount();

    expect(rowTexts()).toHaveLength(60);
    expect(el<HTMLButtonElement>('logs-jump-earliest').disabled).toBe(true);
    expect(maybeEl('logs-load-more')).toBeNull();
    // 没点过跳转 → 仍然是「已到末尾」，不是「已到最早」
    expect(el('logs-end').textContent).toContain('已到末尾');
    expect(el('logs-end').textContent).toContain('60');
  });

  it('接口不返回 total：退化成「已加载条数」估算，offset 取 0 而不是负数', async () => {
    // 老服务端 / 精简响应：一律不带 total
    h.apiFetch.mockReset();
    h.apiFetch.mockImplementation((url: string) => {
      const req = parseRequest(url);
      const count = Math.max(0, Math.min(req.limit, 250 - req.offset));
      return Promise.resolve({ logs: pageRows('log', req.offset, count) });
    });

    await mount();
    expect(rowTexts()).toHaveLength(100);
    // 先翻一页 → 已加载 200 条
    await act(async () => { el<HTMLButtonElement>('logs-load-more').click(); });
    await flush();
    expect(rowTexts()).toHaveLength(200);

    h.apiFetch.mockClear();
    await act(async () => { el<HTMLButtonElement>('logs-jump-earliest').click(); });
    await flush();

    const req = parseRequest(String(h.apiFetch.mock.calls[0][0]));
    // 已加载 200 条 - PAGE_SIZE 100 = offset 100（不会是负数、也不会退回 0）
    expect(req.offset).toBe(100);
    expect(req.offset).toBeGreaterThanOrEqual(0);
    expect(container.textContent).toContain('log row 100');
    expect(rowTexts()).toHaveLength(100);
    // total 未知时不谎报条数
    expect(el('logs-end').textContent).toContain('已到最早');
    expect(el('logs-end').textContent).not.toContain('共 0 条');
  });
});
