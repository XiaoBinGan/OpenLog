// @vitest-environment jsdom
/**
 * 统一 Markdown 渲染：结构正确 + 净化有效。
 *
 * 「正文太丑」的根因是表格没样式，但渲染层还有两条不能退化：
 *   1. 表格/列表/代码块必须真的解析成语义标签（否则 CSS 无处可挂）；
 *   2. LLM 输出是不可信文本，脚本/事件属性/javascript: 链接必须被剥掉。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderMarkdownToHtml } from '../markdown';

describe('renderMarkdownToHtml —— 结构', () => {
  it('GFM 表格解析成 table/thead/th/td', () => {
    const html = renderMarkdownToHtml([
      '| 节点 | 状态 | GPU |',
      '|---|---|---|',
      '| node1 | Ready | 20 |',
      '| node2 | Ready | 20 |',
    ].join('\n'));
    expect(html).toContain('<table>');
    expect(html).toContain('<thead>');
    expect(html).toContain('<th>节点</th>');
    expect(html).toContain('<td>node1</td>');
    expect((html.match(/<tr>/g) || []).length).toBe(3);
  });

  it('标题/列表/代码块/引用/链接', () => {
    const html = renderMarkdownToHtml([
      '## 结论',
      '',
      '- 第一条',
      '- 第二条',
      '',
      '```bash',
      'df -h',
      '```',
      '',
      '> 引用',
      '',
      '[文档](https://example.com/doc)',
    ].join('\n'));
    expect(html).toContain('<h2>结论</h2>');
    expect(html).toContain('<ul>');
    expect(html).toContain('<li>第一条</li>');
    expect(html).toContain('<pre><code class="language-bash">');
    expect(html).toContain('<blockquote>');
    expect(html).toContain('href="https://example.com/doc"');
  });

  it('空文本返回空串（不渲染空容器）', () => {
    expect(renderMarkdownToHtml('')).toBe('');
    expect(renderMarkdownToHtml('   \n  ')).toBe('');
  });
});

describe('renderMarkdownToHtml —— 净化（LLM 输出不可信）', () => {
  it('script / iframe / 事件属性被剥掉', () => {
    const html = renderMarkdownToHtml('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n<div onclick="x()">hi</div>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('<img');
  });

  it('javascript: 链接被剥掉，正文保留', () => {
    const html = renderMarkdownToHtml('[点我](javascript:alert(1))');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('点我');
  });

  it('表格里的脚本同样被剥（不因为嵌在表格就放行）', () => {
    const html = renderMarkdownToHtml('| a |\n|---|\n| <script>alert(1)</script> |');
    expect(html).toContain('<table>');
    expect(html).not.toContain('<script');
  });
});

describe('样式回归（丑 = 用户可见的 bug）', () => {
  const css = readFileSync(resolve(__dirname, '../../index.css'), 'utf8');

  it('.markdown-body 覆盖表格四件套（table/thead/th/td）', () => {
    expect(css).toContain('.markdown-body table');
    expect(css).toContain('.markdown-body thead th');
    expect(css).toContain('.markdown-body th,');
    expect(css).toContain('.markdown-body td');
  });

  it('代码块内层 code 不叠加行内样式（避免双背景）', () => {
    expect(css).toMatch(/\.markdown-body pre code\s*\{[^}]*background:\s*none/s);
  });

  it('不再依赖未安装的 typography 插件（prose 类无效）', () => {
    const assistant = readFileSync(resolve(__dirname, '../../pages/Assistant.tsx'), 'utf8');
    expect(assistant).not.toContain('prose-invert');
    expect(assistant).toContain('MarkdownBody');
  });
});
