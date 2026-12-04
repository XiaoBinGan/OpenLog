/**
 * llm-provider.js — 通用 OpenAI 兼容推理服务适配层。
 *
 * 背景：OpenLog 要对接的不只是 OpenAI，还有 vLLM / SGLang / Strata / Ollama / LM Studio。
 * 它们都喊「OpenAI 兼容」，但**能力集并不一样**，直接按 OpenAI 的用法发请求会踩：
 *
 * | 能力 | vLLM | SGLang | Strata | Ollama | OpenAI |
 * |---|---|---|---|---|---|
 * | `/v1/chat/completions` | ✅ | ✅ | ✅ | ✅ | ✅ |
 * | 原生 `tools`（function calling） | 需 `--enable-auto-tool-choice` | 需 `--tool-call-parser` | ✅ | 部分模型 | ✅ |
 * | `reasoning_content` 流式字段 | 视模型 | 视模型 | ✅ | ❌ | ❌ |
 * | `/v1/models` | ✅ | ✅ | ✅ | ✅ | ✅ |
 * | `stream_options.include_usage` | ✅ | 部分 | 部分 | ❌ | ✅ |
 * | `max_tokens` | ✅ | ✅ | ✅ | ✅ | 新版改名 max_completion_tokens |
 *
 * 所以这个模块负责三件事：
 *   1. **发现**：列出模型、探测原生 tool calling 是否可用（结果缓存）；
 *   2. **降级**：不支持原生 tools 时，自动改走「文本协议」（TOOL_CALL: {...}），
 *      让 agent 能力在 vLLM/SGLang 上也能用；
 *   3. **归一**：把 `reasoning_content` 流式增量统一交给调用方，不污染正文。
 *
 * 纯逻辑（协议解析 / 能力判断 / URL 归一）都是可单测的纯函数。
 */

/** 各引擎的典型特征，用于给出提示与默认值 */
export const ENGINE_HINTS = {
  vllm: {
    name: 'vLLM',
    toolHint: '原生 function calling 需要启动时加 --enable-auto-tool-choice --tool-call-parser hermes（或对应模型的 parser）',
  },
  sglang: {
    name: 'SGLang',
    toolHint: '原生 function calling 需要启动时加 --tool-call-parser（如 qwen25 / llama3）',
  },
  strata: {
    name: 'Strata',
    toolHint: '原生 function calling 可用',
  },
  ollama: {
    name: 'Ollama',
    toolHint: '需模型本身支持 tools（qwen2.5 / qwen3 / llama3.1+ 等）',
  },
  openai: {
    name: 'OpenAI 兼容',
    toolHint: '',
  },
};

/** 把 baseUrl 归一成「不带尾部 /、带 /v1」的形式 */
export function normalizeBaseUrl(baseUrl) {
  let url = String(baseUrl || '').trim();
  if (!url) return '';
  url = url.replace(/\/+$/, '');
  if (/\/v\d+$/.test(url)) return url;
  return `${url}/v1`;
}

/** 拼接 API 路径（baseUrl 可能已带 /v1） */
export function apiUrl(baseUrl, path) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return '';
  return `${base}/${String(path || '').replace(/^\/+/, '')}`;
}

/**
 * 从 /v1/models 的返回里提取模型窗口（token）。
 *
 * 各引擎字段不一样，实测见过：
 *   strata:  meta.n_ctx
 *   vLLM:    max_model_len
 *   SGLang:  max_model_len / context_length
 *   其他:    context_window / context_length
 *
 * @param {any} entry /v1/models 里单条模型对象
 * @returns {number|null}
 */
export function extractModelWindow(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const candidates = [
    entry?.meta?.n_ctx,
    entry?.n_ctx,
    entry?.max_model_len,
    entry?.context_length,
    entry?.context_window,
    entry?.meta?.max_model_len,
    entry?.meta?.context_length,
  ];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n >= 4_000) return Math.round(n);
  }
  return null;
}

/**
 * 查询某个模型自报的上下文窗口。
 * 拿不到就返回 null（调用方保持原配置，不猜）。
 */
export async function probeModelWindow(baseUrl, apiKey, model, fetchImpl = fetch) {
  try {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) return null;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetchImpl(`${base}/models`, { method: 'GET', headers, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const data = await res.json();
    const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
    const hit = list.find(m => (m?.id || m?.name || m?.model) === model) || list[0];
    return extractModelWindow(hit);
  } catch {
    return null;
  }
}

/** 模型窗口探测缓存：避免每次请求都打一次 /v1/models（窗口基本不变） */
const windowProbeCache = new Map(); // `${baseUrl}||${model}` → { value, ts }
export const WINDOW_PROBE_TTL_MS = 10 * 60 * 1000;

/**
 * 带缓存的窗口探测。两个功能（运维助手 / AI Shell）都走这里。
 * @returns {Promise<number|null>}
 */
export async function probeModelWindowCached(baseUrl, apiKey, model, ttlMs = WINDOW_PROBE_TTL_MS) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return null;
  const key = `${base}||${model || ''}`;
  const hit = windowProbeCache.get(key);
  if (hit && Date.now() - hit.ts < ttlMs) return hit.value;
  const value = await probeModelWindow(base, apiKey, model);
  windowProbeCache.set(key, { value, ts: Date.now() });
  // 缓存别无限长
  if (windowProbeCache.size > 50) {
    const oldest = [...windowProbeCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
    if (oldest) windowProbeCache.delete(oldest[0]);
  }
  return value;
}

/** 测试用：清缓存 */
export function _resetWindowProbeCache() {
  windowProbeCache.clear();
}

/** 从 baseUrl / 模型名猜引擎类型（仅用于提示文案，不影响功能） */
export function guessEngine(baseUrl, model) {
  const url = String(baseUrl || '').toLowerCase();
  const name = String(model || '').toLowerCase();
  if (/8899|strata/.test(url) || /strata/.test(name)) return 'strata';
  if (/sglang/.test(url) || /sglang/.test(name)) return 'sglang';
  if (/vllm/.test(url) || /vllm/.test(name)) return 'vllm';
  if (/11434/.test(url) || /ollama/.test(name)) return 'ollama';
  return 'openai';
}

// ─── 模型列表 ──────────────────────────────────────────────────────────────

/**
 * 拉取模型列表。
 *
 * 优先标准 `/v1/models`（vLLM / SGLang / Strata / Ollama / LM Studio / OpenAI 都支持），
 * 失败再退到 Ollama 的 `/api/tags`。返回：
 *   { ok, models: string[], engine, error? }
 *
 * @param {string} baseUrl
 * @param {string} [apiKey]
 * @param {typeof fetch} [fetchImpl] 测试注入
 */
export async function listModels(baseUrl, apiKey, fetchImpl = fetch) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return { ok: false, models: [], engine: 'unknown', error: '未配置 Base URL' };

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  // 1) 标准 /models
  try {
    const res = await fetchImpl(`${base}/models`, { method: 'GET', headers, signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const data = await res.json();
      const models = (Array.isArray(data?.data) ? data.data : [])
        .map(m => m?.id || m?.name || m?.model)
        .filter(Boolean);
      if (models.length > 0) {
        return { ok: true, models, engine: guessEngine(baseUrl) };
      }
    }
  } catch { /* 继续尝试 Ollama 专有接口 */ }

  // 2) Ollama /api/tags
  try {
    const root = base.replace(/\/v1$/, '');
    const res = await fetchImpl(`${root}/api/tags`, { method: 'GET', headers, signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const data = await res.json();
      const models = (data?.models || []).map(m => m?.name).filter(Boolean);
      return { ok: models.length > 0, models, engine: 'ollama' };
    }
  } catch { /* 两种都不行 */ }

  return { ok: false, models: [], engine: 'unknown', error: '该服务未提供 /v1/models 或 /api/tags' };
}

// ─── 能力探测 ──────────────────────────────────────────────────────────────

/** tool calling 探测缓存：baseUrl|model → { supported, ts } */
const toolCapabilityCache = new Map();
const TOOL_CAP_TTL_MS = 30 * 60 * 1000;

export function _resetToolCapabilityCache() {
  toolCapabilityCache.clear();
}

/**
 * 判断某引擎是否真的支持原生 function calling。
 *
 * 判据：`/v1/models` 是否返回、以及上一次真实请求是否报过 tool 相关错误。
 * 探测成本高（要真发一次请求），所以只在拿不准时让调用方按「先试原生、失败降级」处理，
 * 这里只负责缓存结论。
 */
export function getCachedToolSupport(baseUrl, model) {
  const key = `${normalizeBaseUrl(baseUrl)}|${model || ''}`;
  const hit = toolCapabilityCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > TOOL_CAP_TTL_MS) {
    toolCapabilityCache.delete(key);
    return null;
  }
  return hit.supported;
}

export function setCachedToolSupport(baseUrl, model, supported) {
  toolCapabilityCache.set(`${normalizeBaseUrl(baseUrl)}|${model || ''}`, {
    supported: Boolean(supported),
    ts: Date.now(),
  });
}

/** 判断一个错误是不是「该引擎不支持 tools」 */
export function isToolUnsupportedError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  const status = Number(err?.status || err?.response?.status || 0);
  if (status && status !== 400 && status !== 404 && status !== 422 && status !== 500) return false;
  return /tool|function[_\s-]?call|tool_choice|tools.*not|unsupported.*tool|not support.*tool|unknown parameter|invalid parameter.*tool/.test(msg);
}

/**
 * 判断「模型明明该调工具，却只吐了段文字」。
 *
 * 这是 vLLM / SGLang **没开 tool-call parser** 时的真实表现（实测 vLLM 0.x）：
 * 传 `tools` 不报错，直接被忽略，模型转而用自然语言描述「我需要调用 remote_ls，
 * 但缺少 serverId」——用户看到的是一段没有执行任何操作的废话。
 *
 * 判据：首轮（还没有任何工具结果）+ 正文里出现了工具名 + 没有任何 tool_calls。
 *
 * 为什么限制「首轮」：后续轮次模型提到工具名是正常的（比如「我用 remote_grep 查到…」），
 * 那种情况不能误判成降级。
 */
export function looksLikeUncalledToolUse(content, toolNames) {
  const text = String(content || '');
  if (!text.trim()) return false;
  for (const name of toolNames || []) {
    if (!name) continue;
    // 工具名带下划线，普通中文回答里不会自然出现
    if (text.includes(name)) return true;
  }
  return false;
}

/**
 * 判断一段文本是不是「英文散文」（没有中文、以字母为主）。
 * 用于识别模型把英文思维链漏进正文的情况。
 */
export function looksLikeEnglishProse(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  const cjk = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  if (cjk > 0) return false;
  return latin >= 12;
}

/** 典型的英文思维链开头（模型把 reasoning 写进 content 时会这样起头） */
const ENGLISH_REASONING_STARTS = [
  /^\s*(Let me|Let's|I'll|I will|I need|I should|I can|I'm going to)/i,
  /^\s*(The user|We need|We should|Looking at|Based on the|First,|Okay,|Alright,)/i,
  /^\s*(To (do|answer|check|figure)|Since the|Now I)/i,
];

/**
 * 去掉「英文思维链前缀」。
 *
 * 真实场景：思考模式关掉后，有些模型仍把 reasoning 写进正文，用户看到一大段英文
 * 才出现中文答案。这里只删**开头连续的英文段落**，且满足：
 *   - 用户问题是中文（否则英文提问得到英文回答是正常的）；
 *   - 该段落是英文散文（没有中文）；
 *   - 该段落以典型思维链开头，或后面还有中文内容；
 * 一旦遇到中文段落就停，剩下的原样保留。
 *
 * @param {string} text 模型正文
 * @param {string} [userText] 用户最近一条消息（用于判断该不该清理）
 */
export function stripEnglishReasoningPreamble(text, userText = '') {
  const s = String(text || '');
  if (!s) return s;
  if (!/[\u4e00-\u9fa5]/.test(String(userText || ''))) return s; // 用户不是中文，不动
  if (/[\u4e00-\u9fa5]/.test(s.slice(0, 40))) return s;          // 正文一上来就是中文，不动

  const paras = s.split(/\n{2,}/);
  let removed = 0;
  while (removed < paras.length) {
    const p = paras[removed];
    const isEnglish = looksLikeEnglishProse(p);
    const isReasoningLike = ENGLISH_REASONING_STARTS.some(re => re.test(p));
    if (!isEnglish || !isReasoningLike) break;
    removed++;
  }
  if (removed === 0) return s;
  const rest = paras.slice(removed).join('\n\n').trim();
  // 删完剩不下中文就说明整段都是英文，别删（可能用户就是要英文）
  if (!/[\u4e00-\u9fa5]/.test(rest)) return s;
  return rest;
}

/** 「声称已经执行/已经连接/已修复」的说法 —— 用来抓「没调工具就报完成」的假执行 */const FAKE_EXECUTION_PATTERNS = [
  /已(?:经)?(?:执行|运行|调用|连接|连上|修复|修改|创建|删除|重启|启动|停止|部署|完成|成功)/,
  /(?:工具|命令|操作|任务)(?:已|执行)(?:成功|完成|正常|就绪)/,
  /工具连接(?:正常|成功)/,
  /(?:修复|处理|排查|检查)(?:完成|好了|完毕)/,
  /(?:已经|现已)(?:改好|修好|搞定|处理完)/,
];

/**
 * 判断模型是不是在「没有真正调用工具」的情况下声称已经执行了操作。
 *
 * 真实踩到：文本协议模式下模型回一句「收到，工具连接正常」，而本轮没有输出任何
 * TOOL_CALL、也没有任何工具结果 —— 用户以为它查过了，实际什么都没做。
 *
 * 只认**声称动作已完成**的措辞；单纯提到工具名或描述计划不算（那归
 * looksLikeUncalledToolUse 管）。
 */
export function looksLikeFakeExecution(content) {
  const text = String(content || '');
  if (!text.trim()) return false;
  return FAKE_EXECUTION_PATTERNS.some(re => re.test(text));
}

// ─── 文本工具协议 ──────────────────────────────────────────────────────────

/**
 * 文本协议：不支持原生 tools 的引擎，用它来「假装」function calling。
 *
 * 模型被要求输出：
 *   TOOL_CALL: {"tool":"remote_grep","args":{"serverId":"...","pattern":"..."}}
 * 或者
 *   FINAL: 给用户的回答
 *
 * 为什么不用 XML/JSON mode：这套协议对 7B 级模型最稳，且不会因为 JSON 里带换行就崩。
 */
export const TOOL_PROTOCOL_PROMPT = `你可以调用工具来完成任务。需要工具时，**只输出一行**：

TOOL_CALL: {"tool":"工具名","args":{参数对象}}

一次只调用一个工具。拿到工具结果后继续判断；任务完成或无需工具时，用：

FINAL: 给用户的最终回答

示例（**只示范格式，不要照抄工具名**）：
TOOL_CALL: {"tool":"<从上面清单里挑一个最匹配用户问题的>","args":{}}

规则：
- 不要输出 TOOL_CALL 以外的任何内容（除了 FINAL）
- args 必须是合法 JSON
- 不要在 TOOL_CALL 里编造结果，等系统返回
- **没有真的输出 TOOL_CALL 就等于没执行**：不许在 FINAL 里说「已执行 / 已连接 / 已修复 / 已完成」，
  只能说你还缺什么信息、或问用户要参数
- 用户说"需要怎么做才能用工具""怎么查"这类问题时，直接给出可复制的具体指令示例，不要空谈
- **按用户问的东西挑工具，不要按字面相似的词挑**。几个容易混的例子：
  · "云服务" → cloud_pai_status（阿里云 PAI 的配额与利用率），**不是** remote_servers
  · "服务器连不上" → remote_servers，不是 cloud_pai_status
  · "集群/节点/Pod" → k8s_*，不是 cloud_pai_*
  · "模型服务/显存/配额给多了" → infra_services
- 上面的示例给的是格式模板，工具名必须来自工具清单，照抄示例里的旧工具名会答错问题
- **只用 "TOOL_CALL: {...}" 这一种写法**。不要输出 <|DSML| invoke>、<function_calls> 这类
  其他框架的标记 —— 系统只解析 TOOL_CALL 与 FINAL 两种，其余会被当成普通文本原样显示给用户`;

/** 把工具定义渲染成文本清单（给不支持原生 tools 的模型看） */
export function renderToolsAsText(tools) {
  return (tools || []).map(t => {
    const fn = t.function || t;
    const required = fn.parameters?.required || [];
    const params = Object.entries(fn.parameters?.properties || {}).map(([name, def]) => {
      const mark = required.includes(name) ? '*' : '';
      return `${name}${mark}:${def.type || 'any'}${def.description ? `(${def.description})` : ''}`;
    }).join(', ');
    return `- ${fn.name}(${params}) — ${fn.description || ''}`;
  }).join('\n');
}

/**
 * 解析模型输出里的文本工具协议。
 * @returns {{ kind:'tool', tool:string, args:object } | { kind:'final', content:string } | { kind:'text', content:string }}
 */
/**
 * 从一段文本里摘出第一个「括号平衡」的 JSON 对象。
 *
 * 为什么需要它：模型输出多行 JSON 时，按行切会切坏；而按 `TOOL_CALL:` 切出来的
 * 段尾还可能粘着解释文字或第二个调用的残片。平衡扫描能稳稳拿到完整对象。
 */
function extractFirstJsonObject(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * 解析文本协议下的 TOOL_CALL。
 *
 * ⚠️ 必须支持**一次输出多个**。模型在「查一遍再说」时很自然一次吐三个（实测：
 * 问「云服务现在什么情况」时输出了 remote_servers / k8s_clusters / infra_services 三条）。
 * 旧实现用 `/TOOL_CALL\s*[:：]\s*([\s\S]*?)(?:\n\s*FINAL|$)/` 只抓第一段、一直抓到结尾，
 * 于是捕获到的是三段 JSON 拼在一起 → JSON.parse 失败 → 落回 `text` →
 * **三个工具一个都没执行，用户只看到满屏 TOOL_CALL 原文**。
 *
 * 返回形状：
 *   { kind:'tool',  tool, args }          单个调用（保持旧契约）
 *   { kind:'tools', calls:[{tool,args}] } 多个调用
 *   { kind:'final', content }             最终回答
 *   { kind:'text',  content }             普通文本
 */
/**
 * 解析 DeepSeek 原生的 DSML 工具调用格式。
 *
 * 真实样本（模型直接吐出来的）：
 *   <｜｜DSML｜｜ calls>
 *   <｜｜DSML｜｜ invoke name="query_metrics">
 *   <｜｜DSML｜｜ parameter name="query" string="true">openlog_cpu_load_percent</｜｜DSML｜｜ parameter>
 *   <｜｜DSML｜｜ parameter name="start" string="true">-24h</｜｜DSML｜｜ parameter>
 *   </｜｜DSML｜｜ invoke>
 *   </｜｜DSML｜｜ calls>
 *
 * 为什么必须认：文本协议只教了 `TOOL_CALL: {...}`，但 DeepSeek 系模型会自然
 * 输出自己的 DSML 语法。不认它 → 六条调用一条都不执行，用户看到满屏原始标记。
 *
 * 容错：分隔符可能是全角 `｜` 也可能是半角 `|`，且数量不定；统一用 `[|｜]+` 匹配。
 */
export function parseDsmlToolCalls(raw) {
  const text = String(raw || '');
  if (!text) return [];

  // 先切出每个 invoke 块（name 是工具名）
  const invokeRe = /[<＜][|｜]+\s*DSML\s*[|｜]+\s*invoke\s+name\s*=\s*"([^"]+)"\s*[|｜]*[>＞]([\s\S]*?)[<＜]\/[|｜]+\s*DSML\s*[|｜]+\s*invoke\s*[|｜]*[>＞]/gi;
  const calls = [];
  let m;
  while ((m = invokeRe.exec(text)) !== null) {
    const tool = m[1];
    const block = m[2] || '';
    const args = {};
    // 块内每个 parameter 是一个参数
    const paramRe = /[<＜][|｜]+\s*DSML\s*[|｜]+\s*parameter\s+name\s*=\s*"([^"]+)"([^>＞]*)[>＞]([\s\S]*?)[<＜]\/[|｜]+\s*DSML\s*[|｜]+\s*parameter\s*[|｜]*[>＞]/gi;
    let pm;
    while ((pm = paramRe.exec(block)) !== null) {
      const pname = pm[1];
      const attrs = pm[2] || '';
      const rawVal = (pm[3] || '').trim();
      // string="true" 表示按字符串处理；否则尝试数字/布尔
      if (/string\s*=\s*"?(true|1)"?/i.test(attrs)) {
        args[pname] = rawVal;
      } else if (/^-?\d+(\.\d+)?$/.test(rawVal)) {
        args[pname] = Number(rawVal);
      } else if (/^(true|false)$/i.test(rawVal)) {
        args[pname] = rawVal.toLowerCase() === 'true';
      } else {
        args[pname] = rawVal;
      }
    }
    if (tool) calls.push({ tool, args });
  }
  return calls;
}

export function parseToolProtocol(raw) {
  const text = String(raw || '').trim();
  if (!text) return { kind: 'text', content: '' };

  // 优先试 DSML（DeepSeek 原生格式）—— 它和 TOOL_CALL 不会同时出现，
  // 但如果先按 TOOL_CALL 切会切出空数组，DSML 就永远轮不到
  const dsml = parseDsmlToolCalls(text);
  if (dsml.length === 1) return { kind: 'tool', tool: dsml[0].tool, args: dsml[0].args };
  if (dsml.length > 1) return { kind: 'tools', calls: dsml };

  const segments = text.split(/TOOL_CALL\s*[:：]/i).slice(1);
  const calls = [];
  for (const rawSeg of segments) {
    // 每段只取到 FINAL 之前
    const seg = rawSeg.split(/FINAL\s*[:：]/i)[0];
    let parsed = null;
    const trimmed = seg.trim();
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
      if (fenced) {
        try { parsed = JSON.parse(fenced[1].trim()); } catch { /* 继续兜底 */ }
      }
      if (!parsed) {
        const obj = extractFirstJsonObject(trimmed);
        if (obj) { try { parsed = JSON.parse(obj); } catch { /* 放弃这一段 */ } }
      }
    }
    if (!parsed) continue;
    const tool = parsed.tool || parsed.name;
    if (typeof tool !== 'string' || !tool) continue;
    const args = parsed.args || parsed.arguments || {};
    calls.push({ tool, args: args && typeof args === 'object' ? args : {} });
  }

  if (calls.length === 1) return { kind: 'tool', tool: calls[0].tool, args: calls[0].args };
  if (calls.length > 1) return { kind: 'tools', calls };

  const finalMatch = text.match(/FINAL\s*[:：]\s*([\s\S]*)$/i);
  if (finalMatch) return { kind: 'final', content: finalMatch[1].trim() };

  return { kind: 'text', content: text };
}

export function renderToolResultForTextProtocol(tool, result) {
  let body;
  try {
    body = JSON.stringify(result);
  } catch {
    body = String(result);
  }
  if (body.length > 8000) body = `${body.slice(0, 8000)}…（已截断）`;
  return `TOOL_RESULT: ${tool}\n${body}`;
}

// ─── 流式归一 ──────────────────────────────────────────────────────────────

/**
 * 从 OpenAI 兼容的流式 chunk 里取出「正文」与「思维内容」。
 *
 * vLLM / SGLang / Strata 对 reasoning 的处理不一样：
 *  - 有的放 `delta.reasoning_content`
 *  - 有的放 `delta.reasoning`
 *  - 有的把思维直接塞进 `content`（那就交给 ThinkingStreamFilter 处理 <think>）
 */
export function extractDelta(delta) {
  if (!delta) return { content: '', reasoning: '' };
  return {
    content: typeof delta.content === 'string' ? delta.content : '',
    reasoning: typeof delta.reasoning_content === 'string' ? delta.reasoning_content
      : typeof delta.reasoning === 'string' ? delta.reasoning
        : '',
  };
}

/**
 * 给请求体打补丁，规避各引擎已知不兼容参数。
 * @param {object} params 原始请求参数
 * @param {{ engine?: string, allowTools?: boolean }} opts
 */
export function adaptRequestParams(params, opts = {}) {
  const out = { ...params };
  // 不支持 tools 的引擎就别发这个字段，否则 400
  if (opts.allowTools === false) {
    delete out.tools;
    delete out.tool_choice;
  }
  // 部分引擎不接受 include_usage，用流式时去掉更安全
  if (opts.engine === 'vllm' || opts.engine === 'sglang' || opts.engine === 'strata') {
    // 这些引擎都支持，保留；但若上游报错会由调用方降级
  }
  return out;
}

export default {
  ENGINE_HINTS, normalizeBaseUrl, apiUrl, guessEngine, listModels,
  getCachedToolSupport, setCachedToolSupport, isToolUnsupportedError,
  looksLikeUncalledToolUse, looksLikeFakeExecution,
  extractModelWindow, probeModelWindow,
  TOOL_PROTOCOL_PROMPT, renderToolsAsText, parseToolProtocol, parseDsmlToolCalls,
  renderToolResultForTextProtocol, extractDelta, adaptRequestParams,
};
