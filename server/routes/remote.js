/**
 * routes/remote.js — 远程服务器管理与操作（SSH）
 *
 * 从 server/index.js 抽出。全部 23 个路由都是 ./remote.js 的薄封装，
 * 注入两项：
 *   ensureSettings —— settings 在 index.js 中可被重新赋值，注入取值函数而非值本身
 *   stripThinking  —— 依赖 ensureSettings 的文本过滤器，无法做成无依赖工具函数
 *
 * 命令执行相关端点（/:id/exec、/:id/shell、/:id/aishell）的安全策略
 * 来自 ../security/shell-command-policy.js，与 docker 的 /exec 路由共用同一份。
 */
import express from 'express';
import { errorMessage } from '../errors.js';
import {
  evaluateCapacityAlerts,
  resolveCapacityThresholds,
} from '../capacity-alerts.js';
import * as remote from '../remote.js';
import { mapLimit } from '../concurrency.js';
import { getRemoteMfu } from '../gpu-mfu.js';
import {
  hasShellMetaChars, rejectUnlessRemoteExecEnabled,
  READONLY_COMMANDS, commandBaseName,
} from '../security/shell-command-policy.js';
import { isDemoMode, DEMO_DISABLED } from '../demo/mode.js';
import * as demoFixtures from '../demo/fixtures.js';

// ─── 5xx 统一错误契约（v1.7.2 全局错误中间件的补齐）────────────────────────
//
// 全局错误中间件只兜「未捕获」的异常；路由内自己 catch 的点位原本是
// `res.status(500).json({ error: errorMessage(err) })` —— 英文底层信息直接进
// `error`、且没有 `code`，客户端无法按错误类型分支。这里统一成：
//
//   { error: '<中文业务描述>', code: 'REMOTE_<WHAT>', detail?: '<底层摘要>' }
//
// 约定：`error` 只写「哪个操作失败了」（中文、无堆栈、无 SQL）；
// `code` 大写下划线、本文件前缀 `REMOTE_`；`detail` 是 errorMessage() 的简短摘要，
// 最多 DETAIL_MAX_LEN 字，**绝不放 err.stack**。状态码与原实现保持一致。
const DETAIL_MAX_LEN = 200;

/** 把任意抛出物（或已有字符串）收敛成一行摘要，≤200 字；无内容时返回 undefined */
export function errorDetail(value) {
  const text = String(
    typeof value === 'string' ? value : errorMessage(value),
  ).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > DETAIL_MAX_LEN ? `${text.slice(0, DETAIL_MAX_LEN - 1)}…` : text;
}

/** 5xx 响应体：{ error, code, detail? } —— detail 为空时不出现在响应里 */
function fail(res, status, error, code, value) {
  const body = { error, code };
  // 只有真的带了底层抛出物时才写 detail —— 纯状态类 5xx（如 503 采集器未启动）不编造原因。
  const detail = value === undefined ? undefined : errorDetail(value);
  if (detail) body.detail = detail;
  return res.status(status).json(body);
}

// ─── 远程服务器入参校验（P2-5）────────────────────────────────────────────
//
// 243 的实测：`POST /api/remote/servers` 传 `{}` 会 200 并落盘一条 name 为空、
// port=22 的记录；`port=65536` 也照样 200。这类记录在列表里显示为空白行，
// 点连接只会得到 ssh2 的 `Cannot parse privateKey`/认证失败，用户完全看不出是录入问题。
//
// 校验放在路由层（而不是 remote.addServer）：addServer 还被 FinalShell 导入复用，
// 那条路径已经自己兜了默认值，直接改 addServer 会连带影响导入语义。
//
// 关于 username：项目里**没有**「空用户名 = 当前用户」的兜底 —— connectServer()/testConnection()
// 都把 server.username 原样交给 node-ssh（ssh2 必须拿到用户名才能认证），
// 前端新建弹窗默认就是 'root'，FinalShell 导入缺省也是 'root'。
// 所以空用户名只会造出一台永远连不上的机器，这里按必填处理。

/** 字段长度上限：只为挡住明显异常的输入，不做业务假设 */
const NAME_MAX_LEN = 200;
const HOST_MAX_LEN = 255;
const USERNAME_MAX_LEN = 64;

/** 端口合法区间（TCP 端口 1–65535；0 与 65536+ 都不是可连接端口） */
export const SERVER_PORT_MIN = 1;
export const SERVER_PORT_MAX = 65535;

/**
 * 响应脱敏：把口令/私钥内容从返回对象里摘掉，只保留「有没有配」。
 * 历史遗留：POST /api/remote/servers 之前直接把 addServer() 的内存对象回给前端，
 * 里面带着明文 password（落盘时才加密）。GET /servers 早就不含这些字段，
 * 这里对齐同一口径，不改变「写成功/失败」的语义。
 */
export function maskServerSecrets(server) {
  if (!server || typeof server !== 'object' || Array.isArray(server)) return server;
  const { password, privateKey, privateKeyPath, ...rest } = server;
  return {
    ...rest,
    hasPassword: Boolean(password),
    hasPrivateKey: Boolean(privateKey),
    hasPrivateKeyPath: Boolean(privateKeyPath),
  };
}

/** 任意值 → 去掉首尾空白的字符串（null/undefined → ''） */
function text(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  return ''; // 对象/数组不是合法的文本字段
}

/** 把入参里的 port 规范成整数；无法规范化时返回 null（由调用方报错） */
function normalizePort(raw) {
  if (typeof raw === 'number') return Number.isInteger(raw) ? raw : null;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

/**
 * 校验新建/更新远程服务器的入参。
 *
 * @param {unknown} body 请求体
 * @param {{partial?: boolean}} [opts] partial=true 用于 PUT：只校验**出现了**的字段
 * @returns {{ok: true, value: object} | {ok: false, error: string, errors: {field: string, error: string, received?: unknown}[]}}
 */
export function validateServerPayload(body, { partial = false } = {}) {
  const src = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {};
  const errors = [];
  const value = { ...src };
  const present = (key) => Object.prototype.hasOwnProperty.call(src, key) && src[key] !== undefined;
  const fail = (field, error, received) => {
    errors.push(received === undefined ? { field, error } : { field, error, received });
  };

  // name：trim 后非空（addServer 会用 host 兜底，但那样列表里就没有可读名字了）
  if (!partial || present('name')) {
    const name = text(src.name);
    if (!name) fail('name', 'name 不能为空', src.name);
    else if (name.length > NAME_MAX_LEN) fail('name', `name 不能超过 ${NAME_MAX_LEN} 个字符`, name.length);
    else value.name = name;
  }

  // host：trim 后非空，且不能含空白（"10.0.0.1 22" 这类粘贴错误要在这里挡住）
  if (!partial || present('host')) {
    const host = text(src.host);
    if (!host) fail('host', 'host 不能为空', src.host);
    else if (host.length > HOST_MAX_LEN) fail('host', `host 不能超过 ${HOST_MAX_LEN} 个字符`, host.length);
    else if (/\s/.test(host)) fail('host', 'host 不能包含空白字符', host);
    else value.host = host;
  }

  // port：整数 1–65535；新建时缺省 22（与 addServer 的历史默认值一致）
  if (!partial || present('port')) {
    if (!present('port') || src.port === '') {
      value.port = 22;
    } else {
      const port = normalizePort(src.port);
      if (port === null || port < SERVER_PORT_MIN || port > SERVER_PORT_MAX) {
        fail('port', `port 必须是 ${SERVER_PORT_MIN}-${SERVER_PORT_MAX} 之间的整数`, src.port);
      } else {
        value.port = port;
      }
    }
  }

  // username：必填（理由见文件头注释）
  if (!partial || present('username')) {
    const username = text(src.username);
    if (!username) fail('username', 'username 不能为空', src.username);
    else if (username.length > USERNAME_MAX_LEN) fail('username', `username 不能超过 ${USERNAME_MAX_LEN} 个字符`, username.length);
    else value.username = username;
  }

  // 可选字段：只做「是不是文本」的轻校验，值本身（含首尾空白）不动 —— 口令不能 trim。
  for (const key of ['logPath', 'watchFiles']) {
    if (!present(key)) continue;
    const raw = src[key];
    if (raw === null || typeof raw === 'string' || Array.isArray(raw)) continue;
    fail(key, `${key} 必须是字符串`, typeof raw);
  }
  for (const key of ['password', 'privateKey', 'privateKeyPath']) {
    if (!present(key)) continue;
    if (typeof src[key] !== 'string') fail(key, `${key} 必须是字符串`, typeof src[key]);
  }

  if (errors.length > 0) {
    // `error` 保持字符串（前端弹窗直接显示 data.error），`errors` 给字段级高亮用
    return { ok: false, error: errors[0].error, errors };
  }
  return { ok: true, value };
}

export default function createRemoteRouter({ ensureSettings, stripThinking, statsScheduler }) {
  const router = express.Router();

  // ─── 演示模式（OPENLOG_DEMO=1）───────────────────────────────────────
  // 数据只来自 server/demo/fixtures.js（命名空间导入，导出缺失不会在链接阶段崩整条路由）。
  // 关闭演示模式时下面的分支都不会进，原有的 SSH / 采集器逻辑保持原样。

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

  /**
   * 演示模式下没有专属 fixture 的远程读接口（文件浏览 / 日志 tail / 搜索 / 读文件）：
   * 演示服务器 id 在真实 remote-servers.json 里并不存在，落到真实分支只会得到
   * 「服务器不存在」的 500。这里统一先回演示数据（能拼的用 fixture 拼，拼不了的空结果），
   * 绝不让请求走到 SSH 那一层。
   */
  function demoLogRows(file, lines) {
    const data = demoValue('demoLogTail', { file, lines });
    const rows = Array.isArray(data) ? data : (data?.logs || []);
    return Array.isArray(rows) ? rows : [];
  }

  /**
   * 演示日志行 → 纯文本。fixture 的行有两种写法（与真实接口一致）：
   * Log 记录用 `message`，容器/文件 tail 的原始行用 `line` / `content`。
   */
  function demoRowText(row) {
    return String(row?.content ?? row?.line ?? row?.message ?? '');
  }

  /** 演示服务器列表（数组，形状同 GET /api/remote/servers 的 servers[]） */
  function demoServers() {
    const data = demoValue('demoRemoteServers');
    return Array.isArray(data) ? data : (data?.servers || []);
  }

  /**
   * 演示模式下的批量状态快照 —— 形状与 statsScheduler.snapshot() 完全一致
   * （{ servers:[{serverId,serverName,stats,statsAt,statsError,mfu,mfuAt}], meta }）。
   * 算力监控页一次拿所有机器，所以这里按演示服务器逐台拼出 stats/mfu。
   */
  function demoStatsSnapshot() {
    const now = new Date().toISOString();
    const servers = demoServers().map((s) => ({
      serverId: s.id,
      serverName: s.name,
      stats: demoValue('demoRemoteStats', s.id) || null,
      statsAt: now,
      statsError: null,
      mfu: demoValue('demoMfu', s.id) || null,
      mfuAt: now,
    }));
    return {
      servers,
      meta: {
        total: servers.length,
        intervalMs: 5000,
        concurrency: 8,
        lastPass: null,
        collectedAt: now,
      },
    };
  }

// ========================================

// 批量状态快照：算力监控页一次拿所有机器（替代前端 1000 路扇出）
router.get('/api/remote/servers/stats', async (req, res) => {
  // 演示模式：不触发采集器（那会真去 SSH），直接用 fixture 拼同样的快照形状
  if (isDemoMode()) {
    const ids = req.query.ids ? String(req.query.ids).split(',').filter(Boolean) : null;
    const snap = demoStatsSnapshot();
    if (ids) snap.servers = snap.servers.filter(s => ids.includes(s.serverId));
    if (req.query.fields === 'gpu') {
      return res.json(demoJson({
        ...snap,
        servers: snap.servers.map(s => ({
          serverId: s.serverId,
          serverName: s.serverName,
          statsAt: s.statsAt,
          statsError: s.statsError,
          gpus: s.stats?.gpus ?? [],
          mfu: s.mfu ?? null,
          mfuAt: s.mfuAt ?? null,
        })),
      }));
    }
    return res.json(demoJson(snap));
  }
  try {
    if (!statsScheduler) return fail(res, 503, '远程状态采集器未启动', 'REMOTE_STATS_SCHEDULER_UNAVAILABLE');
    const ids = req.query.ids ? String(req.query.ids).split(',').filter(Boolean) : null;
    if (req.query.refresh === '1' || ids) {
      // 指定机器或显式要求刷新：按需补采（限并发），再返回快照
      await statsScheduler.ensure(ids || undefined);
      const snap = statsScheduler.snapshot();
      if (!ids) return res.json(snap);
      return res.json({ ...snap, servers: snap.servers.filter(s => ids.includes(s.serverId)) });
    }
    const snap = statsScheduler.snapshot();
    // ?fields=gpu → 只回显卡相关字段。1000 台时完整 stats（含进程/磁盘）会有几 MB，
    // 算力监控页只关心 GPU，瘦身后体积能小一个量级。
    if (req.query.fields === 'gpu') {
      return res.json({
        ...snap,
        servers: snap.servers.map(s => ({
          serverId: s.serverId,
          serverName: s.serverName,
          statsAt: s.statsAt,
          statsError: s.statsError,
          gpus: s.stats?.gpus ?? [],
          mfu: s.mfu ?? null,
          mfuAt: s.mfuAt ?? null,
        })),
      });
    }
    res.json(snap);
  } catch (err) {
    fail(res, 500, '获取远程服务器状态快照失败', 'REMOTE_STATS_SNAPSHOT_FAILED', err);
  }
});

// Get all remote servers
router.get('/api/remote/servers', (req, res) => {
  // 演示模式：真实服务器清单来自 remote-servers.json，这里换 fixture
  if (isDemoMode()) return res.json(demoJson({ servers: demoServers() }));
  try {
    const servers = remote.getServers();
    res.json({ servers });
  } catch (err) {
    fail(res, 500, '获取远程服务器列表失败', 'REMOTE_SERVERS_LIST_FAILED', err);
  }
});

// Add a new remote server
router.post('/api/remote/servers', async (req, res) => {
  // 演示模式：写操作（落盘 remote-servers.json）一律禁用
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  // 入参校验：`{}` / port=65536 / port='abc' 都必须 400 + 字段级原因，不能静默落盘
  const verdict = validateServerPayload(req.body);
  if (!verdict.ok) {
    return res.status(400).json({ error: verdict.error, errors: verdict.errors });
  }
  try {
    const server = remote.addServer(verdict.value);
    // 响应里不带明文口令：addServer 返回的是内存对象（含 password/privateKey），
    // 这里按老约定脱敏（历史上有端点直接把明文回给前端）
    res.json({ success: true, server: maskServerSecrets(server) });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

// Update remote server
router.put('/api/remote/servers/:id', (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  // PUT 是「部分更新」：只校验发过来的字段，避免只改密码的请求被 name 校验挡住
  const verdict = validateServerPayload(req.body, { partial: true });
  if (!verdict.ok) {
    return res.status(400).json({ error: verdict.error, errors: verdict.errors });
  }
  try {
    const server = remote.updateServer(req.params.id, verdict.value);
    if (!server) {
      return res.status(404).json({ error: '服务器不存在' });
    }
    res.json({ success: true, server: maskServerSecrets(server) });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

// Delete remote server
router.delete('/api/remote/servers/:id', (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const deleted = remote.deleteServer(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: '服务器不存在' });
    }
    res.json({ success: true });
  } catch (err) {
    fail(res, 500, '删除远程服务器失败', 'REMOTE_SERVER_DELETE_FAILED', err);
  }
});

// Test connection to a remote server
router.post('/api/remote/test', async (req, res) => {
  // 演示模式：绝不建立真实 SSH 连接
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  const b = req.body || {};
  try {
    // 诊断日志：把「浏览器实际发来了什么」记下来。
    // 只记**有没有**、**长度**、以及**首尾是否有空白**，绝不记密码/私钥的值 ——
    // 认证失败时最常见的歧义就是「密码到底发出去了没有、是不是被前端丢了」，
    // 之前没有任何地方能回答这个问题，只能靠猜。
    //
    // 首尾空白单独标出来是因为复制粘贴时最常带上尾随空格，
    // 而且这一点不会泄露密码内容。（刻意不记 hash：弱密码的 hash 前缀可被爆破。）
    const pw = typeof b.password === 'string' ? b.password : '';
    const pwNote = !pw ? '无'
      : pw !== pw.trim() ? `有(${pw.length}字符, ⚠️ 首尾有空白)`
      : `有(${pw.length}字符)`;
    console.log(
      '[Remote/test] ' +
      `host=${b.host}:${b.port || 22} user=${b.username} ` +
      `password=${pwNote} ` +
      `privateKey=${b.privateKey ? '有' : '无'} privateKeyPath=${b.privateKeyPath || '无'} ` +
      `serverId=${b.serverId || '无'}`
    );

    const result = await remote.testConnection(b);
    if (!result?.success) console.warn('[Remote/test] 失败:', result?.error);
    res.json(result);
  } catch (err) {
    console.warn('[Remote/test] 异常:', errorMessage(err));
    res.status(400).json({ success: false, error: errorMessage(err) });
  }
});

// ─── 批量连接 / 断开（页面「一键重连」「一键断开」「全选」）────────────────
// ⚠️ 必须注册在 /api/remote/servers/:id/connect 之前：
// Express 按注册顺序匹配，否则 "batch" 会被当作 :id 抢走。

/** 批量操作的最大并发：1000 台同时握手会打满 CPU 和目标机 sshd */
const BATCH_CONNECT_CONCURRENCY = Number(process.env.OPENLOG_BATCH_CONNECT_CONCURRENCY) || 12;

/** 校验并去重 ids 参数 */
function normalizeIds(body) {
  const rawList = Array.isArray(body?.ids) ? body.ids : [];
  const ids = [...new Set(rawList.map(v => String(v || '').trim()).filter(Boolean))];
  return ids;
}

/**
 * 批量连接：对每台调 connectServer，限并发，返回逐台结果。
 * 单台失败不影响其它台（用户可能就是想"能连的都连上"）。
 */
router.post('/api/remote/servers/batch/connect', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  const ids = normalizeIds(req.body);
  if (ids.length === 0) return res.status(400).json({ error: '缺少 ids' });
  const known = new Set(remote.getServers().map(s => s.id));
  const unknown = ids.filter(id => !known.has(id));

  const t0 = Date.now();
  const results = await mapLimit(ids.filter(id => known.has(id)), BATCH_CONNECT_CONCURRENCY, async (id) => {
    try {
      await remote.connectServer(id);
      return { id, ok: true };
    } catch (err) {
      return { id, ok: false, error: errorMessage(err) };
    }
  });
  const ok = results.filter(r => r.ok).length;
  console.log(`[Remote] 批量连接: ${ok}/${results.length} 成功，耗时 ${Date.now() - t0}ms`);
  res.json({ total: ids.length, ok, failed: results.length - ok, unknown, results, durationMs: Date.now() - t0 });
});

/**
 * 批量断开：对每台调 disconnectServer。
 * 断开原本就是本地清理（不依赖网络），串行也很快，但仍限并发避免同时 dispose 太多连接。
 */
router.post('/api/remote/servers/batch/disconnect', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  const ids = normalizeIds(req.body);
  if (ids.length === 0) return res.status(400).json({ error: '缺少 ids' });
  const known = new Set(remote.getServers().map(s => s.id));
  const unknown = ids.filter(id => !known.has(id));

  const results = await mapLimit(ids.filter(id => known.has(id)), BATCH_CONNECT_CONCURRENCY, async (id) => {
    try {
      await remote.disconnectServer(id);
      return { id, ok: true };
    } catch (err) {
      return { id, ok: false, error: errorMessage(err) };
    }
  });
  const ok = results.filter(r => r.ok).length;
  console.log(`[Remote] 批量断开: ${ok}/${results.length} 成功`);
  res.json({ total: ids.length, ok, failed: results.length - ok, unknown, results });
});

// Connect to a remote server
router.post('/api/remote/servers/:id/connect', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const result = await remote.connectServer(req.params.id);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: errorMessage(err) });
  }
});

// Disconnect from a remote server
router.post('/api/remote/servers/:id/disconnect', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    await remote.disconnectServer(req.params.id);
    res.json({ success: true });
  } catch (err) {
    fail(res, 500, '断开远程服务器连接失败', 'REMOTE_DISCONNECT_FAILED', err);
  }
});

// FinalShell 密码解密
function decryptFinalShellPassword(encrypted) {
  try {
    const key = 'FinalShell';
    let result = '';
    for (let i = 0; i < encrypted.length; i++) {
      result += String.fromCharCode(encrypted.charCodeAt(i) ^ key.charCodeAt(i % key.length));
    }
    return result;
  } catch {
    return encrypted;
  }
}

// 导入 FinalShell 配置
router.post('/api/remote/import', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const { configs } = req.body;
    if (!configs || !Array.isArray(configs)) {
      return res.status(400).json({ error: '缺少 configs 数组' });
    }

    let imported = 0;
    let skipped = 0;
    const errors = [];

    for (const config of configs) {
      try {
        // 解析 FinalShell 格式
        const serverData = {
          name: config.name || config.host,
          host: config.host,
          port: config.port || 22,
          username: config.user_name || config.username || 'root',
          password: config.password || '',
        };

        // 尝试解密密码（FinalShell 格式）
        if (serverData.password && serverData.password.length > 0) {
          // 如果不是 OpenLog 格式 (iv:authTag:cipher)，尝试 FinalShell 解密
          if (!serverData.password.includes(':')) {
            const decrypted = decryptFinalShellPassword(serverData.password);
            if (decrypted && decrypted.length > 0 && /^[\x20-\x7E]+$/.test(decrypted)) {
              serverData.password = decrypted;
            }
          }
          // OpenLog 加密格式密码直接传给 addServer（会再次加密存储，解出明文使用）
        }

        // 添加服务器（自动去重）
        const result = remote.addServer(serverData);
        if (result) {
          imported++;
        } else {
          skipped++;
        }
      } catch (err) {
        errors.push({ config: config.name || config.host, error: errorMessage(err) });
      }
    }

    res.json({ success: true, imported, skipped, errors });
  } catch (err) {
    fail(res, 500, '导入远程服务器配置失败', 'REMOTE_IMPORT_FAILED', err);
  }
});

// 已移除 GET /api/remote/servers/:id/password
// 该端点曾以明文返回已存储的 SSH 密码。编辑弹窗现在留空即表示不修改，
// 由 remote.updateServer() 保留原有密码；后端连接仍可正常使用已存密码。

// 导出服务器配置（不含凭据，仅配置）
router.get('/api/remote/export', async (req, res) => {
  try {
    // 用"解构丢弃"去掉密码字段：ESLint 会报 password 未使用，但这是**故意的**
    const servers = remote.getServersWithEncryptedPasswords().map((server) => {
      const { password: _password, ...rest } = server;
      return rest;
    });
    res.json({ servers });
  } catch (err) {
    fail(res, 500, '导出远程服务器配置失败', 'REMOTE_EXPORT_FAILED', err);
  }
});

// List remote files
router.get('/api/remote/servers/:id/files', async (req, res) => {
  // 演示模式：目录列表用演示日志文件名拼（形状同真实响应 { files, dirs, currentPath }）
  if (isDemoMode()) {
    const data = demoValue('demoLogFiles');
    const list = Array.isArray(data) ? data : (data?.files || []);
    const files = list.map((f) => ({ name: f.name, path: f.path, size: f.size, isLog: String(f.name).endsWith('.log') }));
    return res.json(demoJson({ files, dirs: [], currentPath: String(req.query.path || '') }));
  }
  try {
    const { path: subPath } = req.query;
    const result = await remote.listRemoteFiles(req.params.id, subPath);
    res.json(result);
  } catch (err) {
    fail(res, 500, '列出远程目录失败', 'REMOTE_LIST_FILES_FAILED', err);
  }
});

// Read remote log file
router.get('/api/remote/servers/:id/logs', async (req, res) => {
  // 演示模式：日志 tail 来自 demoLogTail（这就是契约里 demoLogTail 对应的读取端点）
  if (isDemoMode()) {
    const { file, lines } = req.query;
    if (!file) {
      return res.status(400).json({ demo: true, error: '缺少文件路径' });
    }
    // fixture 与真实 readRemoteFile 同形：{ logs, fileInfo?, totalLines? }
    const data = demoValue('demoLogTail', { file: String(file), lines: parseInt(lines, 10) || 200 });
    const logs = Array.isArray(data) ? data : (data?.logs || []);
    const payload = { logs, totalLines: Number.isFinite(data?.totalLines) ? data.totalLines : logs.length };
    if (data?.fileInfo) payload.fileInfo = data.fileInfo;
    return res.json(demoJson(payload));
  }
  try {
    const { file, lines, search, level } = req.query;
    if (!file) {
      return res.status(400).json({ error: '缺少文件路径' });
    }
    const result = await remote.readRemoteFile(req.params.id, file, {
      lines: parseInt(lines) || 200,
      search,
      level,
    });
    res.json(result);
  } catch (err) {
    fail(res, 500, '读取远程日志失败', 'REMOTE_READ_LOG_FAILED', err);
  }
});

// Search remote logs
router.get('/api/remote/servers/:id/search', async (req, res) => {
  // 演示模式：不 grep 远程机器。演示日志里能对上的行按真实结果形状回，
  // 对不上就是空结果（{ results, files, total }），绝不建 SSH。
  if (isDemoMode()) {
    const { q } = req.query;
    if (!q) {
      return res.status(400).json({ demo: true, error: '缺少搜索关键词' });
    }
    const needle = String(q).toLowerCase();
    const rows = demoLogRows('', 500).filter((r) => demoRowText(r).toLowerCase().includes(needle));
    const results = rows.map((r, i) => ({
      file: String(req.query.path || ''),
      line: i + 1,
      content: demoRowText(r),
      level: r.level,
    }));
    return res.json(demoJson({ results, files: [], total: results.length }));
  }
  try {
    const { q, path: searchPath, pattern } = req.query;
    if (!q) {
      return res.status(400).json({ error: '缺少搜索关键词' });
    }
    const result = await remote.searchRemoteLogs(req.params.id, q, {
      path: searchPath,
      pattern,
    });
    res.json(result);
  } catch (err) {
    fail(res, 500, '搜索远程日志失败', 'REMOTE_SEARCH_LOGS_FAILED', err);
  }
});

// 读取远程文件原始内容（编辑器用）
router.get('/api/remote/servers/:id/file/read', async (req, res) => {
  // 演示模式：文件内容用 demoLogTail 的行拼出来（形状同真实响应 { content }），不读远程文件
  if (isDemoMode()) {
    const { path: filePath } = req.query;
    if (!filePath) return res.status(400).json({ demo: true, error: '缺少文件路径' });
    const content = demoLogRows(String(filePath), 400).map(demoRowText).join('\n');
    return res.json(demoJson({ content }));
  }
  try {
    const { path: filePath } = req.query;
    if (!filePath) return res.status(400).json({ error: '缺少文件路径' });
    const result = await remote.readRemoteFileRaw(req.params.id, filePath);
    if (result.error) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    fail(res, 500, '读取远程文件失败', 'REMOTE_READ_FILE_FAILED', err);
  }
});

// 写入远程文件内容（编辑器用）
router.post('/api/remote/servers/:id/file/write', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const { path: filePath, content } = req.body;
    if (!filePath || content === undefined) return res.status(400).json({ error: '缺少参数' });
    const result = await remote.writeRemoteFile(req.params.id, filePath, content);
    if (result.error) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    fail(res, 500, '写入远程文件失败', 'REMOTE_WRITE_FILE_FAILED', err);
  }
});

/**
 * 远程文件操作：重命名 / 移动 / 复制 / 新建目录 / 删除 / 改权限
 *
 * 之前文件面板只能读、写、上传 —— 用户右键没有任何操作，连重命名都做不了。
 * 路径校验、危险目录拦截、shell 转义都在 remote-file-ops.js（纯函数，有单测）。
 */
router.post('/api/remote/servers/:id/file/op', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const { op, path: targetPath, newPath, mode } = req.body || {};
    if (!op) return res.status(400).json({ error: '缺少 op 参数' });
    if (!targetPath) return res.status(400).json({ error: '缺少 path 参数' });
    const result = await remote.remoteFileOp(req.params.id, { op, path: targetPath, newPath, mode });
    if (result.error) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    fail(res, 500, '远程文件操作失败', 'REMOTE_FILE_OP_FAILED', err);
  }
});

// 上传文件到远程服务器
router.post('/api/remote/servers/:id/file/upload', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const { path: remotePath, content: base64Content, name } = req.body;
    if (!remotePath || !base64Content) return res.status(400).json({ error: '缺少参数' });
    const buffer = Buffer.from(base64Content, 'base64');
    const result = await remote.uploadRemoteFile(req.params.id, buffer, remotePath, name);
    if (result.error) return fail(res, 500, '上传远程文件失败', 'REMOTE_UPLOAD_FAILED', result.error);
    res.json(result);
  } catch (err) {
    fail(res, 500, '上传远程文件失败', 'REMOTE_UPLOAD_EXCEPTION', err);
  }
});

// ─── 分片上传 API ──────────────────────────────────────

// 初始化分片上传
router.post('/api/remote/servers/:id/file/upload/init', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const { path: remotePath, fileSize } = req.body;
    if (!remotePath || !fileSize) return res.status(400).json({ error: '缺少参数' });
    const result = await remote.initChunkedUpload(req.params.id, remotePath, fileSize);
    if (result.error) return fail(res, 500, '初始化分片上传失败', 'REMOTE_UPLOAD_INIT_FAILED', result.error);
    res.json(result);
  } catch (err) {
    fail(res, 500, '初始化分片上传失败', 'REMOTE_UPLOAD_INIT_EXCEPTION', err);
  }
});

// 上传单个分片
router.post('/api/remote/servers/:id/file/upload/chunk', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const { uploadId, chunkIndex, data: base64Data } = req.body;
    if (!uploadId || chunkIndex === undefined || !base64Data) return res.status(400).json({ error: '缺少参数' });
    const result = await remote.uploadChunk(req.params.id, uploadId, chunkIndex, base64Data);
    if (result.error) return fail(res, 500, '上传分片失败', 'REMOTE_UPLOAD_CHUNK_FAILED', result.error);
    res.json(result);
  } catch (err) {
    fail(res, 500, '上传分片失败', 'REMOTE_UPLOAD_CHUNK_EXCEPTION', err);
  }
});

// 完成分片上传
router.post('/api/remote/servers/:id/file/upload/complete', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const { uploadId, totalChunks } = req.body;
    if (!uploadId || !totalChunks) return res.status(400).json({ error: '缺少参数' });
    const result = await remote.completeChunkedUpload(req.params.id, uploadId, totalChunks);
    if (result.error) {
      console.error('[upload/complete]', result.error);
      return fail(res, 500, '合并分片失败', 'REMOTE_UPLOAD_COMPLETE_FAILED', result.error);
    }
    res.json(result);
  } catch (err) {
    console.error('[upload/complete] uncaught:', errorMessage(err));
    fail(res, 500, '合并分片失败', 'REMOTE_UPLOAD_COMPLETE_EXCEPTION', err);
  }
});

// 取消分片上传
router.post('/api/remote/servers/:id/file/upload/cancel', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    const { uploadId } = req.body;
    await remote.cancelChunkedUpload(req.params.id, uploadId);
    res.json({ success: true });
  } catch (err) {
    fail(res, 500, '取消分片上传失败', 'REMOTE_UPLOAD_CANCEL_FAILED', err);
  }
});

// Get remote system stats
/**
 * 给远程 stats 补 `capacityAlerts`（与 `/api/monitor/stats` 同形状）。
 *
 * 输入口径：
 *   · 内存百分比：远程 stats 的 memory 可能是数字/字符串/对象（历史上三种都出现过），
 *     能算就算，算不出就跳过内存那一条；
 *   · 磁盘：把 disk 数组里每块盘的 usePercent 交给判定（判定内部自行取最满的那块）。
 * 阈值来源：`capacityAlertOverrides['remote:<id>']` → 全局，与弹窗显示的来源一致。
 */
function withDeviceCapacityAlerts(stats, serverId) {
  if (!stats || typeof stats !== 'object' || stats.offline) return stats;
  const settings = typeof ensureSettings === 'function' ? ensureSettings() : {};
  const deviceKey = `remote:${serverId}`;
  const thresholds = resolveCapacityThresholds(settings, deviceKey);

  const memRaw = stats.memory;
  const memPct = typeof memRaw === 'number'
    ? memRaw
    : typeof memRaw === 'string'
      ? Number.parseFloat(memRaw)
      : Number.isFinite(Number(memRaw?.percent))
        ? Number(memRaw.percent)
        : Number.isFinite(Number(memRaw?.used)) && Number.isFinite(Number(memRaw?.total)) && Number(memRaw.total) > 0
          ? (Number(memRaw.used) / Number(memRaw.total)) * 100
          : null;

  const disks = Array.isArray(stats.disk)
    ? stats.disk
        .map((d) => {
          if (!d || typeof d !== 'object') return null;
          const pct = Number.isFinite(Number(d.usePercent)) ? Number(d.usePercent) : null;
          if (pct === null) return null;
          return { name: d.name || d.mount || 'disk', usePercent: pct };
        })
        .filter(Boolean)
    : [];

  const alerts = evaluateCapacityAlerts(
    { memoryPercent: memPct, disks },
    undefined,
    { deviceKey, overrides: settings.capacityAlertOverrides },
  );

  return { ...stats, capacityAlerts: alerts, capacityThresholds: thresholds };
}

router.get('/api/remote/servers/:id/stats', async (req, res) => {
  // 演示模式：不读采集器缓存、不 SSH
  if (isDemoMode()) return res.json(demoJson(demoValue('demoRemoteStats', req.params.id) || {}));
  try {
    // 采集器刚采过就直接给缓存，避免同一台机器被前端和后台重复 SSH 一遍
    if (statsScheduler?.isFresh(req.params.id)) {
      const cached = statsScheduler.get(req.params.id);
      if (cached?.stats) return res.json(cached.stats);
    }
    const stats = await remote.getRemoteSystemStats(req.params.id);
    // 远程设备的容量告警：以前只有本机路径（routes/monitor.js 注入的采集）会产生
    // capacityAlerts，于是 capacityAlertOverrides 里的 `remote:<id>` 只是「存得住、
    // 校验得住、UI 可编辑」，永远不会真的判定。这里在返回前补上同一套判定。
    try {
      res.json(withDeviceCapacityAlerts(stats, req.params.id));
    } catch (err) {
      // 判定失败不能挡住 stats（监控页面首要需求是看到数字）
      console.warn(`[Capacity] 远程容量告警判定失败（${req.params.id}）：${errorMessage(err)}`);
      res.json(stats);
    }
  } catch (err) {
    // 未连接不算错误，前端静默处理
    if (err.message === '服务器未连接') {
      res.json({ offline: true });
    } else {
      fail(res, 500, '获取远程服务器系统状态失败', 'REMOTE_STATS_FAILED', err);
    }
  }
});

/**
 * MFU（模型算力利用率）—— 独立端点，避免拖慢 /stats。
 *
 * /stats 是 30 秒轮询的热路径，而 MFU 需要读 vLLM /metrics 并做两次差分采样
 * （冷启动要 sleep 2s）。放同一个接口会让监控页每次都变慢，所以拆开：
 * 前端单独请求、失败不影响显卡状态展示。
 */
router.get('/api/remote/servers/:id/mfu', async (req, res) => {
  // 演示模式：MFU 要读 vLLM /metrics 并做两次差分采样，这里直接给 fixture
  if (isDemoMode()) return res.json(demoJson(demoValue('demoMfu', req.params.id) || {}));
  try {
    const result = await getRemoteMfu(req.params.id);
    res.json(result);
  } catch (err) {
    res.json({ available: false, reason: errorMessage(err) });
  }
});


// Execute command on remote server (with caution!)
router.post('/api/remote/servers/:id/exec', async (req, res) => {
  // 演示模式：远程执行一律禁用（先于安全策略判断，口径统一为 409）
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    if (rejectUnlessRemoteExecEnabled(res)) return;
    const { command } = req.body;
    if (!command) {
      return res.status(400).json({ error: '缺少命令' });
    }
    // 安全限制：先拒绝元字符/命令链接，再校验命令白名单
    if (hasShellMetaChars(command)) {
      return res.status(403).json({ error: '命令被安全策略阻止: 不允许 shell 元字符或命令链接' });
    }
    const cmdBase = commandBaseName(command);
    if (!READONLY_COMMANDS.includes(cmdBase)) {
      return res.status(403).json({ error: '命令不允许执行' });
    }
    const result = await remote.execRemoteCommand(req.params.id, command);
    res.json(result);
  } catch (err) {
    fail(res, 500, '远程命令执行失败', 'REMOTE_EXEC_FAILED', err);
  }
});

// Execute shell command on remote server
router.post('/api/remote/servers/:id/shell', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    if (rejectUnlessRemoteExecEnabled(res)) return;
    const { command, timeout } = req.body;
    if (!command) {
      return res.status(400).json({ error: '缺少命令' });
    }
    // 安全限制：先拒绝元字符/命令链接，再校验命令白名单
    if (hasShellMetaChars(command)) {
      return res.status(403).json({ error: '命令被安全策略阻止: 不允许 shell 元字符或命令链接' });
    }
    const cmdBase = commandBaseName(command);
    if (!READONLY_COMMANDS.includes(cmdBase)) {
      return res.status(403).json({ error: `命令被安全策略阻止: ${cmdBase}` });
    }
    const result = await remote.execShellCommand(req.params.id, command, timeout);
    res.json({ success: true, ...result });
  } catch (err) {
    // success:false 保留：前端按它判断「没执行成功」，与错误契约并存。
    const body = { success: false, error: '远程 shell 命令执行失败', code: 'REMOTE_SHELL_FAILED' };
    const detail = errorDetail(err);
    if (detail) body.detail = detail;
    res.status(500).json(body);
  }
});

// AI Shell: 自然语言转 Shell 命令并执行
router.post('/api/remote/:id/aishell', async (req, res) => {
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  try {
    if (rejectUnlessRemoteExecEnabled(res)) return;
    const { prompt } = req.body;
    if (!prompt || !prompt.trim()) {
      return res.status(400).json({ error: '缺少提示词' });
    }

    const serverId = req.params.id;
    const server = remote.getServers().find(s => s.id === serverId);
    if (!server) {
      return res.status(404).json({ error: '服务器不存在' });
    }

    // 获取 LLM 配置
    const settings = ensureSettings();
    const apiKey = settings.openaiApiKey;
    const baseUrl = settings.openaiBaseUrl || 'http://localhost:11434/v1';
    const model = settings.model;
    const isLocalModel = baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1') || baseUrl.includes('0.0.0.0');

    if (!apiKey && !isLocalModel) {
      return res.status(400).json({ error: '未配置 LLM API Key，请在设置中配置' });
    }
    if (!model) {
      return res.status(400).json({ error: '未配置 LLM 模型，请在设置中配置' });
    }

    // 获取系统信息作为上下文
    let systemContext = '';
    try {
      const stats = await remote.getRemoteSystemStats(serverId);
      if (!stats.error) {
        systemContext = `\n\n当前服务器状态（${server.host}）：\n` +
          `- CPU 使用率: ${stats.cpu?.load?.toFixed(1) || 'N/A'}%\n` +
          `- 内存: ${(stats.memory?.used / 1e9).toFixed(1) || 'N/A'}/${(stats.memory?.total / 1e9).toFixed(1) || 'N/A'} GB\n` +
          `- 磁盘: ${stats.disk?.map(d => `${d.name} ${d.usePercent}%`).join(', ') || 'N/A'}`;
      }
    } catch (_) {}

    // 调用 LLM 翻译为 Shell 命令
    const OpenAI = (await import('openai')).default;
    const openai = new OpenAI({ apiKey: apiKey || 'ollama', baseURL: baseUrl });

    const systemPrompt = `你是一个专业的 Linux 运维工程师。用户会用自然语言描述他们想执行的操作。
你需要将用户的请求转换为一个或多个安全的 Shell 命令。

重要规则：
1. 只输出安全的只读命令（ls, cat, head, tail, grep, find, du, df, free, ps, top, uptime, date, netstat, ss, lsof, journalctl, systemctl status, docker ps, docker logs, nvidia-smi, iostat, vmstat, uname, hostname, whoami, id, pwd, env, ip, ping, curl, wget, stat, wc, sort, uniq, awk, sed）
2. 绝对不能执行写入、删除、修改类命令（rm, mv, dd, mkfs, fdisk, shutdown, reboot, systemctl start/stop/restart, docker rm/stop/kill）
3. 如果用户的请求涉及危险操作，回复一个安全的替代方案
4. 尽量用单个命令，必要时用管道组合
5. 限制输出量（使用 head -20 或 tail -50 等）

返回格式为 JSON：
{
  "command": "要执行的 shell 命令",
  "explanation": "简短的中文解释（1-2句话）"
}

只返回 JSON，不要包含其他内容。${systemContext}`;

    const response = await openai.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `请将以下请求转换为 Shell 命令：${prompt.trim()}` }
      ],
      temperature: 0.1,
      timeout: 60_000,
      response_format: { type: 'json_object' }
    });

    const llmOutput = stripThinking(response.choices[0].message.content);
    let parsed;
    try {
      parsed = JSON.parse(llmOutput);
    } catch {
      // 尝试从文本中提取 JSON
      const jsonMatch = llmOutput.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        parsed = JSON.parse(jsonMatch[0]);
      } else {
        // raw 保留：排障要看模型到底回了什么；error 只放中文业务描述。
        return res.status(500).json({ error: 'AI 返回格式错误，请重试', code: 'REMOTE_AI_SHELL_PARSE_FAILED', detail: errorDetail(llmOutput), raw: llmOutput });
      }
    }

    const command = parsed.command || '';
    const explanation = parsed.explanation || '';

    if (!command) {
      return res.status(400).json({ error: 'AI 未能生成有效命令', raw: llmOutput });
    }

    // 安全校验：先拒绝元字符/命令链接，再检查命令白名单
    if (hasShellMetaChars(command)) {
      return res.status(403).json({ error: 'AI 生成的命令被安全策略阻止: 不允许 shell 元字符或命令链接', command, explanation });
    }
    const cmdBase = commandBaseName(command);
    if (!READONLY_COMMANDS.includes(cmdBase)) {
      return res.status(403).json({ error: `AI 生成的命令被安全策略阻止: ${cmdBase}`, command, explanation });
    }

    // 执行命令
    const result = await remote.execShellCommand(serverId, command, 30000);

    res.json({
      success: true,
      command,
      explanation,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.code
    });

  } catch (err) {
    fail(res, 500, 'AI Shell 请求失败', 'REMOTE_AI_SHELL_FAILED', err);
  }
});
  return router;
}
