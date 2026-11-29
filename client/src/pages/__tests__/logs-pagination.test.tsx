// @vitest-environment jsdom
/**
 * pages/Logs.tsx —— 本机日志分页（243 报告 P3-8）
 *
 * 线上现象：服务端内存缓冲有 10000 条，UI 永远只能看最新 200 条，没有「加载更多」，
 * 更早的历史不可达（而且「到底了」和「还没加载」看起来一模一样）。
 *
 * 这里钉住的行为（jsdom + fake timers，写法沿用 logs-search-debounce.test.tsx）：
 *   1. 首屏就是 offset=0&limit=100，点「加载更多」→ offset=100，且是**追加**不是替换；
 *   2. 切换 search 回到第一页（offset=0），并在响应回来后整体替换（不残留旧筛选的行）；
 *   3. 服务端返回空数组 → 「已到末尾（共 N 条）」，按钮消失；
 *   4. 请求在飞时按钮 disabled、文案「加载中…」，连点不重复请求；
 *   5. 「加载更多」在飞时改搜索：过期分页响应必须被丢弃（重置优先，列表不被污染）；
 *   6. 实时推送行插在列表顶部，但不改变分页 offset 语义（不会被插入顶歪）。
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

/** 默认服务端：不带 search 时共 250 条，带 search 时共 150 条（用于验证「重置后游标归零」） */
function defaultServerResponse(url: string) {
  const req = parseRequest(url);
  const prefix = req.search || 'log';
  const total = req.search ? 150 : 250;
  const count = Math.max(0, Math.min(req.limit, total - req.offset));
  return { logs: pageRows(prefix, req.offset, count), total };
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

describe('Logs 页面：本机日志分页（P3-8）', () => {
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

  it('首屏 offset=0&limit=100；「加载更多」按 offset=100 追加而不是替换', async () => {
    await mount();

    const first = parseRequest(String(h.apiFetch.mock.calls[0][0]));
    expect(first.offset).toBe(0);
    expect(first.limit).toBe(100);
    expect(rowTexts()).toHaveLength(100);

    // 还没到底 → 给按钮，不给「已到末尾」
    expect(maybeEl('logs-load-more')).not.toBeNull();
    expect(maybeEl('logs-end')).toBeNull();

    await act(async () => { el<HTMLButtonElement>('logs-load-more').click(); });
    await flush();

    const second = parseRequest(String(h.apiFetch.mock.calls[1][0]));
    expect(second.offset).toBe(100);
    expect(second.limit).toBe(100);

    // 追加：200 行，且第一页的内容还在
    expect(rowTexts()).toHaveLength(200);
    expect(container.textContent).toContain('log row 0');
    expect(container.textContent).toContain('log row 199');
    // 200 < 250，仍未到底
    expect(maybeEl('logs-end')).toBeNull();
  });

  it('切换 search 回到第一页（offset=0），列表整体替换且游标归零', async () => {
    await mount();
    // 先翻一页，制造「已经加载了 200 条」的状态
    await act(async () => { el<HTMLButtonElement>('logs-load-more').click(); });
    await flush();
    expect(rowTexts()).toHaveLength(200);

    h.apiFetch.mockClear();
    await act(async () => { typeInto(el<HTMLInputElement>('logs-search'), 'error'); });
    await tick(300);

    const reset = parseRequest(String(h.apiFetch.mock.calls[0][0]));
    expect(reset.offset).toBe(0);
    expect(reset.search).toBe('error');
    expect(reset.limit).toBe(100);

    // 旧筛选的行必须消失（不残留、不追加）
    expect(container.textContent).toContain('error row 0');
    expect(container.textContent).not.toContain('log row 0');
    expect(rowTexts()).toHaveLength(100);

    // 游标也归零了：再翻页从新筛选的 offset=100 开始
    h.apiFetch.mockClear();
    await act(async () => { el<HTMLButtonElement>('logs-load-more').click(); });
    await flush();
    const next = parseRequest(String(h.apiFetch.mock.calls[0][0]));
    expect(next.offset).toBe(100);
    expect(next.search).toBe('error');
  });

  it('服务端返回空数组 → 显示「已到末尾（共 N 条）」且按钮消失', async () => {
    await mount();

    h.apiFetch.mockImplementationOnce(() => Promise.resolve({ logs: [], total: 250 }));
    await act(async () => { el<HTMLButtonElement>('logs-load-more').click(); });
    await flush();

    const end = el('logs-end');
    expect(end.textContent).toContain('已到末尾');
    expect(end.textContent).toContain('250');
    expect(maybeEl('logs-load-more')).toBeNull();
    // 已加载的行留在原地，不会被清空
    expect(rowTexts()).toHaveLength(100);
  });

  it('加载更多在飞时按钮 disabled +「加载中…」，连点不重复请求', async () => {
    await mount();

    const pending = deferred<{ logs: unknown[]; total: number }>();
    h.apiFetch.mockReturnValueOnce(pending.promise);

    await act(async () => { el<HTMLButtonElement>('logs-load-more').click(); });

    const btn = el<HTMLButtonElement>('logs-load-more');
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toContain('加载中');

    // 连点：不应再发一次 offset=100
    await act(async () => { btn.click(); btn.click(); });
    const moreCalls = h.apiFetch.mock.calls.filter(c => parseRequest(String(c[0])).offset === 100);
    expect(moreCalls).toHaveLength(1);

    await act(async () => {
      pending.resolve({ logs: pageRows('log', 100, 100), total: 250 });
      await flushMicrotasks();
    });

    const after = el<HTMLButtonElement>('logs-load-more');
    expect(after.disabled).toBe(false);
    expect(after.textContent).toContain('加载更多');
    expect(rowTexts()).toHaveLength(200);
  });

  it('加载更多在飞时改搜索：过期的分页响应被丢弃（重置优先）', async () => {
    await mount();

    const slowMore = deferred<{ logs: unknown[]; total: number }>();
    h.apiFetch.mockReturnValueOnce(slowMore.promise);
    await act(async () => { el<HTMLButtonElement>('logs-load-more').click(); });

    // 分页还没回来，用户改了关键字 → 防抖后发出「重置」请求（默认实现立刻返回）
    await act(async () => { typeInto(el<HTMLInputElement>('logs-search'), 'err'); });
    await tick(300);

    expect(container.textContent).toContain('err row 0');
    expect(rowTexts()).toHaveLength(100);

    // 过期的分页响应现在才回来：必须被丢弃（否则列表会被旧筛选的第 2 页污染）
    await act(async () => {
      slowMore.resolve({ logs: pageRows('log', 100, 100), total: 250 });
      await flushMicrotasks();
    });

    expect(container.textContent).toContain('err row 0');
    expect(container.textContent).not.toContain('log row 100');
    expect(rowTexts()).toHaveLength(100);
    // 过期请求的 loading 状态也要收尾，不能把按钮永久卡在「加载中…」
    const btn = maybeEl<HTMLButtonElement>('logs-load-more');
    expect(btn?.textContent).toContain('加载更多');
  });

  it('实时推送行插在顶部，且不改变已加载的 offset 语义', async () => {
    await mount();
    const ws = FakeWebSocket.instances[0];
    expect(ws).toBeTruthy();

    await act(async () => {
      ws.emit({ type: 'log', data: makeLog('live-1', 'live row one') });
      await flushMicrotasks();
    });

    // 新推送在列表顶部
    const rows = container.querySelectorAll('[data-testid="log-row"]');
    expect(rows[0].textContent).toContain('live row one');
    expect(rowTexts()).toHaveLength(101);

    // 关键：加载更多仍然从服务端页数据算 offset（100），不会被实时插入顶歪
    h.apiFetch.mockClear();
    await act(async () => { el<HTMLButtonElement>('logs-load-more').click(); });
    await flush();

    const req = parseRequest(String(h.apiFetch.mock.calls[0][0]));
    expect(req.offset).toBe(100);
    // 实时行还在顶部，页数据追加在后
    const afterRows = container.querySelectorAll('[data-testid="log-row"]');
    expect(afterRows[0].textContent).toContain('live row one');
    expect(rowTexts()).toHaveLength(201);
  });
});
