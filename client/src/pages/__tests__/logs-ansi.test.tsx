// @vitest-environment jsdom
/**
 * pages/Logs.tsx —— UAT-04 回归：ANSI 清洗 + 「显示颜色」开关（jsdom）。
 *
 * 243 实测：`/api/logs` 拉 86 条、13 条含 `\x1b[`，页面原样渲染成
 * `␛[2m2026-11-29T23:20:40…␛[0m ␛[33m WARN␛[0m`。
 *
 * 这里钉住的行为：
 *   1. 默认（开关关）→ 正文是**纯净文本**，DOM 里既没有 `\x1b` 也没有 `<span>`；
 *   2. 打开开关 → 正文渲染成带 class 的 `<span>`（彩色），仍然不含 `\x1b`；
 *   3. 开关状态写 localStorage（`openlog_logs_ansi_colors`），重挂载后读回；
 *   4. 不含 ANSI 的行在两种模式下显示完全一致（开关不该动普通日志）。
 *
 * apiFetch / Device / Remote 全部打桩，断言只看 DOM 与 localStorage。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ESC = '\x1b';
const COLORED = `${ESC}[2m2026-11-29T23:20:40.123${ESC}[0m ${ESC}[33m WARN${ESC}[0m disk almost full`;
const PLAIN = 'GET /api/logs 200 12ms';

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

/** jsdom 没有可用的 WebSocket；给个能被置空的假实现 */
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(public url: string) { FakeWebSocket.instances.push(this); }
  close() {}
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

const STORAGE_KEY = 'openlog_logs_ansi_colors';

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe('Logs 页面：ANSI 清洗与「显示颜色」开关（UAT-04）', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  const messages = () =>
    Array.from(container.querySelectorAll('[data-testid="log-message"]')) as HTMLElement[];
  const toggle = () => container.querySelector('[data-testid="logs-ansi-toggle"]') as HTMLButtonElement;

  async function mount() {
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(Logs));
      await flushMicrotasks();
    });
  }

  async function unmount() {
    if (!root) return;
    await act(async () => { root!.unmount(); });
    root = null;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    FakeWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;
    localStorage.clear();

    h.apiFetch.mockReset();
    h.apiFetch.mockResolvedValue({
      logs: [makeLog('a', COLORED, 'WARN'), makeLog('b', PLAIN, 'INFO')],
      total: 2,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    await unmount();
    container.remove();
    vi.useRealTimers();
    localStorage.clear();
  });

  it('默认关：正文剥离 ANSI，DOM 里既没有 \\x1b 也没有 span', async () => {
    await mount();

    const nodes = messages();
    expect(nodes).toHaveLength(2);

    // 彩色那行 → 纯文本
    expect(nodes[0].textContent).toBe('2026-11-29T23:20:40.123  WARN disk almost full');
    expect(nodes[0].textContent).not.toContain(ESC);
    expect(nodes[0].innerHTML).not.toContain(ESC);
    expect(nodes[0].innerHTML).not.toContain('[33m');
    expect(nodes[0].querySelector('span')).toBeNull();

    // 无 ANSI 的行原样显示
    expect(nodes[1].textContent).toBe(PLAIN);

    // 开关默认关，且默认不写 localStorage（不覆盖用户已有的选择）
    expect(toggle()).not.toBeNull();
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('打开开关：渲染带 class 的 span（彩色），且不含 \\x1b', async () => {
    await mount();

    await act(async () => { toggle().click(); await flushMicrotasks(); });

    const [colored] = messages();
    const spans = Array.from(colored.querySelectorAll('span'));
    expect(spans.length).toBeGreaterThanOrEqual(2); // 暗色时间戳 + 黄色级别
    expect(spans.map((s) => s.className)).toContain('text-yellow-400'); // SGR 33 → 黄色
    expect(spans[0].className).toContain('text-');

    expect(colored.innerHTML).not.toContain(ESC);
    expect(colored.innerHTML).toContain('text-yellow-400');
    // 可见文字没有丢
    expect(colored.textContent).toBe('2026-11-29T23:20:40.123  WARN disk almost full');

    // 开关状态落盘
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem(STORAGE_KEY)).toBe('1');
  });

  it('开关持久化：localStorage 里是 1 → 重挂载后直接按彩色渲染', async () => {
    localStorage.setItem(STORAGE_KEY, '1');
    await mount();

    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    const classes = Array.from(messages()[0].querySelectorAll('span')).map((s) => s.className);
    expect(classes).toContain('text-yellow-400');
    expect(messages()[0].innerHTML).not.toContain(ESC);

    // 再挂一次（模拟刷新/换页）仍然读回「开」
    await unmount();
    await mount();
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    expect(messages()[0].querySelector('span')).not.toBeNull();
  });

  it('再点一次回到纯文本，并把关状态写回 localStorage', async () => {
    localStorage.setItem(STORAGE_KEY, '1');
    await mount();

    await act(async () => { toggle().click(); await flushMicrotasks(); });

    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem(STORAGE_KEY)).toBe('0');
    expect(messages()[0].innerHTML).not.toContain(ESC);
    expect(messages()[0].querySelector('span')).toBeNull();
    expect(messages()[0].textContent).toBe('2026-11-29T23:20:40.123  WARN disk almost full');
  });

  it('不含 ANSI 的行在两种模式下显示一致（开关只影响彩色行）', async () => {
    await mount();
    const before = messages()[1].textContent;

    await act(async () => { toggle().click(); await flushMicrotasks(); });
    expect(messages()[1].textContent).toBe(before);
    expect(messages()[1].textContent).toBe(PLAIN);
  });

  it('每行只有一个 log-message 节点（定位用 testid 不会重复/缺失）', async () => {
    await mount();
    const rows = container.querySelectorAll('[data-testid="log-row"]');
    expect(rows).toHaveLength(2);
    rows.forEach((row) => {
      expect(row.querySelectorAll('[data-testid="log-message"]')).toHaveLength(1);
    });
  });
});
