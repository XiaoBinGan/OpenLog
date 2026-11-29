/**
 * routes/docker.js — Docker 容器查询、日志分析、巡检与操作
 *
 * 从 server/index.js 抽出（24 个路由）。这是依赖面最宽的一个路由组，
 * 因为它同时横跨「读配置」「跑 LLM」「写分析历史」「推 WebSocket」「驱动巡检定时器」。
 *
 * 注入（index.js 的模块级状态与函数）：
 *   ensureSettings       —— 读取当前生效配置
 *   broadcast            —— 向所有 WS 客户端推送
 *   addAnalysisRecord    —— 写入分析历史
 *   buildHostExecMap     —— 构建宿主机执行映射（需 docker + remote 两侧信息）
 *   stripThinking        —— 依赖 ensureSettings 的 LLM 文本过滤器
 *   getLastPatrolResults —— 巡检结果由 index.js 的定时器和本文件共同读写，
 *   setLastPatrolResults    因此注入取值/设值访问器而不是值本身
 *
 * 直接 import：docker 模块、uuid、命令安全策略（与 routes/remote.js 共用同一份）。
 */
import express from 'express';
import { errorMessage } from '../errors.js';
import { v4 as uuidv4 } from 'uuid';
import * as docker from '../docker.js';
import {
  hasShellMetaChars, rejectUnlessContainerExecEnabled,
  READONLY_COMMANDS, commandBaseName,
} from '../security/shell-command-policy.js';
import { getServers } from '../remote.js';
import { resolveDockerTransport } from '../docker-transport.js';
import { explainExitCode, buildRuleDiagnosis, mergePatrolProblems, describeContainerFacts, explainLogReadFailure, buildContainerDiagnosisPrompt } from '../diagnosis.js';
import { createChatStream, pipeChatStreamToSSE, buildThinkingParams } from '../llm-stream.js';
import { applyPatrolResults } from '../patrol-cache.js';
import { createShortCache, cached } from '../short-cache.js';
import { isDemoMode, DEMO_DISABLED } from '../demo/mode.js';
import * as demoFixtures from '../demo/fixtures.js';

// ─── 统一 5xx 错误体 ──────────────────────────────────────────
// 契约：{ error: <中文业务描述>, code: 'DOCKER_<WHAT>', detail?: '<摘要>' }
//   · error   —— 人能看懂的中文，前端可直接展示，不再是一段英文异常
//   · code    —— 稳定机器码，前端/脚本据此分支，而不是去匹配中文文案
//   · detail  —— errorMessage(err) 的摘要：压平换行、剔掉 stack 行、夹到 200 字内
// 状态码与业务逻辑一律不变，成功响应形状不动。
const DOCKER_DETAIL_MAX = 200;

/** errorMessage(err) → 单行、无 stack、≤200 字的摘要；无内容时返回 undefined。 */
function errorDetail(err) {
  const flat = String(errorMessage(err) ?? '')
    .split('\n')
    .filter((line) => !/^\s*at\s/.test(line) && !line.includes('node:internal'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return undefined;
  return flat.length > DOCKER_DETAIL_MAX ? `${flat.slice(0, DOCKER_DETAIL_MAX - 1)}…` : flat;
}

/** 统一的 5xx 应答。detail 为空时整个字段省略，避免前端渲染出空提示。 */
function fail(res, status, error, code, err) {
  const body = { error, code };
  const detail = errorDetail(err);
  if (detail) body.detail = detail;
  return res.status(status).json(body);
}

// ─── 演示模式（OPENLOG_DEMO=1）────────────────────────────────────────
// 数据只来自 server/demo/fixtures.js。这里用命名空间导入 + 运行时取函数：
// 某个导出缺失时只是对应端点拿不到数据，不会在 ESM 链接阶段把整条路由带崩。
// 关闭演示模式时下面的分支一个都不会进，原有逻辑（含缓存、错误处理）保持原样。

/** 给模拟响应打上 demo:true 标记（契约：演示数据必须可识别） */
function demoJson(payload) {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) return { demo: true, ...payload };
  return { demo: true, data: payload };
}

/** 取一份演示数据；fixture 缺失/抛错时返回 undefined，让端点降级而非 500 */
function demoValue(name, ...args) {
  const fn = demoFixtures[name];
  if (typeof fn !== 'function') return undefined;
  try {
    return fn(...args);
  } catch (err) {
    console.warn(`[demo] ${name} 调用失败:`, errorMessage(err));
    return undefined;
  }
}

/** 演示模式下的 Docker 源列表（与 /api/docker/containers 的 sources[] 同形） */
function demoSources() {
  const data = demoValue('demoDockerSources');
  return Array.isArray(data) ? data : (data?.sources || []);
}

/**
 * 演示源里按 id 找容器。返回 { source, container }，找不到给 null。
 * 用于「详情 / 链路 / 批量日志」这类**没有专属 fixture**、但会去连真实 Docker 的读端点：
 * 演示模式下宁可回演示容器（或空结果），也不能让它带着假 sourceId 去连本机 2375。
 */
function demoContainerOf(sourceId, containerId) {
  const source = demoSources().find((s) => (s.sourceId || s.id) === sourceId);
  if (!source) return null;
  const container = (source.containers || []).find((c) => c.id === containerId || c.shortId === containerId);
  return container ? { source, container } : null;
}

export default function createDockerRouter({
  ensureSettings, broadcast, addAnalysisRecord, buildHostExecMap, stripThinking,
  getLastPatrolResults, setLastPatrolResults,
}) {
  const router = express.Router();

  // 容器列表短缓存（3 秒）：/api/docker/containers 实测 224~322ms、73KB，
  // 顶栏/Docker 页/远程页/多开标签页会同时拉，缓存把并发尖峰合并成一次真实查询。
  // 容器操作（启动/停止/重启/删除）后会主动失效，保证操作后立刻看到新状态。
  const containersCache = createShortCache({ ttlMs: 3000 });

// ─── 诊断相关的公共小工具 ─────────────────────────────────────────────

/** 把一段文本按行写成 SSE（data: {"content": ...}），给「没有 API Key 时的规则诊断」复用 */
function sseText(res, text) {
  for (const line of String(text).split('\n')) {
    res.write(`data: ${JSON.stringify({ content: `${line}\n` })}\n\n`);
  }
}

/**
 * sourceId 白名单 —— 必须注册在 router 最前面。
 *
 * 原实现里各路由都写 `(ensureSettings().dockerSources || []).find(s => s.id === sourceId)`，
 * 找不到源时得到 undefined，随后被写成 `config = {}`。而 getDocker 对空配置的默认值是
 *     host = 'localhost', port = 2375
 * 于是**任何不存在的 sourceId 都会静默地去连本机 Docker**。
 * 在把 2375 暴露出来的机器上，那是个无鉴权的 Docker API —— 拼错一个 id 就打到它上面。
 *
 * 用 router.param 只写一次：只要路径里带 :sourceId 就先校验，
 * 不存在直接 404，不再往下走。
 *
 * 注意 `/api/docker/ping` 不在此列 —— 它从 body 取 sourceId 且允许传任意 config，
 * 是「保存前先测一下能不能连」用的，必须保留原行为。
 */
router.param('sourceId', (req, res, next, sourceId) => {
  // 演示模式：settings 里没有真实源，白名单改为校验演示源 ——
  // 否则前端拿着 /api/docker/containers 返回的演示 sourceId 请求日志会先被这里 404。
  if (isDemoMode()) {
    const source = demoSources().find((s) => (s.sourceId || s.id) === sourceId);
    if (!source) {
      res.status(404).json({ demo: true, error: `Docker 源不存在: ${sourceId}` });
      return;
    }
    req.dockerSource = source;
    next();
    return;
  }
  const sources = ensureSettings().dockerSources || [];
  const source = sources.find((s) => s.id === sourceId);
  if (!source) {
    res.status(404).json({ error: `Docker 源不存在: ${sourceId}` });
    return;
  }
  // 顺带把解析结果挂上，省得每条路由再查一遍
  req.dockerSource = source;
  next();
});

// Docker API Routes
// ========================================

// 获取 Docker 连接状态（测试连接）
router.post('/api/docker/ping', async (req, res) => {
  // 演示模式绝不连真实 Docker：这类「测一下能不能连」的动作统一禁用
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  const { sourceId, config } = req.body;
  console.log('[Docker ping] sourceId:', sourceId, 'config:', JSON.stringify(config));
  const result = await docker.pingDocker(sourceId || 'local', config || {});
  res.json(result);
});

// 执行命令（容器内）
// 必须注册在通用路由 POST /api/docker/:sourceId/:containerId/:op **之前**。
// 否则会被它先匹配到，落到 default 分支返回 400「不支持的操作: exec」——
// Docker 页面的「容器内执行命令」面板打的就是这条路由（真实 bug）。
// 安全策略与 REST 远程命令执行共用：默认关闭 + 元字符过滤 + 只读白名单。
router.post('/api/docker/:sourceId/:containerId/exec', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  const { sourceId, containerId } = req.params;
  const { command } = req.body;
  if (rejectUnlessContainerExecEnabled(res)) return;
  const config = await getDockerConfig(sourceId);
  if (!config) return res.status(404).json({ error: 'Docker 源未找到' });
  if (!command) return res.status(400).json({ error: '缺少 command 参数' });
  if (hasShellMetaChars(command)) {
    return res.status(403).json({ error: '命令被安全策略阻止: 不允许 shell 元字符或命令链接' });
  }
  const cmdBase = commandBaseName(command);
  if (!READONLY_COMMANDS.includes(cmdBase)) {
    return res.status(403).json({ error: `命令被安全策略阻止: ${cmdBase}` });
  }

  try {
    const { output } = await docker.execInContainer(sourceId, containerId, command, config);
    res.json({ output });
  } catch (err) {
    fail(res, 500, '容器内命令执行失败', 'DOCKER_EXEC_FAILED', err);
  }
});
// Docker 容器操作（stop/start/restart/remove）
router.post('/api/docker/:sourceId/:containerId/:op', async (req, res) => {
  // 容器启停/删除是写操作：演示模式下一律拒绝，绝不下发到真实 Docker
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const { sourceId, containerId, op } = req.params;
    const source = (ensureSettings().dockerSources || []).find(s => s.id === sourceId);
    const config = await resolveDockerTransport(source);
    let result;
    switch (op) {
      case 'start': result = await docker.startContainer(sourceId, containerId, config); break;
      case 'stop': result = await docker.stopContainer(sourceId, containerId, config); break;
      case 'restart': result = await docker.restartContainer(sourceId, containerId, config); break;
      case 'remove': result = await docker.removeContainer(sourceId, containerId, config); break;
      default: return res.status(400).json({ error: '不支持的操作: ' + op });
    }
    // 容器状态变了：立刻失效列表缓存，下一次拉取拿到新状态
    containersCache.invalidate('containers');
    res.json(result);
  } catch (err) {
    fail(res, 500, '容器操作失败', 'DOCKER_OPERATION_FAILED', err);
  }
});

// 获取所有 Docker 配置的容器列表（3 秒短缓存，容器操作后主动失效；?refresh=1 可强制刷新）
router.get('/api/docker/containers', async (req, res) => {
  // 演示模式：直接回演示源（不读设置、不连 Docker、不进短缓存）
  if (isDemoMode()) return res.json(demoJson({ sources: demoSources() }));
  try {
    const forceRefresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
    if (forceRefresh) containersCache.invalidate('containers');
    // 缓存的是「成功」结果；失败不缓存，故障恢复立刻可见
    const payload = await cached(containersCache, 'containers', async () => {
      const allContainers = [];
      const sources = ensureSettings().dockerSources || [];
      const enabled = sources.filter(s => s.enabled);

      for (const source of enabled) {
        // via(SSH) 源没有 host 字段，它指向的是某台远程服务器的 docker.sock。
        // 前端「远程设备」模式是按 host 过滤 Docker 源的，不把 host 解析出来
        // 这个源会在设备模式下被整体过滤掉 —— 表现为「所有 Docker 连接均失败」。
        // 同时回传 serverId，供前端按服务器精确匹配（同一 host 可能有多台）。
        const viaHost = source.via?.serverId
          ? (getServers().find(r => r.id === source.via.serverId)?.host || '')
          : '';
        const meta = {
          sourceId: source.id,
          sourceName: source.name,
          host: source.host || viaHost,
          serverId: source.via?.serverId || '',
        };

        try {
          const containers = await docker.listContainers(source.id, await resolveDockerTransport(source));
          allContainers.push({ ...meta, containers });
        } catch (err) {
          allContainers.push({ ...meta, error: errorMessage(err), containers: [] });
        }
      }
      return { sources: allContainers };
    });

    res.json(payload);
  } catch (err) {
    fail(res, 500, '获取容器列表失败', 'DOCKER_LIST_FAILED', err);
  }
});

// 获取单个容器的详情
router.get('/api/docker/containers/:sourceId/:containerId', async (req, res) => {
  // 演示模式：回演示源里那个容器（没有专属 fixture，也不去连真实 Docker）
  if (isDemoMode()) {
    const hit = demoContainerOf(req.params.sourceId, req.params.containerId);
    if (!hit) return res.status(404).json({ demo: true, error: `容器不存在: ${req.params.containerId}` });
    return res.json(demoJson({ ...hit.container, containerId: hit.container.id, sourceId: req.params.sourceId }));
  }
  try {
    const { sourceId, containerId } = req.params;
    const source = (ensureSettings().dockerSources || []).find(s => s.id === sourceId);
    const config = await resolveDockerTransport(source);

    // 原实现调用 docker.getContainer(sourceId, containerId, config)，
    // 但 docker.js 从未导出过这个名字 —— 这条路由对任何请求都只会抛
    // "docker.getContainer is not a function"。改为用导出的 getDocker()
    // 取客户端，再按 dockerode 的 API inspect 容器。
    const client = docker.getDocker(sourceId, config);
    const container = await client.getContainer(containerId).inspect();
    res.json(container);
  } catch (err) {
    fail(res, 500, '获取容器详情失败', 'DOCKER_INSPECT_FAILED', err);
  }
});

// 读取容器日志
router.get('/api/docker/containers/:sourceId/:containerId/logs', async (req, res) => {
  // 演示模式：日志来自 fixture，不读真实容器（关闭时走下面的原逻辑）
  if (isDemoMode()) {
    const { sourceId, containerId } = req.params;
    const tail = parseInt(req.query.tail, 10) || 200;
    const data = demoValue('demoDockerLogs', { containerId, sourceId, tail });
    const logs = Array.isArray(data) ? data : (data?.logs || []);
    return res.json(demoJson({ logs, containerId, sourceId }));
  }
  try {
    const { sourceId, containerId } = req.params;
    const { tail = 200, since, startTime, filterLevel } = req.query;
    const source = (ensureSettings().dockerSources || []).find(s => s.id === sourceId);
    const config = await resolveDockerTransport(source);

    const logs = await docker.getContainerLogs(sourceId, containerId, config, {
      tail: parseInt(tail),
      since, startTime, filterLevel,
    });
    res.json({ logs, containerId, sourceId });
  } catch (err) {
    fail(res, 500, '读取容器日志失败', 'DOCKER_LOGS_FAILED', err);
  }
});

// 读取多个容器的日志（联合会诊）
router.post('/api/docker/logs/batch', async (req, res) => {
  // 演示模式：逐台容器取演示日志（不读真实容器）
  if (isDemoMode()) {
    const { containers, tail = 200 } = req.body || {};
    const results = (Array.isArray(containers) ? containers : []).map(({ sourceId, containerId, name }) => {
      const hit = demoContainerOf(sourceId, containerId);
      const data = demoValue('demoDockerLogs', { containerId, sourceId, tail: parseInt(tail, 10) || 200 });
      return {
        sourceId, containerId, name: name || hit?.container?.names?.[0] || hit?.container?.name || '',
        logs: Array.isArray(data) ? data : (data?.logs || []),
        ok: true,
      };
    });
    return res.json(demoJson({ results }));
  }
  try {
    const { containers, tail = 200 } = req.body; // containers: [{sourceId, containerId, name}]
    const results = [];

    for (const { sourceId, containerId, name } of containers) {
      try {
        const source = (ensureSettings().dockerSources || []).find(s => s.id === sourceId);
        const config = await resolveDockerTransport(source);
        const logs = await docker.getContainerLogs(sourceId, containerId, config, { tail: parseInt(tail) });
        results.push({ sourceId, containerId, name, logs, ok: true });
      } catch (err) {
        results.push({ sourceId, containerId, name, logs: [], ok: false, error: errorMessage(err) });
      }
    }

    res.json({ results });
  } catch (err) {
    fail(res, 500, '批量读取容器日志失败', 'DOCKER_BATCH_LOGS_FAILED', err);
  }
});

// 上下游链路追踪
router.get('/api/docker/trace/:sourceId/:containerId', async (req, res) => {
  // 演示模式：拓扑推断要 inspect 同主机所有容器，这里回空拓扑（只标出被查的容器）
  if (isDemoMode()) {
    const hit = demoContainerOf(req.params.sourceId, req.params.containerId);
    if (!hit) return res.status(404).json({ demo: true, error: `容器不存在: ${req.params.containerId}` });
    return res.json(demoJson({
      target: hit.container,
      upstream: [],
      downstream: [],
      networkPeers: [],
      serviceName: hit.container.name || hit.container.names?.[0] || '',
      totalUpstream: 0,
      totalDownstream: 0,
      totalPeers: 0,
      inspected: 0,
      unavailable: ['演示模式：未连接任何真实 Docker'],
    }));
  }
  try {
    const { sourceId, containerId } = req.params;
    const source = (ensureSettings().dockerSources || []).find(s => s.id === sourceId);
    const config = await resolveDockerTransport(source);

    const trace = await docker.traceContainerLinks(sourceId, containerId, config);
    res.json(trace);
  } catch (err) {
    fail(res, 500, '容器链路追踪失败', 'DOCKER_TRACE_FAILED', err);
  }
});

// 批量分析多个容器日志（联合会诊）
router.post('/api/docker/analyze/batch', async (req, res) => {
  // 演示模式：批量分析会读真实容器日志并调用 LLM，直接禁用
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const { containers, prompt: customPrompt } = req.body;
    if (!containers || containers.length === 0) {
      return res.status(400).json({ error: '缺少容器列表' });
    }

    // 先读取所有容器的日志
    const allLogs = [];
    for (const { sourceId: sid, containerId, name } of containers) {
      try {
        const source = (ensureSettings().dockerSources || []).find(s => s.id === sid);
        const config = await resolveDockerTransport(source);
        const logs = await docker.getContainerLogs(sid, containerId, config, { tail: 200 });
        allLogs.push({ sourceId: sid, containerId, name, logs });
      } catch (err) {
        allLogs.push({ sourceId: sid, containerId, name, logs: [], error: errorMessage(err) });
      }
    }

    // 构建分析 prompt
    const logsText = allLogs.map(l =>
      `=== ${l.name} (${l.sourceId}) ===\n${l.logs.length > 0 ? l.logs.map(r => `[${r.timestamp || '-'}] [${r.level}] ${r.content}`).join('\n') : l.error || '无日志'}`
    ).join('\n\n');

    const analysisPrompt = customPrompt || `你是专业的运维工程师。以下是多个 Docker 容器的日志，请分析并找出问题根因和上下游链路关系。

${logsText}

请分析：
1. 每个服务的健康状态
2. 哪些服务出现 ERROR/异常
3. 上游服务是否正常（可能是根因）
4. 下游服务是否受影响
5. 给出修复建议，按优先级排序

回复格式（Markdown）：
## 📊 服务状态总览
[各服务状态]

## 🔍 根因分析
[一句话说明根因]

## 💡 修复建议
1. [步骤]
2. [步骤]`;

    // 异步执行分析，HTTP 先返回日志结果
    res.json({
      logs: allLogs,
      message: '日志已获取，分析中...'
    });

    // 后台执行 AI 分析
    setImmediate(async () => {
      try {
        const apiKey = ensureSettings().openaiApiKey;
        const baseUrl = ensureSettings().openaiBaseUrl || 'http://localhost:11434/v1';
        const model = ensureSettings().model;
        const isLocal = baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1');

        if (!apiKey && !isLocal) return;
        if (!model) return;

        const OpenAI = (await import('openai')).default;
        const openai = new OpenAI({ apiKey: apiKey || 'ollama', baseURL: baseUrl });

        const response = await openai.chat.completions.create({
          model,
          messages: [{ role: 'user', content: analysisPrompt }],
          temperature: 0.3,
          timeout: 90_000,
          // 批量分析是一次性返回（前端只看最终结论），关掉思考能快 5~20 秒
          ...buildThinkingParams(Boolean(ensureSettings().thinkingEnabled)),
        });

        const analysis = stripThinking(response.choices[0].message.content);
        broadcast({
          type: 'docker_batch_analysis',
          status: 'done',
          containers,
          analysis,
          sourceId: 'docker-batch'
        });
      } catch (err) {
        broadcast({
          type: 'docker_batch_analysis',
          status: 'error',
          containers,
          message: errorMessage(err),
          sourceId: 'docker-batch'
        });
      }
    });
  } catch (err) {
    fail(res, 500, '批量日志分析失败', 'DOCKER_BATCH_ANALYSIS_FAILED', err);
  }
});

// ─── Docker 容器健康诊断 API ────────────────────────────
/**
 * 从设置里取健康检查的过滤参数，一次装配，两个端点共用。
 * 端点自己别再各写一遍默认值 —— 那就是两处会分叉的地方。
 */
function healthCheckOptions() {
  const s = ensureSettings();
  const hours = Number(s.containerHealthStaleHours);
  return {
    staleHours: Number.isFinite(hours) && hours >= 0 ? hours : 24,
    ignoreUnobserved: s.containerHealthIgnoreUnobserved !== false,
  };
}

router.get('/api/docker/health-check', async (req, res) => {
  // 演示模式：健康检查报告用 fixture（不执行 docker healthCheck / 不读巡检缓存）
  if (isDemoMode()) return res.json(demoJson(demoValue('demoDockerHealthCheck') || {}));
  try {
    const sources = ensureSettings().dockerSources || [];
    const report = mergePatrolProblems(
      await docker.healthCheck(sources, healthCheckOptions()),
      getLastPatrolResults(),
    );
    res.json(report);
  } catch (err) {
    fail(res, 500, '容器健康检查失败', 'DOCKER_HEALTH_CHECK_FAILED', err);
  }
});

router.post('/api/docker/health-check/analyze', async (req, res) => {
  // 演示模式：会跑真实健康检查 + 调 LLM，直接禁用
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const sources = ensureSettings().dockerSources || [];
    const report = mergePatrolProblems(
      await docker.healthCheck(sources, healthCheckOptions()),
      getLastPatrolResults(),
    );
    const { summary, problems } = report;

    if (problems.length === 0) {
      const skipped = [];
      if (summary.ignoredStale) skipped.push(`${summary.ignoredStale} 个历史容器（退出超过 ${summary.staleHours || 24} 小时）`);
      if (summary.ignoredUnobserved) skipped.push(`${summary.ignoredUnobserved} 个未采集容器（无日志/无指标）`);
      return res.json({ analysis: '🎉 没有需要处理的容器问题。\n\n' +
        `- ${summary.running} 个运行中\n- ${summary.normalExited} 个正常退出` +
        (skipped.length ? `\n- 已过滤：${skipped.join('，')}` : '') });
    }

    const apiKey = ensureSettings().openaiApiKey;
    const baseUrl = ensureSettings().openaiBaseUrl;
    const model = ensureSettings().model;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');

    // 没配模型就别报「未配置 API Key」这种死路了：先把已知事实用规则诊断讲清楚。
    if (!apiKey) {
      sseText(res, buildRuleDiagnosis({
        title: `容器健康诊断（规则诊断）· ${problems.length} 个问题容器`,
        lines: problems.map(p =>
          `- **${p.name}**（${p.sourceName || ''}）· ${p.exitType === 'log' ? '日志异常（运行中）' : explainExitCode(p.exitCode)}\n` +
          (p.errors?.length ? `  - 最近异常：${p.errors.slice(-3).join(' / ')}`
            : `  - ${p.logNote || '未取到最近异常日志（这类容器没有可读日志，退出码/状态是唯一依据）'}`)),
      }));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const problemText = problems.map(p =>
      `### ${p.name} (${p.sourceName})\n` +
      `- 镜像: ${p.image}\n` +
      `- 状态: ${p.state}\n` +
      `- 退出码: ${p.exitCode} (` +
      (p.exitType === 'oom' ? 'OOM内存溢出' : p.exitType === 'segfault' ? '段错误' : p.exitType === 'log' ? '日志异常（容器仍在运行）' : '异常退出') + `)\n` +
      `- 最近错误日志:\n${p.errors.map(l => '  ' + l).join('\n') || `  ${p.logNote || '无'}`}`
    ).join('\n\n');

    const ignoredLines = [];
    if (summary.ignoredStale) ignoredLines.push(`- 已过滤历史容器: ${summary.ignoredStale}（退出超过 ${summary.staleHours || 24} 小时，按历史遗留处理）`);
    if (summary.ignoredUnobserved) ignoredLines.push(`- 已过滤未采集容器: ${summary.ignoredUnobserved}（日志驱动不支持读取且无退出码证据，等于从未被采集）`);

    const prompt = `你是资深运维工程师，正在进行 Docker 容器健康诊断。

## 整体概况
- 总容器: ${summary.total}
- 运行中: ${summary.running}
- OOM被杀: ${summary.oomKilled}
- 异常退出: ${summary.errorExited}
- 正常退出: ${summary.normalExited}${ignoredLines.length ? '\n' + ignoredLines.join('\n') : ''}

## 问题容器详情
${problemText}

## 诊断要求（用中文回答）：
### 🔴 紧急问题
### 📊 根因分析
### 💡 修复建议
### 🛡️ 预防措施`;

    const OpenAI = (await import('openai')).default;
    const openai = new OpenAI({ apiKey, baseURL: baseUrl });

    let fullAnalysis = '';

    // 同 llm-stream 说明：思考期发心跳，关掉思考时请求引擎别思考
    const stream = await createChatStream({
      openai,
      model,
      prompt,
      maxTokens: 4096,
      temperature: 0.3,
      thinkingEnabled: Boolean(ensureSettings().thinkingEnabled),
    });
    fullAnalysis = await pipeChatStreamToSSE({
      res,
      stream,
      onContent: (c) => { fullAnalysis += c; },
    });

    addAnalysisRecord({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'health',
      sourceName: `健康诊断 · ${problems.length} 个问题容器`,
      analysis: fullAnalysis,
      summary: problemText.slice(0, 300),
      status: 'done',
      model
    });
  } catch (err) {
    console.error('[health-check/analyze]', errorMessage(err));
    if (!res.headersSent) fail(res, 500, '健康诊断分析失败', 'DOCKER_HEALTH_ANALYSIS_FAILED', err);
    else { res.write(`data: ${JSON.stringify({ error: errorMessage(err) })}\n\n`); res.end(); }

    addAnalysisRecord({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'health',
      sourceName: '健康诊断',
      analysis: null,
      summary: '',
      status: 'error',
      error: errorMessage(err),
      model: ensureSettings().model
    });
  }
});


// ─── 容器日志巡检 API ───────────────────────────────────
// 获取最近一次巡检结果
router.get('/api/docker/patrol', (req, res) => {
  res.json({ results: getLastPatrolResults(), timestamp: new Date().toISOString() });
});

// 立即触发一次巡检
router.post('/api/docker/patrol/now', async (req, res) => {
  // 演示模式：巡检会 SSH/Docker 读真实日志，直接禁用
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const sources = ensureSettings().dockerSources || [];
    const levels = ensureSettings().containerPatrolLevels || ['ERROR', 'FATAL'];
    const hostExecMap = buildHostExecMap();
    const results = await docker.patrolContainerLogs(sources, levels, (src) => hostExecMap.get(src.host) || null);
    // 巡检成功就覆盖缓存（含空结果）——否则问题修好后旧异常会一直留在缓存里，
    // 健康诊断/通知列表会报已经不存在的异常（见 /api/docker/patrol/last）
    setLastPatrolResults(applyPatrolResults(getLastPatrolResults(), results));
    broadcast({ type: 'container_patrol', data: { results, timestamp: new Date().toISOString() } });
    res.json({ success: true, results });
  } catch (err) {
    fail(res, 500, '容器日志巡检失败', 'DOCKER_PATROL_FAILED', err);
  }
});

// 重置巡检检查点（容器重启后需要调用）
router.post('/api/docker/patrol/reset', async (_req, res) => {
  // 演示模式：重置检查点是写操作
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  docker.resetPatrolCheckpoints();
  res.json({ success: true });
});

// 获取最后一次巡检结果
router.get('/api/docker/patrol/last', async (_req, res) => {
  res.json({ results: getLastPatrolResults(), timestamp: getLastPatrolResults().length > 0 ? new Date().toISOString() : null });
});

// AI 分析巡检结果（SSE 流式）
router.post('/api/docker/patrol/analyze', async (req, res) => {
  // 演示模式：分析触发（LLM + 写分析历史）禁用
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    // 直接用缓存结果；如果没数据说明还没有异常日志
    let results = getLastPatrolResults();
    if (!results || results.length === 0) {
      return res.status(400).json({ error: '暂无异常日志' });
    }

    const apiKey = ensureSettings().openaiApiKey;
    const baseUrl = ensureSettings().openaiBaseUrl;
    const model = ensureSettings().model;

    // 没配模型：用规则诊断把巡检结果讲清楚，而不是 400「未配置 API Key」
    if (!apiKey) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      sseText(res, buildRuleDiagnosis({
        title: `容器日志巡检（规则诊断）· ${results.length} 个容器有异常日志`,
        lines: results.flatMap(r => [
          `- **${r.containerName}**（${r.sourceName}）· ${r.uniqueCount || r.matchCount} 种异常`,
          ...(r.lines || []).slice(-3).map(l => `  - [${l.level || 'ERROR'}] ${(l.content || l.line || '').slice(0, 160)}`),
        ]),
      }));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const containerText = results.map(r =>
      `### ${r.containerName} (${r.sourceName})\n` +
      `- 镜像: ${r.image}\n` +
      `- 异常种类: ${r.uniqueCount || r.matchCount} 种，共 ${r.matchCount} 条匹配\n` +
      `- 最近异常日志:\n${r.lines.map(l => {
        const src = l.source ? ` [${l.source}]` : ' [stdout]';
        const lvl = l.level || 'ERROR';
        return `  [${lvl}]${src} ${l.content || l.line}`;
      }).join('\n')}`
    ).join('\n\n');

    const prompt = `你是资深运维工程师，请分析以下容器日志巡检结果。

## 巡检结果（共 ${results.length} 个容器存在异常日志）
${containerText}

## 分析要求（用中文回答）：
### 📋 问题汇总（按容器分组）
### 🔍 关键错误分析（每个错误类型的影响和严重程度）
### 💡 处理建议（具体的操作步骤或代码修复建议）
### 🛡️ 预防措施`;

    const OpenAI = (await import('openai')).default;
    const openai = new OpenAI({ apiKey, baseURL: baseUrl });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let fullAnalysis = '';

    const stream = await createChatStream({
      openai,
      model,
      prompt,
      maxTokens: 4096,
      temperature: 0.3,
      thinkingEnabled: Boolean(ensureSettings().thinkingEnabled),
    });
    fullAnalysis = await pipeChatStreamToSSE({
      res,
      stream,
      onContent: (c) => { fullAnalysis += c; },
    });

    // 保存分析历史
    addAnalysisRecord({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'patrol',
      sourceName: `容器巡检 · ${results.length} 个容器`,
      analysis: fullAnalysis,
      summary: containerText.slice(0, 300),
      status: 'done',
      model
    });
  } catch (err) {
    console.error('[patrol/analyze]', errorMessage(err));
    if (!res.headersSent) fail(res, 500, '巡检结果分析失败', 'DOCKER_PATROL_ANALYSIS_FAILED', err);
    else { res.write(`data: ${JSON.stringify({ error: errorMessage(err) })}\n\n`); res.end(); }

    addAnalysisRecord({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'patrol',
      sourceName: '容器巡检',
      analysis: null,
      summary: '',
      status: 'error',
      error: errorMessage(err),
      model: ensureSettings().model
    });
  }
});

// ────────────────────────────────────────
// 单容器异常诊断（SSE 流式）
// ────────────────────────────────────────
//
// 修的 bug（2026-11-06，用户报「AI 智能诊断好像被改出问题来了」）：
//   1. 前端 fetch 从来没带 body → exitCode/exitType/image 全是 undefined，
//      模型对着 "退出码: undefined" 编出「容器可能已被清理」这种假结论；
//   2. 日志驱动不支持读取（501）被 try/catch 静默吞掉，同样变成假结论；
//   3. 首字节要等 7~13 秒（模型先吐 reasoning，代码只转发 content），
//      面板长时间空白，看起来像「坏了 / 卡住了」。
// 对策：服务端自己 inspect 容器当事实来源；先 flush 一个「正在读取」事件；
//      把日志读取失败的原因原样告诉模型和用户。
router.post('/api/docker/container/:sourceId/:containerId/analyze', async (req, res) => {
  // 演示模式：单容器诊断会 inspect 真实容器 + 调 LLM，直接禁用
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  const { sourceId, containerId } = req.params;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  // 立刻把响应头推下去，前端 res.ok 就不用等到模型出字
  res.flushHeaders?.();

  try {
    const apiKey = ensureSettings().openaiApiKey;
    const baseUrl = ensureSettings().openaiBaseUrl;
    const model = ensureSettings().model;

    const config = await getDockerConfig(sourceId);
    if (!config) {
      res.write(`data: ${JSON.stringify({ error: 'Docker 源未找到' })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // 给前端一个「已开始」信号，避免长时间空白
    res.write(`data: ${JSON.stringify({ status: '正在读取容器状态…' })}\n\n`);

    // ── 事实来源 1：服务端 inspect（不信任前端传的值，前端只作兜底）──
    const info = await docker.inspectContainer(sourceId, containerId, config);
    let facts = describeContainerFacts(info);
    if (!facts) {
      // inspect 失败（容器可能已被删）：退回前端传的值，并标注来源
      const body = req.body || {};
      facts = {
        name: containerId?.slice(0, 12) || 'unknown',
        image: body.image || '',
        state: 'unknown',
        exitCode: Number.isInteger(body.exitCode) ? body.exitCode : null,
        oomKilled: false,
        restartCount: null,
        finishedAt: '',
        running: false,
        exitType: body.exitType || 'error',
        exitLabel: body.exitLabel || '❌ 异常退出',
      };
    }

    // ── 事实来源 2：容器日志（读不到就说清楚为什么）──
    let recentErrorLines = [];
    let logFailure = '';
    try {
      const logs = await docker.getContainerLogs(sourceId, containerId, config);
      recentErrorLines = (logs || [])
        .filter(l => l.level === 'ERROR' || l.level === 'FATAL')
        .slice(-10);
    } catch (err) {
      logFailure = explainLogReadFailure(err);
    }

    // 没配模型：给规则诊断（退出码解释 + 已知错误日志），别让人卡在「未配置 API Key」
    if (!apiKey) {
      sseText(res, buildRuleDiagnosis({
        title: `容器 ${facts.name} 诊断（规则诊断）`,
        lines: [
          `- 镜像: ${facts.image || '未知'}`,
          `- 当前状态: ${facts.state}`,
          `- ${explainExitCode(facts.exitCode)}（${facts.exitLabel}）`,
          recentErrorLines.length > 0
            ? `- 退出前最后 ${recentErrorLines.length} 条错误:\n${recentErrorLines.map(l => `  - [${l.level}] ${(l.content || l.line || '').slice(0, 200)}`).join('\n')}`
            : (logFailure ? `- 日志情况: ${logFailure}` : '- 最近日志里没有 ERROR/FATAL'),
        ],
      }));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const prompt = buildContainerDiagnosisPrompt({ facts, errorLines: recentErrorLines, logFailure });

    res.write(`data: ${JSON.stringify({ status: '正在请求模型…' })}\n\n`);

    const OpenAI = (await import('openai')).default;
    const openai = new OpenAI({ apiKey, baseURL: baseUrl });

    // 统一走 llm-stream：思考期发心跳、正文照常转发、设置里关掉思考时请求引擎别思考
    // （实测本机 Qwen：正文首字 17s → 0.7s）
    let fullAnalysis = '';
    const stream = await createChatStream({
      openai,
      model,
      prompt,
      maxTokens: 2048,
      temperature: 0.3,
      thinkingEnabled: Boolean(ensureSettings().thinkingEnabled),
    });
    fullAnalysis = await pipeChatStreamToSSE({
      res,
      stream,
      onContent: (c) => { fullAnalysis += c; },
    });
    // pipeChatStreamToSSE 已写 [DONE] 并 end()

    addAnalysisRecord({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'health',
      sourceName: `容器诊断 · ${facts.name}`,
      analysis: fullAnalysis,
      summary: prompt.split('## 诊断要求')[0].slice(0, 300),
      status: 'done',
      model
    });
  } catch (err) {
    console.error('[container/analyze]', errorMessage(err));
    if (!res.headersSent) fail(res, 500, '单容器诊断失败', 'DOCKER_CONTAINER_ANALYSIS_FAILED', err);
    else { res.write(`data: ${JSON.stringify({ error: errorMessage(err) })}\n\n`); res.end(); }

    addAnalysisRecord({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'health',
      sourceName: '容器诊断',
      analysis: null,
      summary: '',
      status: 'error',
      error: errorMessage(err),
      model: ensureSettings().model
    });
  }
});

// 别名：/diagnose → /analyze（兼容前端 Docker 诊断按钮）
router.post('/api/docker/container/:sourceId/:containerId/diagnose', async (req, res) => {
  // 演示模式：同 /analyze，直接禁用（不必改写 URL 再走一遍）
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  req.url = req.url.replace('/diagnose', '/analyze');
  // router 内没有 app 绑定；req.app 就是主应用，语义与原来完全一致
  req.app.handle(req, res);
});

// ────────────────────────────────────────
// Docker 容器操作
// ────────────────────────────────────────
function getDockerConfig(sourceId) {
  const source = (ensureSettings().dockerSources || []).find(s => s.id === sourceId);
  if (!source) return null;
  return resolveDockerTransport(source);
}


/** 容器操作 → 中文动作名 + 稳定错误码（5xx 时使用） */
const DOCKER_OP_ERRORS = {
  startContainer:   { action: '启动容器', code: 'DOCKER_START_FAILED' },
  stopContainer:    { action: '停止容器', code: 'DOCKER_STOP_FAILED' },
  restartContainer: { action: '重启容器', code: 'DOCKER_RESTART_FAILED' },
  pauseContainer:   { action: '暂停容器', code: 'DOCKER_PAUSE_FAILED' },
  unpauseContainer: { action: '恢复容器', code: 'DOCKER_UNPAUSE_FAILED' },
  removeContainer:  { action: '删除容器', code: 'DOCKER_REMOVE_FAILED' },
};

async function runDockerOp(req, res, opName, args = []) {
  // 演示模式：容器 start/stop/restart/pause/unpause/remove 一律禁用
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  const { sourceId, containerId } = req.params;
  const config = await getDockerConfig(sourceId);
  if (!config) return res.status(404).json({ error: 'Docker 源未找到' });

  try {
    const op = docker[opName];
    const result = await op(sourceId, containerId, ...args, config);
    res.json({ ok: true, ...result });
  } catch (err) {
    // dockerode 错误通常是 statusCode + message 格式。
    // errorMessage 已保证非空：原写法 `err.message || String(err)` 在
    // AggregateError 下会退化成字符串 "AggregateError"，同样没有诊断价值。
    const msg = errorMessage(err);
    const status = err.statusCode || (msg.toLowerCase().includes('not found') ? 404 : 500);
    // 只有 5xx 走统一契约；404「容器不存在」是业务结论，形状保持原样
    if (status >= 500) {
      const meta = DOCKER_OP_ERRORS[opName] || { action: '容器操作', code: 'DOCKER_OPERATION_FAILED' };
      return fail(res, status, `${meta.action}失败`, meta.code, err);
    }
    res.status(status).json({ error: msg });
  }
}

router.post('/api/docker/:sourceId/:containerId/start',  (req, res) => runDockerOp(req, res, 'startContainer'));
router.post('/api/docker/:sourceId/:containerId/stop',   (req, res) => runDockerOp(req, res, 'stopContainer'));
router.post('/api/docker/:sourceId/:containerId/restart', (req, res) => runDockerOp(req, res, 'restartContainer'));
router.post('/api/docker/:sourceId/:containerId/pause',  (req, res) => runDockerOp(req, res, 'pauseContainer'));
router.post('/api/docker/:sourceId/:containerId/unpause',(req, res) => runDockerOp(req, res, 'unpauseContainer'));
router.delete('/api/docker/:sourceId/:containerId',      (req, res) => runDockerOp(req, res, 'removeContainer'));

  return router;
}
