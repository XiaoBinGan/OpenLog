/**
 * markdown.ts — 全站唯一的 Markdown 渲染入口。
 *
 * 之前有三套实现（Assistant 内联、AIAnalysisToast 手写正则、docker/utils），
 * 每处各配一堆 Tailwind arbitrary variants，结果：
 *   · 表格完全没有样式（助手最常输出的就是表格）→ 白底黑字、无边框，就是用户说的「太丑」；
 *   · prose-invert 依赖 @tailwindcss/typography，本项目没装，等于空类；
 *   · 列表/标题/链接/引用各页面长得不一样。
 * 现在统一：解析在这里，排版在 index.css 的 `.markdown-body`，调用方只负责染 className。
 *
 * 安全：LLM 输出、日志、远端文件内容都是攻击者可控文本，解析后立刻过 DOMPurify
 * （allowlist 见 utils/sanitize.ts，`img`/`script`/事件属性全被剥掉）。
 */
import { marked } from 'marked';
import { sanitizeHtml } from './sanitize';

marked.setOptions({ gfm: true, breaks: true });

/** Markdown 文本 → 已净化的 HTML（只给 `.markdown-body` 容器用）。 */
export function renderMarkdownToHtml(text: string): string {
  const src = String(text ?? '');
  if (!src.trim()) return '';
  try {
    return sanitizeHtml(marked.parse(src) as string);
  } catch {
    // marked 对极端畸形输入也可能抛：退回纯文本（转义后仍安全）
    return sanitizeHtml(
      src.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string)),
    );
  }
}
