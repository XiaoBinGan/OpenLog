// @vitest-environment jsdom
/**
 * utils/ansi.ts —— UAT-04 回归：日志正文的 ANSI 清洗。
 *
 * 真实样本（243 上 `/api/logs` 的 13/86 条）：
 *   `\x1b[2m2026-11-29T23:20:40.123\x1b[0m \x1b[33m WARN\x1b[0m ...`
 * 旧代码把转义序列原样塞进 `<p>{log.message}</p>`，页面显示成 `␛[2m…␛[33m WARN␛[0m`，
 * 于是最需要看清的 WARN/ERROR 恰好最难看清。
 *
 * 这里钉住三件事：
 *   1. `stripAnsi()` 是纯函数、能剥掉 CSI/OSC、对无 ANSI 的文本原样返回；
 *   2. `ansiToHtml()` 产出带 class 的 `<span>`、**不含任何 ESC 字节**，且仍然过净化
 *      （日志是攻击者可控文本，`<img onerror>` 不能被注入）；
 *   3. 偏好键默认关、写入/读回一致。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ANSI_COLOR_STORAGE_KEY,
  __clearAnsiHtmlCacheForTests,
  ansiToHtml,
  hasAnsi,
  readAnsiColorPreference,
  stripAnsi,
  writeAnsiColorPreference,
} from '../ansi';

const ESC = '\x1b';
/** 243 上的原样片段 */
const COLORED = `${ESC}[2m2026-11-29T23:20:40.123${ESC}[0m ${ESC}[33m WARN${ESC}[0m disk almost full`;

describe('stripAnsi —— 默认路径（纯文本）', () => {
  it('`\\x1b[2mfoo\\x1b[0m` 清洗后是 `foo`', () => {
    expect(stripAnsi(`${ESC}[2mfoo${ESC}[0m`)).toBe('foo');
  });

  it('243 的彩色 WARN 行：转义序列全消失，正文与级别保留', () => {
    const out = stripAnsi(COLORED);
    expect(out).toBe('2026-11-29T23:20:40.123  WARN disk almost full');
    expect(out).not.toContain(ESC);
    expect(out).not.toContain('[2m');
    expect(out).not.toContain('[0m');
  });

  it('多参 SGR / 问号私有模式 / 光标控制都被剥掉', () => {
    expect(stripAnsi(`${ESC}[1;32mOK${ESC}[0m`)).toBe('OK');
    expect(stripAnsi(`${ESC}[?25lhidden${ESC}[?25h`)).toBe('hidden');
    expect(stripAnsi(`before${ESC}[2Kafter`)).toBe('beforeafter');
  });

  it('OSC 序列（终端超链接 / 标题）剥掉，只留可见文字', () => {
    const osc = `${ESC}]8;;https://example.com/x${ESC}\\click${ESC}]8;;${ESC}\\`;
    expect(stripAnsi(osc)).toBe('click');
    const bel = `${ESC}]0;title${'\x07'}body`;
    expect(stripAnsi(bel)).toBe('body');
  });

  it('没有 ANSI 的文本原样返回（同一个字符串值，不做任何改写）', () => {
    const plain = 'GET /api/logs 200 12ms [rank=1]';
    expect(stripAnsi(plain)).toBe(plain);
    expect(stripAnsi('')).toBe('');
    // 普通方括号不是转义序列，不能被误吃
    expect(stripAnsi('arr[0] = arr[i+1]')).toBe('arr[0] = arr[i+1]');
  });

  it('被截断的孤立 ESC 也不残留（连引导符一起吃掉）', () => {
    expect(stripAnsi(`foo${ESC}bar`)).toBe('foobar');
    expect(stripAnsi(`foo${ESC}[`)).toBe('foo');
  });

  it('hasAnsi 用于判断这一行是否含彩色控制序列', () => {
    expect(hasAnsi(COLORED)).toBe(true);
    expect(hasAnsi('plain line')).toBe(false);
  });
});

describe('ansiToHtml —— 「显示颜色」打开时的渲染', () => {
  beforeEach(() => { __clearAnsiHtmlCacheForTests(); });

  it('产出带 Tailwind class 的 span，且不含 `\\x1b`', () => {
    const html = ansiToHtml(COLORED);
    expect(html).not.toContain(ESC);
    expect(html).toContain('<span class="text-dark-500">2026-11-29T23:20:40.123</span>');
    expect(html).toContain('<span class="text-yellow-400"> WARN</span>');
    // 正文没有被吞掉
    expect(html).toContain('disk almost full');
  });

  it('仍然经过 sanitizeHtml：脚本 / img / 事件属性不会变成可执行标签', () => {
    const evil = `${ESC}[31m<script>alert(1)</script><img src=x onerror="alert(2)">${ESC}[0m`;
    const html = ansiToHtml(evil);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    // 注入到 DOM 里再验一遍：没有任何 script / img 元素被创建
    const host = document.createElement('div');
    host.innerHTML = html;
    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('[onerror]')).toBeNull();
    // 文本内容保留（KEEP_CONTENT），只是作为文本而不是标签
    expect(host.textContent).toContain('alert(1)');
  });

  it('纯文本行：HTML 实体被转义，不会变成标签', () => {
    const html = ansiToHtml('a < b && c > d');
    expect(html).toContain('&lt;');
    expect(html).toContain('&amp;');
    expect(html).not.toContain('<b');
  });

  it('结果带缓存：同一输入两次调用返回同一字符串（避免每帧重跑 DOMPurify）', () => {
    const a = ansiToHtml(COLORED);
    const b = ansiToHtml(COLORED);
    expect(b).toBe(a);
    __clearAnsiHtmlCacheForTests();
    expect(ansiToHtml(COLORED)).toBe(a); // 清缓存后重建，结果仍然一致
  });

  it('空输入返回空串', () => {
    expect(ansiToHtml('')).toBe('');
  });
});

describe('「显示颜色」偏好（localStorage）', () => {
  beforeEach(() => { localStorage.clear(); });

  it('默认**关**：键不存在 → false（纯净优先）', () => {
    expect(localStorage.getItem(ANSI_COLOR_STORAGE_KEY)).toBeNull();
    expect(readAnsiColorPreference()).toBe(false);
  });

  it('写入后读回一致（开 / 关）', () => {
    writeAnsiColorPreference(true);
    expect(localStorage.getItem(ANSI_COLOR_STORAGE_KEY)).toBe('1');
    expect(readAnsiColorPreference()).toBe(true);

    writeAnsiColorPreference(false);
    expect(localStorage.getItem(ANSI_COLOR_STORAGE_KEY)).toBe('0');
    expect(readAnsiColorPreference()).toBe(false);
  });

  it('键名带 openlog_ 前缀，且脏值一律按关处理', () => {
    expect(ANSI_COLOR_STORAGE_KEY.startsWith('openlog_')).toBe(true);
    localStorage.setItem(ANSI_COLOR_STORAGE_KEY, 'yes');
    expect(readAnsiColorPreference()).toBe(false);
  });
});
