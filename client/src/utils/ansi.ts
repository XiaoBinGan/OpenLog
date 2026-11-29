/**
 * ansi.ts — ANSI 转义序列的**展示层**清洗（UAT-04）。
 *
 * 为什么放在展示层而不是入库层：
 *   `/api/logs` 的原始字节是排查证据。`\x1b[` 是「这条日志是彩色打印出来的」
 *   这条信息本身（Go slog / Spring Boot / docker 面板），一旦在服务端入库时剥掉，
 *   就再也无法还原——而下载/导出、AI 分析、后续要支持的真彩色渲染都需要原始字节。
 *   乱码问题只发生在「渲染」这一步，所以只在这一步处理：默认剥离，想看颜色就打开开关。
 *
 * 两个纯函数：
 *   · `stripAnsi()` — 默认路径。剥掉 CSI / OSC / 双字节 ESC，返回纯净文本。
 *   · `ansiToHtml()` — 「显示颜色」打开时用。把常用 SGR 颜色码翻成 Tailwind class 的
 *     `<span>`，并**一律经过 `sanitizeHtml()`**（`utils/sanitize.ts`）。日志是攻击者
 *     可控的输入，`<img src=x onerror=...>` 这类载荷必须在这里被拦下——所以调用方
 *     用 `dangerouslySetInnerHTML` 时拿到的是已净化的 HTML，不是原始字符串。
 *
 * 注意：`utils/sanitize.ts` 里**并没有** `ansiToHtml`（它只在注释里被提到）。
 * 仓库里真正的实现在 `components/ShellTerminal.tsx` / `components/AIShellTerminal.tsx`
 * 的组件内部（各自私有、未导出）。这两个文件不在本次改动范围内，所以这里提供
 * 模块级版本供日志页复用，而不是复制第三份。
 */

/* eslint-disable no-control-regex -- 这个文件的**全部职责**就是匹配控制字符
   （`\x1b` 是 ESC，`\x07` 是 OSC 的 BEL 终结符）。`no-control-regex` 在这里
   报的是「正则里有控制字符」，而这正是 ANSI 清除要做的事，不是笔误。 */

import { sanitizeHtml } from './sanitize';

/**
 * 一条 ANSI 序列：CSI（`ESC [ … final`）、OSC（`ESC ] … BEL|ST`）、
 * 以及字符集指定 / 双字节 ESC（`ESC ( B`、`ESC 7`、`ESC c` …）。
 *
 * 顺序有意义：先 CSI、再 OSC、最后才是「两个字符」的通用兜底。
 */
const ANSI_SEQUENCE = /\x1b(?:\[[0-9;:?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-Za-z]|[@-_])/g;

/** 上一步之后仍残留的孤立 ESC / C1 CSI 引导符（被截断的序列） */
const ANSI_LEFTOVER = /[\x1b\u009b\u009d]/g;

/** 快路径：没有 ESC 的字符串（绝大多数日志行）直接原样返回，不做正则替换 */
const ANSI_HINT = /[\x1b\u009b]/;

/**
 * 剥离 ANSI 转义序列，返回可安全按纯文本渲染的字符串。
 *
 * `\x1b[2m2026-11-29T23:20:40…\x1b[0m \x1b[33m WARN\x1b[0m`
 *   → `2026-11-29T23:20:40…  WARN`
 *
 * 纯函数：不读全局状态、不改入参。没有 ANSI 时**原样返回同一个字符串值**，
 * 所以调用方可以放心在每个日志行上调它（无 ANSI 的行成本接近 0）。
 *
 * @param input 原始日志正文（可能含 `\x1b[`）
 * @returns 纯净文本
 */
export function stripAnsi(input: string): string {
  if (typeof input !== 'string' || input === '') return '';
  if (!ANSI_HINT.test(input)) return input;
  return input.replace(ANSI_SEQUENCE, '').replace(ANSI_LEFTOVER, '');
}

/** 正文里是否含 ANSI 序列（决定要不要显示「显示颜色」开关 / 是否值得走彩色分支） */
export function hasAnsi(input: string): boolean {
  return typeof input === 'string' && ANSI_HINT.test(input);
}

/**
 * SGR 参数码 → Tailwind class。
 * 只覆盖日志里真实会出现的那些（8 色 / 高亮色 / 粗体 / 暗色 / 下划线），
 * 未列出的码（如 39/49 复位前景/背景）被忽略，不外泄到 DOM。
 */
const SGR_CLASS: Record<string, string> = {
  '1': 'font-bold',
  '2': 'text-dark-500',
  '3': 'italic',
  '4': 'underline',
  '30': 'text-dark-500',
  '31': 'text-red-400',
  '32': 'text-green-400',
  '33': 'text-yellow-400',
  '34': 'text-blue-400',
  '35': 'text-purple-400',
  '36': 'text-cyan-400',
  '37': 'text-dark-200',
  '90': 'text-dark-500',
  '91': 'text-red-300',
  '92': 'text-green-300',
  '93': 'text-yellow-300',
  '94': 'text-blue-300',
  '95': 'text-purple-300',
  '96': 'text-cyan-300',
  '97': 'text-dark-100',
};

/** 单个 `ESC [ … m`（SGR）序列 */
const SGR_SEQUENCE = /\x1b\[([0-9;]*)m/g;

/** HTML 实体转义：先转义再拼 span，保证日志里的 `<script>` 只能是文本 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 一条 SGR 序列 → 0..n 个 `<span>`（`0`/空参数 = 关闭当前颜色） */
function sgrToHtml(params: string): string {
  if (params === '' || params === '0') return '</span>';
  const classes: string[] = [];
  for (const p of params.split(';')) {
    const cls = SGR_CLASS[p];
    if (cls && !classes.includes(cls)) classes.push(cls);
  }
  return classes.length > 0 ? `<span class="${classes.join(' ')}">` : '';
}

/**
 * 彩色 HTML 缓存（LRU 近似：满了整块清空）。
 *
 * 日志页一屏 100 行、每秒还有实时推入，`ansiToHtml` 要跑 DOMPurify（最贵的一步）。
 * 同一行的文本不变，缓存命中率极高；缓存键是原文，所以不会把不同内容混起来。
 */
const HTML_CACHE = new Map<string, string>();
const HTML_CACHE_MAX = 500;

/**
 * 把 ANSI 文本渲染成**已净化**的 HTML（供 `dangerouslySetInnerHTML` 使用）。
 *
 * 做了什么：实体转义 → SGR 翻成 `<span class="…">` → 丢掉其余 ANSI → `sanitizeHtml()`。
 * 返回的字符串里保证不含任何 ESC 字节。
 *
 * @param input 原始日志正文
 * @returns 可安全注入的 HTML（空输入 → `''`）
 */
export function ansiToHtml(input: string): string {
  if (typeof input !== 'string' || input === '') return '';
  const cached = HTML_CACHE.get(input);
  if (cached !== undefined) return cached;

  const escaped = escapeHtml(input);
  let out = '';
  let last = 0;
  SGR_SEQUENCE.lastIndex = 0;
  let m: RegExpExecArray | null = SGR_SEQUENCE.exec(escaped);
  while (m) {
    out += escaped.slice(last, m.index);
    out += sgrToHtml(m[1]);
    last = m.index + m[0].length;
    m = SGR_SEQUENCE.exec(escaped);
  }
  out += escaped.slice(last);
  // 非 SGR 的 ANSI（OSC、光标控制、被截断的序列）在这里一并清掉
  out = stripAnsi(out);

  const html = sanitizeHtml(out);
  if (HTML_CACHE.size >= HTML_CACHE_MAX) HTML_CACHE.clear();
  HTML_CACHE.set(input, html);
  return html;
}

/** 清空彩色 HTML 缓存（测试用；避免用例之间互相污染） */
export function __clearAnsiHtmlCacheForTests(): void {
  HTML_CACHE.clear();
}

/** 「显示颜色」开关的 localStorage 键（带 `openlog_` 前缀，与其它偏好一致） */
export const ANSI_COLOR_STORAGE_KEY = 'openlog_logs_ansi_colors';

/**
 * 读「显示颜色」偏好。**默认关**：纯净优先。
 *
 * 243 上的实际观感是：13/86 行是乱码，用户第一眼看到的 WARN/ERROR 全是 `␛[33m`。
 * 把「乱得要死的彩色」设成默认，等于用 15% 的行毁掉另外 85% 的可读性——
 * 所以默认剥离，想要颜色的用户在这一次点击之后才会被记住。
 *
 * 读不到（隐私模式 / 被策略禁用 / 非浏览器环境）一律按「关」处理，绝不抛。
 */
export function readAnsiColorPreference(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    return localStorage.getItem(ANSI_COLOR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** 写「显示颜色」偏好（存不了就算了，下次仍按默认关） */
export function writeAnsiColorPreference(on: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(ANSI_COLOR_STORAGE_KEY, on ? '1' : '0');
  } catch {
    /* localStorage 不可用时静默降级：开关只在本次渲染内生效 */
  }
}
