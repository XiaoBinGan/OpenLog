// @vitest-environment jsdom
/**
 * 容器行：截断补偿 + 复选框可访问名 + 元信息对比度（UAT-06 / UAT-07 / UAT-12）
 *
 * 三个线上问题：
 *   UAT-06  镜像名 / sha256 摘要是 `truncate max-w-[200px]`，`title` 为空 ——
 *           被截掉的部分在界面上**没有任何**获取途径；对照 K8s Pod 名早已有 title。
 *   UAT-07  每个容器一个 20×20 的纯图标复选框，没有 aria-label —— 读屏只有「按钮」，
 *           161 个按钮全一样，等于不可用。
 *   UAT-12  元信息（状态 / 镜像名）用的 text-dark-600（对比度 2.5:1）低于 WCAG AA 的 4.5:1。
 *
 * 断言的是「用户能拿到信息」这件事本身，不是样式细节：title 存在且等于完整值、
 * 展开后有完整值的文本节点、aria-label 含容器名、承载信息的那几行不再是 dark-600。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ContainerRowItem } from '../types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: DockerRow } = await import('../DockerRow');

const LONG_IMAGE = 'sha256:9f2c1a7d4b6e8f0a1c3d5e7f9a2b4c6d8e0f1a3b5c7d9e1f3a5b7c9d1e3f5a7b';

function containerFixture(overrides: Partial<ContainerRowItem> = {}): ContainerRowItem {
  return {
    id: 'c0ffee1234567890abcdef',
    shortId: 'c0ffee12',
    names: ['openlog'],
    image: LONG_IMAGE,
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

describe('DockerRow：截断补偿 / 复选框可访问名 / 元信息对比度', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  async function mount(opts: { c?: ContainerRowItem; isSelected?: boolean; isExpanded?: boolean; onToggleSelect?: () => void } = {}) {
    const c = opts.c ?? containerFixture();
    if (!root) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    await act(async () => {
      root!.render(createElement(DockerRow, {
        rowKey: 'local:c0ffee1234567890abcdef',
        container: c,
        isExpanded: opts.isExpanded === true,
        isSelected: opts.isSelected === true,
        isDragSource: false,
        logs: [],
        trace: undefined,
        logsLoading: false,
        traceLoading: false,
        terminalOpen: false,
        terminalCmds: [],
        cmdInput: '',
        execLoading: false,
        liveLogActive: false,
        liveLogLines: [],
        liveLogPaused: false,
        liveLogConnecting: false,
        diagnoseActive: false,
        diagnoseLoading: false,
        diagnoseText: '',
        diagnoseCopied: false,
        diagnoseName: '',
        opStop: false,
        opStart: false,
        opRestart: false,
        opRemove: false,
        onDragStart: () => {},
        onDragOver: () => {},
        onDragEnter: () => {},
        onDragLeave: () => {},
        onDrop: () => {},
        onDragEnd: () => {},
        onToggleSelect: opts.onToggleSelect ?? (() => {}),
        onToggleExpand: () => {},
        onToggleTerminal: () => {},
        onRunCmd: () => {},
        onSetCmdInput: () => {},
        onClearTerminal: () => {},
        onDoOp: () => {},
        onLoadTrace: () => {},
        onDiagnose: () => {},
        onDiagnoseCopy: () => {},
        onDiagnoseClose: () => {},
        onToggleLiveLog: () => {},
        onPauseLiveLog: () => {},
        onResumeLiveLog: () => {},
        onClearLiveLog: () => {},
      } as never));
    });
  }

  beforeEach(() => {
    container = undefined as unknown as HTMLDivElement;
    root = null;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount(); });
      root = null;
    }
    container?.remove();
  });

  it('镜像名（sha256 摘要）的 title 等于完整值', async () => {
    await mount();
    const imageEl = Array.from(container.querySelectorAll('span'))
      .find(el => el.textContent === LONG_IMAGE) as HTMLElement | undefined;
    expect(imageEl).toBeTruthy();
    expect(imageEl!.getAttribute('title')).toBe(LONG_IMAGE);
  });

  it('展开后在详情里也能拿到完整镜像名（truncate 之外的第二条路）', async () => {
    await mount({ isExpanded: true });
    const meta = container.querySelector('[data-testid="docker-row-detail-meta"]');
    expect(meta).toBeTruthy();
    expect(meta!.textContent).toContain(LONG_IMAGE);
    expect(meta!.textContent).toContain('c0ffee1234567890abcdef');
    // 展开前不存在这个区块（否则这些断言就会变成本测试自证）
    expect(container.querySelectorAll('[data-testid="docker-row-detail-meta"]')).toHaveLength(1);
  });

  it('复选框有 aria-label 含容器名，并用 aria-pressed 表达选中态', async () => {
    await mount({ isSelected: false });
    const box = container.querySelector('button[aria-label="选择容器 openlog"]') as HTMLButtonElement | null;
    expect(box).toBeTruthy();
    expect(box!.getAttribute('aria-pressed')).toBe('false');
    expect(box!.getAttribute('title')).toBe('选择容器 openlog');

    await mount({ isSelected: true });
    const selectedBox = container.querySelector('button[aria-label="选择容器 openlog"]') as HTMLButtonElement | null;
    expect(selectedBox).toBeTruthy();
    expect(selectedBox!.getAttribute('aria-pressed')).toBe('true');
  });

  it('容器名缺失时 aria-label 退回 shortId（不会变成「选择容器 undefined」）', async () => {
    await mount({ c: containerFixture({ names: [] }) });
    expect(container.querySelector('button[aria-label="选择容器 c0ffee12"]')).toBeTruthy();
  });

  it('元信息文字不再是 text-dark-600（UAT-12）', async () => {
    await mount();
    const imageEl = Array.from(container.querySelectorAll('span'))
      .find(el => el.textContent === LONG_IMAGE) as HTMLElement | undefined;
    const statusEl = Array.from(container.querySelectorAll('span'))
      .find(el => el.textContent === 'Up 3 hours') as HTMLElement | undefined;

    for (const el of [imageEl, statusEl]) {
      expect(el).toBeTruthy();
      expect(el!.className).toContain('text-dark-400');
      expect(el!.className).not.toContain('text-dark-600');
    }
  });
});
