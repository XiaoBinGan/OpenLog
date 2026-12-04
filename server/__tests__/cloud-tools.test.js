/**
 * 运维助手的云服务工具。
 *
 * 这道测存在的理由：用户问「云服务的当前情况」，助手却去调 remote_servers /
 * k8s_clusters / infra_services —— 因为那时候根本没有云服务工具。
 * 工具注册涉及三处（schema / 执行 / 无参集合 / 风险分级），漏一处就会出现
 * 「模型调了但报未知工具」这种很难看的结果（项目里踩过）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (p) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');

describe('云服务工具注册完整性', () => {
  const TOOLS = ['cloud_pai_status', 'cloud_pai_idle'];

  it('chat.js 里有工具定义（模型才知道它们存在）', () => {
    const src = read('server/routes/chat.js');
    for (const t of TOOLS) {
      expect(src, `${t} 缺少 schema`).toContain(`name: '${t}'`);
      expect(src).toContain('阿里云 PAI');
    }
  });

  it('index.js 里有执行分支', () => {
    const src = read('server/index.js');
    for (const t of TOOLS) {
      expect(src, `${t} 缺少 case`).toContain(`case '${t}': {`);
    }
  });

  it('chat-runner.js 里归入「无参工具」（否则会被当成缺参数拒绝）', () => {
    const src = read('server/routes/chat-runner.js');
    for (const t of TOOLS) {
      expect(src).toContain(`'${t}'`);
    }
  });

  it('agent-tools.js 里归入只读（否则查一次要弹一次确认框）', () => {
    const src = read('server/agent-tools.js');
    const readBlock = src.slice(src.indexOf('const READ_TOOLS'), src.indexOf('/** 写类'));
    for (const t of TOOLS) {
      expect(readBlock, `${t} 应在 READ_TOOLS 里`).toContain(`'${t}'`);
    }
  });

  it('描述里明确与 remote_servers 无关，避免模型拿 SSH 主机回答云服务问题', () => {
    const src = read('server/routes/chat.js');
    // 这次事故的直接原因：用户说「云服务」，模型选了 remote_servers（SSH 主机连接状态）
    expect(src).toContain('这与 remote_servers 完全无关');
    expect(src).toContain('不要用 remote_servers / k8s_clusters 回答云服务问题');
  });

  it('idle 工具的描述里写明了耗时（约 4 秒），提示模型优先用 status', () => {
    const src = read('server/routes/chat.js');
    expect(src).toMatch(/约 4 秒/);
    expect(src).toContain('cloud_pai_status');
  });
});

describe('文本协议解析：一次多个 TOOL_CALL', () => {
  it('三个 TOOL_CALL 全部被解析出来（旧实现会落回纯文本，一个都不执行）', async () => {
    const { parseToolProtocol } = await import('../llm-provider.js');
    const text = 'TOOL_CALL: {"tool":"remote_servers","args":{}}\n\n'
      + 'TOOL_CALL: {"tool":"k8s_clusters","args":{}}\n\n'
      + 'TOOL_CALL: {"tool":"cloud_pai_status","args":{}}';
    const r = parseToolProtocol(text);
    expect(r.kind).toBe('tools');
    expect(r.calls.map((c) => c.tool)).toEqual(['remote_servers', 'k8s_clusters', 'cloud_pai_status']);
  });

  it('单个 TOOL_CALL 仍返回老契约（kind=tool），不破坏既有调用方', async () => {
    const { parseToolProtocol } = await import('../llm-provider.js');
    const r = parseToolProtocol('TOOL_CALL: {"tool":"cloud_pai_idle","args":{"quotaId":"q"}}');
    expect(r.kind).toBe('tool');
    expect(r.tool).toBe('cloud_pai_idle');
    expect(r.args.quotaId).toBe('q');
  });

  it('TOOL_CALL 后面跟 FINAL 时，FINAL 不会被误当成 calls', async () => {
    const { parseToolProtocol } = await import('../llm-provider.js');
    const r = parseToolProtocol('TOOL_CALL: {"tool":"cloud_pai_status","args":{}}\nFINAL: 利用率 67%');
    expect(r.kind).toBe('tool');
    expect(r.tool).toBe('cloud_pai_status');
  });

  it('跨行 JSON 也能解析（平衡括号扫描）', async () => {
    const { parseToolProtocol } = await import('../llm-provider.js');
    const r = parseToolProtocol('TOOL_CALL: {\n  "tool": "cloud_pai_status",\n  "args": { "quotaId": "q1" }\n}');
    expect(r.kind).toBe('tool');
    expect(r.tool).toBe('cloud_pai_status');
    expect(r.args.quotaId).toBe('q1');
  });

  it('chat-runner 里有处理 kind=tools 的分支', () => {
    const src = read('server/routes/chat-runner.js');
    expect(src).toContain("parsed.kind === 'tools'");
    expect(src).toContain('observations.push');
  });
});

describe('文本协议提示词不误导工具选择', () => {
  it('示例里不再写死 remote_servers（它会把「云服务」引到错误工具）', async () => {
    const { TOOL_PROTOCOL_PROMPT } = await import('../llm-provider.js');
    // 示例段（TOOL_CALL 与规则之间）不应出现具体工具名
    const exampleSeg = TOOL_PROTOCOL_PROMPT.split('示例')[1]?.split('规则')[0] || '';
    expect(exampleSeg).not.toContain('remote_servers');
    expect(exampleSeg).toContain('从上面清单里挑');
  });

  it('写明「按用户问的东西挑工具，不按字面相似的词挑」', async () => {
    const { TOOL_PROTOCOL_PROMPT } = await import('../llm-provider.js');
    expect(TOOL_PROTOCOL_PROMPT).toMatch(/按用户问的东西挑工具/);
    expect(TOOL_PROTOCOL_PROMPT).toMatch(/不要按字面相似的词挑/);
  });

  it('给出「云服务 → cloud_pai_status，不是 remote_servers」的显式对照', async () => {
    const { TOOL_PROTOCOL_PROMPT } = await import('../llm-provider.js');
    // 提示词里用的引号是中文双引号 `"云服务"`，断言放宽到「云服务」附近出现两个工具名
    expect(TOOL_PROTOCOL_PROMPT).toMatch(/云服务[^\n]{0,20}cloud_pai_status/);
    expect(TOOL_PROTOCOL_PROMPT).toMatch(/cloud_pai_status[^\n]{0,40}不是[^\n]{0,10}remote_servers/);
  });

  it('工具清单渲染里两个工具的描述已明确互斥', async () => {
    const src = read('server/routes/chat.js');
    expect(src).toContain('这与 remote_servers 完全无关');
  });
});

describe('DSML 工具调用（DeepSeek 原生格式）', () => {
  const DSML_SAMPLE = `<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="query_metrics">
<｜｜DSML｜｜ parameter name="query" string="true">openlog_memory_usage_percent</｜｜DSML｜｜ parameter>
<｜｜DSML｜｜ parameter name="start" string="true">-24h</｜｜DSML｜｜ parameter>
<｜｜DSML｜｜ parameter name="end" string="true">now</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
<｜｜DSML｜｜ invoke name="local_system_stats">
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>`;

  it('解析出多个 DSML 调用（模型一次查六项时不能只执行第一个）', async () => {
    const { parseToolProtocol } = await import('../llm-provider.js');
    const r = parseToolProtocol(DSML_SAMPLE);
    expect(r.kind).toBe('tools');
    expect(r.calls.map((c) => c.tool)).toEqual(['query_metrics', 'local_system_stats']);
  });

  it('参数按 string="true" 保留为字符串，否则推断类型', async () => {
    const { parseDsmlToolCalls } = await import('../llm-provider.js');
    const calls = parseDsmlToolCalls(DSML_SAMPLE);
    expect(calls[0].args.query).toBe('openlog_memory_usage_percent');
    expect(calls[0].args.start).toBe('-24h');   // string="true" → 不当成数字
    expect(calls[1].args).toEqual({});          // 无参调用
  });

  it('半角竖线同样能解析（渲染前后分隔符可能不同）', async () => {
    const { parseDsmlToolCalls } = await import('../llm-provider.js');
    const half = '<|DSML| invoke name="cloud_pai_status"><|DSML| parameter name="quotaId" string="true">q1</|DSML| parameter></|DSML| invoke>';
    const calls = parseDsmlToolCalls(half);
    expect(calls).toHaveLength(1);
    expect(calls[0].tool).toBe('cloud_pai_status');
    expect(calls[0].args.quotaId).toBe('q1');
  });

  it('DSML 与 TOOL_CALL 不会互相干扰', async () => {
    const { parseToolProtocol } = await import('../llm-provider.js');
    expect(parseToolProtocol('TOOL_CALL: {"tool":"a","args":{}}').kind).toBe('tool');
    expect(parseToolProtocol(DSML_SAMPLE).kind).toBe('tools');
  });

  it('提示词里说明只认 TOOL_CALL / FINAL，减少模型输出 DSML', async () => {
    const { TOOL_PROTOCOL_PROMPT } = await import('../llm-provider.js');
    expect(TOOL_PROTOCOL_PROMPT).toMatch(/TOOL_CALL/);
    expect(TOOL_PROTOCOL_PROMPT).toMatch(/DSML|不要输出.*标记/);
  });
});
