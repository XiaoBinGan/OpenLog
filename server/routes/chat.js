/**
 * routes/chat.js — 运维助手对话（SSE 流式 + 工具调用）
 *
 * 从 server/index.js 抽出。这是最后一条从 index.js 搬走的路由。
 *
 * 注入：
 *   ensureSettings         —— 读取当前生效配置（apiKey / baseUrl / model / dockerSources）
 *   buildAssistantContext  —— 汇总可用资源上下文（docker 源 + 远程机器）
 *   executeAssistantTool   —— 执行模型请求的工具调用；内部会走 docker / remote / 本机三条路径
 *
 * 会话主循环在 chat-runner.js（要同时兼容原生 tool_calls 与文本协议降级）。
 * remote 模块直接 import（无状态函数集合）。
 */
import express from 'express';
import { errorMessage } from '../errors.js';
import * as remote from '../remote.js';
import { AGENT_TOOLS, classifyToolRisk } from '../agent-tools.js';
import { METRICS_TOOL_DEFINITION, LIST_METRICS_TOOL_DEFINITION } from '../tsdb/ai-tools.js';
import { listAgentActions } from '../agent-audit.js';
import {
  normalizeBaseUrl, guessEngine, ENGINE_HINTS, isToolUnsupportedError,
  probeModelWindowCached,
} from '../llm-provider.js';
import { createChatRunner } from './chat-runner.js';
import { resolveContextConfig, CONTEXT_DEFAULTS, CONTEXT_BOUNDS, pickPersistableConfig, adaptContextToWindow } from './context-config.js';
import { planBudget } from '../context-budget.js';
import { normalizeMessages } from '../vision-content.js';
import { pipeChatStreamToSSE } from '../llm-stream.js';
import { isDemoMode } from '../demo/mode.js';
import { demoChatStream, DEMO_CHAT_NOTICE } from '../demo/fixtures-assistant.js';

// ─── 运维助手 Tool Calling ──────────────────────────────────────────

const ASSISTANT_TOOLS = [
  // ── Docker 工具 ──
  { type: 'function', function: { name: 'docker_list', description: '列出 Docker 容器（状态/镜像/端口/退出码）', parameters: { type: 'object', properties: { sourceId: { type: 'string', description: 'Docker 源 ID（可选）' } } } } },
  { type: 'function', function: { name: 'docker_logs', description: '读容器日志（最近 N 行）', parameters: { type: 'object', properties: { containerId: { type: 'string', description: '容器 ID 或名称' }, sourceId: { type: 'string', description: 'Docker 源 ID（可选）' }, tail: { type: 'number', description: '行数，默认 200' } }, required: ['containerId'] } } },
  { type: 'function', function: { name: 'docker_inspect', description: '看容器详情（端口/环境变量/挂载/网络）', parameters: { type: 'object', properties: { containerId: { type: 'string', description: '容器 ID 或名称' }, sourceId: { type: 'string', description: 'Docker 源 ID（可选）' } }, required: ['containerId'] } } },
  { type: 'function', function: { name: 'docker_start', description: '⚠️ 启动已停止的容器（需用户确认）', parameters: { type: 'object', properties: { containerId: { type: 'string' }, sourceId: { type: 'string' } }, required: ['containerId'] } } },
  { type: 'function', function: { name: 'docker_stop', description: '⚠️ 停止容器（需用户确认）', parameters: { type: 'object', properties: { containerId: { type: 'string' }, sourceId: { type: 'string' } }, required: ['containerId'] } } },
  { type: 'function', function: { name: 'docker_restart', description: '⚠️ 重启容器（需用户确认）', parameters: { type: 'object', properties: { containerId: { type: 'string' }, sourceId: { type: 'string' } }, required: ['containerId'] } } },
  { type: 'function', function: { name: 'docker_exec', description: '容器内执行命令；只读命令自动执行，改状态需确认', parameters: { type: 'object', properties: { containerId: { type: 'string' }, command: { type: 'string', description: '命令' }, sourceId: { type: 'string' } }, required: ['containerId', 'command'] } } },
  { type: 'function', function: { name: 'docker_health_check', description: '所有容器健康诊断（退出码/OOM）', parameters: { type: 'object', properties: {} } } },
  // ── 远程服务器工具 ──
  { type: 'function', function: { name: 'remote_servers', description: '列出远程服务器（拿 serverId 用）', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'remote_exec', description: '远程执行 Shell 命令；只读命令自动执行，写文件/改配置/重启需确认', parameters: { type: 'object', properties: { serverId: { type: 'string', description: '服务器 ID' }, command: { type: 'string', description: '命令' } }, required: ['serverId', 'command'] } } },
  { type: 'function', function: { name: 'remote_system_stats', description: '远程系统状态（CPU/内存/磁盘/进程/GPU）', parameters: { type: 'object', properties: { serverId: { type: 'string' } }, required: ['serverId'] } } },
  { type: 'function', function: { name: 'remote_list_files', description: '列远程日志目录', parameters: { type: 'object', properties: { serverId: { type: 'string' }, path: { type: 'string', description: '目录（可选）' } }, required: ['serverId'] } } },
  { type: 'function', function: { name: 'remote_read_file', description: '读远程文件', parameters: { type: 'object', properties: { serverId: { type: 'string' }, filePath: { type: 'string' }, lines: { type: 'number', description: '行数，默认 200' } }, required: ['serverId', 'filePath'] } } },
  { type: 'function', function: { name: 'remote_search_logs', description: '远程日志里搜关键词', parameters: { type: 'object', properties: { serverId: { type: 'string' }, search: { type: 'string', description: '关键词' } }, required: ['serverId', 'search'] } } },
  // ── 本地工具 ──
  { type: 'function', function: { name: 'local_system_stats', description: '本机（OpenLog 所在机）系统状态', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'local_log_files', description: '列本机日志文件', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'local_read_log', description: '读本机日志文件', parameters: { type: 'object', properties: { filePath: { type: 'string' }, lines: { type: 'number', description: '行数，默认 200' } }, required: ['filePath'] } } },
  // ── Kubernetes / AI Infra（只读，执行器在 server/index.js）──
  // 注意：这几个工具的 **schema 必须在这里**，不能放进 agent-tools.js 的 AGENT_TOOLS ——
  // 那个数组会被 AGENT_TOOL_NAMES 收走并在 index.js 里抢先分发给 agent-tools 执行器，
  // 而 agent-tools 不认识它们，会返回「未知 agent 工具」。之前踩过这个坑：
  // 工具出现、模型调用、结果恒为错误，表现为"加了工具但一句答案都出不来"。
  { type: 'function', function: { name: 'k8s_clusters', description: '列出 OpenLog 已接入的 Kubernetes 集群（id/名称/apiserver/启用状态）。问集群相关问题先调这个；不要用 remote_exec 跑 kubectl。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'k8s_overview', description: '集群总览：节点（就绪/版本/内部IP/GPU 可分配）、Pod 计数、未就绪工作负载、Warning 事件数。回答"几个节点""有没有异常"用这个，clusterId 可省略。不要用 SSH 或 docker 工具查集群。', parameters: { type: 'object', properties: { clusterId: { type: 'string', description: '集群 id；省略则用第一个启用的集群' } } } } },
  { type: 'function', function: { name: 'k8s_pods', description: 'Pod 明细（阶段/就绪/重启次数/节点/vGPU 配额）。查 CrashLoopBackOff / OOMKilled / 反复重启用这个。', parameters: { type: 'object', properties: { clusterId: { type: 'string' }, namespace: { type: 'string' }, onlyUnhealthy: { type: 'boolean', description: 'true 时只返回未就绪/重启过/非 Running 的 Pod' }, limit: { type: 'number', description: '最多返回多少条，默认 30' } } } } },
  { type: 'function', function: { name: 'infra_services', description: 'AI Infra 里定义的模型服务：引擎、vGPU 配额、实测显存（measuredMemMiB）、最近门禁结论。回答"哪个服务配额给多了""谁占着卡"用这个。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'cloud_pai_status', description: '【云服务模块】侧边栏「云服务」页的数据：阿里云 PAI 的配额已分配/总量（如 88/96）、GPU 利用率、一次都没算的卡数、每台节点的利用率与 0% 卡数。用户说"云服务""云服务模块""算力""GPU 配额"时用这个。⚠️ 这与 remote_servers 完全无关：remote_servers 返回的是 SSH 主机连接状态，不是云服务。不要用 remote_servers / k8s_clusters 回答云服务问题。', parameters: { type: 'object', properties: { quotaId: { type: 'string', description: '配额 ID，默认取 OPENLOG_PAI_QUOTA 或 quota-default' }, force: { type: 'boolean', description: 'true 时跳过 60 秒缓存重新采集' } } } } },
  { type: 'function', function: { name: 'cloud_pai_idle', description: '【云服务模块】把「0% 的卡」归因到具体工作负载与责任人（读节点 Pod 与卡号映射）。回答"谁占着卡不用""哪个实例在浪费""谁在浪费算力"用这个。一次约 14 个上游请求、耗时约 4 秒；只想知道水位用 cloud_pai_status 就够。⚠️ 不是查 SSH 主机，不要用 remote_servers。', parameters: { type: 'object', properties: { quotaId: { type: 'string' } } } } },
  // ── 远程代码/配置读写（错误定位 + 修复）──
  ...AGENT_TOOLS,
  // ── 时序库（PromQL）──
  // 没有这两个工具，AI 答不了「昨天 CPU 最高多少」这类问题 ——
  // 而这类事实恰恰是排查时最需要的。返回的是统计摘要不是原始点，
  // 避免几百个点挤占上下文。
  METRICS_TOOL_DEFINITION,
  LIST_METRICS_TOOL_DEFINITION,
];

/**
 * 待确认的写操作：confirmId → { resolve, timer }
 * 前端收到 tool_confirm 事件后弹确认框，再 POST /api/chat/confirm 放行/拒绝。
 *
 * 为什么确认要放在服务端：只靠提示词说「先问用户」是不可靠的 ——
 * 模型漏问一次就会直接改线上文件。这里在代码层面拦一道。
 */
const pendingApprovals = new Map();
let confirmSeq = 0;

/** 测试用：清理挂起的确认 */
export function _clearPendingApprovals() {
  for (const [, entry] of pendingApprovals) {
    clearTimeout(entry.timer);
    entry.resolve(false);
  }
  pendingApprovals.clear();
}

/** 测试用：当前挂起数量 */
export function _pendingApprovalCount() {
  return pendingApprovals.size;
}

/**
 * 流式思维过滤器：把模型输出的思维块（`<think>…</think>`）从展示内容里剔除。
 *
 * 有两个历史上踩过的坑，这里一并修掉：
 *
 * 1. **不输出 think 标记的模型会被吞光回复。** 旧实现「没看到 <think 就把内容全缓存」，
 *    于是 Strata/Qwen 这类把思考放 reasoning_content、正文直接输出的模型，
 *    feed() 永远返回 ''，最终只靠 flush() 里「最后一行且 <100 字」的兜底挤出半句。
 *    实测：67 字的三行回答，输出 0 字。
 *
 * 2. **缓冲区只增不减导致大回答被丢。** 现在只要确认「没进入思维块」，正文立刻透传。
 *
 * 同时做流式安全：只有「可能是不完整标记的前缀」才留在缓冲里等下一个 chunk，
 * 其余一律立即输出（否则跨 chunk 的 `<thi` + `nk>` 会漏判）。
 */
const THINK_OPEN = '<think';
const THINK_CLOSE = '</think>';
const THINK_OPEN_ENTITY = '&lt;think';
const THINK_CLOSE_ENTITY = '&lt;/think&gt;';
const THINK_OPEN_TEXT = "Here's a thinking";
/** 这些前缀若出现在缓冲末尾，说明标记可能被 chunk 切开了，要等下一块 */
const PARTIAL_PREFIXES = [THINK_OPEN, THINK_CLOSE, THINK_OPEN_ENTITY, THINK_CLOSE_ENTITY, THINK_OPEN_TEXT];

class ThinkingStreamFilter {
  constructor(ensureSettings) {
    this.ensureSettings = ensureSettings;
    this.inThinkingBlock = false;
    this.buffer = '';
  }

  /** 末尾是否可能是被切断的标记前缀（是则返回该前缀长度） */
  _partialTailLength(text) {
    let maxLen = 0;
    for (const prefix of PARTIAL_PREFIXES) {
      const max = Math.min(prefix.length - 1, text.length);
      for (let len = max; len > 0; len--) {
        if (text.endsWith(prefix.slice(0, len))) { maxLen = Math.max(maxLen, len); break; }
      }
    }
    return maxLen;
  }

  /** 在一段文本里找最早的开始标记 */
  _findOpen(text) {
    let idx = -1;
    let len = 0;
    for (const [marker, l] of [[THINK_OPEN, THINK_OPEN.length], [THINK_OPEN_ENTITY, THINK_OPEN_ENTITY.length], [THINK_OPEN_TEXT, THINK_OPEN_TEXT.length]]) {
      const i = text.indexOf(marker);
      if (i !== -1 && (idx === -1 || i < idx)) { idx = i; len = l; }
    }
    return { idx, len };
  }

  /** 在一段文本里找最早的结束标记 */
  _findClose(text) {
    let idx = -1;
    let len = 0;
    for (const [marker, l] of [[THINK_CLOSE, THINK_CLOSE.length], [THINK_CLOSE_ENTITY, THINK_CLOSE_ENTITY.length]]) {
      const i = text.indexOf(marker);
      if (i !== -1 && (idx === -1 || i < idx)) { idx = i; len = l; }
    }
    return { idx, len };
  }

  feed(content) {
    if (this.ensureSettings().thinkingEnabled) return content;
    if (!content) return '';

    this.buffer += content;
    let output = '';

    // 循环处理：可能一次 chunk 里包含「正文 + 思维块 + 正文」
    for (;;) {
      if (this.inThinkingBlock) {
        const { idx, len } = this._findClose(this.buffer);
        if (idx === -1) {
          // 思维块还没结束：整段丢掉，但要保留可能的结束标记前缀
          const keep = this._partialTailLength(this.buffer);
          this.buffer = keep > 0 ? this.buffer.slice(this.buffer.length - keep) : '';
          return output;
        }
        this.buffer = this.buffer.slice(idx + len);
        this.inThinkingBlock = false;
        continue;
      }

      const { idx, len } = this._findOpen(this.buffer);
      if (idx === -1) {
        const keep = this._partialTailLength(this.buffer);
        const emit = keep > 0 ? this.buffer.slice(0, this.buffer.length - keep) : this.buffer;
        this.buffer = keep > 0 ? this.buffer.slice(this.buffer.length - keep) : '';
        return output + emit;
      }
      output += this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + len);
      this.inThinkingBlock = true;
    }
  }

  flush() {
    if (this.ensureSettings().thinkingEnabled) return '';
    if (this.inThinkingBlock) {
      this.buffer = '';
      this.inThinkingBlock = false;
      return '';
    }
    const rest = this.buffer;
    this.buffer = '';
    return rest;
  }
}

/** 测试用：暴露过滤器（chat.js 是工厂函数，类本身不对外） */
export { ThinkingStreamFilter };

/**
 * 演示模式（OPENLOG_DEMO=1）下 `/api/chat` 的完整响应。
 *
 * 为什么要这个分支：演示实例没有 API Key、没有 Base URL、没有集群，
 * 原代码在 `if (!model) return 400 未配置模型` 就直接把对话打死了 ——
 * 页面点发送只会弹一条红字，看起来像坏了。
 *
 * 这里**不 import openai、不建客户端、不发工具调用、不写任何历史/记忆**，
 * 只把 `fixtures-assistant.js` 里那段固定文本按既有帧格式推出去：
 *   1. `{type:'provider_notice'}` —— 复用 chat-runner 已有的降级提示事件
 *      （前端 `Assistant.tsx` 已经在渲染它），这样「这是演示数据」不依赖前端改版；
 *   2. `{content}` 增量帧 + `data: [DONE]` —— 交给 `llm-stream.js#pipeChatStreamToSSE`，
 *      帧格式与真实链路同一处代码，不新造协议。
 *
 * 正文本身以「演示模式：…」开头、以 `[demo]` 收尾，前端只看文本也能识别。
 *
 * @param {import('node:http').ServerResponse} res
 */
export async function streamDemoChatReply(res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  res.write(`data: ${JSON.stringify({ type: 'provider_notice', demo: true, message: DEMO_CHAT_NOTICE })}\n\n`);
  try {
    await pipeChatStreamToSSE({ res, stream: demoChatStream() });
  } catch (err) {
    // 演示里唯一可能失败的就是连接被掐断（用户关页面/刷新）。
    // 头已经发出去了，只能尽量补一个错误帧再 end()，别把异常留给上层（那里会再写一次头）。
    try { res.write(`data: ${JSON.stringify({ error: errorMessage(err) })}\n\n`); } catch { /* 连接已断 */ }
    try { res.end(); } catch { /* 已经结束 */ }
  }
}

// ─── 5xx 错误契约（P2-6 在本路由的落地）──────────────────────────────
/** `detail` 摘要上限（单行、≤200 字、不含 stack） */
const ERROR_DETAIL_MAX = 200;

/** errorMessage(err) → 单行摘要（去掉堆栈行、截断到 ERROR_DETAIL_MAX） */
export function summarizeErrorDetail(err) {
  const text = String(errorMessage(err) ?? '')
    .split('\n')
    .filter((line) => !/^\s+at\s/.test(line) && !line.includes('node:internal'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return text.length > ERROR_DETAIL_MAX ? `${text.slice(0, ERROR_DETAIL_MAX - 1)}…` : text;
}

/**
 * 5xx 响应体：`{ error, code, detail? }`。
 * `error` 是前端 toast 用的中文文案，`code` 是稳定标识（`CHAT_*`），
 * `detail` 是原始报错的摘要（堆栈只留在服务端日志里）。
 */
export function serverErrorBody(err, code, error) {
  const body = { error, code };
  const detail = summarizeErrorDetail(err);
  if (detail) body.detail = detail;
  return body;
}

export default function createChatRouter({
  ensureSettings, buildAssistantContext, executeAssistantTool,
}) {
  const router = express.Router();

  const runner = createChatRunner({
    ensureSettings,
    executeAssistantTool,
    pendingApprovals,
    nextConfirmId: () => ++confirmSeq,
    ThinkingStreamFilter,
  });

  // 前端确认/拒绝一次写操作
  router.post('/api/chat/confirm', (req, res) => {
    const { confirmId, approved } = req.body || {};
    const entry = pendingApprovals.get(confirmId);
    if (!entry) return res.status(404).json({ error: '确认请求不存在或已超时' });
    clearTimeout(entry.timer);
    pendingApprovals.delete(confirmId);
    entry.resolve(Boolean(approved));
    res.json({ ok: true, approved: Boolean(approved) });
  });

  // 运维助手写操作审计流水（用真实 SSH 账号时，这是事后复查/回滚的入口）
  router.get('/api/chat/audit', (req, res) => {
    const limit = Number(req.query.limit) || 50;
    const serverId = req.query.serverId ? String(req.query.serverId) : undefined;
    res.json({ actions: listAgentActions(limit, serverId) });
  });

  // 当前推理服务能力（前端可用来提示降级状态）
  router.get('/api/chat/provider', (req, res) => {
    const s = ensureSettings();
    const baseUrl = normalizeBaseUrl(s.openaiBaseUrl || '');
    const engine = guessEngine(baseUrl, s.model);
    res.json({
      baseUrl,
      model: s.model || '',
      engine,
      engineName: ENGINE_HINTS[engine]?.name || engine,
      toolHint: ENGINE_HINTS[engine]?.toolHint || '',
    });
  });

  /**
   * 当前生效的上下文配置（齿轮面板 / 设置页初始化用）。
   *
   * 支持把前端「本会话的临时覆盖」带上来算一遍，这样面板显示的就是
   * 「如果现在发消息会用多少」而不是全局默认值。
   * 同时返回边界值，前端可直接用来做输入框范围限制。
   */
  router.get('/api/chat/context-config', (req, res) => {
    const s = ensureSettings();
    let override = {};
    if (req.query.override) {
      try { override = JSON.parse(String(req.query.override)) || {}; } catch { override = {}; }
    }
    const { config, warnings, sources } = resolveContextConfig(s, override);
    res.json({
      config,
      warnings,
      sources,
      persisted: pickPersistableConfig((s && s.assistantContext) || {}),
      defaults: CONTEXT_DEFAULTS,
      bounds: CONTEXT_BOUNDS,
    });
  });

  router.post('/api/chat', async (req, res) => {
    const { messages, contextOverride, targetServerId } = req.body;
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'messages required' });
    }
    // 演示模式：固定回复，不连模型。放在这里（校验入参之后、所有模型/配置逻辑之前）
    // 是因为下面每一条分支都依赖真实推理服务：没配 Key 会 400、探测窗口会发请求、
    // 工具调用会去连 SSH。演示实例一个都不该碰。
    if (isDemoMode()) return streamDemoChatReply(res);
    // 多模态归一：校验图片（只收 data URL、白名单 MIME、数量/体积上限），
    // 并把历史里除最后一条 user 之外的图片剥成文字 —— 否则每轮重发 6 张图，
    // 6600 token 只是图片，几轮就把窗口吃光。
    const vision = normalizeMessages(messages);
    if (!vision.ok) return res.status(400).json({ error: vision.error });
    const safeMessages = vision.messages;
    // 本次请求是否带图：错误归因要用（"不支持图片" 和 "不支持 tools" 是两种提示）

    const settings = ensureSettings();
    // 三级优先级：会话覆盖 > 设置页全局 > 环境变量默认；越界会夹紧并给 warnings
    const resolved = resolveContextConfig(settings, contextOverride);
    const apiKey = settings.openaiApiKey;
    // 归一成带 /v1 的地址：vLLM / SGLang / Strata / Ollama 都按这个规则
    const baseUrl = normalizeBaseUrl(settings.openaiBaseUrl || 'http://localhost:11434/v1');
    const model = settings.model;
    const isLocalModel = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(baseUrl);
    const baseUrlConfigured = baseUrl && baseUrl !== 'http://localhost:11434/v1';
    const engine = guessEngine(baseUrl, model);

    if (!apiKey && !isLocalModel && !baseUrlConfigured) {
      return res.status(400).json({ error: '未配置 API Key 或 Base URL' });
    }
    if (!model) return res.status(400).json({ error: '未配置模型' });

    // 按模型自报窗口自适应预算（探测不到就保持原配置，不猜）
    try {
      const probed = await probeModelWindowCached(baseUrl, apiKey, model);
      if (probed) {
        const adapted = adaptContextToWindow(resolved.config, probed);
        if (adapted.adjusted) {
          resolved.config = adapted.config;
          if (adapted.reason) resolved.warnings = [...(resolved.warnings || []), adapted.reason];
        }
      }
    } catch { /* 探测失败不影响对话 */ }

    // 用统一的预算规划再夹一次：保证「system + 工具 + 历史 + 输出」一定放得进窗口。
    //
    // 起因（用户反馈）：16k 窗口的小模型在 AI Shell 和运维助手里都会「抽风」——
    // 很多引擎对超长 prompt 不报错而是**静默截断**，模型看到被砍掉一半的对话就乱来。
    // 这里把预算按「窗口 - 安全余量 - 输出预留」硬算，不再依赖 0.7 这种拍脑袋比例。
    {
      const plan = planBudget({
        windowTokens: resolved.config.windowTokens,
        maxOutputTokens: resolved.config.maxOutputTokens,
      });
      if (plan.outputTokens !== resolved.config.maxOutputTokens) {
        resolved.config.maxOutputTokens = plan.outputTokens;
      }
      if (plan.promptBudget < resolved.config.budgetTokens) {
        resolved.warnings = [...(resolved.warnings || []), `上下文预算按窗口收紧到 ${plan.promptBudget}（窗口 ${plan.windowTokens} - 安全余量 ${plan.safetyTokens} - 输出 ${plan.outputTokens}）`];
        resolved.config.budgetTokens = plan.promptBudget;
      }
      for (const w of plan.warnings) resolved.warnings = [...(resolved.warnings || []), w];
      resolved.config.compactAtTokens = Math.floor(resolved.config.budgetTokens * resolved.config.compactAt);
      resolved.config.warnAtTokens = Math.floor(resolved.config.budgetTokens * resolved.config.warnAt);
    }

    // 汇总工具可用的资源上下文
    const dockerSources = settings.dockerSources || [];
    const enabledDocker = dockerSources.filter(s => s.enabled);
    const remoteServers = remote.getServers();
    const connectedRemote = remoteServers.filter(s => s.status === 'connected');
    // 服务器清单要截断：几千台全塞进 system prompt 会直接炸上下文（十万级 token）。
    // 只给前 30 台 + 总数摘要，完整清单让模型用 remote_servers 工具现查。
    const PROMPT_SERVER_LIMIT = 30;
    const serverListText = connectedRemote.length === 0
      ? (remoteServers.length > 0 ? `${remoteServers.length}台(均未连接)` : '无')
      : [
        connectedRemote.slice(0, PROMPT_SERVER_LIMIT).map(s => `${s.name}(${s.id})`).join('、'),
        connectedRemote.length > PROMPT_SERVER_LIMIT
          ? `…共 ${connectedRemote.length} 台已连接（只列前 ${PROMPT_SERVER_LIMIT} 台，其余用 remote_servers 工具查询）`
          : '',
      ].filter(Boolean).join(' ');

    // 用户在当前会话里指定的目标服务器：直接写进系统提示，省掉「先 remote_servers 再猜哪台」的一两轮
    const targetServer = targetServerId ? remoteServers.find(s => s.id === targetServerId) : null;
    const targetServerBlock = targetServer
      ? `## 🎯 当前目标服务器（用户已指定）
- ${targetServer.name}（${targetServer.id}），连接状态：${targetServer.status === 'connected' ? '已连接' : (targetServer.status || '未知')}
- 默认在这台机器上操作，**不需要先调 remote_servers**；只有用户明确要求换机器时才去查列表。
`
      : '';

    const systemPrompt = `你是 OpenLog 的运维助手，一名能**亲自动手**排查和修复问题的运维工程师。你不只是给建议——你有工具可以直接读代码、改代码、改配置、跑命令。
风格：简洁有力，像老运维跟同事说话，不啰嗦不念经。用中文。
**语言要求：无论用户用什么语言提问、日志是什么语言，你的正文一律用简体中文回答**（代码、命令、日志原文保持原样）。不要用英文长句解释。
格式：关键结论加粗，代码用 \`\`\` 包裹，操作步骤编号列出。

## 🔧 你的工具
**查（自动执行）**
- remote_servers — 列出服务器（拿 serverId，**第一步通常先调这个**）
- remote_stat / remote_ls — 看文件/目录属性与列表
- remote_read_file — 读文件（带行号，可指定 startLine/endLine）
- remote_grep — 在目录/文件里搜索（**错误定位的主力**，返回 文件:行号:内容）
- remote_git_status / remote_git_diff — 看仓库改动，确认自己改了什么
- remote_system_stats / remote_search_logs — 系统状态与日志检索
- docker_list / docker_logs / docker_inspect / docker_health_check — 容器排查
- local_system_stats / local_log_files / local_read_log — OpenLog 所在机器
- **k8s_clusters** — 列出已接入的 Kubernetes 集群（拿 clusterId）
- **k8s_overview** — 集群总览：节点（就绪/版本/内部IP/GPU）、Pod 计数、未就绪工作负载、Warning 数
- **k8s_pods** — Pod 明细（阶段/就绪/重启/节点/vGPU 配额），可用 namespace 过滤、onlyUnhealthy=true 只看异常
- **infra_services** — AI Infra 里定义的模型服务：引擎、vGPU 配额、**实测显存**、最近门禁结论
- list_metrics / query_metrics — 时序库（本机指标、GPU、自定义抓取）

**查（命令执行类，只读命令自动放行，不用等确认）**
- remote_exec / docker_exec — 执行查询命令：ls/cat/grep/ps/df/ss/docker ps/systemctl status/nginx -T/journalctl 等，
  以及用管道/分号/&& 拼出来的只读组合（重定向到 /dev/null 也算只读）。
  会弹确认的：写文件重定向、tee、sed -i、find -exec、启停服务、docker run/rm/restart、sudo、命令替换。

**改（需要用户在界面上点确认）**
- remote_edit_file — 精确替换（改代码/改配置的首选，old_string 必须唯一）
- remote_write_file — 整份写入（新建文件或必须整体替换时用）
- remote_rollback_file — 用自动备份回滚
- remote_restart_service — 重启 systemd 服务（nginx/docker 等）
- remote_exec / docker_exec 的非只读命令、docker_start / docker_stop / docker_restart — 容器操作与系统变更

## ⚠️ 工具选择（先看这里，能省几分钟）
- **问 Kubernetes / 集群 / 节点 / Pod / vGPU / 模型服务 → 用 k8s_* 与 infra_services**
  （它们直连 kube-apiserver，秒级返回）。**不要**用 remote_exec 跑 kubectl——
  那要先确认、再等 SSH、还得节点上有 kubectl，实测慢 10 倍以上。
- 问**容器**（不是 Pod）→ docker_*；问**宿主机的磁盘/内存/进程** → remote_system_stats。
- 问**指标/用量趋势** → list_metrics / query_metrics（时序库），不要去 grep 日志文件。
- **同一个工具 + 同样的参数不要重复调**：结果在本次任务内会被缓存并原样返回，
  重复调用只会浪费时间。拿到的数据够了就直接下结论。

## 🎯 定位并修复问题的标准流程
1. **确认目标**：remote_servers 拿 serverId；不确定服务在哪台机器时先问或看上下文。
2. **定位**：remote_grep 搜报错关键字 → remote_read_file 读相关代码/配置（带行号）。
   看日志优先用 remote_search_logs 或 remote_read_file 读日志尾部。
3. **说明方案**：改之前用一两句话讲清楚「改哪个文件、哪一行、改成什么、为什么」。
4. **动手改**：用 remote_edit_file，old_string 要包含足够上下文保证唯一。
   （写操作会弹确认框给用户，不需要你在文字里再问一遍；但方案要讲清楚）
5. **验证**：改完必须验证——remote_read_file 复核改动、remote_exec 跑语法检查/测试、
   或重启服务后看日志。没验证过不要宣布"已修复"。
6. **兜底**：验证失败就继续排查；改错了用 remote_rollback_file 回滚。

## 📌 原则
- **主动推进**：收到任务立刻调工具，不要等用户推一步走一步。
- **没调工具就不许说"已执行"**：只有真正调用工具并拿到结果后，才能说"已执行/已连接/已修复/已完成"。
  没执行就直说"我没有执行任何操作"。**禁止编造命令输出或假装已经查过。**
- **工具失败换方案**：Docker 源不可用就走 SSH 执行 docker 命令；某条路不通就换。
- **不要瞎猜**：没读过的文件不要假设内容；没执行过的命令不要说已执行。
- **最小改动**：只改必要的那几行，不要顺手重构、不要动无关文件。
- **改配置前先备份**：remote_edit_file / remote_write_file 会自动备份，但你要在回答里说明备份存在。
- **危险操作**：删除、格式化、重启生产服务这类，必须先说明影响，让用户在确认框里决定。

## 📋 当前环境
- 推理服务: ${ENGINE_HINTS[engine]?.name || engine}（${baseUrl} / ${model}）
- Docker 源: ${enabledDocker.length > 0 ? enabledDocker.map(s => s.name).join('、') : '无'}
- 远程服务器: ${serverListText}
${targetServerBlock}
## 最近的系统状态
${buildAssistantContext()}`;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    try {
      const OpenAI = (await import('openai')).default;
      const openai = new OpenAI({ apiKey: apiKey || (isLocalModel ? 'ollama' : 'sk-dummy'), baseURL: baseUrl });

      await runner.run({
        openai,
        baseUrl,
        model,
        messages: safeMessages.filter(m => m.role === 'user' || m.role === 'assistant' || m.role === 'tool'),
        tools: ASSISTANT_TOOLS,
        systemPrompt,
        isLocalModel,
        res,
        contextConfig: resolved.config,
        contextWarnings: resolved.warnings,
      });
    } catch (err) {
      console.error('Chat API error:', errorMessage(err));
      // 把「不支持 tools」这类可诊断的错误说得更具体
      const toolUnsupported = isToolUnsupportedError(err);
      const hint = toolUnsupported
        ? `当前推理服务（${ENGINE_HINTS[engine]?.name || engine}）不支持原生工具调用：${ENGINE_HINTS[engine]?.toolHint || ''}`
        : errorMessage(err);
      if (!res.headersSent) {
        // 5xx 契约：error 中文 + CHAT_* code + detail（原始报错摘要）
        res.status(500).json(toolUnsupported
          ? serverErrorBody(err, 'CHAT_TOOL_UNSUPPORTED', hint)
          : serverErrorBody(err, 'CHAT_COMPLETION_FAILED', '对话生成失败'));
      } else { res.write(`data: ${JSON.stringify({ error: hint })}\n\n`); res.end(); }
    }
  });

  /**
   * 重跑单步工具（失败步骤的「重试」按钮用）。
   *
   * 为什么不走对话：用户只是想把失败的那一条命令再跑一次，让模型重新组织
   * 一次回答既慢又费 token（还会引入新的不确定性）。这里直接调用同一个工具执行器。
   *
   * 安全边界：**只允许只读工具**。写/危险操作必须走对话里的确认流程 ——
   * 否则前端一个按钮就能绕过 `tool_confirm` 闸门，那是真安全漏洞。
   */
  router.post('/api/chat/tool-retry', async (req, res) => {
    const { tool, args } = req.body || {};
    if (!tool || typeof tool !== 'string') return res.status(400).json({ error: 'tool required' });
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
      return res.status(400).json({ error: 'args 必须是对象' });
    }
    const known = ASSISTANT_TOOLS.find(t => t.function?.name === tool);
    if (!known) return res.status(400).json({ error: `未知工具: ${tool}` });
    const risk = classifyToolRisk(tool, args || {});
    if (risk.risk !== 'read') {
      return res.status(403).json({
        error: '这一步会修改系统状态（写操作/危险操作），需要走对话里的确认流程',
        risk: risk.risk,
        reason: risk.reason,
      });
    }
    const startedAt = Date.now();
    try {
      const result = await executeAssistantTool(tool, args || {});
      res.json({ result, durationMs: Date.now() - startedAt });
    } catch (err) {
      res.status(500).json({
        ...serverErrorBody(err, 'CHAT_TOOL_RETRY_FAILED', '工具重跑失败'),
        durationMs: Date.now() - startedAt,
      });
    }
  });

  return router;
}
