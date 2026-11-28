/**
 * MarkdownBody —— 深色主题下的 Markdown 正文容器。
 *
 * 只做两件事：把 HTML 交给 `renderMarkdownToHtml`（marked + DOMPurify），
 * 套上 `.markdown-body`（排版全在 index.css，含表格）。
 *
 * 为什么排版不放这里：Tailwind 的 arbitrary variants 对 table/th/td 写起来是
 * 十几条 `[&_th]:...`，既难读也难维护；集中成一段 CSS 才能保证「助手 / AI 分析 /
 * Docker 诊断」三处长得一样。
 */
import { renderMarkdownToHtml } from '../utils/markdown';

export interface MarkdownBodyProps {
  text: string;
  /** 追加的容器类（例如限高滚动：max-h-96 overflow-y-auto） */
  className?: string;
  /** 无障碍/测试用标识 */
  testId?: string;
}

export default function MarkdownBody({ text, className = '', testId }: MarkdownBodyProps) {
  return (
    <div
      className={`markdown-body ${className}`.trim()}
      data-testid={testId}
      dangerouslySetInnerHTML={{ __html: renderMarkdownToHtml(text) }}
    />
  );
}
