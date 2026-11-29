/**
 * routes/logs.js — 日志查询、持久化历史与 AI 分析/修复
 *
 * 从 server/index.js 抽出。需要 index.js 的模块级状态，通过工厂函数注入：
 *   logs           —— 内存中的实时日志环形缓冲（index.js 的 saveLog() 写入，上限 10000）
 *   ensureSettings —— 读取当前生效配置（AI 分析的 apiKey/baseUrl/model）
 *   broadcast      —— 向所有 WS 客户端推送（同一路由用）
 *
 * 关于 `saveLog`：index.js 仍会注入它（采集链路走它），但 `/api/logs/generate-sample`
 * 已改成**批量写**（见 bulkPrependLogs / broadcastLogShards），不再逐条调用 ——
 * 那里的「逐条 saveLog + 逐条 broadcast」正是 P3-4 的写放大来源。因此本文件不取这个注入。
 *
 * 数据库访问直接 import db 层；不引用 index.js 的其它内部符号。
 */
import express from 'express';
import { errorMessage } from '../errors.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { getDb, listLogRecords } from '../db/index.js';
import { isDemoMode, DEMO_DISABLED, demoJson } from '../demo/mode.js';
import * as demoFixtures from '../demo/fixtures.js';
import * as demoObservability from '../demo/fixtures-observability.js';

/**
 * 把 query 里的数字参数收敛成「一定合法」的整数。
 *
 * 背景（243 生产报告 P1-1）：这里原来直接 `parseInt(req.query.limit)`，
 * `?limit=abc` → NaN → 一路作为 LIMIT 参数进 SQL：
 *   · SQLite：`500 {"error":"datatype mismatch"}`
 *   · Postgres：`500 {"error":"invalid input syntax for type bigint: \"NaN\""}`
 *     （错误还会进 PG 日志）
 *
 * 规则与 routes/monitor.js 的 `/api/monitor/history` 完全一致：
 *   · 缺失 / 非数字 → 回退默认值（**不**返回 400，前端轮询不能被打断）
 *   · 越过边界 → 截断到 [min, max]（limit 最小 1、上限 5000）
 *
 * 负数的处理也和上面一致：`limit=-1` 不是「非法」而是「越界」，截成 1，
 * 避免 `LIMIT -1` 在部分驱动里变成「不限量」。
 *
 * @param {unknown} value    原始 query 值（可能是字符串/数组/undefined）
 * @param {number} fallback  缺失或非数字时的默认值
 * @param {{ min?: number, max?: number }} [bounds]
 * @returns {number} 一定落在 [min, max] 内的整数
 */
export function intParam(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  // query 里同名参数重复出现时 express 给的是数组，`parseInt(['1','2'])` = 1，
  // 行为与取第一个值一致，不需要额外分支。
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

/**
 * 把 query 里的时间参数转成「秒级时间戳」，解析不出来就返回 null。
 *
 * 原来直接 `Math.floor(new Date(x).getTime() / 1000)`：`?startDate=abc` → NaN，
 * `r.timestamp >= NaN` 恒为 false，用户看到的是「空列表」而不是「参数写错了」。
 * 这里改成「算不出时间就当没传」，回退到不过滤（与 limit 的处理态度一致）。
 */
export function timestampParam(value) {
  if (!value) return null;
  const ts = Math.floor(new Date(value).getTime() / 1000);
  return Number.isFinite(ts) ? ts : null;
}

// ─── 5xx 错误契约（P2-6 在本路由的落地）──────────────────────────────
/**
 * `error` 是给前端 toast 的中文文案，`code` 是给程序判断的稳定标识，
 * `detail` 是 `errorMessage(err)` 的**摘要**：单行、≤200 字、绝不含 stack。
 *
 * 为什么 5xx 还要带 detail：全项目 86 处 `{ error: err.message }` 的教训是
 * 「什么都不给」会让排查成本爆炸；但把 stack / SQL / 文件路径直接回给调用方同样不行，
 * 所以只回一句摘要（真正的堆栈留在服务端日志里）。
 */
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
 * 5xx 响应体：`{ error, code, detail? }`。状态码由调用方决定，这里只拼 body。
 * @param {unknown} err  原始异常
 * @param {string} code  稳定标识（`LOGS_*`）
 * @param {string} error 中文可读文案
 */
export function serverErrorBody(err, code, error) {
  const body = { error, code };
  const detail = summarizeErrorDetail(err);
  if (detail) body.detail = detail;
  return body;
}

/**
 * generate-sample 单次最多生成多少条。
 *
 * 这个接口是演示按钮的后端，但一次性写缓冲 + 逐条推 WS + 逐条入库，
 * 所以即使「只是演示」也必须封顶：1000 条足够演示出分页/滚动的效果，
 * 再往上就只是拿演示接口当内存/DB/WS 的压力源用。
 */
export const SAMPLE_COUNT_MAX = 1000;
/** 未传 count 时的「演示感」条数区间（含两端）：沿用原来写死的随机 5–14 条。 */
const SAMPLE_COUNT_RANDOM_MIN = 5;
const SAMPLE_COUNT_RANDOM_MAX = 14;

/**
 * 解析 generate-sample 的 `count`（243 生产报告 P3-4：传了 count 却被完全忽略）。
 *
 * 规则（body 优先于 query）：
 *   · 整数 1–1000 → 原样使用
 *   · > 1000 → 截断到 SAMPLE_COUNT_MAX，并返回 truncated: true（让调用方知道少给了）
 *   · 缺失 / 非整数 / ≤ 0 → 回退随机 5–14（演示语义：不传就随机）
 *
 * 两个刻意的取舍：
 *   1. **不返回 400**。这与本文件 intParam 的态度一致：演示接口的参数写错应该
 *      仍然给出可看的数据，而不是把「点一下看效果」变成错误页。
 *   2. body 里给了 count 但非法时**不回头读 query**。`body 优先` 指的是「以哪个为准」，
 *      不是「哪个能用用哪个」；否则 `{count:'abc'}` + `?count=500` 会静默生成 500 条，
 *      与调用方实际配置完全脱节，排查时更难看出自己传错了。
 *
 * @param {unknown} bodyValue  req.body?.count
 * @param {unknown} queryValue req.query?.count
 * @returns {{ count: number, truncated: boolean, requested: number | null }}
 *   requested = 调用方明确请求的条数（未传/非法时为 null）
 */
export function sampleCountParam(bodyValue, queryValue) {
  const pick = (v) => (Array.isArray(v) ? v[0] : v); // `?count=1&count=2` → 取第一个，与 intParam 一致
  const rawBody = pick(bodyValue);
  const rawQuery = pick(queryValue);
  const raw = rawBody !== undefined && rawBody !== null ? rawBody : rawQuery;

  const randomCount = () =>
    Math.floor(Math.random() * (SAMPLE_COUNT_RANDOM_MAX - SAMPLE_COUNT_RANDOM_MIN + 1)) +
    SAMPLE_COUNT_RANDOM_MIN;
  const fallback = () => ({ count: randomCount(), truncated: false, requested: null });

  if (raw === undefined || raw === null) return fallback();
  if (typeof raw === 'string' && raw.trim() === '') return fallback();

  // 只接受「整数」：`parseInt('5abc')` = 5，会把笔误当合法值，所以字符串走严格正则；
  // 数字型（JSON body 里的 500）直接判 Number.isInteger。
  let parsed;
  if (typeof raw === 'number') {
    parsed = raw;
  } else if (typeof raw === 'string' && /^[+-]?\d+$/.test(raw.trim())) {
    parsed = Number(raw.trim());
  } else {
    return fallback();
  }

  if (!Number.isInteger(parsed) || parsed < 1) return fallback();
  if (parsed > SAMPLE_COUNT_MAX) {
    return { count: SAMPLE_COUNT_MAX, truncated: true, requested: parsed };
  }
  return { count: parsed, truncated: false, requested: parsed };
}

// ─── generate-sample 的批量写（P3-4 写放大）────────────────────────────
/**
 * 内存环形缓冲上限。**必须与 index.js 的 saveLog() 一致**（那边是
 * `logs.unshift(log); if (logs.length > 10000) logs.pop();`）：
 * 批量路径自己维护上限，两处写成不同数字会让「日志页最多显示多少条」随入口而变。
 */
export const LOG_BUFFER_MAX = 10000;

/** 广播分片大小：每片 50 条，片间用 setImmediate 让出事件循环 */
export const BROADCAST_SHARD_SIZE = 50;

/**
 * 把 entries 按「最新在前」一次性并入内存缓冲，返回并入后的长度。
 *
 * 语义必须与逐条 `logs.unshift(log)` 完全等价：`[e1,e2,e3]` 逐条 unshift 的结果是
 * `[e3,e2,e1, ...旧的]`，即「生成顺序的**逆序**在前，最老的留在末尾」。
 *
 * 为什么不逐条 unshift：unshift 每次都要把已有元素整体后移，缓冲满载（10000）时
 * count=1000 就是 1000 × 10000 次元素搬移 —— 这是 O(n²) 写放大，CPU 尖峰的来源。
 * 这里先算出最终数组（一次 concat，O(n)），再**原地**写回同一个数组对象：
 * index.js 注入的就是这个引用，所以不能改成 `logs = next`（那样两边就断了）。
 *
 * @param {Array} buffer   注入的内存缓冲（原地修改）
 * @param {Array} entries  按生成顺序排列的新日志（entries[0] 最旧）
 * @returns {number} 并入后的缓冲长度（≤ LOG_BUFFER_MAX）
 */
export function bulkPrependLogs(buffer, entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return buffer.length;
  // 逆序 + 拼接 + 截断：一次算完最终形状，不再逐条搬数组
  const next = list.slice().reverse().concat(buffer).slice(0, LOG_BUFFER_MAX);
  // 原地覆盖：`buffer.splice(0, len, ...next)` 会摊开上万个实参（有引擎实参上限风险），
  // 改成「长度归零 + 分块 push」——仍然是 O(n) 一次写入，不会触发 O(n²)。
  buffer.length = 0;
  for (let i = 0; i < next.length; i += 512) {
    buffer.push(...next.slice(i, i + 512));
  }
  return buffer.length;
}

/**
 * 把 entries 切成每片 size 条（最后一片可能不足）。纯函数，便于单测。
 * @param {Array} entries
 * @param {number} [size]
 * @returns {Array<Array>}
 */
export function shardEntries(entries, size = BROADCAST_SHARD_SIZE) {
  const list = Array.isArray(entries) ? entries : [];
  const step = Number.isInteger(size) && size > 0 ? size : BROADCAST_SHARD_SIZE;
  const shards = [];
  for (let i = 0; i < list.length; i += step) shards.push(list.slice(i, i + step));
  return shards;
}

/**
 * 分片广播：每片逐条 `broadcast({ type:'log', data: entry })`。
 *
 * 单条消息格式**保持不变**（前端按 `type === 'log'` 逐条渲染，不需要改），
 * 变的是节奏：第一片同步发出（请求路径上立即可见），之后每片之间用 `setImmediate`
 * 让出事件循环 —— 否则 1000 条同步 broadcast 会把 WS 写缓冲打满、把事件循环卡住。
 *
 * @param {Array} entries               按生成顺序排列的新日志
 * @param {(msg: object) => void} broadcast  注入的广播函数
 * @param {(fn: Function) => unknown} [schedule] 可注入的调度器（测试用，默认 setImmediate）
 * @returns {number} 实际广播的条数
 */
export function broadcastLogShards(entries, broadcast, schedule = (fn) => setImmediate(fn)) {
  const shards = shardEntries(entries);
  let index = 0;
  const flush = () => {
    const shard = shards[index++];
    if (!shard) return;
    for (const entry of shard) broadcast({ type: 'log', data: entry });
    if (index < shards.length) schedule(flush);
  };
  flush();
  return Array.isArray(entries) ? entries.length : 0;
}

export default function createLogsRouter({
  logs,
  ensureSettings,
  broadcast,
  /**
   * 批量副作用入口（持久化 + ERROR 自动分析），由 server/index.js 注入。
   * 缺省时 generate-sample 只写内存缓冲与广播 —— 老调用方（测试/嵌入）不需要改。
   */
  saveLogBatch,
}) {
  const router = express.Router();

  // ─── 演示模式（OPENLOG_DEMO=1）───────────────────────────────────────
  // 数据只来自 server/demo/fixtures-observability.js 与 server/demo/fixtures.js
  // （都是命名空间导入，导出缺失不会在链接阶段崩整条路由）。
  // 关闭演示模式时下面的分支都不会进，原有逻辑保持原样。

  /**
   * 取一份演示数据。
   * 先在 fixtures-observability.js 里找，再回落到 fixtures.js —— 两个文件由不同的
   * 人并行维护，日志页/TSDB 面板的数据在 observability 里，其余在 fixtures.js。
   * 任何一边缺失或抛错都只是把这个端点降级为空，不会让整条路由 500。
   */
  function demoValue(name, ...args) {
    const fn = demoObservability[name] || demoFixtures[name];
    if (typeof fn !== 'function') return undefined;
    try {
      return fn(...args);
    } catch (err) {
      console.warn(`[demo] ${name} 调用失败:`, errorMessage(err));
      return undefined;
    }
  }

  /**
   * 把演示 fixture 的返回值收敛成 `{ logs, total, ... }`。
   * fixture 形状写错（或缺失）时前端应该看到空列表 + 0，而不是 500 或 undefined.logs。
   */
  function demoLogPage(data, empty) {
    if (data && Array.isArray(data.logs)) return demoJson(data);
    return demoJson(empty);
  }

// Get logs
router.get('/api/logs', (req, res) => {
  const { level, source, search } = req.query;

  // 演示模式：内存环形缓冲里通常只有启动那两行，读它等于演示空白。
  // 过滤/分页语义由 fixture 内部按真实实现的顺序与规则复刻（level → source →
  // search → total → slice），所以这里不做任何二次处理。
  //
  // 注意：这里故意传**原始 query 值**（fixture 自己 parseInt，且它按旧语义
  // 「NaN → 空页」实现，由 demo-observability.test.js 钉住）。本文件只收敛
  // 真实分支的参数 —— 演示数据是另一套 fixture，改它属于另一处改动范围。
  if (isDemoMode()) {
    return res.json(demoLogPage(
      demoValue('demoLogEntries', {
        level,
        source,
        search,
        limit: req.query.limit ?? 100,
        offset: req.query.offset ?? 0,
      }),
      { logs: [], total: 0 },
    ));
  }

  // 真实分支：与 /api/logs/history 同一套规则 —— 非法回退默认值，
  // limit 最小 1、上限 5000；原来 `slice(parseInt(offset), parseInt(offset) + parseInt(limit))`
  // 在 `?limit=abc` 时得到 `slice(NaN, NaN)` → 永远空列表，看起来像「日志丢了」。
  const limit = intParam(req.query.limit, 100, { min: 1, max: 5000 });
  const offset = intParam(req.query.offset, 0, { min: 0 });

  let result = [...logs];

  if (level) {
    result = result.filter(log => log.level === level);
  }

  if (source) {
    result = result.filter(log => log.source === source);
  }

  if (search) {
    const searchLower = search.toLowerCase();
    result = result.filter(log => log.message.toLowerCase().includes(searchLower));
  }

  const total = result.length;
  result = result.slice(offset, offset + limit);

  res.json({ logs: result, total });
});

// 获取持久化历史日志（从数据库）
router.get('/api/logs/history', async (req, res) => {
  const { machine_id, severity, startDate, endDate } = req.query;
  // 与 routes/monitor.js `/api/monitor/history` 同一套规则：先 parse，再判有限性，
  // 非法/缺失回退默认值，上限 5000、最小 1。**不回 400** —— 前端 30 秒轮询
  // 不该因为参数写错就断流，回退默认值能直接恢复。
  const limit = intParam(req.query.limit, 200, { min: 1, max: 5000 });
  const offset = intParam(req.query.offset, 0, { min: 0 });

  // 演示模式：不读库（演示机多半没开日志持久化，表是空的）。
  // 返回形状与真实分支完全一致：{ logs, total, source: 'database' } + demo 标记。
  if (isDemoMode()) {
    return res.json(demoLogPage(
      demoValue('demoLogHistory', { machine_id, severity, limit, offset, startDate, endDate }),
      { logs: [], total: 0, source: 'database' },
    ));
  }

  try {
    const records = await listLogRecords({ machine_id, severity, limit, offset });
    
    // 可选：按时间范围过滤（解析不出时间就当没传，不能变成「恒空列表」）
    let filtered = records;
    const startTs = timestampParam(startDate);
    const endTs = timestampParam(endDate);
    if (startTs !== null) {
      filtered = filtered.filter(r => r.timestamp >= startTs);
    }
    if (endTs !== null) {
      filtered = filtered.filter(r => r.timestamp <= endTs);
    }
    
    res.json({ logs: filtered, total: filtered.length, source: 'database' });
  } catch (err) {
    res.status(500).json(serverErrorBody(err, 'LOGS_HISTORY_FAILED', '读取历史日志失败'));
  }
});

// 清理过期持久化日志
router.delete('/api/logs/history', async (req, res) => {
  // 演示模式：删历史日志是写操作
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const { maxAgeDays } = req.query;
    // 同一套收敛规则：`?maxAgeDays=abc` 回退到配置值，负数不再出现
    // （原来是 `parseInt(x) || 7`，`-5` 会把 cutoff 推到未来 → 清空整表）。
    const defaultDays = intParam(ensureSettings().logPersistenceMaxAge, 7, { min: 1, max: 3650 });
    const days = intParam(maxAgeDays, defaultDays, { min: 1, max: 3650 });
    const cutoffTs = Math.floor(Date.now() / 1000) - days * 86400;
    
    const db = getDb();
    const result = await db.run(`DELETE FROM log_records WHERE timestamp < ?`, cutoffTs);
    
    res.json({ deleted: result.changes, cutoffDate: new Date(cutoffTs * 1000).toISOString() });
  } catch (err) {
    res.status(500).json(serverErrorBody(err, 'LOGS_HISTORY_DELETE_FAILED', '清理历史日志失败'));
  }
});

// Analyze logs with AI
router.post('/api/logs/analyze', async (req, res) => {
  // 演示模式：分析触发（调用 LLM）禁用
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  console.log('[AI] 收到分析请求');
  const { logs: analyzeLogs, prompt } = req.body;
  
  const apiKey = ensureSettings().openaiApiKey;
  const baseUrl = ensureSettings().openaiBaseUrl || 'http://localhost:11434/v1';
  const model = ensureSettings().model || 'qwen3.5:9b';
  console.log('[AI] 配置:', { baseUrl, model, apiKey: apiKey ? '[已设置]' : '[未设置]' });
  
  // 本地模型（Ollama/LM Studio）可能不需要 API Key
  const isLocalModel = baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1') || baseUrl.includes('0.0.0.0');
  
  // 如果 baseUrl 已配置，用户可选择是否需要 API Key
  // 只有未配置 baseUrl 且不是本地模型时才强制要求 API Key
  const baseUrlConfigured = baseUrl && baseUrl !== 'http://localhost:11434/v1';
  if (!apiKey && !isLocalModel && !baseUrlConfigured) {
    return res.status(400).json({ error: 'API Key 未配置。请在设置页面配置 API Key，或使用本地模型。' });
  }
  
  if (!model) {
    return res.status(400).json({ error: '模型未配置。请在设置页面选择模型。' });
  }
  
  try {
    console.log('[AI] 开始调用 API...');
    const OpenAI = (await import('openai')).default;
    const openai = new OpenAI({ 
      apiKey: apiKey || (isLocalModel ? 'ollama' : 'sk-dummy'),  // 本地模型用 ollama，远程用占位符
      baseURL: baseUrl 
    });
    
    const analysisPrompt = prompt || `你是一个专业的运维工程师和日志分析专家。请分析以下日志，找出可能存在的问题并提供修复建议。

请按以下格式输出分析结果：
## 🔍 分析摘要
[简要说明发现了什么问题]

## ⚠️ 发现的问题
1. [问题1描述]
2. [问题2描述]
...

## 💡 修复建议
1. [建议1]
2. [建议2]
...

## 📊 日志统计
- 总日志数: ${analyzeLogs.length}
- ERROR: ${analyzeLogs.filter(l => l.level === 'ERROR').length}
- WARN: ${analyzeLogs.filter(l => l.level === 'WARN' || l.level === 'WARNING').length}
- INFO: ${analyzeLogs.filter(l => l.level === 'INFO').length}

以下是需要分析的日志：
${analyzeLogs.map(l => `[${l.timestamp}] [${l.level}] ${l.message}`).join('\n')}`;

    const response = await openai.chat.completions.create({
      model,
      messages: [{ role: 'user', content: analysisPrompt }],
      temperature: 0.7
    });
    
    let analysisResult = response.choices[0].message.content || '';
    // 过滤思维过程（支持多种格式）
    // 1. XML 标签格式（部分模型）
    analysisResult = analysisResult
      .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
      .replace(/&lt;think\b[^&]*&gt;[\s\S]*?&lt;\/think&gt;/gi, '');
    
    // 2. "Here's a thinking process" 文本格式（Qwen3 等）
    // 找到思维过程结束标记后的实际分析内容
    const thinkEndPatterns = [
      /\n\*\[Output Generation\][\s\S]*$/,  // Output Generation 标记
      /\n\*\(Done\.\)[\s\S]*$/,            // (Done.) 标记
      /\n\*\*\[Done\]\*\*[\s\S]*$/       // [Done] 标记
    ];
    
    if (analysisResult.includes("Here's a thinking process") || analysisResult.includes("Here's a thinking")) {
      // 找到分析摘要开始的标记
      const analysisStart = analysisResult.indexOf('## 🔍');
      if (analysisStart !== -1) {
        analysisResult = analysisResult.substring(analysisStart).trim();
      } else {
        // 如果没找到摘要标记，尝试从其他结束标记后提取
        for (const pattern of thinkEndPatterns) {
          const match = analysisResult.match(pattern);
          if (match) {
            const endIndex = match.index;
            const remaining = analysisResult.substring(endIndex + match[0].length).trim();
            if (remaining.startsWith('## ')) {
              analysisResult = remaining;
              break;
            }
          }
        }
      }
    }
    
    res.json({ analysis: analysisResult });
  } catch (err) {
    console.error('AI Analysis error:', err);

    // 契约：5xx 的 `error` 一律中文（前端直接 toast 它），原始报错进 `detail`。
    // 下面四类是可诊断的已知失败，单独给人话；其余统一兜底文案。
    let errorMsg = '日志分析失败：模型服务返回错误';
    if (err.code === 'ECONNREFUSED') {
      errorMsg = '无法连接到 API 服务器。请检查服务是否已启动。';
    } else if (err.status === 401) {
      errorMsg = 'API Key 无效或已过期。请检查配置。';
    } else if (err.status === 404) {
      errorMsg = 'API 端点不存在或模型不可用。请检查 Base URL 和模型名称。';
    } else if (err.status === 429) {
      errorMsg = 'API 请求频率超限。请稍后重试。';
    }

    res.status(500).json(serverErrorBody(err, 'LOGS_ANALYZE_FAILED', errorMsg));
  }
});

// AI 修复代码（需要三次确认）
router.post('/api/logs/fix', async (req, res) => {
  // 演示模式：修复建议生成（调用 LLM）禁用
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  const { errorLog, codeContext, filePath } = req.body;
  
  const apiKey = ensureSettings().openaiApiKey;
  const baseUrl = ensureSettings().openaiBaseUrl || 'http://localhost:11434/v1';
  const model = ensureSettings().model || 'qwen3.5:9b';
  
  const isLocalModel = baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1');
  
  if (!apiKey && !isLocalModel) {
    return res.status(400).json({ error: 'API Key 未配置' });
  }
  
  try {
    const OpenAI = (await import('openai')).default;
    const openai = new OpenAI({ 
      apiKey: apiKey || 'sk-dummy',
      baseURL: baseUrl 
    });
    
    const fixPrompt = `你是一个专业的全栈开发工程师。当用户报告错误时，你需要：
1. 分析错误信息，找出问题的根本原因
2. 定位可能出错的代码位置（基于错误类型和堆栈）
3. 提供具体的修复代码

错误信息：
${errorLog}

${codeContext ? `相关代码上下文：\n${codeContext}` : ''}
${filePath ? `可能相关的文件：${filePath}` : ''}

请按以下格式输出：
## 🎯 问题分析
[分析错误原因]

## 📍 可能位置
[基于错误类型推测的可能出错位置]

## 🔧 修复代码
\`\`\`javascript
// 修复后的代码
\`\`\`

## ⚠️ 注意事项
[如果适用，说明为什么这样修复，以及可能的副作用]`;

    const response = await openai.chat.completions.create({
      model,
      messages: [{ role: 'user', content: fixPrompt }],
      temperature: 0.3
    });
    
    res.json({ 
      fix: response.choices[0].message.content,
      warning: '⚠️ 重要：在应用任何修复前，请务必备份原文件并在测试环境验证！'
    });
  } catch (err) {
    console.error('AI Fix error:', err);
    res.status(500).json(serverErrorBody(err, 'LOGS_FIX_FAILED', '生成 AI 修复建议失败'));
  }
});

// Clear logs
router.delete('/api/logs', (req, res) => {
  // 演示模式：清空日志缓冲是写操作
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  logs.length = 0;
  res.json({ success: true });
});
// Get available log files
router.get('/api/logs/files', (req, res) => {
  // 演示模式：不读磁盘日志目录。真实响应是**数组**，顶层塞不进字段，所以逐项打 demo:true
  if (isDemoMode()) {
    const data = demoValue('demoLogFiles');
    const list = Array.isArray(data) ? data : (data?.files || []);
    return res.json(list.map(f => ({ ...f, demo: true })));
  }
  const logPath = ensureSettings().logPath || path.join(os.homedir(), 'logs');

  try {
    if (!fs.existsSync(logPath)) {
      return res.json([]);
    }

    const files = fs.readdirSync(logPath)
      .filter(f => f.endsWith('.log'))
      .map(f => ({
        name: f,
        path: path.join(logPath, f),
        size: fs.statSync(path.join(logPath, f)).size
      }));
    res.json(files);
  } catch (err) {
    res.json([]);
  }
});

// Generate sample logs for testing
router.post('/api/logs/generate-sample', (req, res) => {
  // 演示模式：生成样例日志会写缓冲 + 推 WS，禁用
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  const levels = ['INFO', 'WARN', 'ERROR', 'DEBUG'];
  const messages = [
    'Server started on port 3000',
    'Database connection established',
    'User login successful',
    'Request processed in 145ms',
    'Cache miss for key: user_123',
    'High memory usage detected: 85%',
    'Connection timeout to database',
    'Failed to parse JSON payload',
    'Rate limit exceeded for IP 192.168.1.1',
    'Scheduled task completed successfully',
    'Memory leak detected in worker process',
    'SSL certificate expires in 7 days',
    'Disk usage above threshold: 90%',
    'API response time degraded: 2.5s'
  ];
  const sources = ['app.log', 'access.log', 'error.log', 'system.log'];

  // 243 生产报告 P3-4：这行原来是写死的 `Math.floor(Math.random() * 10) + 5`
  // —— 请求体/query 里的 count 被彻底忽略，传 500 也只回 5–14 条。
  // 现在：body 优先、query 兜底，1–1000 生效，>1000 截断并标 truncated，
  // 缺失/非法回退随机 5–14（保持原来的「演示感」）。
  const { count, truncated, requested } = sampleCountParam(req.body?.count, req.query?.count);

  // 写放大（P3-4 同一处）：原来这个循环里既 `saveLog(log)` 又 `broadcast(...)`，
  // count=1000 时是 1000 次 unshift（每次搬动最多 10000 个元素 → O(n²)）
  // + 1000 次同步 JSON.stringify/socket.write（WS 写缓冲打满、事件循环被占住）。
  // 现在拆成三步：先在内存里把 N 条**行**算出来（格式与逐条生成完全一致），
  // 再一次性并入缓冲，最后分片广播。
  const entries = [];
  for (let i = 0; i < count; i++) {
    const level = levels[Math.floor(Math.random() * levels.length)];
    const message = messages[Math.floor(Math.random() * messages.length)];
    const source = sources[Math.floor(Math.random() * sources.length)];

    entries.push({
      id: uuidv4(),
      timestamp: new Date(Date.now() - Math.random() * 3600000).toISOString(),
      level,
      message: `${message} [${Math.random().toString(36).substring(7)}]`,
      source,
      metadata: JSON.stringify({ generated: true })
    });
  }

  // ① 批量入内存缓冲（一次 O(n) 覆盖，替代 N 次 unshift；上限 10000 不变）
  bulkPrependLogs(logs, entries);

  // ①.5 补副作用：持久化 + ERROR 自动分析队列。
  // v1.7.3 为了避开 O(n²) 绕过了 saveLog，副作用也一起丢了 —— 合成数据既不进库、
  // 也不进分析队列，用这个接口验证持久化链路会看不到任何效果。
  // 现在内存写入（上面那行，O(n)）与副作用（这里，逐条判据）解耦，两头都保住。
  if (typeof saveLogBatch === 'function') {
    try {
      saveLogBatch(entries, { id: 'default', name: '演示数据', autoAnalysis: true });
    } catch (err) {
      // 副作用失败不能把演示接口打成 500：数据已经进了内存缓冲，前端能看到
      console.warn(`[Logs] 演示数据的副作用处理失败：${errorMessage(err)}`);
    }
  }

  // ② 分片广播：仍是「一条一个 { type:'log', data: entry }」（前端契约不变），
  //    只是每 50 条之间让出一次事件循环。
  broadcastLogShards(entries, broadcast);

  // 响应里的 count 必须是**实际生成的条数**：原来的隐患是一旦参数生效却仍回旧值，
  // 调用方会拿到「count: 500」而缓冲/WS 里只有 10 条，断言与排查都会跑偏。
  res.json({ success: true, count, truncated, requested });
});

  return router;
}
