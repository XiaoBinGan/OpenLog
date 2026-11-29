/**
 * P3-3 可访问性回归测试：表单控件必须有可访问名。
 *
 * 243 生产实测：`/settings` 有 15 个输入没有任何 label（它们的前面只有一段 `<p>` 文字，
 * 屏幕阅读器读不出来），`html lang="en"` 而全站是中文。
 *
 * 这里用「简单正则 + 括号配对扫描」做静态检查，不依赖真实浏览器：
 *   - 扫描 `client/src/pages/settings/*.tsx` 与 `client/src/pages/Settings.tsx` 里的
 *     `<input` / `<select` / `<textarea`；
 *   - 每个控件必须满足其一：有 `aria-label` / `aria-labelledby`，或 `id` 能在同文件里
 *     找到对应的 `htmlFor`；
 *   - 故意缺 label 的样本必须被判出来（否则这个测试本身就是假的）。
 *
 * 为什么不用 jsdom 渲染后查 `accessibleName`：整页依赖 ToastContext / apiFetch，渲染成本高
 * 且容易因为无关改动红；静态检查能覆盖「以后新加一个裸 input」这个真实回退场景。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
/** client/src */
const CLIENT_SRC = resolve(HERE, '../..');
const SETTINGS_DIR = join(CLIENT_SRC, 'pages', 'settings');
const CLIENT_INDEX_HTML = resolve(CLIENT_SRC, '../index.html');

export interface UnlabeledControl {
  tag: string;
  /** 截断后的标签文本，报错时能直接看到是哪一个 */
  snippet: string;
  /** 该控件在源码里的行号（1 基） */
  line: number;
}

/**
 * 从 `<` 之后往右扫，找到这个 JSX 开标签真正的结束位置。
 *
 * 不能简单用 `/<input[^>]*>/`：属性里经常有箭头函数、三元表达式和字符串，
 * 比如 `onChange={e => patch({ a: 1 })}`，`>` 会提前命中。所以这里做三件事：
 * 记住当前引号、统计 `{}` 花括号深度、深度为 0 且不在引号里才认 `>`。
 */
function readControlTag(source: string, from: number): string {
  let quote: string | null = null;
  let depth = 0;
  for (let i = from; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === quote && source[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') { depth++; continue; }
    if (ch === '}') { depth--; continue; }
    if (ch === '>' && depth === 0) return source.slice(from, i + 1);
  }
  return source.slice(from);
}

function lineOf(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i++) if (source[i] === '\n') line++;
  return line;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 标签里是否自带可访问名（aria-label / aria-labelledby / id + htmlFor） */
function hasAccessibleName(tag: string, source: string): boolean {
  if (/\baria-label=/.test(tag)) return true;
  if (/\baria-labelledby=/.test(tag)) return true;
  // 隐式关联：<label htmlFor="x"> + <input id="x">
  const id = tag.match(/\bid=(?:"([^"]+)"|\{'([^']+)'\})/);
  const idValue = id?.[1] || id?.[2];
  if (idValue) {
    const htmlFor = new RegExp(`htmlFor=\\{?\\s*["'\`]?[^\\n]{0,80}${escapeRegExp(idValue)}`);
    if (htmlFor.test(source)) return true;
  }
  return false;
}

/** 扫描一段源码里所有「没有可访问名」的表单控件 */
export function findUnlabeledControls(source: string): UnlabeledControl[] {
  const found: UnlabeledControl[] = [];
  const re = /<(input|select|textarea)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const tag = readControlTag(source, m.index);
    if (hasAccessibleName(tag, source)) continue;
    found.push({
      tag: m[1],
      snippet: tag.replace(/\s+/g, ' ').slice(0, 120),
      line: lineOf(source, m.index),
    });
  }
  return found;
}

describe('findUnlabeledControls —— 校验器本身要能抓出问题', () => {
  it('故意缺 label 的 <input> 会被判出来', () => {
    const sample = [
      'const A = () => (',
      '  <div>',
      '    <input type="text" value={x} onChange={e => setX(e.target.value)} />',
      '  </div>',
      ');',
    ].join('\n');
    const found = findUnlabeledControls(sample);
    expect(found).toHaveLength(1);
    expect(found[0].tag).toBe('input');
    expect(found[0].line).toBe(3);
  });

  it('aria-label / aria-labelledby / id+htmlFor 都算合格', () => {
    const labeled = [
      '<input aria-label="日志目录" type="text" />',
      '<select aria-labelledby="lbl-1"><option>a</option></select>',
      '<label htmlFor="port">端口</label>',
      '<input id="port" type="number" />',
    ].join('\n');
    expect(findUnlabeledControls(labeled)).toEqual([]);
  });

  it('有 id 但没有对应 htmlFor 仍然算缺 label', () => {
    expect(findUnlabeledControls('<input id="lonely" type="text" />')).toHaveLength(1);
  });

  it('多行标签、属性里带箭头函数 / 三元 / 字符串不会被截断误判', () => {
    const sample = [
      '<input',
      '  type={show ? \'text\' : \'password\'}',
      '  onChange={e => setValue({ raw: e.target.value > \'\' })}',
      '  className="a > b"',
      '/>',
    ].join('\n');
    const found = findUnlabeledControls(sample);
    expect(found).toHaveLength(1);
    // 标签必须被完整读到（含 onClick 里那个 `>`），否则报错信息会骗人
    expect(found[0].snippet).toContain('className="a > b"');
  });

  it('<textarea> 也要检查', () => {
    expect(findUnlabeledControls('<textarea rows={3} />')).toHaveLength(1);
    expect(findUnlabeledControls('<textarea aria-label="备注" rows={3} />')).toHaveLength(0);
  });
});

describe('/settings 页面的表单控件（防止以后回退）', () => {
  /** 设置页相关内容：薄壳 + 所有区块 */
  function settingsFiles(): { path: string; source: string }[] {
    const files = readdirSync(SETTINGS_DIR)
      .filter(f => f.endsWith('.tsx'))
      .map(f => join(SETTINGS_DIR, f));
    files.push(join(CLIENT_SRC, 'pages', 'Settings.tsx'));
    return files.map(path => ({ path, source: readFileSync(path, 'utf8') }));
  }

  it('每个 <input> / <select> / <textarea> 都有可访问名', () => {
    const violations = settingsFiles().flatMap(({ path, source }) =>
      findUnlabeledControls(source).map(v => `${path.replace(CLIENT_SRC, 'client/src')}:${v.line} ${v.snippet}`),
    );
    expect(violations).toEqual([]);
  });

  it('扫描确实扫到了控件（避免文件路径写错导致「0 个控件全部合格」的假绿）', () => {
    const total = settingsFiles().reduce((n, { source }) => n + findUnlabeledControls(source).length, 0);
    expect(total).toBe(0);
    const controlCount = settingsFiles().reduce(
      (n, { source }) => n + (source.match(/<(input|select|textarea)\b/g)?.length ?? 0),
      0,
    );
    expect(controlCount).toBeGreaterThanOrEqual(40);
  });
});

describe('index.html 语言声明', () => {
  it('<html lang="zh-CN">（全站中文，之前是 en）', () => {
    const html = readFileSync(CLIENT_INDEX_HTML, 'utf8');
    expect(html).toMatch(/<html[^>]*\blang="zh-CN"/);
  });
});
