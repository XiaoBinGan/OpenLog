// .env 必须在其它 import 之前加载：ESM 会先求值所有 import，
// remote.js / docker.js 等在模块初始化阶段就会读 process.env
// （例如 OPENLOG_SECRET_KEY 决定 SSH 密码的加密密钥）。
// 旧写法在 import 之后才 dotenv.config()，那些模块拿到的是空值，
// 于是回退到源码内置密钥 —— .env 里的 OPENLOG_SECRET_KEY 形同虚设。
import 'dotenv/config';
import express from 'express';
import { errorMessage, isTransientNetworkError } from './errors.js';
import { isImageUnsupportedError, setCachedVisionSupport } from './vision-probe.js';
import cors from 'cors';
import compression from 'compression';
import { APP_VERSION, APP_COMMIT, shouldCompress } from './runtime-info.js';
import { normalizeStoredLevels } from './routes/settings.js';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import os from 'os';
import * as si from 'systeminformation';
import chokidar from 'chokidar';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as remote from './remote.js';
import { runAgent, classifyCommand, MAX_STEPS, MAX_STEPS_CAP, MAX_WALL_MS, MAX_WALL_CAP_MS } from './ai-shell.js';
import * as docker from './docker.js';
import { ContainerLogWatcher, detectSelfContainerId } from './container-log-watch.js';
import { parseLogLevel } from './log-level.js';
import { warnIfUnconfigured as warnIfHostGpuUnconfigured } from './gpu-host-ssh.js';
import { dedupeDisks } from './disk-utils.js';
import { applyPatrolResults } from './patrol-cache.js';
import gpuRouter from './routes/gpu.js';
import skillsRouter from './routes/skills.js';
import createMonitorRouter, { collectSystemStats, createStatsCache, memorySnapshot } from './routes/monitor.js';
import {
  LOCAL_DEVICE_KEY,
  capacitySettingsForDevice,
  withDeviceCapacityThresholds,
} from './capacity-alerts.js';
import { createTsdbSubsystem } from './tsdb/index.js';
import { setExtraResourceKeys } from './infra/accelerator/generic.js';
import { systemStatsToSamples } from './tsdb/self-metrics.js';
import { samplesToHistory, HISTORY_METRIC_NAMES } from './tsdb/history.js';
import { createPrometheusRouter } from './routes/prometheus.js';
import { validateQueryArgs as validateMetricQuery, summarizeQueryResult } from './tsdb/ai-tools.js';
import { createEvaluator as createTsdbEvaluator } from './tsdb/promql-engine.js';
import createLogsRouter from './routes/logs.js';
import createAnalysisRouter from './routes/analysis.js';
import assistantMemoryRouter from './routes/assistant-memory.js';
import createModelsRouter from './routes/models.js';
import createDbRouter from './routes/db-info.js';
import createRemoteRouter from './routes/remote.js';
import { createStatsScheduler } from './stats-scheduler.js';
import { createDigestScheduler } from './pai/digest-scheduler.js';
import { getLiveSnapshot } from './pai/live.js';
import { getAttribution } from './pai/attribution-live.js';
import { mapLimit } from './concurrency.js';
import createSettingsRouter, { SENSITIVE_KEYS } from './routes/settings.js';
import createDockerRouter from './routes/docker.js';
import createK8sRouter from './routes/k8s.js';
import createCloudRouter from './routes/cloud.js';
// Agent 的 K8s 工具要同步建 client（不能用 await import）
import * as k8sClientForAgent from './k8s/client.js';
import * as k8sKubeconfigForAgent from './k8s/kubeconfig.js';
import { isDemoMode } from './demo/mode.js';
import createChatRouter from './routes/chat.js';
import { AGENT_TOOL_NAMES, executeAgentTool } from './agent-tools.js';
import createAuthRouter from './routes/auth.js';
import { isLoopbackAddress } from './security/loopback.js';
import { migrateWatchSourceFields } from './settings-migrations.js';
import { initDb, getDb, getDbType, getDbInfo, getRawDb, getSqlitePath, getKv, setKv, insertLogRecord, upsertMachine, getAlertConfig, closeDb, pruneOldRecords, checkpoint, ensureBuiltinSkills, isDbReady, setSlowQuerySink } from './db/index.js';
import { BUILTIN_SKILLS } from './default-skills.js';
import { resolveDockerTransport } from './docker-transport.js';
import { getRemoteMfu } from './gpu-mfu.js';
// ── 监控体系（接口指标 / 数据库采样 / 慢查询 / 依赖拨测 / 接口清单）──
// 全部可用 OPENLOG_METRICS=off 关闭；关掉时中间件与采样器直接旁路，面板显示「未启用」。
import { createRegistry } from './metrics/registry.js';
import { createApiMetricsMiddleware } from './metrics/api-middleware.js';
import { normalizeRoutePath, shouldSkipPath } from './metrics/route-pattern.js';
import { createApiStore } from './metrics/api-store.js';
import { createDbSampler } from './metrics/db-sampler.js';
import { createSlowQueryLog } from './metrics/slow-query.js';
import { createProbes } from './dependency-probe.js';
import { buildOpenApi, collectRoutes, renderDocsHtml } from './openapi.js';
import createDbMonitorRouter from './routes/db-monitor.js';
import createApiMonitorRouter from './routes/api-monitor.js';
import createOpenApiRouter from './routes/openapi.js';
import { createVerifyClient, createHandleProtocols, evaluateUpgradeRequest } from './ws-auth.js';
import { startMonitoring, stopMonitoring } from './monitoring.js';
// ── 外部数据源（切机器看数据的落地方式：登记别人的库 + 探别人的 swagger）──
import { createDatasourceStore } from './datasource/store.js';
import { maskSecret } from './datasource/discover.js';
import createDatasourceRouter from './routes/datasource.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── 鉴权 ──────────────────────────────────────────────────
const TOKEN_FILE = path.join(__dirname, '..', 'data', '.auth_token');
const AUTH_TOKEN = loadOrCreateToken();

function loadOrCreateToken() {
  if (process.env.OPENLOG_TOKEN) return process.env.OPENLOG_TOKEN;
  try {
    if (fs.existsSync(TOKEN_FILE)) return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {}
  const token = crypto.randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
    fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
  } catch {}
  return token;
}

// 生产模式鉴权提示：只提示令牌位置，不打印令牌本身。
// 远端浏览器访问时，前端会自动弹出「需要访问令牌」入口，输入这里的令牌即可。
if (process.env.NODE_ENV === 'production' && !process.env.OPENLOG_TOKEN) {
  console.log(`[Auth] 生产模式已启用鉴权；访问令牌在 ${TOKEN_FILE}（浏览器首次访问需输入）`);
}

// 判断是否为回环地址（仅开发模式下用于免鉴权）

// 时间安全比较 token：先用 SHA-256 对齐长度，再 timingSafeEqual
function tokenMatches(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') return false;
  if (!candidate || !expected) return false;
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function authMiddleware(req, res, next) {
  // 仅非生产环境允许回环地址免鉴权；生产环境始终要求有效 token
  const ip = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress;
  if (process.env.NODE_ENV !== 'production' && isLoopbackAddress(ip)) return next();
  const auth = req.headers.authorization;
  // 只接受 Authorization 头。不接受 ?token= —— query string 会进入浏览器历史、
  // Referer、代理与访问日志，等于把长期凭据写进各处日志。
  // WebSocket 升级请求无法自定义头，其 query token 在 upgrade 处理里单独校验。
  const token = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined;
  if (tokenMatches(token, AUTH_TOKEN)) return next();
  res.status(401).json({ error: 'Unauthorized — 需要有效的访问令牌' });
}

// ─── Settings 敏感字段加密（文件落盘用）────────────────────
// 生产环境应从 OPENLOG_SECRET_KEY 读取；未设置时回退到源码内置派生（并给出唯一告警）
const SETTINGS_LEGACY_ENC_KEY = crypto.scryptSync('openlog-settings-salt-v2', 'openlog-settings', 32);
const SETTINGS_ENC_KEY = process.env.OPENLOG_SECRET_KEY
  ? crypto.scryptSync(process.env.OPENLOG_SECRET_KEY, 'openlog-settings-salt-v2', 32)
  : SETTINGS_LEGACY_ENC_KEY;
if (!process.env.OPENLOG_SECRET_KEY) {
  console.warn('⚠️  [安全] 未设置 OPENLOG_SECRET_KEY，正在使用源码内置的默认密钥加密存储的凭据（SSH 密码 / API Key）。请设置 OPENLOG_SECRET_KEY 环境变量。');
}

function encryptField(value) {
  if (!value) return value;
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', SETTINGS_ENC_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return iv.toString('hex') + ':' + authTag.toString('hex') + ':' + encrypted.toString('hex');
}

function decryptField(value) {
  if (!value) return value;
  // 非加密格式直接返回（兼容旧数据）
  if (!value.includes(':')) return value;
  try {
    const [ivHex, authTagHex, cipherHex] = value.split(':');
    if (!ivHex || !authTagHex || !cipherHex) return value;
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', SETTINGS_ENC_KEY, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(Buffer.from(cipherHex, 'hex')), decipher.final()]);
    return decrypted.toString('utf8');
  } catch { return value; }
}

// Settings 持久化文件（在项目根目录，可用 OPENLOG_SETTINGS_PATH 覆盖以便测试隔离）
const SETTINGS_FILE = process.env.OPENLOG_SETTINGS_PATH
  || path.join(__dirname, '..', 'settings.json');

// 从 SQLite 加载 settings（数据库未初始化时回退到文件）
function loadSettings() {
  let db;
  try { db = getDb(); } catch {}

  // 优先从 DB 加载
  if (db) {
    try {
      const stored = getKv('app_settings');
      if (stored) {
        const migrated = migrateWatchSourceFields(stored);
        if (migrated !== stored) {
          // 只有确实改动了才写回，避免每次启动都无谓地写库
          try {
            setKv('app_settings', migrated);
            console.log('[Settings] 已迁移 watchSources 旧字段名（logPath→path, watchFiles→pattern）');
          } catch (e) {
            console.warn('[Settings] watchSources 迁移写回失败（不影响本次运行）:', errorMessage(e));
          }
        }
        return migrated;
      }
    } catch (e) {
      console.warn('[Settings] 从 DB 加载失败:', errorMessage(e));
    }
  }

  // 回退到文件
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const raw = fs.readFileSync(SETTINGS_FILE, 'utf8');
      const fileSettings = migrateWatchSourceFields(JSON.parse(raw));
      // 解密敏感字段
      for (const key of SENSITIVE_KEYS) {
        if (fileSettings[key]) fileSettings[key] = decryptField(fileSettings[key]);
      }
      // 自动迁移到 DB
      if (db) {
        try {
          setKv('app_settings', fileSettings);
          console.log('[Settings] 已迁移到 SQLite');
        } catch (e) {}
      }
      return fileSettings;
    }
  } catch (e2) {}
  return null;
}

// 保存 settings 到 SQLite
function saveSettings(data) {
  let db;
  try { db = getDb(); } catch {}

  if (db) {
    try {
      setKv('app_settings', data);
      // 刷新内存缓存，确保后续 ensureSettings() 返回最新值
      settings = { ...defaultSettings, ...data };
      return true;
    } catch (e) {
      console.warn('[Settings] 保存到 DB 失败:', errorMessage(e));
    }
  }

  // 回退到文件
  try {
    const fileData = { ...data };
    // 加密敏感字段
    for (const key of SENSITIVE_KEYS) {
      if (fileData[key]) fileData[key] = encryptField(fileData[key]);
    }
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(fileData, null, 2), 'utf8');
    // 刷新内存缓存
    settings = { ...defaultSettings, ...data };
    return true;
  } catch (e2) {
    console.error('[Settings] 保存到文件失败:', errorMessage(e2));
    return false;
  }
}

/** 监控运行时句柄（定时器/采样器），shutdown 时要停掉 */
let monitoringHandle = null;

/**
 * 外部数据源登记表（别人的库 / 别人的服务）。
 *
 * 为什么单独一张表：settings 是「本实例自己的配置」，这里是「一堆外部目标」，
 * 数量会变、要单独试连、单独启停。密码复用 settings 那套 AES-256-GCM 加密。
 * 这里先建对象；真正建表放到 initDatabase 之后（那时才有 db 连接）。
 */
const datasourceStore = createDatasourceStore({
  getDb: () => { try { return getDb(); } catch { return null; } },
  getDbType: () => { try { return getDbType(); } catch { return null; } },
  encrypt: (v) => encryptField(v),
  decrypt: (v) => decryptField(v),
  maskSecret,
});

/**
 * 启动监控体系。整体包在 try/catch 里 —— 监控是可选能力，
 * 任何一步失败都不能影响主服务启动（这是契约里写死的铁律）。
 */
async function startMonitoringSafe() {
  try {
    // 慢查询埋点：把 db 适配层每次调用的耗时交给 slowQueryLog 判阈值。
    // 必须在这里接上，否则「慢查询」面板永远是空的（一开始就漏了这一步，
    // 面板显示 0 条会让人以为「从来不慢」，实际是根本没人上报）。
    //
    // 同时落库：内存环形缓冲只保留最近 200 条，进程一重启就没了。
    // `apiStore.insertSlowQuery` 早就写好了但没人调用（slow_query_log 表一直是空的），
    // 结果「历史慢查询」实际查不到任何东西 —— 这里把它接上。
    // 写库失败只 warn，绝不影响业务查询（sink 内已整体 try/catch）。
    setSlowQuerySink((entry) => {
      // 指标表自身的写入不算业务慢查询：那是监控自己在干活，报出来只是噪音
      if (/api_metrics_minute|db_metric_sample|slow_query_log/i.test(entry.sql)) return;
      const recorded = slowQueryLog.record({ sql: entry.sql, ms: entry.ms, source: entry.source });
      if (!recorded || !apiStore) return;
      const latest = slowQueryLog.list(1)[0];
      if (!latest) return;
      // 落库用指纹而不是原始 SQL：库里不该出现参数值
      apiStore.insertSlowQuery({
        tsMs: latest.ts_ms,
        fingerprint: latest.fingerprint,
        ms: latest.ms,
        source: latest.source,
        sample: latest.sample,
      }).catch((err) => console.warn('[Metrics] 慢查询落库失败:', errorMessage(err)));
    });

    monitoringHandle = await startMonitoring({
      registry: apiRegistry,
      createApiStore,
      createDbSampler,
      createProbes,
      slowQueryLog,
      db: () => { try { return getDb(); } catch { return null; } },
      dbType: () => { try { return getDbType(); } catch { return null; } },
      rawDb: () => { try { return getRawDb(); } catch { return null; } },
      sqlitePath: () => { try { return getSqlitePath(); } catch { return null; } },
      dbInfo: () => { try { return getDbInfo(); } catch { return null; } },
      enabled: metricsEnabled,
      selfUrl: `http://127.0.0.1:${PORT}`,
      probeTargets: buildProbeTargets(),
      fetchImpl: probeFetch,
    });
    apiStore = monitoringHandle.store;
    dbSampler = monitoringHandle.sampler;
    probes = monitoringHandle.probes;
    Object.assign(metricsState, monitoringHandle.state);
  } catch (err) {
    console.warn('[Metrics] 监控启动失败（不影响主服务）:', errorMessage(err));
  }
}

/**
 * 依赖拨测用的 fetch：给本机/LLM 的 HTTP 探测补上鉴权头。
 *
 * 为什么不在 createProbes 里做：那个模块是纯逻辑（IO 全注入、可单测），
 * 把「从哪拿 token」塞进去会污染它的可测性。token 的归属在这里。
 * 只对 http(s) 目标生效，exec 目标不受影响。
 */
function probeFetch(url, init = {}) {
  const headers = { ...(init.headers || {}) };
  try {
    if (/^https?:\/\//i.test(String(url))) {
      // 本机自检与内网引擎都可能要求鉴权；带上不会有害（对方的 /models 若不需要会忽略）
      headers.Authorization = `Bearer ${AUTH_TOKEN}`;
      const s = ensureSettings();
      if (s.openaiApiKey && String(url).startsWith(String(s.openaiBaseUrl || '').replace(/\/+$/, ''))) {
        headers.Authorization = `Bearer ${s.openaiApiKey}`;
      }
    }
  } catch { /* 设置读不到就只带内部 token */ }
  return fetch(url, { ...init, headers });
}

/**
 * 依赖拨测目标。
 *
 * **只放能真反映依赖健康的项，宁缺勿滥**：
 *   - LLM 引擎：挂了整个 AI 分析/助手全废，必须探（HTTP /models）
 *   - 自身 /api/health：算端到端可用性（probeSelf 单独做）
 *
 * 曾经想探 Docker 与 SSH，实测在容器里**两条都是永久误报**，所以拿掉了：
 *   - `docker` CLI 不存在（本项目用 dockerode 直连 socket，镜像里没装 CLI）→ spawn ENOENT
 *   - `ssh` CLI 无法用应用的凭据（密码在 node-ssh 里，CLI 要 sshpass/密钥，且远程禁密码登录）
 * 永久红灯比没有灯更糟 —— 用户会学会无视整个面板。
 * Docker 与 SSH 的真实连通性各自主页面就有明确展示（Docker 页的源报错、远程服务器卡片的状态）。
 */
function buildProbeTargets() {
  const targets = [];
  try {
    const s = ensureSettings();
    if (s.openaiBaseUrl) {
      targets.push({
        id: 'llm', kind: 'http',
        url: `${String(s.openaiBaseUrl).replace(/\/+$/, '')}/models`,
        timeoutMs: 3000,
      });
    }
  } catch { /* 设置读不到就跳过 */ }
  return targets;
}

// 初始化数据库（启动时调用）
async function initDatabase() {
  try {
    await initDb();
    console.log('[DB] 数据库初始化完成');
    ensureSettings();
    // 加速卡资源键：DB 就绪后再应用（顶层那处已移除，原因见 ensureSettings 注释）
    applyAcceleratorResourceKeys(ensureSettings()?.acceleratorExtraResourceKeys);

    // 日志持久化的前置条件（P0-2）：log_records.machine_id 是硬外键，
    // machines 表里必须先有 id='default' 那一行，否则开启 logPersistence 后
    // 每一条插入都会被外键拒绝（且以前只 warn，UI 完全看不出来）。
    // 放在这里做一次：失败只 warn，真正的重试交给 persistLogRecord 的退避逻辑。
    try {
      await ensureLogPersistenceMachine();
      console.log(`[DB] 日志持久化主机记录就绪（machines.id=${LOG_PERSIST_MACHINE_ID}）`);
    } catch (err) {
      console.warn('[DB] 日志持久化主机记录初始化失败（将在写入时重试）:', errorMessage(err));
    }

    // 内置技能按 id 幂等补齐：新增的内置技能（如「应用部署与发布」）能进到已部署实例，
    // 而不是像以前那样因为「库里已有内置技能」被整体跳过。
    try {
      const { added, skipped } = await ensureBuiltinSkills(BUILTIN_SKILLS);
      if (added.length) console.log(`[Skills] 补入内置技能 ${added.length} 个: ${added.join('、')}`);
      else console.log(`[Skills] 内置技能齐全（${skipped} 个）`);
    } catch (err) {
      console.warn('[Skills] 内置技能补齐失败:', errorMessage(err));
    }

    await remote.loadServers();

    // 外部数据源登记表（别人的库/服务）：失败只 warn，不影响主服务
    try {
      const ready = await datasourceStore.ensureSchema();
      if (!ready) console.warn('[Datasource] 登记表创建失败，外部数据源功能不可用（其它功能不受影响）');
    } catch (err) {
      console.warn('[Datasource] 登记表初始化异常:', errorMessage(err));
    }

    // ── 监控体系启动（失败只 warn，绝不影响主服务）──────────────────
    // 演示模式：不做任何本机采集（DB 指标采样 / 自拨测），否则演示实例会写自己的 sqlite，
    // 与「面板全是演示数据」的语义不一致。
    if (isDemoMode()) {
      console.log('  [Demo] 演示模式：跳过本机监控采集与自拨测');
    } else {
      await startMonitoringSafe();
    }

    // ── 时序库启动（同样只 warn）──────────────────────────────────
    try {
      // 演示模式：不起时序库采集（自身指标 15s 一次会往本地库写真实指标，与演示数据矛盾）。
      // 面板数据由 demo fixture 提供，不依赖 store 里有没有真实点。
      if (isDemoMode()) {
        console.log('  [Demo] 演示模式：跳过时序库采集（面板数据来自 fixture）');
      } else {
        await tsdb.start();
      }
      if (tsdb.enabled) {
        const st = await tsdb.store.stats();
        if (st.ready) {
          console.log(`[TSDB] 已启动（保留 ${tsdb.config.retentionDays} 天，抓取间隔 ${tsdb.intervalMs}ms）`);
        }
      }
    } catch (err) {
      console.warn('[TSDB] 启动失败，时序库相关接口不可用:', errorMessage(err));
    }
  } catch (err) {
    console.error('[DB] 初始化失败:', errorMessage(err));
    // 不退出进程（退出会让容器在 --restart 策略下无限重启、把真正的原因刷没），
    // 但把排查方向说清楚：API 层会用 503 明确告诉前端「数据库没就绪」。
    console.error('[DB] 排查方向: 1) OPENLOG_DB_TYPE/OPENLOG_DATABASE_URL 是否正确'
      + '（PG 密码必须与已有 openlog-pg 容器一致）2) 数据目录是否可写 3) 库服务是否在运行');
  }
}

const app = express();
// 隐藏 `X-Powered-By: Express`（P2-3）：这个头对功能零价值，只是白送一条
// 「后端是什么框架、什么版本段」的指纹给扫描器。Express 的默认值是框架名，
// 关掉它不影响任何路由/中间件行为。
app.disable('x-powered-by');
const server = createServer(app);
/**
 * WebSocket 服务端。
 *
 * token 改走 `Sec-WebSocket-Protocol`（浏览器无法给 WS 设自定义头，以前只能用 `?token=`，
 * 那个位置会进反代日志/浏览器历史/Referer）：
 *   客户端发 `['openlog.v1', 'token.<token>']`，服务端只回显 `openlog.v1`。
 * `allowQueryFallback` 暂时保留 —— 老客户端（缓存里的旧 JS）仍然能用 `?token=` 连上，
 * 否则用户升级后刷新前会一直 401。灰度两版之后可以关掉。
 */
const wss = new WebSocketServer({
  noServer: true, // 关键：使用 noServer: true，避免自动处理升级
  verifyClient: createVerifyClient({ expectedToken: AUTH_TOKEN, allowQueryFallback: true }),
  handleProtocols: createHandleProtocols(), // 握手只回显 openlog.v1，绝不回 token 项
});

const PORT = process.env.PORT || 3011;
const HOST = process.env.HOST || '127.0.0.1';

// ─── 监控单例 ────────────────────────────────────────────────
// 为什么在模块顶层建：中间件要在 app.use 阶段就拿到 registry，不能等 initDatabase 之后。
// 为什么可关：OPENLOG_METRICS=off 时中间件直接旁路、采样器不启动，面板返回 {enabled:false}
// （用户反馈「监控不能变成负担」，所以开关必须是第一等公民）。
const METRICS_OFF = () => process.env.OPENLOG_METRICS === 'off';
const metricsEnabled = () => !METRICS_OFF();
/** 接口指标滑窗：1 小时（够看趋势，内存 ~13KB/路由 × 300 上限） */
const apiRegistry = createRegistry({ windowMs: 3_600_000 });
/** 埋点中间件：必须挂在限流/鉴权**之前**，否则 401/429 统计不到，错误率会失真 */
const apiMetricsMiddleware = createApiMetricsMiddleware({
  registry: apiRegistry,
  enabled: metricsEnabled,
  normalize: normalizeRoutePath,
  shouldSkip: shouldSkipPath,
});
/** 慢查询：阈值 200ms，环形缓冲 200 条（只存指纹，不存参数值） */
const slowQueryLog = createSlowQueryLog({ thresholdMs: 200, max: 200 });
/** 以下三个依赖 DB / 定时器，在 initDatabase() 成功后创建 */
let apiStore = null;
let dbSampler = null;
let probes = null;
/** 监控相关的定时器（shutdown 时必须清，否则进程不退） */
const metricsState = { schemaReady: false, lastFlushAt: null, lastFlushRows: 0 };

// CORS 白名单：OPENLOG_ALLOWED_ORIGINS（逗号分隔）优先；未设置时仅允许 localhost/127.0.0.1 任意端口，
// 以及不带 Origin 头的请求（同源 / 非浏览器客户端）。
const ALLOWED_ORIGINS = (process.env.OPENLOG_ALLOWED_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

function isAllowedOrigin(origin) {
  if (!origin) return true; // 无 Origin 头
  if (ALLOWED_ORIGINS.length > 0) return ALLOWED_ORIGINS.includes(origin);
  try {
    // 注意：new URL('http://[::1]:3011').hostname 返回带方括号的 '[::1]'，
    // 只比较 '::1' 会让 IPv6 回环来源被误拒。
    const { hostname } = new URL(origin);
    return hostname === 'localhost' || hostname === '127.0.0.1'
      || hostname === '::1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

/**
 * 判断一个路径是否属于「必须返回 JSON」的后端命名空间（/api 与 /ws）。
 *
 * 两个用途：SPA 兜底放行，以及最后的 JSON 404。
 *
 * 必须写成 `p === '/api' || p.startsWith('/api/')` —— 只写 startsWith('/api/')
 * 会漏掉不带尾斜杠的 `/api` 与 `/ws`：它们匹配失败后掉进 SPA 兜底，
 * 返回一份 HTML 首页而不是 JSON。（实测确认过。）
 */
function isApiPath(p) {
  return p === '/api' || p.startsWith('/api/')
      || p === '/ws'  || p.startsWith('/ws/')
      // /metrics 是给 Prometheus 抓的机器端点，不是页面。
      // 不在这里排除的话，生产模式的 SPA fallback 会把它当页面路由，
      // 返回 index.html（200 text/html）—— Prometheus 解析失败但只报
      // 「invalid metric name」，完全看不出真正原因是「抓到了 HTML」。
      || p === '/metrics';
}

// Middleware
app.use(cors({
  origin(origin, callback) {
    callback(null, isAllowedOrigin(origin));
  },
}));
app.use(express.json({ limit: '10mb' }));

// 接口埋点：位置很关键 —— 必须在限流与鉴权之前，才能统计到 429/401；
// 但要在 express.json 之后（这里不改 body，只是习惯上把解析类中间件放前面）。
app.use(apiMetricsMiddleware);

// ── gzip（P2-2）──────────────────────────────────────────────────────────
// 之前完全没有压缩：本地首屏 403KB、243 上 1002KB，LCP 4948ms。
// 337KB 的 index.js 压到约 105KB，是这条链路上性价比最高的一改。
//
// 必须排除 SSE：text/event-stream 一旦被 gzip 缓冲，token 就不会逐条吐出来，
// 助手会从「逐字输出」退化成「等全部生成完再一次性出现」。
app.use(compression({
  threshold: 1024, // 小于 1KB 的响应（health 之类）压了反而多耗 CPU
  filter: shouldCompress,
}));

// ── 安全响应头（P2-3）──────────────────────────────────────────────────
// 243 实测：5 个常见安全头一个都没有，只有 `X-Powered-By: Express`。
//
// 为什么手写而不是 helmet：
//   1. helmet 默认会下发 `script-src 'self'` / 无 `'unsafe-inline'`，
//      而本项目的 Tailwind 运行时样式与 Vite 产物里的内联启动脚本都依赖内联，
//      默认策略会**直接打掉现有页面**（白屏/样式全丢）；
//   2. 本项目的 CSP 需要逐条定制（WS、blob 下载、Google Fonts），
//      用 helmet 只能覆盖掉它的大半默认值，反而更难读。
//
// 顺序要求：必须在 `express.static` 与所有路由挂载**之前**注册，
// 否则静态文件（提前 send 掉、不再回到中间件栈）拿不到这些头；
// 同时要在 gzip 之后 —— 压缩中间件会在 setHeader 阶段读 `Content-Encoding`，
// 头先写、压缩后写，语义更清晰，也不受 `Vary` 处理顺序影响。
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // Vite 产物里的内联启动脚本（以及 /api/docs 的文档页）
  "script-src 'self' 'unsafe-inline'",
  // Tailwind 运行时注入的 <style> 与各处 React 内联 style；
  // fonts.googleapis.com 是 client/index.html 里唯一的外部样式表，不放行会整站换字体（视觉回归）
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  // data:/blob: 用于头像、图表与「导出为文件」的 data URL
  "img-src 'self' data: blob:",
  "font-src 'self' data: https://fonts.gstatic.com",
  // 同源 API + WebSocket（日志流/助手流式输出走 ws(s)://<同源>/ws）
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  // 同源 iframe（日志抽屉等）仍允许；不允许被第三方站点嵌入
  "frame-ancestors 'self'",
].join('; ');

/**
 * 请求是否「已经是 HTTPS」。
 *
 * 为什么要判断而不是无条件下发 HSTS：tailnet 内是纯 http 部署，
 * 浏览器一旦收到 HSTS 就会把该域名**永久**（max-age 期间）改写成 https，
 * 而那里根本没有 TLS 监听 —— 等于把人锁在门外，且清不掉（只能清浏览器缓存）。
 * 所以只在真正走 TLS（或反代声明了 X-Forwarded-Proto=https）时下发。
 */
function requestIsSecure(req) {
  if (req.secure) return true;
  const xfp = req.headers?.['x-forwarded-proto'];
  if (typeof xfp !== 'string') return false;
  // 多级代理时会得到 "https, http" 这样的列表，任一为 https 即视为 https
  return xfp.split(',').some((p) => p.trim().toLowerCase() === 'https');
}

function securityHeadersMiddleware(req, res, next) {
  applySecurityHeaders(req, res);
  next();
}

/**
 * 给响应挂上全部安全头（幂等，可重复调用）。
 *
 * 单独抽出来是因为它有两个调用点：正常的头中间件，以及**错误中间件**。
 * 为什么错误路径要再调一次：`express.json()` 挂在安全头中间件**之前**
 * （顺序是：cors → express.json → 埋点 → gzip → 安全头），所以「请求体不是合法
 * JSON」「body 超限」这类在 body-parser 阶段抛出的错误会直接跳到错误中间件，
 * 根本不经过安全头中间件 —— 实测 400 响应上确实一个安全头都没有。
 */
function applySecurityHeaders(req, res) {
  // 禁止 MIME 嗅探：上传/日志内容里的 HTML 不会被当页面执行
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // 同源 iframe 仍在用（日志抽屉），所以不是 DENY
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // 显式关掉旧浏览器的 XSS 审计器：它已废弃，且会误杀正常内容
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  if (requestIsSecure(req)) {
    // 不加 includeSubDomains：部署域名下可能还有别的 http 子域（如内网面板）
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
}

app.use(securityHeadersMiddleware);

// 生产模式：托管前端静态文件
if (process.env.NODE_ENV === 'production') {
  const clientDist = path.join(__dirname, '..', 'client', 'dist');
  app.use(express.static(clientDist, {
    index: false, // `/` 交给下面的 SPA fallback，避免两处都处理首页
    setHeaders: (res, filePath) => {
      // Vite 产物带内容 hash：内容一变文件名就变，可以永久缓存
      // （不这么做的话每次发版用户都要回源校验，弱网下首屏慢得离谱）
      if (/[\\/]assets[\\/]/.test(filePath)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        // 其它（favicon 等）不缓存，避免换了图标用户看不到
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }));

  // SPA fallback —— 但**只对真正的页面路由**生效。
  //
  // 之前这里是 app.get('*') 无差别返回 index.html，后果很严重：
  // 用户浏览器缓存了旧的 index.html，里面引用旧的 assets/index-<oldhash>.js；
  // 再次访问时该 chunk 已被新版本替换 → 这个 catch-all 返回的是 HTML（200 text/html）
  // → 浏览器执行 JS 时抛 `Unexpected token '<'` → 整页白屏。
  // 用户看到的就是「部署了但页面没变化 / 打不开」。
  //
  // 所以带扩展名的路径和 /assets/ 一律返回 404：宁可明确报错，也不要假装成功。
  const looksLikeAsset = (p) => p.startsWith('/assets/') || /\.[a-z0-9]{1,8}$/i.test(p);
  app.get('*', (req, res, next) => {
    if (isApiPath(req.path)) return next();
    if (looksLikeAsset(req.path)) {
      return res.status(404).type('text/plain').send(`Not found: ${req.path}`);
    }
    // index.html 绝不能缓存：它决定引用哪个 hash 的 chunk。
    // 缓存了它，用户就永远停在旧版本的 chunk 名单上。
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

/**
 * 读一个正整数环境变量，非法/未设置时用默认值。
 *
 * 存在的理由：`Number(process.env.X) || 默认值` 会把 `0` 和 `-1` 也当成「没配」，
 * 而这些阈值一旦变成 0 或负数，限流/读取窗口就会退化成「每次请求都重置」或
 * 「什么都不读」—— 配置写错时宁可退回安全默认值，也不要静默失效。
 */
function envPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * 限流（默认每「键」120 次 / 60s，可用 OPENLOG_RATE_LIMIT_MAX / _WINDOW_MS 调整）。
 *
 * 为什么键要从「IP」换成「凭据」：
 *   1. 整套系统的真实调用方都带着 Bearer token（浏览器、监控拨测、脚本），
 *      同一出口 IP 后面可能坐着整间办公室 —— 按 IP 记账时 120 次/分是**共享**的，
 *      谁先跑满谁就把别人踢下线（NAT 场景下的经典互相误伤）。
 *   2. 反过来，单个 token 之前完全不受约束：换个 IP 就能绕过限额。
 *
 * 为什么登录端点必须豁免：
 *   /api/auth/token 是「拿 token 的地方」，它自己吃配额会形成死锁式体验 ——
 *   用户在登录页刷新几次（每次刷新都会重新取 token）就把配额耗光，
 *   于是明明什么都没做却再也登不进来。健康检查和静态资源同理：
 *   它们是无凭据、无状态、成本极低的请求，限流只会伤害可用性探测和首屏加载。
 *
 * 为什么 429 要带 Retry-After / X-RateLimit-*：
 *   没有这些头，客户端只能靠猜（我们自己的前端以前就是这样：直接报错，用户
 *   除了「过一会儿再试」什么也做不了）。给出剩余秒数后，客户端可以做正确的
 *   退避，运维看响应头就能判断是打满了还是被限了。
 */
const RATE_LIMIT_WINDOW_MS = envPositiveInt(process.env.OPENLOG_RATE_LIMIT_WINDOW_MS, 60_000);
const RATE_LIMIT_MAX = envPositiveInt(process.env.OPENLOG_RATE_LIMIT_MAX, 120);
/** 完全不吃配额的前缀（精确匹配或以 `/` 续接） */
const RATE_LIMIT_EXEMPT_PATHS = ['/api/auth/token', '/api/health'];

/** 取请求来源 IP（去 IPv4-mapped 前缀，保证与回环判定、日志里的写法一致） */
function requestIp(req) {
  const raw = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown';
  return String(raw).replace('::ffff:', '');
}

/**
 * 限流键：有 Bearer token 就按 token 记，没有才退回 IP。
 *
 * token 只存 sha256 前 16 位（8 字节）而不是原文：限流桶是长期驻留内存的 Map，
 * 把凭据明文塞进去等于在堆转储/heapdump 里再抄一份密码；16 位十六进制足够
 * 区分实际规模下的并发调用方（碰撞概率可忽略），也不需要可逆。
 */
export function rateLimitKey(req) {
  const auth = req.headers?.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token) {
      return `token:${crypto.createHash('sha256').update(token).digest('hex').slice(0, 16)}`;
    }
  }
  return `ip:${requestIp(req)}`;
}

/** 该请求是否完全不吃限流配额（登录、健康检查、非 /api 静态资源） */
export function isRateLimitExempt(req) {
  const p = req.path || '';
  // 非 /api 前缀：静态资源与 SPA 页面。它们由 express.static 直接吐文件，
  // 单次成本远低于一次 JSON 接口，用接口配额去卡它们只会拖慢首屏。
  if (!isApiPath(p)) return true;
  return RATE_LIMIT_EXEMPT_PATHS.some((prefix) => p === prefix || p.startsWith(prefix + '/'));
}

/**
 * 限流中间件工厂。
 *
 * 做成工厂（而不是直接写死 `app.use`）是为了可测：`now` / `buckets` 可注入，
 * 测试里用假时钟和假 req 就能验证「不同 token 不共享配额」这类语义，
 * 不必真的起 HTTP 服务器、也不必把回环地址豁免绕过去。
 *
 * @returns 中间件，`middleware.buckets` 是它用的桶（供后台清理复用同一个 Map）
 */
export function createRateLimiter({
  max = RATE_LIMIT_MAX,
  windowMs = RATE_LIMIT_WINDOW_MS,
  buckets = new Map(),
  now = () => Date.now(),
} = {}) {
  const middleware = (req, res, next) => {
    if (isRateLimitExempt(req)) return next();
    const ip = requestIp(req);
    // localhost 不限速（回环判定与鉴权旁路、发放令牌共用同一份）
    if (isLoopbackAddress(ip)) return next();

    const key = rateLimitKey(req);
    const t = now();
    const record = buckets.get(key);
    const bucket = (record && t <= record.resetAt)
      ? record
      : { count: 0, resetAt: t + windowMs };
    bucket.count += 1;
    buckets.set(key, bucket);

    const remaining = Math.max(0, max - bucket.count);
    // 通过的请求也带剩余额度：客户端能提前退避，而不是等吃到 429 才知道
    res.setHeader?.('X-RateLimit-Limit', String(max));
    res.setHeader?.('X-RateLimit-Remaining', String(remaining));

    if (bucket.count > max) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - t) / 1000));
      res.setHeader?.('Retry-After', String(retryAfter));
      // error 字段保持存在（前端/脚本按它判断失败），文案改中文并带上重试秒数
      return res.status(429).json({
        error: `请求过于频繁，请 ${retryAfter} 秒后重试`,
        retryAfter,
        limit: max,
        remaining: 0,
      });
    }
    next();
  };
  middleware.buckets = buckets;
  return middleware;
}

const rateLimiter = createRateLimiter();
app.use(rateLimiter);
// 后台清理（pruneEphemeralMaps）与限流共用同一份桶，避免两处各存一份、各清一套
const rateLimitMap = rateLimiter.buckets;

// 鉴权中间件（排除公开端点）
const PUBLIC_PATHS = ['/api/auth/token'];
app.use((req, res, next) => {
  if (PUBLIC_PATHS.some(p => req.path.startsWith(p))) return next();
  authMiddleware(req, res, next);
});

// Token 获取端点（仅 localhost）
// Token 获取端点（仅 localhost）—— 已抽到 server/routes/auth.js
app.use(createAuthRouter({ authToken: AUTH_TOKEN }));

/**
 * 数据库就绪闸门。
 *
 * 背景：initDb() 失败（最常见是 PG 密码与 openlog-pg 容器不一致）时进程**不退出**，
 * 但 db 是 null。以前所有 DB 路由都会抛
 * `Cannot read properties of null (reading 'all' / 'run' / 'get')` ——
 * 前端只显示这句英文 TypeError（技能管理页尤其明显），用户根本看不出是数据库没连上。
 *
 * 这里统一挡掉：返回 503 + 中文原因。放行两个端点：
 *   /api/auth/token  —— 浏览器登录用，不依赖 DB
 *   /api/db/info     —— 健康检查/排障用，它自己会说明数据库状态
 */
const DB_FREE_PATHS = ['/api/auth/token', '/api/db/info', '/api/health'];

/**
 * 极轻健康检查：GET /api/health
 *
 * 用途只有一个 —— 给「端到端拨测」一个稳定的靶子（依赖拨测每 30s 打一次，
 * 要能算出可用性百分比）。所以这里**不查库、不查 Docker、不读盘**，
 * 只回进程自身的状态，保证它永远不会因为下游故障而 503（那会让 uptime 失真）。
 *
 * 注意：它不伪装数据库健康 —— 真实库状态看 `dbReady` 字段与 /api/db/info。
 */
// ── 版本（P3-2）──────────────────────────────────────────────────────────
// 发版后最重要的一个问题就是「线上跑的到底是哪一版」。以前只有 /api/health
// 且不含版本，243 上排查只能靠 `docker inspect` + 记忆。
// 版本号与 gzip 判定都在 server/runtime-info.js（那边无副作用，可单测）。
app.get('/api/version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    version: APP_VERSION,
    commit: APP_COMMIT,
    node: process.version,
    startedAt: new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString(),
    uptime: Math.round(process.uptime()),
  });
});

app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    // 追加字段：老客户端按原字段解析不受影响；新客户端/巡检脚本一眼能看出线上版本
    version: APP_VERSION,
    commit: APP_COMMIT,
    uptime: Math.round(process.uptime()),
    dbReady: (() => { try { return isDbReady(); } catch { return false; } })(),
    metricsEnabled: metricsEnabled(),
    timestamp: new Date().toISOString(),
    // 日志持久化健康（P0-2）：以前 FK 失败只在 console.warn 里，UI 上完全看不到，
    // /api/logs/history 恒为 0 时没人知道是「没开持久化」还是「写库一直失败」。
    // 这里不新增顶层字段语义，只追加一个独立对象，老客户端按原字段解析不受影响。
    logPersistence: (() => { try { return getLogPersistenceHealth(); } catch { return { ok: false, lastError: 'health 读取失败', failedCount: 0 }; } })(),
    // 连接池水位（#1）：池打满时接口会全部卡在「等连接」，但 CPU/内存/磁盘都正常 ——
    // 没有这个字段，运维只能看到「服务没挂但不响应」。SQLite 下为 null（没有池）。
    dbPool: (() => { try { return getDbInfo()?.pool ?? null; } catch { return null; } })(),
  });
});

app.use((req, res, next) => {
  if (!isApiPath(req.path)) return next();
  if (DB_FREE_PATHS.some(p => req.path === p || req.path.startsWith(p + '/'))) return next();
  if (!isDbReady()) {
    return res.status(503).json({
      error: '数据库未就绪：服务启动时数据库初始化失败。请检查 OPENLOG_DB_TYPE / OPENLOG_DATABASE_URL'
        + '（PostgreSQL 密码要与 openlog-pg 容器一致）或数据目录写权限，修正后重启容器。',
      // 统一错误契约（P2-6）：5xx 也要有稳定 code，客户端不必匹配中文文案。
      // detail 只放可公开的一句话，**不放** stack / 底层 err.message（可能含 SQL、路径、凭据）。
      code: 'SERVER_DB_NOT_READY',
      detail: 'API 已被数据库就绪闸门拦截（/api/health 的 dbReady=false）',
      dbReady: false,
    });
  }
  next();
});

// 默认 settings
// 环境变量只作为「首次启动、数据库尚无配置」时的默认值：ensureSettings() 用
// { ...defaultSettings, ...saved } 合并，已有配置不会被覆盖 —— 这正是
// docker-compose / .env.example 所承诺的语义（此前这些变量写了但服务端从不读取）。
const DEFAULT_LOG_PATH = process.env.LOG_PATH || path.join(os.homedir(), 'logs');
const defaultSettings = {
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  openaiBaseUrl: process.env.OPENAI_BASE_URL || 'http://localhost:11434/v1',
  model: process.env.MODEL || 'qwen3.5:9b',
  logPath: DEFAULT_LOG_PATH,
  watchFiles: '*.log',
  refreshInterval: '5000',
  autoAnalysis: true,
  thinkingEnabled: false,
  // 日志持久化配置
  logPersistence: false,                          // 是否持久化到数据库
  logPersistenceLevels: ['ERROR', 'FATAL', 'WARN'], // 持久化的日志等级
  logPersistenceMaxAge: 7,                        // 持久化日志保留天数
  watchSources: [
    {
      id: 'default',
      name: '默认服务',
      path: DEFAULT_LOG_PATH,
      pattern: '*.log',
      enabled: true,
      autoAnalysis: true
    }
  ],
  dockerSources: [
    {
      id: 'local',
      name: '本地 Docker',
      socketPath: '/var/run/docker.sock',
      host: 'localhost',
      port: 2375,
      tls: false,
      enabled: false,
      autoAnalysis: true,
      projects: []
    }
  ],
  // 容器异常退出通知
  dockerEventNotify: true,
  // 容器日志定时巡检（默认开启：容器打 ERROR 就要能看到，不能要求用户先去设置里打开）
  containerPatrolEnabled: true,
  containerPatrolInterval: '300000',  // ms，默认 5 分钟
  containerPatrolLevels: ['ERROR', 'FATAL', 'WARN'],
  // 容器日志实时错误提醒（增量 tail，命中 ERROR/FATAL 立即弹框）
  containerLogWatchEnabled: true,
  containerLogWatchInterval: 5000,    // ms，实时轮询间隔
  // 容器日志的告警级别（**弹窗**）。v1.7.1 之前只被 `||` 兜底读过、没有默认值，
  // 导致 PUT /api/settings 的副作用矩阵漏了它；补进 defaultSettings 后能被 schema 覆盖。
  containerLogWatchLevels: ['ERROR', 'FATAL'],
  // 容器日志的**入日志流**级别（与上面的弹窗级别是两个独立键，语义不同、默认值也不同）：
  //   · 弹窗 = 打断式提醒，WARN 太吵 → 默认两级 ERROR/FATAL；
  //   · 入流 = 日志页可查/可筛/可搜的内容，WARN 属于该看的东西 → 默认三级。
  // v1.7.2 时这一项在 createContainerLogWatcher() 里硬编码成 ['ERROR','FATAL','WARN']，
  // 导致「日志流里能看到哪些级别」不可配置；现在落到设置里（schema 见 routes/settings.js）。
  // 注意：不要把 containerLogWatchLevels 当成入流级别用 —— 那会让 WARN 从日志页消失。
  containerLogStreamLevels: ['ERROR', 'FATAL', 'WARN'],
  // 健康检查过滤：退出超过 N 小时的容器算历史遗留，不进「问题容器」
  // （0 = 不过滤，全都报）。生产上 51 个"问题"里 41 个是几个月前退出的旧容器。
  containerHealthStaleHours: 24,
  // 健康检查过滤：日志驱动不支持读取（log driver 非 json-file）且没有任何退出码证据的容器
  // 等于从未被采集过（没有日志也没有 per-container 指标），不算问题。
  // OOM(137)/段错误(139) 这类退出码本身就是证据，不受这个开关影响，永远照报。
  containerHealthIgnoreUnobserved: true,
  // 容量告警（内存/磁盘）：超阈值时前端弹**强制确认框**，必须手动关；
  // 关掉后 1 小时内不再弹，1 小时后若仍然超标会继续弹（未处理就得一直提醒）。
  capacityAlertEnabled: true,
  capacityAlertMemoryPercent: 90,
  capacityAlertDiskPercent: 80,
  capacityAlertSnoozeMinutes: 60,
  // 连接池排队告警阈值（% of max）：waiting 超过它就告警。池打满时 CPU/磁盘都正常，
  // 没有这条只能看到「服务不响应」，排查方向会错。
  capacityAlertPoolWaitPercent: 20,
  // 额外加速卡资源键：内置白名单已含 17 家（NVIDIA / AMD / 昇腾 / 沐曦 / 天数 /
  // 摩尔线程 / 寒武纪 / 海光 / 燧原 / 昆仑芯 / 壁仞 / Graphcore），这里是给新卡留的口子。
  acceleratorExtraResourceKeys: [],
  // 云服务账号（阿里云 PAI 只读）。AK/SK 走 schema 的 sensitive 打码。
  cloudAccounts: [],
  // 按设备覆盖阈值：`{ "local": { "memoryPercent": 95 }, "remote:<serverId>": { "diskPercent": 85 } }`。
  // 空对象 = 所有设备都用上面两个全局值。键的口径与前端 utils/monitorSnapshot.ts 的
  // monitorDeviceKey() 一致，服务端在 capacity-alerts.js 里按同一个键查。
  capacityAlertOverrides: {},
  // 运维助手上下文配置（默认值与 server/routes/context-config.js 保持一致）
  // 为什么要落到设置里：原先只能靠环境变量，改一次要重启容器，界面上也看不到用量。
  assistantContext: {
    windowTokens: Number(process.env.OPENLOG_ASSISTANT_CONTEXT_WINDOW) || 65536,
    budgetTokens: Number(process.env.OPENLOG_ASSISTANT_CONTEXT_TOKENS) || 48000,
    maxOutputTokens: Number(process.env.OPENLOG_ASSISTANT_MAX_OUTPUT_TOKENS) || 4096,
    autoCompact: true,
    compactAt: 0.85,
    warnAt: 0.7,
    maxRounds: Number(process.env.OPENLOG_ASSISTANT_MAX_ROUNDS) || 30,
    maxWallMs: Number(process.env.OPENLOG_ASSISTANT_MAX_WALL_MS) || 10 * 60 * 1000,
    toolResultChars: Number(process.env.OPENLOG_ASSISTANT_TOOL_RESULT_CHARS) || 6000,
  },
};

// Settings - 懒加载，数据库初始化完成后加载
let settings = null;

/**
 * 取设置（带缓存）。
 *
 * ⚠️ 关键约束：**DB 未就绪时绝不能把默认值写进 `settings`**。
 *
 * 曾经踩过：模块顶层有一句 `applyAcceleratorResourceKeys(ensureSettings()?...)`，
 * 它在 `initDatabase()` 之前执行。那时 `getDb()` 抛错 → `loadSettings()` 返回 null
 * → `settings = defaultSettings` 被永久锁死；等 DB 起来后 `if (!settings)` 不再进入，
 * 于是**每次启动都用默认值**（Ollama 的 localhost:11434），用户手填的中转站地址
 * 在内存里被覆盖 —— 表现为「配置又没了、默认总跑到 ollama」。
 *
 * 现在：DB 未就绪时返回一份**临时副本**（不赋值给模块变量），等就绪后正常加载。
 */
function ensureSettings() {
  if (settings) return settings;
  const saved = loadSettings();
  if (saved) {
    // 合并默认值：新字段用默认值，已有字段保持不变
    settings = { ...defaultSettings, ...saved };
    return settings;
  }
  if (!isDbReady()) {
    // 数据库还没初始化完 —— 给一份临时默认，但不缓存，避免锁死
    return { ...defaultSettings };
  }
  settings = defaultSettings;
  return settings;
}

// 🧠 过滤 <think/> 标签：非流式响应直接替换
function stripThinking(text) {
  if (ensureSettings().thinkingEnabled) return text;
  // 匹配 <think&gt;...</think&gt;（支持多行、贪婪匹配最外层）
  return text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/g, '').trim();
}


// WebSocket connections
const wsClients = new Set();

// Logs storage
const logs = [];

// WebSocket 连接处理 - 仅处理来自 upgrade 的连接
// 注意：不要使用 wss.on('connection')，因为我们在 server.on('upgrade') 中处理

// Broadcast to all clients
function broadcast(data) {
  const message = JSON.stringify(data);
  wsClients.forEach(client => {
    if (client.readyState === 1) {
      client.send(message);
    }
  });
}

// ============================================================
// 多源日志监控
// ============================================================
const watchers = new Map(); // sourceId -> chokidar watcher

// 文件偏移量记录（每个文件的已读字节位置）
const fileOffsets = new Map(); // filePath -> lastReadBytes

/**
 * ─── 增量读取（P0-1）────────────────────────────────────────────────────────
 *
 * 旧实现 `readLastLine` 有三个致命问题，实测都是**永久丢日志**：
 *   1. 一次读出 N 行只 `return` 最后一行 → 同一批里的前 N-1 行连 `saveLog` 都没见到
 *      （“一次追加 3 行只入库最后一行”“突发 200 行只采 1 行”就是这么来的）；
 *   2. 读完之后 `fileOffsets.set(filePath, size)` 直接把偏移推到文件末尾 ——
 *      丢掉的行走完这次事件就再也读不到了，不是延迟，是丢；
 *   3. `add` 事件只 `fileOffsets.set(filePath, 0)`，一个新建文件里已经写好的
 *      首段日志要等下一次追加才会被顺带读出来（如果不再追加，首段永远不进库）。
 *
 * 新实现的契约：**只消费完整的行**。偏移永远停在最后一个 `\n` 之后，
 * 文件末尾那半截（写日志的进程正在写）留到下一轮 —— 这样既不会把半行入库，
 * 也不会让下一轮重复读已消费的部分。
 */
const LOG_READ_CHUNK_BYTES = envPositiveInt(process.env.OPENLOG_LOG_READ_CHUNK_BYTES, 4 * 1024 * 1024);
/** 单次读取最多产出多少行（防止一次 change 事件把几十万行同时塞进内存/DB） */
const LOG_MAX_LINES_PER_READ = envPositiveInt(process.env.OPENLOG_LOG_READ_MAX_LINES, 5000);
/**
 * 首次挂载已有文件时最多回看多少字节 —— 取舍说明：
 * 挂载一个已经 10GB 的历史日志时，全量读进来会把进程内存打爆（且这些历史
 * 通常早已被轮转、对当前排障没有价值）。默认只取末尾 2MB。
 */
const LOG_INITIAL_TAIL_BYTES = envPositiveInt(process.env.OPENLOG_LOG_INITIAL_TAIL_BYTES, 2 * 1024 * 1024);
/**
 * 首次挂载最多入库多少行 —— 字节上限管内存，行上限管 DB/WS：
 * 2MB 里可能有上百万行短日志（nginx access log），全量入库会让开机瞬间
 * 写库/推 WS 打满。默认 500 行；剩余部分不会丢，留到下一次 change 事件继续消化。
 */
const LOG_INITIAL_MAX_LINES = envPositiveInt(process.env.OPENLOG_LOG_INITIAL_MAX_LINES, 500);
/** 一次 change 事件里最多连续读几轮（每轮 ≤ LOG_READ_CHUNK_BYTES），防止单次事件无限占用事件循环 */
const LOG_MAX_DRAIN_ROUNDS = envPositiveInt(process.env.OPENLOG_LOG_MAX_DRAIN_ROUNDS, 8);

/**
 * 从 `offset` 读到文件末尾（单次预算内），并按行切分。
 *
 * @param {string} filePath
 * @param {number} offset 上次消费到的字节位置
 * @param {{maxBytes?:number, maxLines?:number, skipFirstPartial?:boolean}} [opts]
 *   skipFirstPartial —— 从文件中间开始读时（首段回看），丢掉起点所在的半行，
 *   否则会把一行的后半截当成完整日志入库。
 * @returns {{lines:string[], nextOffset:number, bytesRead:number, hasMore:boolean,
 *            rotated:boolean, oversizedLine:boolean}}
 *   lines —— 完整行（已去 `\r`、已丢空行），**按文件顺序**；
 *   nextOffset —— 最后一个 `\n` 之后的位置，调用方直接记下即可；
 *   hasMore —— 本次是否因为预算（字节/行数）截断，后面还有完整行可读。
 */
export function readFromOffset(filePath, offset, opts = {}) {
  const maxBytes = envPositiveInt(opts.maxBytes, LOG_READ_CHUNK_BYTES);
  const maxLines = envPositiveInt(opts.maxLines, LOG_MAX_LINES_PER_READ);
  const skipFirstPartial = Boolean(opts.skipFirstPartial);

  // stat/open 的 ENOENT 故意不吞：文件可能在事件与读取之间被轮转掉，
  // 由调用方决定怎么记录（这里返回空结果会让“文件被删”和“没有新内容”混为一谈）。
  const size = fs.statSync(filePath).size;
  let start = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  let rotated = false;
  if (start > size) {
    // 文件被轮转/截断（size 变小）→ 只能从头读，否则会永久读空
    start = 0;
    rotated = true;
  }
  if (start === size) {
    return { lines: [], nextOffset: start, bytesRead: 0, hasMore: false, rotated, oversizedLine: false };
  }

  const wantBytes = Math.min(size - start, maxBytes);
  const fd = fs.openSync(filePath, 'r');
  let buf;
  try {
    buf = Buffer.allocUnsafe(wantBytes);
    let got = 0;
    while (got < wantBytes) {
      const n = fs.readSync(fd, buf, got, wantBytes - got, start + got);
      if (n <= 0) break;
      got += n;
    }
    buf = buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
  if (buf.length === 0) {
    return { lines: [], nextOffset: start, bytesRead: 0, hasMore: false, rotated, oversizedLine: false };
  }

  // 首段回看：起点落在行中间，先跳到第一个换行符之后
  let base = start; // buf[0] 在文件中的绝对位置
  if (skipFirstPartial) {
    const firstNl = buf.indexOf(0x0a);
    if (firstNl === -1) {
      // 整段没有换行 → 只是一行的后半截，直接跳过（不产出、不残留）
      return { lines: [], nextOffset: start + buf.length, bytesRead: buf.length, hasMore: false, rotated, oversizedLine: false };
    }
    base = start + firstNl + 1;
    buf = buf.subarray(firstNl + 1);
  }

  // 按字节找换行：0x0a 不会出现在 UTF-8 多字节序列内部，字节扫描是安全的，
  // 而且这样算出来的 nextOffset 一定是字符边界（不会把半个汉字切给下一轮）。
  const newlines = [];
  let from = 0;
  while (newlines.length <= maxLines) {
    const i = buf.indexOf(0x0a, from);
    if (i === -1) break;
    newlines.push(i);
    from = i + 1;
  }

  let completeBytes; // 相对 buf 的「已完整结束」字节数
  let oversizedLine = false;
  let hasMore = false;

  if (newlines.length === 0) {
    const atEof = base + buf.length >= size;
    if (atEof) {
      // 文件末尾没有换行 → 半行，不消费（偏移停在 base，下一轮连同新写的内容一起读）
      return { lines: [], nextOffset: base, bytesRead: buf.length, hasMore: false, rotated, oversizedLine: false };
    }
    // 预算内一个换行都没有且还没到 EOF：单行就超过 maxBytes 的病态日志。
    // 不消费的话偏移会永远卡住（后面的日志再也读不到），只能整段当一行吞掉。
    completeBytes = buf.length;
    oversizedLine = true;
    hasMore = base + completeBytes < size;
  } else if (newlines.length > maxLines) {
    // 行数超出本次预算：只消费前 maxLines 行，剩下的（含第 maxLines+1 行）留给下一轮
    completeBytes = newlines[maxLines - 1] + 1;
    hasMore = true;
  } else {
    completeBytes = newlines[newlines.length - 1] + 1;
    hasMore = base + completeBytes < size;
  }

  const text = buf.subarray(0, completeBytes).toString('utf8');
  const lines = text
    .split('\n')
    .map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l)) // CRLF 日志：把 \r 去掉，别入库成“看不见的尾巴”
    .filter((l) => l.trim().length > 0);

  return { lines, nextOffset: base + completeBytes, bytesRead: buf.length, hasMore, rotated, oversizedLine };
}

/**
 * 连续读，直到读完或预算用完。返回累计的完整行与新偏移。
 *
 * 为什么需要多轮：单轮最多 maxBytes/LOG_MAX_LINES_PER_READ，一次大流量突发
 * （比如 logrotate 前的批量 flush）很容易超过预算。单轮不追平就会积压，
 * 而积压的字节在没有新 change 事件时不会再被消费 —— 等同于延迟丢失。
 */
export function drainFromOffset(filePath, startOffset, opts = {}) {
  const maxRounds = envPositiveInt(opts.maxRounds, LOG_MAX_DRAIN_ROUNDS);
  const lines = [];
  let offset = Number.isFinite(startOffset) && startOffset > 0 ? Math.floor(startOffset) : 0;
  let hasMore = false;
  let rotated = false;
  let oversizedLine = false;

  for (let round = 0; round < maxRounds; round++) {
    const r = readFromOffset(filePath, offset, opts);
    rotated = rotated || r.rotated;
    oversizedLine = oversizedLine || r.oversizedLine;
    if (r.lines.length) lines.push(...r.lines);
    const progressed = r.nextOffset > offset || r.rotated && offset !== 0;
    offset = r.nextOffset;
    hasMore = r.hasMore;
    // 没读到完整行，或已经读完 → 收工（没有 progress 时继续循环只会空转）
    if (!hasMore || !progressed) break;
  }

  return { lines, nextOffset: offset, hasMore, rotated, oversizedLine };
}

/**
 * 首次挂载（chokidar `add`）时读文件**已有内容**：从末尾回看 LOG_INITIAL_TAIL_BYTES。
 *
 * 为什么是回看末尾而不是从 0 开始：从 0 开始读会把历史文件整个灌进来
 * （见 LOG_INITIAL_TAIL_BYTES 的取舍说明）。为什么起点要跳掉半行：
 * 任意字节位置几乎必定落在某行中间，不跳就会把半行当完整日志入库。
 */
export function readInitialSegment(filePath, opts = {}) {
  const maxBytes = envPositiveInt(opts.maxBytes, LOG_INITIAL_TAIL_BYTES);
  const maxLines = envPositiveInt(opts.maxLines, LOG_INITIAL_MAX_LINES);
  const size = fs.statSync(filePath).size;
  const start = Math.max(0, size - maxBytes);
  return readFromOffset(filePath, start, {
    maxBytes,
    maxLines,
    skipFirstPartial: start > 0,
  });
}

function startLogWatcher() {
  // 关闭所有旧 watcher
  watchers.forEach(w => w.close());
  watchers.clear();
  fileOffsets.clear();

  const sources = ensureSettings().watchSources || [];

  if (sources.length === 0) {
    // 兼容旧配置
    const single = {
      id: 'default',
      name: '默认服务',
      path: ensureSettings().logPath || path.join(os.homedir(), 'logs'),
      pattern: ensureSettings().watchFiles || '*.log',
      enabled: true,
      autoAnalysis: ensureSettings().autoAnalysis ?? true
    };
    startSourceWatcher(single);
    return;
  }

  sources.forEach(source => {
    if (!source.enabled) {
      console.log(`[${source.id}] 跳过（已禁用）`);
      return;
    }
    startSourceWatcher(source);
  });
}

function startSourceWatcher(source) {
  const logDir = source.path;
  const pattern = source.pattern || '*.log';

  // 目录没配置时直接跳过，并说清楚原因。
  // 原实现不校验就往下走：existsSync(undefined) 返回 false，于是
  // mkdirSync(undefined) 抛出 "The path argument must be of type string"，
  // 用户看到的是一句和配置毫无关系的底层报错。（触发原因见 migrateWatchSourceFields）
  if (typeof logDir !== 'string' || logDir.trim() === '') {
    console.error(`[${source.id}] 跳过日志源「${source.name || source.id}」：未配置日志目录（path / logPath 均为空）`);
    return;
  }

  if (!fs.existsSync(logDir)) {
    try {
      fs.mkdirSync(logDir, { recursive: true });
      console.log(`[${source.id}] Created directory: ${logDir}`);
    } catch (err) {
      console.error(`[${source.id}] Failed to create directory: ${errorMessage(err)}`);
      return;
    }
  }

  /**
   * 把读到的行统一入内存/入库/推 WS。
   *
   * 为什么逐行 saveLog 而不是只留最后一行：日志的「行」才是记录单位，
   * 一次追加 3 条 ERROR 就是 3 条独立事件，合并成 1 条等于篡改数据（P0-1）。
   */
  const ingestLines = (filePath, lines) => {
    const sourceLabel = `${source.name}/${path.basename(filePath)}`;
    for (const line of lines) {
      const logEntry = parseLogLine(line, sourceLabel);
      logEntry.sourceId = source.id;
      saveLog(logEntry, source);
      broadcast({ type: 'log', data: logEntry });
    }
  };

  try {
    const watcher = chokidar.watch(path.join(logDir, pattern), {
      persistent: true,
      ignoreInitial: false  // 初始也扫描（用于记录偏移量）
    });

    watcher.on('add', (filePath) => {
      // 新建/首次发现文件：把**已有内容**读进库，再记偏移。
      // 旧实现只 `set(filePath, 0)`，首段日志要等下一次追加才可能被带出来；
      // 文件不再追加就是永久丢失（容器启动日志、一次性脚本日志都是这种）。
      try {
        const { lines, nextOffset, oversizedLine } = readInitialSegment(filePath);
        if (lines.length) {
          console.log(`[${source.id}] 📄 首段采集: ${path.basename(filePath)}（${lines.length} 行）`);
          ingestLines(filePath, lines);
        } else {
          console.log(`[${source.id}] 📄 监听: ${path.basename(filePath)}`);
        }
        // 偏移必须在入库之后落定：中途抛错时宁可让下一轮重读（可能重复几条），
        // 也不能提前推进偏移把没入库的行彻底跳过。
        fileOffsets.set(filePath, nextOffset);
        if (oversizedLine) {
          console.warn(`[${source.id}] ⚠️ ${path.basename(filePath)} 含超长行（>${LOG_READ_CHUNK_BYTES} 字节），已按截断行入库`);
        }
      } catch (err) {
        // 文件可能在事件与读取之间被删/被轮转；记录后保持 offset 未设置（=0），
        // 下次 change 事件会从 0 重新对齐。
        console.error(`[${source.id}] 首段读取失败 ${path.basename(filePath)}: ${errorMessage(err)}`);
      }
    });

    watcher.on('change', (filePath) => {
      try {
        const startOffset = fileOffsets.get(filePath) ?? 0;
        const { lines, nextOffset, rotated, oversizedLine } = drainFromOffset(filePath, startOffset);
        if (rotated) {
          console.log(`[${source.id}] 🔄 ${path.basename(filePath)} 被轮转/截断，从头重新读取`);
        }
        if (oversizedLine) {
          console.warn(`[${source.id}] ⚠️ ${path.basename(filePath)} 含超长行（>${LOG_READ_CHUNK_BYTES} 字节），已按截断行入库`);
        }
        if (lines.length) ingestLines(filePath, lines);
        // 循环结束后统一更新偏移（而不是每行一次）：读取期间文件还在增长时，
        // 偏移只认「这一批读到的最后一个完整行之后」，剩下的留给下一个事件。
        fileOffsets.set(filePath, nextOffset);
      } catch (err) {
        console.error(`[${source.id}] Read error: ${errorMessage(err)}`);
      }
    });

    watcher.on('unlink', (filePath) => {
      // 文件被删/轮转走：清掉偏移，避免同名新文件继承旧偏移而漏读（或误判轮转）
      fileOffsets.delete(filePath);
    });

    watcher.on('error', (err) => {
      console.error(`[${source.id}] Watcher error: ${errorMessage(err)}`);
    });

    watchers.set(source.id, watcher);
    console.log(`[${source.id}] 🚀 开始监听: ${logDir} (${pattern})`);
  } catch (err) {
    console.error(`[${source.id}] Failed to start watcher: ${errorMessage(err)}`);
  }
}

// 停止指定服务监控
// eslint-disable-next-line no-unused-vars -- 保留的运维函数，当前无调用方（页面用 removeSource 走另一条路径）
function stopSourceWatcher(sourceId) {
// 停止指定服务监控
  const w = watchers.get(sourceId);
  if (w) {
    w.close();
    watchers.delete(sourceId);
    console.log(`[${sourceId}] 已停止`);
  }
}

function parseLogLine(line, source) {
  const timestampMatch = line.match(/^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})/);
  const levelMatch = line.match(/\b(INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\b/i);
  
  return {
    id: uuidv4(),
    timestamp: timestampMatch ? timestampMatch[1] : new Date().toISOString(),
    level: levelMatch ? levelMatch[1].toUpperCase() : 'INFO',
    message: line,
    source: source,
    metadata: JSON.stringify({ raw: line })
  };
}

// 多任务分析队列：每个服务（sourceId）独立队列
const analysisQueues = new Map(); // sourceId -> { running, pending: [], dropped }
/**
 * 每个源的分析队列上限。
 *
 * 为什么必须有：`enqueueAnalysis` 的 30s 防抖只挡「同一条消息」，互异 ERROR 会**全部入队**；
 * 而单条分析要调一次模型（243 实测吞吐 0.5–1.2 条/分钟）。产得比消得快时队列只涨不落 ——
 * 50 行互异 ERROR 就是 +50，786 条要排 11–26 小时，期间内存一直被 message 全文占着，
 * 且前端从来没消费 `/api/analysis/status`，积压对用户完全不可见。
 *
 * 满了丢**最旧**的一条（新错误通常更相关），并累计 dropped 供状态接口展示。
 * 200 的取值：内存量级可忽略（每条也就几 KB），但足够覆盖一次突发刷屏。
 */
export const ANALYSIS_QUEUE_MAX = Math.max(1, Number(process.env.OPENLOG_ANALYSIS_QUEUE_MAX) || 200);
const analysisDebounce = new Map(); // key -> timestamp
const DEBOUNCE_MS = 30_000;

// 分析历史记录（内存存储，最多 500 条）
const analysisHistory = [];
const MAX_ANALYSIS_HISTORY = 500;

/** 添加分析记录（自动去重相同类型+名称 5 秒内的重复条目） */
function addAnalysisRecord(record) {
  const existing = analysisHistory.find(r =>
    r.type === record.type &&
    r.sourceName === record.sourceName &&
    r.status === record.status &&
    Math.abs(new Date(r.timestamp).getTime() - new Date(record.timestamp || Date.now()).getTime()) < 5000
  );
  if (existing) return; // 跳过重复
  analysisHistory.unshift(record);
  if (analysisHistory.length > MAX_ANALYSIS_HISTORY) analysisHistory.pop();
}

function getQueue(sourceId) {
  if (!analysisQueues.has(sourceId)) {
    analysisQueues.set(sourceId, { running: false, pending: [], dropped: 0 });
  }
  return analysisQueues.get(sourceId);
}

function processQueue(sourceId) {
  const q = getQueue(sourceId);
  if (q.running || q.pending.length === 0) return;
  q.running = true;

  const { log, source } = q.pending.shift();
  runAnalysis(log, source).finally(() => {
    q.running = false;
    processQueue(sourceId); // 继续处理下一个
  });
}

// ─── 日志持久化（P0-2）────────────────────────────────────────────────────
//
// 现象：`logPersistence=true` 时 log_records 一条都进不去，报
//   SQLite  `FOREIGN KEY constraint failed`
//   PG      `insert or update on table "log_records" violates foreign key constraint "log_records_machine_id_fkey"`
// 根因：log_records.machine_id → machines(id) 是硬外键，而代码直接写死
// `machine_id: 'default'`，machines 表里从来没有 id='default' 这一行。
// 以前这个错误只 console.warn 一下就没了 —— UI 上什么都看不到，
// /api/logs/history 永远是 0，运维只会以为「日志没产生」。
//
// 修法分三件事：
//   1. 先 upsert 一条 machines(id='default')，让外键成立（id 与写入的 machine_id 对齐）；
//   2. 失败**可见**：状态挂到进程内，由 /api/health 的 logPersistence 字段暴露；
//   3. 失败后退避，别每条日志都去撞一次已经坏掉的 DB。
const LOG_PERSIST_MACHINE_ID = 'default';
const LOG_PERSIST_MACHINE_NAME = '本地日志文件';
/** 失败后的重试间隔：DB 挂了的时候，每条日志都去试一次只会把事件循环和错误日志打爆 */
const LOG_PERSIST_RETRY_MS = envPositiveInt(process.env.OPENLOG_LOG_PERSIST_RETRY_MS, 30_000);

const logPersistenceState = {
  ok: true,          // 最近一次持久化是否成功（初始视为健康：还没失败过）
  failedCount: 0,    // 累计失败次数（不因恢复清零，用于看「坏过多少次」）
  skippedCount: 0,   // 因为退避窗口而被跳过的条数（这部分是欠账，恢复后不会补写）
  lastError: null,
  lastErrorAt: null,
  lastSuccessAt: null,
};
let logPersistenceRetryAt = 0;
/** 已经 upsert 过的 machine_id 集合（外键只需要成立一次，不必每行日志都写一次） */
const logMachinesReady = new Set();
/** machineId -> 正在进行中的 upsert（同 id 并发时共用一次写入，不同 id 互不串台） */
const logMachineInflight = new Map();

/** 供 /api/health 读取的持久化健康快照（不要直接暴露内部对象，避免被路由改坏） */
export function getLogPersistenceHealth() {
  return {
    ok: logPersistenceState.ok,
    failedCount: logPersistenceState.failedCount,
    skippedCount: logPersistenceState.skippedCount,
    lastError: logPersistenceState.lastError,
    lastErrorAt: logPersistenceState.lastErrorAt,
    lastSuccessAt: logPersistenceState.lastSuccessAt,
    machineReady: logMachinesReady.has(LOG_PERSIST_MACHINE_ID),
    machines: [...logMachinesReady],
    retryInMs: Math.max(0, logPersistenceRetryAt - Date.now()),
  };
}

/**
 * 记录一次持久化失败。
 *
 * 只在「由好变坏」的那一刻 warn：DB 断开时每条日志都 warn 会把真正的启动
 * 日志刷没（这正是原来查不出根因的原因之一）。之后的状态变化走 /api/health。
 */
export function noteLogPersistenceFailure(err) {
  const wasOk = logPersistenceState.ok;
  logPersistenceState.ok = false;
  logPersistenceState.failedCount += 1;
  logPersistenceState.lastError = errorMessage(err).slice(0, 300);
  logPersistenceState.lastErrorAt = new Date().toISOString();
  logPersistenceRetryAt = Date.now() + LOG_PERSIST_RETRY_MS;
  // 失败就把「主机记录已就绪」的缓存作废：外键被拒很可能是这一行被删了
  // （用户在机器列表里删掉 default、或恢复了旧库）。不清缓存的话重试永远
  // 只会撞外键，永远好不了；清掉后下一次重试会重新 upsert 它。
  logMachinesReady.clear();
  if (wasOk) {
    console.warn(
      `[DB] 日志持久化失败（${Math.round(LOG_PERSIST_RETRY_MS / 1000)}s 内跳过重试，状态见 /api/health 的 logPersistence）: `
      + logPersistenceState.lastError,
    );
  }
  return getLogPersistenceHealth();
}

/**
 * 确保 machines 表里有 `machineId` 这一行（幂等 upsert），让 log_records 的外键成立。
 *
 * 为什么是 upsert 而不是先查后插：并发写日志时多个调用会同时走到这里，
 * 「查不到 → 插」会撞主键；ON CONFLICT DO UPDATE 把竞态交给数据库解决。
 * 为什么按 id 分别记账：文件源用的是 source.id（可能是用户自定义的 watchSource
 * id，比如 'prod-app'），只补 'default' 的话自定义源照样会被外键拒绝。
 */
export async function ensureLogPersistenceMachine(machineId = LOG_PERSIST_MACHINE_ID, name = LOG_PERSIST_MACHINE_NAME) {
  if (logMachinesReady.has(machineId)) return true;
  if (!isDbReady()) throw new Error('数据库未就绪，无法建立日志持久化主机记录');
  const inflight = logMachineInflight.get(machineId);
  if (inflight) return inflight;
  const p = (async () => {
    const cfg = ensureSettings();
    await upsertMachine({
      id: machineId,
      type: 'local',
      name: name || LOG_PERSIST_MACHINE_NAME,
      host: null,
      port: null,
      ssh_user: null,
      // 记下当前监听的目录，方便在 machines 列表里看出这条「虚拟主机」对应谁
      log_path: typeof cfg?.logPath === 'string' ? cfg.logPath : null,
    });
    logMachinesReady.add(machineId);
    return true;
  })().finally(() => { logMachineInflight.delete(machineId); });
  logMachineInflight.set(machineId, p);
  return p;
}

/**
 * 把一条日志写进 log_records。
 *
 * 失败不抛给调用方（saveLog 是采集热路径，抛出去会打断 chokidar 的逐行循环），
 * 但必须**留痕**：noteLogPersistenceFailure 会更新 /api/health 的 logPersistence。
 */
export async function persistLogRecord(log, source = null) {
  // 退避判断放在最前面：DB 未就绪 / 外键被拒时，每条日志都去试一次只会
  // 把 failedCount 和事件循环一起打满，而重试成功的概率在窗口内几乎为零。
  if (!logPersistenceState.ok && Date.now() < logPersistenceRetryAt) {
    logPersistenceState.skippedCount += 1;
    return false;
  }
  if (!isDbReady()) {
    // DB 未就绪不算「持久化数据坏了」，但也不能假装写成功：走失败记账 + 退避
    noteLogPersistenceFailure(new Error('数据库未就绪（dbReady=false）'));
    return false;
  }
  try {
    // 文件源固定用 'default' 这条「本地日志文件」虚拟主机；其它来源（远程/容器）
    // 用它们自己的 source.id，并各自补齐 machines 行 —— 否则外键照样会拒。
    const machineId = source?.id || LOG_PERSIST_MACHINE_ID;
    await ensureLogPersistenceMachine(machineId, source?.name);
    await insertLogRecord({
      id: log.id || uuidv4(),
      machine_id: machineId,
      // 来源类型跟着日志记录走：文件采集的 entry 没有 source_type 字段（保持 'file'），
      // 容器实时告警入流的那批带 `source_type: 'container'` —— 以前这里写死 'file'，
      // 结果容器日志进库后来源被标成文件源，日志页的来源筛选对不上。
      source_type: log.source_type || 'file',
      // 同理：容器日志的 source_name 是容器名（log.source_name），
      // 不能拿「docker 源名」覆盖掉，否则日志页按容器筛不出来
      source_name: log.source_name || source?.name || log.source || 'unknown',
      content: log.message || log.raw || '',
      severity: (log.level || 'info').toLowerCase(),
      timestamp: log.timestamp ? Math.floor(new Date(log.timestamp).getTime() / 1000) : Math.floor(Date.now() / 1000),
      parsed: log,
    });
    if (!logPersistenceState.ok) {
      console.log('[DB] 日志持久化已恢复');
    }
    logPersistenceState.ok = true;
    logPersistenceState.lastError = null;
    logPersistenceState.lastSuccessAt = new Date().toISOString();
    logPersistenceRetryAt = 0;
    return true;
  } catch (err) {
    noteLogPersistenceFailure(err);
    return false;
  }
}

/**
 * 日志「已经进了内存缓冲」之后的两个副作用：持久化 + 自动分析。
 *
 * 抽出来是为了让批量入口（`saveLogBatch`）复用同一套判据 —— 之前 generate-sample
 * 为了避开 O(n²) 的逐条 unshift 绕过了 saveLog，副作用也一起丢了，
 * 导致合成数据既不进库也不进分析队列。现在内存写入与副作用解耦：
 * 单条走 saveLog，批量走 saveLogBatch，副作用口径完全一致。
 */
function afterLogAppended(log, source, settings) {
  // 🚀 日志持久化到数据库（可选）
  if (settings.logPersistence) {
    // 存量脏数据自愈（P2-4 的配对方）：243 上已被写成小写/非法级别的
    // logPersistenceLevels 如果直接 includes()，会让持久化静默一条不落。
    // normalizeStoredLevels 把大小写归一、丢掉非法项，fallback 到默认三级。
    const levels = normalizeStoredLevels(settings.logPersistenceLevels, ['ERROR', 'FATAL', 'WARN']);
    if (levels.includes(log.level)) {
      // 不 await：saveLog 在 chokidar 回调这类同步路径上被逐行调用，
      // 阻塞会把采集拖成串行。持久化失败由 persistLogRecord 自己记账（见 P0-2）。
      void persistLogRecord(log, source);
    }
  }

  // 🚀 主动分析：ERROR/FATAL 日志出现时加入分析队列
  const autoAnalysisEnabled = settings.autoAnalysis && (source?.autoAnalysis ?? true);
  if ((log.level === 'ERROR' || log.level === 'FATAL') && autoAnalysisEnabled) {
    enqueueAnalysis(log, source);
  }
}

/** 单条写入：内存 unshift（删最旧）+ 副作用。 */
function saveLog(log, source = null) {
  logs.unshift(log);
  if (logs.length > 10000) logs.pop();  // Keep only last 10000 logs
  afterLogAppended(log, source, ensureSettings());
}

/**
 * 批量写入：调用方负责把整批**一次性**放进内存缓冲（O(n) 而不是 N 次 unshift），
 * 这里只补副作用，口径与 `saveLog` 完全一致。
 *
 * 为什么需要它：generate-sample 的 count 上限 1000，逐条 saveLog 是 1e7 次元素搬移 +
 * 1000 次同步广播；但完全绕过 saveLog 又会让合成日志不进库、不进分析队列（v1.7.3 的取舍）。
 * 拆成「内存写入」与「副作用」两段后，两头都能兼顾。
 */
function saveLogBatch(entries, source = null, settings = null) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return 0;
  const cfg = settings || ensureSettings();
  for (const log of list) {
    if (!log) continue;
    afterLogAppended(log, source, cfg);
  }
  return list.length;
}

function enqueueAnalysis(log, source) {
  const sourceId = source?.id || 'default';
  const q = getQueue(sourceId);

  // 防抖：同类错误 30s 内不重复
  const key = `${sourceId}:${log.message.slice(0, 120)}`;
  const now = Date.now();
  if (analysisDebounce.has(key)) {
    const last = analysisDebounce.get(key);
    if (now - last < DEBOUNCE_MS) {
      console.log(`[${sourceId}] ⏭️ 防抖跳过: ${log.message.slice(0, 60)}`);
      return;
    }
  }
  analysisDebounce.set(key, now);

  // 队列有界：满了丢最旧的一条（新错误通常更相关），并计数供状态接口展示。
  // 不丢的话，互异 ERROR 持续产生时 pending 会无限增长（吞吐只有 0.5–1.2 条/分钟）。
  if (q.pending.length >= ANALYSIS_QUEUE_MAX) {
    q.pending.shift();
    q.dropped = (q.dropped || 0) + 1;
    // 只在第一次与每 50 条打一次：不然刷屏式 ERROR 会把日志自己淹掉
    if (q.dropped === 1 || q.dropped % 50 === 0) {
      console.warn(`[${sourceId}] ⚠️ 分析队列已满（${ANALYSIS_QUEUE_MAX}），已丢弃最旧消息（累计 ${q.dropped} 条）`);
    }
  }
  q.pending.push({ log, source });
  console.log(`[${sourceId}] 📋 加入分析队列 (待处理: ${q.pending.length})`);
  processQueue(sourceId);
}

async function runAnalysis(errorLog, source) {
  const sourceId = source?.id || 'default';
  console.log(`[${sourceId}] 🤖 开始分析: ${errorLog.message.slice(0, 80)}`);

  const apiKey = ensureSettings().openaiApiKey;
  const baseUrl = ensureSettings().openaiBaseUrl || 'http://localhost:11434/v1';
  const model = ensureSettings().model;
  const isLocalModel = baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1') || baseUrl.includes('0.0.0.0');

  if (!apiKey && !isLocalModel) {
    broadcast({
      type: 'ai_analysis',
      status: 'skipped',
      message: '未配置 LLM，无法自动分析。请在设置页面配置 API Key。',
      log: errorLog,
      sourceId
    });
    return;
  }
  if (!model) {
    broadcast({
      type: 'ai_analysis',
      status: 'skipped',
      message: '未配置 LLM 模型，无法自动分析。',
      log: errorLog,
      sourceId
    });
    return;
  }

  // 通知前端：分析开始
  console.log(`[${sourceId}] 📡 调用 LLM: ${model}`);
  broadcast({ type: 'ai_analysis', status: 'pending', log: errorLog, sourceId });

  try {
    const OpenAI = (await import('openai')).default;
    const openai = new OpenAI({ apiKey: apiKey || 'ollama', baseURL: baseUrl });

    const prompt = `你是一个专业的运维工程师。请分析以下错误日志，找出根因并给出简洁的修复建议。

错误日志：
[${errorLog.timestamp}] [${errorLog.level}] ${errorLog.message}
来源: ${errorLog.source}

请用以下格式回复（Markdown）：
## 🔍 根因分析
[一句话说明最可能的根因]

## 💡 修复建议
1. [具体可操作的修复步骤]
2. [...]

回复语言与日志一致（中文日志用中文）。`;

    const response = await openai.chat.completions.create({
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.3,
      timeout: 60_000
    });

    const analysis = stripThinking(response.choices[0].message.content);
    console.log(`[${sourceId}] ✅ 分析完成`);

    // 存入历史
    const record = {
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      sourceId,
      sourceName: source?.name || sourceId,
      log: errorLog,
      analysis,
      status: 'done',
      model
    };
    addAnalysisRecord(record);

    broadcast({
      type: 'ai_analysis',
      status: 'done',
      log: errorLog,
      sourceId,
      analysis,
      recordId: record.id
    });
  } catch (err) {
    console.error(`[${sourceId}] 分析失败: ${errorMessage(err)}`);

    // 存入历史
    const record = {
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      sourceId,
      sourceName: source?.name || sourceId,
      log: errorLog,
      analysis: null,
      status: 'error',
      error: errorMessage(err),
      model
    };
    addAnalysisRecord(record);

    broadcast({
      type: 'ai_analysis',
      status: 'error',
      message: `分析失败: ${errorMessage(err)}`,
      log: errorLog,
      sourceId,
      recordId: record.id
    });
  }
}

// System monitoring
let monitorInterval = null;
const monitorHistory = [];

/**
 * 演示模式下只打一行日志（`startMonitor()` 被 settings 的 refreshInterval 改动反复调用，
 * 不该每改一次设置就再打一遍）。
 */
let demoSkipLogged = false;
function logDemoSkipOnce() {
  if (demoSkipLogged) return;
  demoSkipLogged = true;
  console.log('演示模式：跳过本机指标采集与远程采集');
}

function startMonitor() {
  // 演示模式：这台机器没有真机指标可采 —— 页面上的数字来自 server/demo/fixtures-runtime.js。
  // 这里**整体不注册定时器**（而不是注册了再在回调里返回）：一旦注册，
  //   ① 每 5 秒跑一遍 systeminformation（扫盘 + 枚举进程，首次调用在 Mac 上要几百毫秒到数秒），
  //   ② WS 客户端会收到 {type:'monitor', data: 真机指标}，与页面上那台「64 核 / 128 GiB /
  //      4×4090」的演示机互相矛盾 —— 用户会先怀疑演示数据，再怀疑监控坏了。
  // 只跳过采集与广播：monitorHistory 的读者（routes/monitor.js）逻辑不变，
  // 关闭演示模式时本函数与改动前逐行一致。
  if (isDemoMode()) {
    logDemoSkipOnce();
    return;
  }

  const interval = parseInt(ensureSettings().refreshInterval || '5000');
  
  if (monitorInterval) {
    clearInterval(monitorInterval);
  }
  
  monitorInterval = setInterval(async () => {
    try {
      const [cpu, mem, disks, network] = await Promise.all([
        si.currentLoad(),
        si.mem(),
        si.fsSize(),
        si.networkStats()
      ]);
      
      const stats = {
        timestamp: new Date().toISOString(),
        cpu: cpu.currentLoad || 0,
        // 与 /api/monitor/stats 同一口径（total - available）。
        // 不同口径会让「卡片 71%、历史曲线 94.7%」自相矛盾，比不改更糟。
        memory: memorySnapshot(mem).percent,
        disk: disks.map(d => ({
          name: d.mount,
          used: d.used,
          total: d.size,
          usePercent: d.use
        })),
        network: network[0] ? network[0].rx_sec + network[0].tx_sec : 0,
        gpuUtil: 0, // populated separately if nvidia-smi available
      };
      
      monitorHistory.unshift(stats);
      
      // Keep only last 1000 entries
      if (monitorHistory.length > 1000) {
        monitorHistory.pop();
      }

      // 趋势落库（#7）：内存数组只有 1000 点（≈8.3 小时）且重启即失，
      // 这里同时写一份到 TSDB，让「上周五那次抖动」还能查回来。
      //
      // ⚠️ 必须喂 `systemStatsToSamples` 认得的**完整形状**（cpu 是对象、disk 是数组），
      // 不能直接把上面那个简化 history 形状传进去：简化版的 cpu 是数字，
      // systemStatsToSamples 读 `cpu.cores` 会得到 undefined，于是产不出样本、
      // TSDB 永远是空的，`?range=` 每次都静默回退内存。
      const tsdbStats = {
        cpu: { load: cpu.currentLoad || 0, cores: cpu.cpus.map((c) => c.load) },
        memory: (() => {
          const snap = memorySnapshot(mem);
          return {
            used: snap.used,
            total: snap.total,
            free: snap.free,
            available: snap.available,
            percent: snap.percent,
            basis: snap.basis,
          };
        })(),
        disk: disks.map((d) => ({ name: d.mount, used: d.used, total: d.size, usePercent: d.use })),
        network: network.map((n) => ({ iface: n.iface, rx: n.rx_sec, tx: n.tx_sec })),
      };
      // 不 await：写库失败不能拖慢采集节奏，也不该冒泡到外层的 catch。
      void (async () => {
        try {
          await tsdb.store.writeSamples(systemStatsToSamples(tsdbStats));
        } catch (err) {
          // 只在第一次失败时提示，避免 TSDB 长期不可用时刷屏
          if (!startMonitor.__tsdbWarned) {
            startMonitor.__tsdbWarned = true;
            console.warn(`[Monitor] 趋势落库失败（不影响内存曲线）：${errorMessage(err)}`);
          }
        }
      })();

      broadcast({ type: 'monitor', data: stats });
    } catch (err) {
      console.error('Monitor error:', err);
    }
  }, interval);
}

// ─── Docker 事件监听（容器异常退出推送）─────────────────
let dockerEventStarted = false;

function startDockerEventWatch() {
  const enabled = ensureSettings().dockerEventNotify !== false;
  const sources = ensureSettings().dockerSources || [];

  if (!enabled || dockerEventStarted) return;
  dockerEventStarted = true;

  for (const src of sources) {
    docker.startEventWatcher(src.id, src, (event) => {
      broadcast(event);
    });
  }
}

function restartDockerEventWatch() {
  docker.stopAllEventWatchers();
  dockerEventStarted = false;
  startDockerEventWatch();
}

// ─── 容器日志定时巡检 ────────────────────────────────────
let patrolTimer = null;
let lastPatrolResults = [];
// routes/docker.js 与本文件的巡检定时器共同读写这一份结果，故以访问器暴露
function getLastPatrolResults() { return lastPatrolResults; }
function setLastPatrolResults(v) { lastPatrolResults = v; }

// ─── 告警 Webhook 冷却状态 ───────────────────────────────
const alertCooldowns = new Map(); // key: "machineId_containerName_errorSig", value: timestamp

function startContainerPatrol() {
  if (patrolTimer) clearInterval(patrolTimer);

  const enabled = ensureSettings().containerPatrolEnabled;
  if (!enabled) return;

  const interval = parseInt(ensureSettings().containerPatrolInterval || '300000');
  const levels = ensureSettings().containerPatrolLevels || ['ERROR', 'FATAL'];
  const sources = ensureSettings().dockerSources || [];

  // 立即执行一次
  runPatrol(sources, levels);

  patrolTimer = setInterval(() => {
    runPatrol(sources, levels);
  }, interval);

  console.log(`[Patrol] 容器日志巡检已启动 (间隔: ${interval / 1000}s, 等级: ${levels.join(',')})`);
}

// 为远程 Docker 源构建 hostExec 回调
function buildHostExecMap() {
  const remoteServers = remote.getServers();
  const map = new Map();
  for (const rs of remoteServers) {
    if (rs.status === 'connected' || rs.status === 'online') { // 'online' 是历史值，实际状态为 'connected'
      map.set(rs.host, async (cmd) => {
        try {
          return await remote.execShellCommand(rs.id, cmd, 10000);
        } catch { return { stdout: '', stderr: 'ssh failed' }; }
      });
    }
  }
  return map;
}

async function runPatrol(sources, levels) {
  try {
    const hostExecMap = buildHostExecMap();
    const hostExecForSource = (src) => hostExecMap.get(src.host) || null;

    const results = await docker.patrolContainerLogs(sources, levels, hostExecForSource);
    // 巡检成功就整体覆盖缓存（空结果也覆盖）——否则问题修好后旧异常会一直留在
    // 缓存里，/api/docker/patrol/last、健康诊断、通知列表会报已经不存在的异常。
    // 巡检失败走 catch，opts.succeeded=false 时保留旧数据。
    lastPatrolResults = applyPatrolResults(lastPatrolResults, results);
    for (const result of results) {
      processAlertForResult(result);
    }
    if (results.length > 0) {
      broadcast({ type: 'container_patrol', data: { results, timestamp: new Date().toISOString() } });
    }
  } catch (err) {
    console.error('[Patrol] 巡检异常:', errorMessage(err));
  }
}

// ─── 告警 Webhook 发送逻辑 ─────────────────────────────────

/** 规范化错误签名用于冷却键 */
export function normalizeAlertSig(line) {
  return (line || '')
    .replace(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\w+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\w+\s+\d{4}\s*-\s*/i, '')
    .replace(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[^\s]*\s*-?\s*/i, '')
    .replace(/req_[a-f0-9]+/gi, 'req_XXX')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, 'UUID')
    .trim()
    .slice(0, 120);
}

/** 匹配关键词 patterns（逗号分隔，如 "ERROR,FATAL,Exception"）*/
export function matchAlertPatterns(content, patterns) {
  if (!patterns) return true;
  const keywords = patterns.split(',').map(k => k.trim().toUpperCase()).filter(Boolean);
  if (keywords.length === 0) return true;
  const upperContent = (content || '').toUpperCase();
  return keywords.some(kw => upperContent.includes(kw));
}

/** 匹配 severity_filter（逗号分隔，如 "ERROR,FATAL"）*/
export function matchesSeverityFilter(lineLevel, severityFilter) {
  if (!severityFilter) return true;
  const levels = severityFilter.split(',').map(l => l.trim().toUpperCase()).filter(Boolean);
  if (levels.length === 0) return true;
  const lvl = (lineLevel || 'INFO').toUpperCase();
  return levels.includes(lvl);
}

/** 处理单个巡检结果的告警通知 */
async function processAlertForResult(result) {
  try {
    const config = await getAlertConfig(result.sourceId);
    if (!config || !config.enabled) return;

    if (!config.webhook_url) {
      return; // 未配置 webhook，静默跳过
    }

    const patterns = config.patterns || '';
    const severityFilter = config.severity_filter || '';
    const cooldownMinutes = config.cooldown_minutes || 5;

    // 按 patterns 和 severity_filter 过滤日志行
    const matchedLines = result.lines.filter(line => {
      const content = line.content || line.line || '';
      if (!matchAlertPatterns(content, patterns)) return false;
      if (!matchesSeverityFilter(line.level, severityFilter)) return false;
      return true;
    });

    if (matchedLines.length === 0) return;

    // 冷却时间控制
    const now = Date.now();
    const cooldownMs = cooldownMinutes * 60 * 1000;
    const newErrors = [];

    for (const line of matchedLines) {
      const errorSig = normalizeAlertSig(line.content || line.line || '');
      const cooldownKey = `${result.sourceId}_${result.containerName}_${errorSig}`;
      const lastSent = alertCooldowns.get(cooldownKey);
      if (lastSent && (now - lastSent) < cooldownMs) continue;
      alertCooldowns.set(cooldownKey, now);
      newErrors.push(line);
    }

    if (newErrors.length === 0) return;

    // 构建 webhook payload
    const payload = {
      text: `🔴 容器日志告警 — ${result.sourceName}/${result.containerName}`,
      server: result.sourceName,
      container: result.containerName,
      image: result.image,
      errors: newErrors.map(l => ({
        level: l.level,
        content: l.content || l.line,
        timestamp: l.timestamp,
      })),
      time: new Date().toISOString(),
    };

    // 发送 POST 到 webhook_url
    console.log(`[Alert] 发送 Webhook 到 ${config.webhook_url} (${newErrors.length}/${matchedLines.length} 条异常)`);
    const response = await fetch(config.webhook_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000), // 10s 超时
    });

    if (!response.ok) {
      console.error(`[Alert] Webhook 发送失败: HTTP ${response.status} ${response.statusText}`);
    } else {
      console.log(`[Alert] ✅ Webhook 发送成功 (${newErrors.length} 条通知到 ${result.sourceName}/${result.containerName})`);
    }
  } catch (err) {
    console.error(`[Alert] 处理告警异常 (${result.sourceName}/${result.containerName}):`, errorMessage(err));
  }
}

function restartContainerPatrol() {
  if (patrolTimer) clearInterval(patrolTimer);
  docker.resetPatrolCheckpoints();
  startContainerPatrol();
}

// ─── 容器日志实时错误监听 ────────────────────────────────
// 巡检是「每 5 分钟扫一次」，页面上看不到即时反馈。这里补上实时那一半：
// 按 5s 增量 tail 运行中容器的日志，命中 ERROR/FATAL 立刻广播 → 前端弹 toast。
let containerLogWatcher = null;

/**
 * 入日志流级别的默认值（三级）。
 *
 * 只用于**读侧兜底**：设置里没有 `containerLogStreamLevels`（老配置、手写 settings.json）
 * 或归一化后什么都不剩时用它。写侧不靠它 —— PUT /api/settings 对非法等级是 400。
 */
export const CONTAINER_LOG_STREAM_DEFAULT_LEVELS = Object.freeze(['ERROR', 'FATAL', 'WARN']);

/**
 * 把设置里的 `containerLogStreamLevels` 归一化成 watcher 能用的入流级别。
 *
 * 为什么读侧要过滤而不是信任存量值：settings.json 可以被手改、旧版本也可能落过脏值，
 * 而 `includes()` 遇到非字符串/未知等级是**永假** —— 那会让日志页静默一条都不入流，
 * 而配置页还显示「已配置」。这与 logPersistenceLevels 的处理口径完全一致
 * （见 saveLog() 里的 normalizeStoredLevels 用法）：
 *   · 非数组（键缺失）→ 回落默认三级；
 *   · 数组 → 丢掉非法项、大小写归一、去重；
 *   · 归一化后为空（整份配置都是脏值，或用户显式存了 []）→ 也回落默认三级。
 *     这一步是**刻意**与 watcher 自身的兜底错开的：watcher 把空 streamLevels 当作
 *     「未配置」从而回落到 toast 等级，那会让入流级别被 containerLogWatchLevels 影响。
 *     入流级别必须只由 containerLogStreamLevels 决定，两个键互不串味。
 *
 * @param {unknown} value 设置里的原始值
 * @returns {string[]} 大写、去重后的等级数组（永不为空）
 */
export function resolveContainerLogStreamLevels(value) {
  const levels = normalizeStoredLevels(value, [...CONTAINER_LOG_STREAM_DEFAULT_LEVELS]);
  return levels.length > 0 ? levels : [...CONTAINER_LOG_STREAM_DEFAULT_LEVELS];
}

export function createContainerLogWatcher() {
  // 跳过 OpenLog 自身容器：它自己的告警日志里带 [ERROR] 字样，监听自己会自激放大
  const selfId = detectSelfContainerId();
  return new ContainerLogWatcher({
    listRunningSources: async () => {
      const sources = await docker.listRunningContainersBySource(ensureSettings().dockerSources || []);
      if (!selfId) return sources;
      return sources.map(s => ({
        ...s,
        containers: s.containers.filter(c => !c.id.startsWith(selfId.slice(0, 12))),
      })).filter(s => s.containers.length > 0);
    },
    fetchLogs: (source, container, sinceSec) =>
      docker.getContainerLogsSince(source.sourceId, source.config, container.id, sinceSec),
    onAlert: (alert) => {
      broadcast({ type: 'container_log_alert', data: alert });
      console.log(`[LogWatch] ⚠️ ${alert.containerName} [${alert.level}] ${String(alert.content).slice(0, 120)}`);
    },
    /**
     * 任务 3（P3-1）：告警行**同时**写进「日志流」。
     *
     * 修的是什么：243 上日志流页面显示「共 0 条 / 暂无日志数据」，
     * 而 `docker logs openlog` 里明明有 197 条 ERROR/WARN —— 巡检抓到了、也弹了
     * toast，但这些行从来没进过 `logs` 环形缓冲，页面自然是空的。
     *
     * 去重由 watcher 负责（同一 容器+指纹+原始行 30 分钟内只入流一次，
     * 否则 5s 一轮的重复 ERROR 会每秒刷满列表）；这里只做「落库 + 推送」，
     * 两者与文件采集共用同一套 `saveLog()` / `broadcast({type:'log'})`，
     * 所以日志页的等级筛选、搜索、来源字段对容器日志同样生效。
     */
    onStreamLog: (entry) => {
      // autoAnalysis 关掉：容器错误已经有巡检告警 + AI 分析那条独立链路，
      // 这里再排一次队会让同一个 ERROR 被分析两遍（LLM 成本翻倍）。
      saveLog(entry, {
        id: entry.sourceId || 'default',
        name: entry.sourceName || 'container',
        autoAnalysis: false,
      });
      broadcast({ type: 'log', data: entry });
    },
    onError: (msg) => console.warn(`[LogWatch] ${msg}`),
    intervalMs: Number(ensureSettings().containerLogWatchInterval) || 5000,
    // 实时提醒只看 ERROR/FATAL：WARN 太吵，交给定时巡检的等级配置
    levels: ensureSettings().containerLogWatchLevels || ['ERROR', 'FATAL'],
    /**
     * 日志流比 toast 宽一档：243 实测 `docker logs` 里 197 条 ERROR/WARN，
     * 而日志页显示 0 条。WARN 不该弹窗打断人，但必须能在日志页里筛/搜出来。
     *
     * 级别来自设置项 `containerLogStreamLevels`（默认三级），**不是**
     * `containerLogWatchLevels`（弹窗两级）—— 两个键各管一段，混用会让 WARN 从日志页消失。
     */
    streamLevels: resolveContainerLogStreamLevels(ensureSettings().containerLogStreamLevels),
  });
}

function startContainerLogWatch() {
  stopContainerLogWatch();
  if (ensureSettings().containerLogWatchEnabled === false) {
    console.log('[LogWatch] 容器日志实时错误提醒已关闭');
    return;
  }
  containerLogWatcher = createContainerLogWatcher();
  containerLogWatcher.start();
  console.log(`[LogWatch] 容器日志实时错误提醒已启动 (间隔 ${containerLogWatcher.intervalMs / 1000}s)`);
}

function stopContainerLogWatch() {
  if (containerLogWatcher) {
    containerLogWatcher.stop();
    containerLogWatcher = null;
  }
}

function restartContainerLogWatch() {
  startContainerLogWatch();
}

// API Routes

// ─── 演示模式标记（客户端横幅读这个）──────────────────────────────────────
/**
 * 极轻查询：`GET /api/demo` → `{ demo: boolean }`
 *
 * 客户端启动时读一次，`demo === true` 就在 Layout 顶部挂「演示数据」横幅。
 * 只回环境变量推导出的事实（OPENLOG_DEMO=1），**不**读库、不读设置、不连任何下游。
 * 位置放在 DB 就绪闸门之后，与其它 API 同口径：关闭演示模式时这条新增路由
 * 不改动任何既有行为（仍是原来的鉴权 + 闸门链）。
 */
app.get('/api/demo', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ demo: isDemoMode() });
});

// ─── 日志路由（已抽到 server/routes/logs.js）──────────────────────────────
// logs 是下方的实时日志缓冲，ensureSettings 是配置读取，均通过工厂注入
app.use(createLogsRouter({ logs, ensureSettings, saveLog, saveLogBatch, broadcast }));



// ─── 系统监控路由（已抽到 server/routes/monitor.js）────────────────────────
// monitorHistory 由下方 startMonitor() 的定时器写入，这里通过工厂注入
//
// 容量告警的「判定调用处」就是这里：collectSystemStats() 读的是两个**扁平**的全局阈值
// 字段，它自己不知道这次采样是哪台设备。设备标识（'local'）和覆盖表
// （capacityAlertOverrides）只有 index.js 知道，所以在把 settings / 采集结果交给
// 监控子系统之前先折进本机覆盖值，并在告警条目上补 thresholdSource：
//   · 覆盖值 → 阈值本身变了（95% 的机器不再每轮都刷）；
//   · 来源标记 → 弹窗能说清「内存 95%（本机覆盖）」还是「内存 90%（全局）」。
// 原始 settings 不动：设置页 GET 回来仍然是「全局值 + 覆盖表」。
const monitorSettingsView = () => capacitySettingsForDevice(ensureSettings(), LOCAL_DEVICE_KEY);

/**
 * 采一次本机指标，并把「本次生效阈值 + 来源」标在容量告警上。
 * 独立成函数是因为两条路径都要用：/api/monitor/stats（经 statsCache）与 TSDB 自采集。
 */
async function collectLocalSystemStats(settings) {
  const raw = settings || ensureSettings() || {};
  // dbInfo 由这里注入（monitor.js 不直接 import db 模块，避免循环依赖）：
  // 连接池水位要和 CPU/内存来自同一次采样，否则池满的瞬间会漏判。
  const stats = await collectSystemStats({
    settings: capacitySettingsForDevice(raw, LOCAL_DEVICE_KEY),
    dbInfo: () => { try { return getDbInfo(); } catch { return null; } },
  });
  return withDeviceCapacityThresholds(stats, raw, LOCAL_DEVICE_KEY);
}

/**
 * 长窗口趋势查询（#7）：把 TSDB 的样本对齐成 /api/monitor/history 的形状。
 *
 * 具名函数而不是内联箭头：`refactor.test.js` 会静态解析 createXRouter 的注入键，
 * 内联对象字面量里的冒号（metricName: undefined 之类）会被误判成依赖名。
 */
async function queryTsdbHistory({ rangeMs, limit }) {
  const end = Date.now();
  const start = end - rangeMs;
  // ⚠️ 必须**按指标逐个查**，不能用 metricName: undefined 一把抓：
  // 全表扫时 queryRange 会按 ts_series.id 顺序取，前 2000 行被 `:5m_avg/:5m_max`
  // 这类降采样序列占满（243 上是几千个序列），趋势指标一条都读不到 ——
  // 表现就是「TSDB 里明明有 3.5 万条样本，?range= 却永远回退内存数组」。
  const series = [];
  for (const metricName of HISTORY_METRIC_NAMES) {
    try {
      const r = await tsdb.store.queryRange({
        metricName,
        start,
        end,
        limit: Math.max(limit * 2, 2000),
      });
      if (Array.isArray(r.series)) series.push(...r.series);
    } catch (err) {
      // 单个指标查失败不影响其它指标（也别让整个 history 回退内存）
      console.warn(`[Monitor] TSDB 查询 ${metricName} 失败：${errorMessage(err)}`);
    }
  }
  return samplesToHistory(series, { limit });
}

app.use(createMonitorRouter({
  monitorHistory,
  ensureSettings: monitorSettingsView,
  queryTsdbHistory,
  // statsCache 的 collect 由 index.js 提供：monitor.js 的 3s TTL / 单飞 / 失败退避不变，
  // 只是真正"采一次"的那一步换成了带设备覆盖的版本。
  statsCache: createStatsCache({ collect: ({ settings } = {}) => collectLocalSystemStats(settings) }),
}));

// ─── 时序库（Prometheus 兼容）───────────────────────────────────────────────
// TSDB 子系统：抓取 / 存储 / PromQL / 规则告警 / 暴露格式。
// 配置在 <dataDir>/tsdb.json，缺失时只采自身指标（不抓外部 target）。
const tsdbDataDir = process.env.OPENLOG_DATA_DIR
  || path.join(__dirname, '..', 'data');
/** 容器列表缓存：/metrics 每 15s 被抓一次，不能每次都打 docker daemon */
const dockerContainerCache = { at: 0, containers: [] };
/**
 * 系统指标缓存：/metrics 与 /api/monitor/stats 都要这份数据。
 * 各采一次会让 systeminformation 的整机扫描跑两遍，而两条路径的时效要求
 * 都只是「秒级」，缓存 3 秒完全够。
 */
const systemStatsCache = { at: 0, stats: null };
const SYSTEM_STATS_TTL = 3000;
async function refreshSystemStats() {
  const t = Date.now();
  if (systemStatsCache.stats && t - systemStatsCache.at < SYSTEM_STATS_TTL) return systemStatsCache.stats;
  try {
    // 与 /api/monitor/stats 同一口径（本机覆盖生效）：TSDB 把 capacityAlerts 导出成指标，
    // 两条路径用不同阈值会让「页面弹了 / 指标没涨」这种对不上的现象出现。
    systemStatsCache.stats = await collectLocalSystemStats();
    systemStatsCache.at = t;
  } catch (err) {
    console.warn('[TSDB] 系统指标采集失败:', errorMessage(err));
  }
  return systemStatsCache.stats;
}
const tsdb = createTsdbSubsystem({
  dataDir: tsdbDataDir,
  getDb: () => { try { return getDb(); } catch { return null; } },
  getDbType: () => { try { return getDbType(); } catch { return 'sqlite'; } },
  // 用真正的采集函数而不是 monitorHistory：
  // monitorHistory 里是给前端折线图用的简化形状（cpu 是数字、network 是数字），
  // 与 /api/monitor/stats 的结构完全不同，按它解析会一条指标都导不出来。
  // 返回 Promise 而不是缓存值：自采集循环独立于 /metrics 运行，
  // 只读缓存的话没人访问 /metrics 时缓存永远是 null，
  // 系统指标就一条都进不了时序库（生产上实测踩到了）。
  getSystemStats: () => refreshSystemStats(),
  // 容器指标走缓存而不是每次现查 Docker：/metrics 会被 Prometheus 每 15s 抓一次，
  // 现查会让 docker daemon 的调用量翻倍，而容器数量变化本来就不频繁。
  getContainers: () => dockerContainerCache.containers || [],
  // 接口指标桥接：apiStore 在 initDatabase 之后才创建，所以传 getter 而不是值
  apiMetricsStore: () => apiStore,
  log: (m) => console.log(`[TSDB] ${m}`),
});
// AI 查询时序库用的求值器（与 API 路由各持一个，互不影响缓存状态）
const tsdbEvaluator = createTsdbEvaluator({ store: tsdb.store });
app.use(createPrometheusRouter({
  store: tsdb.store,
  getScraper: () => (tsdb.enabled ? tsdb.scraper : null),
  getRuleEngine: () => (tsdb.enabled ? tsdb.ruleEngine : null),
  getRuleConfig: () => tsdb.getRuleConfig(),
  getNotifier: () => (tsdb.enabled ? tsdb.notifier : null),
  /**
   * /metrics 的自身指标。
   *
   * 每次进来先确保系统指标是新鲜的 —— getSystemStats 读的是缓存，
   * 而缓存只有在这里被推动才会更新（3 秒 TTL）。
   * 不这么做的话，从来没有人访问 /api/monitor/stats 时缓存永远是 null，
   * /metrics 里就一条系统指标都没有，且不报错。
   */
  getSelfMetrics: () => refreshSelfMetrics(false),
}));
// /metrics 是抓取热路径，不能每次现算（要读 DB 统计 + 系统指标）。
// 用一个 5 秒的微缓存：既反映最新状态，又不让高频抓取把主服务拖慢。
let selfMetricsCache = [];
let selfMetricsAt = 0;
const SELF_METRICS_TTL = 5000;
async function refreshSelfMetrics(force) {
  const t = Date.now();
  if (!force && t - selfMetricsAt < SELF_METRICS_TTL) return selfMetricsCache;
  try {
    selfMetricsCache = await tsdb.collectSelfMetrics();
    selfMetricsAt = t;
  } catch (err) {
    console.warn('[TSDB] 自身指标采集失败:', errorMessage(err));
  }
  return selfMetricsCache;
}

// ─── 接口 / 数据库监控路由（依赖在 initDatabase 里创建的实例）──────────────
// 两个 router 内部都做了「依赖为 null → 返回可用性标记而不是 500」的降级，
// 所以数据库没就绪时它们只会说「不可用」，不会把整个服务拖垮。
//
// 为什么要 lazy：apiStore / dbSampler / probes 是 `initDatabase()` 之后才创建的，
// 如果在这里直接传值，工厂函数会把 null 捕进闭包，之后永远是 null。
// 用「首次请求时才建 router」的包装层，既保住 app.use 顺序，又拿到真实实例。
const lazyRouter = (factory, depsFn) => {
  let router = null;
  return (req, res, next) => {
    if (!router) {
      try { router = factory(depsFn()); } catch (err) {
        console.warn('[Metrics] 监控路由创建失败:', errorMessage(err));
        return res.json({ enabled: false, unavailable: ['监控路由创建失败'] });
      }
    }
    return router(req, res, next);
  };
};

app.use(lazyRouter(createDbMonitorRouter, () => ({
  sampler: dbSampler,
  store: apiStore,
  slowQueryLog,
  dbInfo: getDbInfo,
  db: (() => { try { return getDb(); } catch { return null; } })(),
  slowQueryThresholdMs: 200,
  enabled: metricsEnabled,
})));
// OpenAPI 文档：会暴露全部内部接口名（含 /api/remote/servers/:id/shell 这类高危接口），
// 因此必须留在鉴权之后，绝不放进 PUBLIC_PATHS。
app.use(createOpenApiRouter({
  spec: () => buildOpenApi(app, { title: 'OpenLog API', version: '1.0.0', serverUrl: '/' }),
  renderDocsHtml,
  collectRoutes: () => collectRoutes(app),
}));

// 接口指标 / 覆盖率 / 告警规则 / 依赖拨测 / 总览状态
// ─── 外部数据源：登记别人的库 / 探别人的 swagger ───
// 这是「切机器看数据」的落地方式：远程主机上没有 OpenLog 进程，拿不到我们的埋点，
// 但可以把它的数据库连接登记进来采集，或者反过来探它的接口文档拿接口清单。
app.use(createDatasourceRouter({
  store: datasourceStore,
  listContainers: docker.listContainers,
  inspectContainer: docker.inspectContainer,
  /**
   * 每个 Docker 源要用自己的传输配置：本机走 socketPath、远程走 SSH 隧道或 TCP。
   * 统一给空对象会让本机也去连 127.0.0.1:2375 然后 ECONNREFUSED
   * （本机 Docker 默认不监听 TCP，这是最常见的配置）。
   */
  getDockerConfig: (sourceId) => {
    const src = (ensureSettings().dockerSources || []).find((x) => x.id === (sourceId || 'local'));
    if (!src) return {};
    // resolveDockerTransport 是同步函数（只是整理字段），拿不到就退回原 source
    try { return resolveDockerTransport(src) || {}; } catch { return {}; }
  },
  dockerSources: () => (ensureSettings().dockerSources || [])
    .filter((x) => x && x.id && x.id !== 'local')
    .map((x) => ({ id: x.id, label: x.name || x.id })),
  // 远程源的 hostHint 用它配置里的 host（SSH 宿主机地址），本机留空由前端填
  hostHintFor: (sourceId) => {
    try {
      const src = (ensureSettings().dockerSources || []).find((x) => x.id === sourceId);
      return src?.host && src.host !== 'localhost' ? src.host : '';
    } catch { return ''; }
  },
  enabled: metricsEnabled,
}));

app.use(lazyRouter(createApiMonitorRouter, () => ({
  registry: apiRegistry,
  store: apiStore,
  probes,
  collectRoutes: (a) => collectRoutes(a || app),
  app,
  enabled: metricsEnabled,
  dropped: apiMetricsMiddleware, // 埋点自身的丢弃计数挂在这个中间件实例上
  lastFlushAt: () => metricsState.lastFlushAt,
})));

// ============================================================
// 配置读写 —— 已抽到 server/routes/settings.js
// ============================================================
/**
 * 把设置里的额外加速卡资源键同步给适配器层。
 *
 * 为什么用回调而不是让 settings.js 直接 import：白名单在
 * `infra/accelerator/generic.js`，settings.js 是路由层 —— 反过来依赖会形成
 * 「基础模块 ← 路由」的环。启动时调一次，PUT 后再调一次即可。
 */
function applyAcceleratorResourceKeys(keys) {
  try {
    setExtraResourceKeys(keys);
  } catch (err) {
    console.warn(`[Accelerator] 额外资源键应用失败（沿用内置白名单）：${errorMessage(err)}`);
  }
}
// 注意：这里**不要**在模块顶层调 ensureSettings()。
// 顶层执行时 DB 还没初始化，会把默认值锁进缓存（见 ensureSettings 的注释）。
// 真正的首次应用挪到 initDatabase() 里，在 await initDb() 之后。

app.use(createSettingsRouter({
  ensureSettings, saveSettings, startLogWatcher,
  restartDockerEventWatch, restartContainerPatrol, restartContainerLogWatch, startMonitor,
  applyAcceleratorResourceKeys,
}));

// ============================================================
// 自定义技能 (Skills) / 机器列表 / 告警配置 —— 已抽到 server/routes/skills.js
// ============================================================
app.use(skillsRouter);

// ============================================================
// 日志分析状态 API —— 已抽到 server/routes/analysis.js
// ============================================================
app.use(createAnalysisRouter({ analysisQueues, analysisHistory, enqueueAnalysis, queueCapacity: ANALYSIS_QUEUE_MAX }));

// ============================================================
// 运维助手知识库 —— 已抽到 server/routes/assistant-memory.js
// ============================================================
app.use(assistantMemoryRouter);

// ============================================================
// 可用模型列表 —— 已抽到 server/routes/models.js
// ============================================================
app.use(createModelsRouter({ ensureSettings }));

// 数据库健康检查：GET /api/db/info（类型 / 连接池水位 / 探活延迟 / 存储占用）
app.use(createDbRouter());

// ============================================================
// LLM 助手聊天 API（流式 SSE）
// ============================================================

function buildAssistantContext() {
  if (lastPatrolResults.length > 0) {
    const lines = lastPatrolResults.slice(0, 3).map(r => `${r.containerName}: ${r.uniqueCount || r.matchCount}种异常`).join(', ');
    return `巡检: ${lines}`;
  }
  return '暂无。';
}



/** 确保远程服务器已连接（agent 工具执行前调用） */
async function ensureRemoteConnected(serverId) {
  const s = remote.getServers().find(x => x.id === serverId);
  if (!s) throw new Error(`服务器 ${serverId} 未找到`);
  // ⚠️ 不能只看 status：状态可能是 'connected' 但连接池里的连接已被 LRU 回收 /
  // 被网络中断掉，此时 status 仍是 connected，工具却会报「服务器未连接」。
  // ensureSshConnection 会校验连接对象并（必要时）按需重连。
  await remote.ensureSshConnection(serverId);
}

/** 执行工具调用，返回结果对象
 *
 * @param {string} name 工具名
 * @param {object} args 工具参数
 * @param {{onOutput?: (stream:'stdout'|'stderr', chunk:string) => void}} [hooks]
 *   流式输出钩子：exec 类工具边跑边把输出推给前端（模型侧仍只拿最终结果）
 */
/**
 * 给 agent 用的集群解析：settings → 记录 → client。
 * 复用 routes/k8s.js 同一套 kubeconfig 解析，不另起一套。
 */
function loadK8sClustersForAgent() {
  const settings = ensureSettings();
  const list = Array.isArray(settings?.k8sClusters) ? settings.k8sClusters : [];
  return list.map((c) => ({
    id: c.id,
    name: c.name,
    server: c.server || '',
    context: c.context || '',
    enabled: c.enabled !== false,
  }));
}

function buildClient(cluster) {
  return k8sClientForAgent.createK8sClient(k8sKubeconfigForAgent.parseKubeconfig(String(cluster.kubeconfig || ''), cluster.context || undefined));
}

async function resolveClusterForAgent(clusterId) {
  const settings = ensureSettings();
  const list = Array.isArray(settings?.k8sClusters) ? settings.k8sClusters : [];
  if (list.length === 0) return { error: '还没有接入任何 Kubernetes 集群：请先在「K8s 集群」页面接入' };
  const wanted = String(clusterId || '').trim();
  const cluster = wanted
    ? list.find((c) => c.id === wanted || c.name === wanted)
    : (list.find((c) => c.enabled !== false) || list[0]);
  if (!cluster) {
    // 模型会编造 clusterId（实测出现过 "1"、"local"、别的 uuid）。只有一个集群时直接用它，
    // 并在结果里注明，比反复报错让它继续猜要有用得多。
    if (list.length === 1) {
      return { cluster: list[0], client: buildClient(list[0]), note: `clusterId "${wanted}" 不存在，已使用唯一集群 ${list[0].name}` };
    }
    return { error: `集群 ${wanted} 不存在；可用：${list.map((c) => `${c.id}(${c.name})`).join('、')}` };
  }
  try {
    return { cluster, client: buildClient(cluster) };
  } catch (e) {
    return { error: `集群 ${cluster.name} 的 kubeconfig 解析失败：${errorMessage(e)}` };
  }
}


async function executeAssistantTool(name, args, hooks = {}) {
  const settings = ensureSettings();
  const dockerSources = settings.dockerSources || [];

  // agent 工具（读写远程代码/配置）：统一走 agent-tools.js
  if (AGENT_TOOL_NAMES.has(name)) {
    return executeAgentTool(name, args, {
      ensureConnected: ensureRemoteConnected,
      // 有流式钩子就边跑边推，前端能像终端一样看到输出；没有就退回一次性执行
      exec: hooks.onOutput
        ? (serverId, command) => remote.execRemoteCommandStream(serverId, command, {
            onStdout: (chunk) => hooks.onOutput('stdout', chunk),
            onStderr: (chunk) => hooks.onOutput('stderr', chunk),
          })
        : (serverId, command) => remote.execRemoteCommand(serverId, command),
    });
  }

  // 辅助：根据 sourceId 获取 Docker 配置
  const getDockerConfig = async (sourceId) => {
    const src = sourceId ? dockerSources.find(s => s.id === sourceId) : dockerSources.find(s => s.enabled);
    if (!src) throw new Error('未找到可用的 Docker 源');
    return { sourceId: src.id, config: await resolveDockerTransport(src) };
  };

  try {
    switch (name) {
      // ── Docker ──
      case 'docker_list': {
        if (args.sourceId) {
          const { sourceId, config } = await getDockerConfig(args.sourceId);
          const containers = await docker.listContainers(sourceId, config);
          return { containers, sourceId, total: containers.length };
        }
        const all = [];
        for (const src of dockerSources.filter(s => s.enabled)) {
          try {
            const config = await resolveDockerTransport(src);
            const containers = await docker.listContainers(src.id, config);
            all.push({ sourceId: src.id, sourceName: src.name, containers });
          } catch (e) { all.push({ sourceId: src.id, sourceName: src.name, error: errorMessage(e), containers: [] }); }
        }
        return { sources: all, totalSources: all.length };
      }
      case 'docker_logs': {
        const dc = await getDockerConfig(args.sourceId);
        const logs = await docker.getContainerLogs(dc.sourceId, args.containerId, dc.config, { tail: args.tail || 200 });
        const logLines = (logs || []).slice(-(args.tail || 200));
        return { containerId: args.containerId, totalLines: logLines.length, logs: logLines };
      }
      case 'docker_inspect': {
        const dc = await getDockerConfig(args.sourceId);
        const containers = await docker.listContainers(dc.sourceId, dc.config);
        const c = containers.find(x => x.id === args.containerId || x.shortId === args.containerId || (x.names || []).some(n => n.includes(args.containerId)));
        if (!c) return { error: `容器 ${args.containerId} 未找到` };
        return { container: c };
      }
      case 'docker_start': {
        const dc = await getDockerConfig(args.sourceId);
        const r = await docker.startContainer(dc.sourceId, args.containerId, dc.config);
        return r;
      }
      case 'docker_stop': {
        const dc = await getDockerConfig(args.sourceId);
        const r = await docker.stopContainer(dc.sourceId, args.containerId, dc.config);
        return r;
      }
      case 'docker_restart': {
        const dc = await getDockerConfig(args.sourceId);
        const r = await docker.restartContainer(dc.sourceId, args.containerId, dc.config);
        return r;
      }
      case 'docker_exec': {
        const dc = await getDockerConfig(args.sourceId);
        const r = await docker.execInContainer(dc.sourceId, args.containerId, args.command, dc.config);
        return { output: r.output, exitCode: r.exitCode };
      }
      case 'docker_health_check': {
        // 与 HTTP 端点用同一套过滤参数，否则 AI 工具会报出网页上看不到的"问题"
        const hs = (() => {
          const h = Number(ensureSettings().containerHealthStaleHours);
          return {
            staleHours: Number.isFinite(h) && h >= 0 ? h : 24,
            ignoreUnobserved: ensureSettings().containerHealthIgnoreUnobserved !== false,
          };
        })();
        const r = await docker.healthCheck(dockerSources, hs);
        return r;
      }
      // ── 远程服务器 ──
      case 'remote_servers': {
        const servers = remote.getServers();
        return { servers, total: servers.length };
      }
      case 'remote_exec': {
      // kubectl 走 SSH 是错的路径：要先确认、要等 SSH、还得节点上有 kubectl，
      // 而 k8s_* 工具直连 kube-apiserver 是秒级。真机上模型会反复用 remote_exec 跑 kubectl
      // （实测 10 次），这里直接把它引导到正确的工具，而不是陪着它慢慢跑。
      if (/^\s*(sudo\s+)?(kubectl|k(ubectl)?\s+get)\b/.test(String(args.command || ''))) {
        return {
          error: '不要用 remote_exec 跑 kubectl：这样要先确认、等 SSH，还依赖节点上有 kubectl',
          hint: '改用 k8s_clusters（拿 clusterId）→ k8s_overview（节点/Pod 计数/未就绪工作负载）或 k8s_pods（Pod 明细）。它们直连 kube-apiserver，秒级返回。',
        };
      }
        // 确保已连接
        const servers = remote.getServers();
        const s = servers.find(x => x.id === args.serverId);
        if (!s) return { error: `服务器 ${args.serverId} 未找到` };
        try { await remote.ensureSshConnection(args.serverId); } catch (e) { return { error: `连接失败: ${errorMessage(e)}` }; }
        // 前端在等结果时最想知道「命令跑出什么了」：有钩子就流式推
        if (hooks.onOutput) {
          const r = await remote.execRemoteCommandStream(args.serverId, args.command, {
            onStdout: (chunk) => hooks.onOutput('stdout', chunk),
            onStderr: (chunk) => hooks.onOutput('stderr', chunk),
          });
          return r;
        }
        const r = await remote.execRemoteCommand(args.serverId, args.command);
        return r;
      }
      case 'remote_system_stats': {
        const servers = remote.getServers();
        const s = servers.find(x => x.id === args.serverId);
        if (!s) return { error: `服务器 ${args.serverId} 未找到` };
        try { await remote.ensureSshConnection(args.serverId); } catch (e) { return { error: `连接失败: ${errorMessage(e)}` }; }
        const r = await remote.getRemoteSystemStats(args.serverId);
        return r;
      }
      case 'remote_list_files': {
        const servers = remote.getServers();
        const s = servers.find(x => x.id === args.serverId);
        if (!s) return { error: `服务器 ${args.serverId} 未找到` };
        try { await remote.ensureSshConnection(args.serverId); } catch (e) { return { error: `连接失败: ${errorMessage(e)}` }; }
        const r = await remote.listRemoteFiles(args.serverId, args.path || '');
        return r;
      }
      case 'remote_read_file': {
        const servers = remote.getServers();
        const s = servers.find(x => x.id === args.serverId);
        if (!s) return { error: `服务器 ${args.serverId} 未找到` };
        try { await remote.ensureSshConnection(args.serverId); } catch (e) { return { error: `连接失败: ${errorMessage(e)}` }; }
        const r = await remote.readRemoteFile(args.serverId, args.filePath, { lines: args.lines || 200 });
        return r;
      }
      case 'remote_search_logs': {
        const servers = remote.getServers();
        const s = servers.find(x => x.id === args.serverId);
        if (!s) return { error: `服务器 ${args.serverId} 未找到` };
        try { await remote.ensureSshConnection(args.serverId); } catch (e) { return { error: `连接失败: ${errorMessage(e)}` }; }
        const r = await remote.searchRemoteLogs(args.serverId, args.search);
        return r;
      }
      // ── 本地 ──
      case 'local_system_stats': {
        const [cpu, mem, disksData, network, processes] = await Promise.all([
          si.currentLoad(), si.mem(), si.fsSize(), si.networkStats(), si.processes()
        ]);
        let gpus = [];
        try {
          const { execSync } = await import('child_process');
          const out = execSync('nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null', { timeout: 3000 });
          gpus = out.toString().trim().split('\n').filter(Boolean).map(line => {
            const [idx, name, util, memUsed, memTotal, temp] = line.split(',').map(s => s.trim());
            return { index: parseInt(idx) || 0, name: name || '', util: parseFloat(util) || 0, memUsed: parseFloat(memUsed) || 0, memTotal: parseFloat(memTotal) || 1, temp: parseFloat(temp) || 0 };
          });
        } catch {}
        return {
          cpu: { load: cpu.currentLoad || 0 },
          memory: (() => {
            const snap = memorySnapshot(mem);
            return {
              used: snap.used,
              total: snap.total,
              free: snap.free,
              available: snap.available,
              usePercent: snap.percent.toFixed(1),
              // 口径要一起给模型：否则它会把「94.7%」当成真占用去建议清理内存
              basis: snap.basis,
            };
          })(),
          disk: dedupeDisks(disksData.map(d => ({ name: d.fs, used: d.used, total: d.size, usePercent: d.use }))),
          network: (network || []).slice(0, 3).map(n => ({ iface: n.iface, rx: n.rx_sec, tx: n.tx_sec })),
          processes: (processes?.list || []).slice(0, 10).map(p => ({ pid: p.pid, name: p.name, cpu: p.cpu, mem: p.mem })),
          gpus,
        };
      }
      case 'local_log_files': {
        const logPath = settings.logPath || path.join(os.homedir(), 'logs');
        let files = [];
        try {
          if (fs.existsSync(logPath)) {
            files = fs.readdirSync(logPath).filter(f => f.endsWith('.log')).map(f => ({
              name: f, path: path.join(logPath, f), size: fs.statSync(path.join(logPath, f)).size
            }));
          }
        } catch {}
        return { logPath, files, total: files.length };
      }
      case 'local_read_log': {
        const content = fs.readFileSync(args.filePath, 'utf8');
        const allLines = content.split('\n').filter(Boolean);
        const lines = allLines.slice(-(args.lines || 200));
        return { filePath: args.filePath, totalLines: allLines.length, returnedLines: lines.length, lines };
      }

      // ── 时序库（PromQL）──
      // AI 要答「昨天 CPU 最高到多少」「磁盘什么时候开始涨」这类问题，
      // 必须能读时序数据。返回统计摘要（min/max/avg/趋势）而不是原始点 ——
      // 一小时的 15 秒数据是 240 个点，塞进上下文既浪费又干扰判断。
      case 'query_metrics': {
        const v = validateMetricQuery(args, Date.now());
        if (!v.ok) return { error: v.error, hint: v.hint || '先用 list_metrics 看有哪些指标可用' };

        const isRange = v.end - v.start > 1000;
        const r = isRange
          ? await tsdbEvaluator.queryRange(v.query, v.start, v.end, v.step)
          : await tsdbEvaluator.query(v.query, { time: v.end });
        const summary = summarizeQueryResult(r);
        return {
          ...summary,
          query: v.query,
          range: { start: new Date(v.start).toISOString(), end: new Date(v.end).toISOString(), stepMs: v.step },
        };
      }

      // ── Kubernetes / AI Infra 只读查询 ──
      // 为什么加这些：模型被问"集群有几个节点"时会去调 remote_system_stats / docker_list，
      // 实测 189 秒还答错对象。给它正确的工具，比让它猜更重要。
      case 'k8s_clusters': {
        const clusters = loadK8sClustersForAgent();
        return {
          clusters,
          total: clusters.length,
          // 一句话把"下一步该做什么"塞给模型：真机上它拿到集群列表后仍会去 SSH 找 kubectl
          next: clusters.length > 0
            ? `直接用 k8s_overview 看节点/Pod（clusterId 可省略，默认用第一个启用的集群）。不要用 remote_exec 跑 kubectl，也不要 SSH 上去找 kubectl。`
            : '还没有接入集群',
        };
      }
      case 'k8s_overview': {
        const target = await resolveClusterForAgent(args.clusterId);
        if (target.error) return target;
        const { cluster, client } = target;
        const [nodesRaw, podsRaw, deployRaw, evRaw] = await Promise.all([
          client.getJson('/api/v1/nodes'),
          client.getJson('/api/v1/pods'),
          client.getJson('/apis/apps/v1/deployments'),
          client.getJson('/api/v1/events?fieldSelector=type=Warning').catch(() => ({ items: [] })),
        ]);
        const nodes = (nodesRaw?.items || []).map((n) => ({
          name: n.metadata?.name,
          ready: (n.status?.conditions || []).some((c) => c.type === 'Ready' && c.status === 'True'),
          version: n.status?.nodeInfo?.kubeletVersion,
          internalIP: (n.status?.addresses || []).find((a) => a.type === 'InternalIP')?.address,
          gpu: n.status?.allocatable?.['nvidia.com/gpu'] || null,
        }));
        const pods = podsRaw?.items || [];
        const deployments = deployRaw?.items || [];
        const unready = deployments.filter((d) => (d.status?.readyReplicas ?? 0) < (d.spec?.replicas ?? 0));
        return {
          cluster: { id: cluster.id, name: cluster.name, server: cluster.server },
          nodes,
          nodeCount: nodes.length,
          nodesReady: nodes.filter((n) => n.ready).length,
          podCount: pods.length,
          podsNotRunning: pods.filter((p) => !['Running', 'Succeeded'].includes(p.status?.phase)).length,
          workloadsUnready: unready.length,
          unreadyWorkloads: unready.slice(0, 20).map((d) => ({
            name: d.metadata?.name,
            namespace: d.metadata?.namespace,
            desired: d.spec?.replicas ?? 0,
            ready: d.status?.readyReplicas ?? 0,
          })),
          warningEvents: (evRaw?.items || []).length,
          summary: `${nodes.length} 个节点（${nodes.filter((n) => n.ready).length} 就绪）、${pods.length} 个 Pod、${unready.length} 个工作负载副本不足`,
        };
      }
      case 'k8s_pods': {
        const target = await resolveClusterForAgent(args.clusterId);
        if (target.error) return target;
        const raw = await target.client.getJson('/api/v1/pods');
        let pods = (raw?.items || []).map((p) => {
          const cs = p.status?.containerStatuses || [];
          const total = cs.length || 0;
          const readyN = cs.filter((c) => c.ready).length;
          const vgpu = (p.metadata?.annotations || {})['hami.io/vgpu-devices-allocated'];
          return {
            name: p.metadata?.name,
            namespace: p.metadata?.namespace,
            phase: p.status?.phase,
            ready: `${readyN}/${total}`,
            restarts: cs.reduce((a, c) => a + (c.restartCount || 0), 0),
            node: p.spec?.nodeName,
            vgpu: vgpu ? String(vgpu).trim() : null,
          };
        });
        if (args.namespace) pods = pods.filter((p) => p.namespace === args.namespace);
        if (args.onlyUnhealthy) {
          pods = pods.filter((p) => p.phase !== 'Running' || p.restarts > 0 || (() => {
            const [a, b] = p.ready.split('/');
            return Number(a) < Number(b);
          })());
        }
        const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 200);
        return { total: pods.length, returned: Math.min(pods.length, limit), pods: pods.slice(0, limit) };
      }
      // ── 云服务（阿里云 PAI）──
      //
      // 为什么单独两个工具而不是合并成一个：
      //   status 走 60 秒缓存的快照（快，秒回），idle 要走 14 次上游请求做归因（约 4 秒）。
      //   模型问「还剩几张卡」时不该等 4 秒；问「谁在浪费」时不该只回水位。
      case 'cloud_pai_status': {
        const quotaId = String(args.quotaId || process.env.OPENLOG_PAI_QUOTA || 'quota-default');
        const snap = await getLiveSnapshot({
          quotaId,
          regionId: process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu',
          windowMinutes: 60,
          force: args.force === true,
        });
        if (!snap.ok) {
          return { error: snap.error, code: snap.code, hint: snap.code === 'NO_CREDENTIALS'
            ? '需要在环境变量里配 ALIBABA_CLOUD_ACCESS_KEY_ID / _SECRET（或设置页配云账号）'
            : undefined };
        }
        return {
          quotaId: snap.quotaId,
          allocatedCards: snap.allocatedCards,
          totalCards: snap.totalCards,
          utilizationPercent: snap.utilizationPercent,
          zeroUtilCards: snap.waste?.zeroUtilCards,
          sampledCards: snap.summary?.sampledCards,
          effectiveIdleCards: snap.waste?.effectiveIdleCards,
          nodes: (snap.nodes || []).map((n) => ({
            node: n.nodeId,
            allocated: n.allocatedCards,
            avgUtilization: n.avgUtilization,
            zeroUtilCards: n.zeroUtilCards,
          })),
          window: snap.window,
          cached: snap.cached,
        };
      }
      case 'cloud_pai_idle': {
        const quotaId = String(args.quotaId || process.env.OPENLOG_PAI_QUOTA || 'quota-default');
        const attr = await getAttribution({
          quotaId,
          regionId: process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu',
          windowMinutes: 60,
        });
        if (!attr.ok) return { error: attr.error, code: attr.code };
        return {
          summary: attr.summary,
          byUser: (attr.byUser || []).filter((u) => u.idleCards > 0).slice(0, 10),
          byWorkload: (attr.byWorkload || []).filter((w) => w.idleCards > 0).slice(0, 15).map((w) => ({
            workload: w.workloadName || w.workloadId,
            type: w.workloadType,
            idleCards: w.idleCards,
            sampledCards: w.sampledCards,
            avgUtilization: w.avgUtilization,
            user: w.userName,
          })),
          note: 'DLC 的低利用率来自数据加载/落盘，停掉会丢训练进度，不算浪费；真正的浪费是那些 0% 的 DSW。',
        };
      }
      case 'infra_services': {
        const services = Array.isArray(settings.infraServices) ? settings.infraServices : [];
        return {
          total: services.length,
          services: services.map((sv) => ({
            key: `${sv.namespace}/${sv.name}`,
            engine: sv.engine?.type,
            replicas: sv.replicas,
            quota: { memoryMiB: sv.resources?.memoryMiB, coresPercent: sv.resources?.coresPercent },
            measuredMemMiB: sv.model?.measuredMemMiB ?? null,
            measuredAt: sv.model?.measuredAt ?? null,
            contextLength: sv.model?.contextLength ?? null,
            lastGate: sv.lastGate ?? null,
          })),
          hint: services.length === 0 ? '还没有保存任何模型服务定义' : '实测显存是配额决策的可靠口径（measuredMemMiB）',
        };
      }


      case 'list_metrics': {
        if (args.label) {
          const values = await tsdb.store.labelValues(String(args.label));
          return { label: args.label, values, count: values.length };
        }
        const names = await tsdb.store.listMetricNames();
        return {
          metrics: names,
          count: names.length,
          hint: names.length === 0
            ? '时序库还没有数据。tsdb.json 里配了 scrapeConfigs 才会抓外部目标；自身指标每 15 秒自动采一次。'
            : '用 query_metrics 查具体指标，例如 query = "openlog_memory_usage_percent"',
        };
      }

      default:
        return { error: `未知工具: ${name}` };
    }
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

// ============================================================
// 运维助手对话 —— 已抽到 server/routes/chat.js
// ============================================================
app.use(createChatRouter({ ensureSettings, buildAssistantContext, executeAssistantTool }));

// ========================================
// ============================================================
// Docker API Routes —— 已抽到 server/routes/docker.js
// ============================================================
app.use(createDockerRouter({
  ensureSettings, broadcast, addAnalysisRecord, buildHostExecMap, stripThinking,
  getLastPatrolResults, setLastPatrolResults,
}));

// ============================================================
// Kubernetes 只读监控路由 —— 已抽到 server/routes/k8s.js
// 路径写全 `/api/k8s/...`，这里不套前缀（与 docker/settings 同一惯例）；
// 全局 authMiddleware 在上面统一生效，路由内部不再处理鉴权。
// 注入两项：ensureSettings 读 settings.k8sClusters，saveSettings 落库/落文件。
// ============================================================
app.use(createK8sRouter({ ensureSettings, saveSettings }));

// 云服务（阿里云 PAI）：只读观测。写账号受 OPENLOG_CLOUD_WRITE 控制（默认关）。
app.use(createCloudRouter({ ensureSettings, saveSettings }));

// ============================================================
// Kubernetes 增量能力路由 —— usage（HAMi 使用率实际值）/ alerts（Warning 聚合）
// / ops（写操作：scale / restart / delete pod）/ policy（调度策略与超卖）
//
// 这四块是**可选**能力，和上面的只读监控分开挂：
//   · 任何一块模块缺失、导出不对、工厂抛错，都只打一行 warn 然后继续启动，
//     绝不能让整个服务起不来（只读监控必须照常可用）；
//   · 用动态 import 而不是顶部静态 import —— 静态 import 遇到缺文件在**模块加载期**
//     就抛 ERR_MODULE_NOT_FOUND，那时候连 try/catch 都还没进入，服务直接挂掉；
//   · 顺序必须在这里（注册在所有路由之前、JSON 404 之前），不能让 404 兜底先吃掉。
// 注入的东西与 createK8sRouter 保持一致：ensureSettings 读当前生效配置。
// ============================================================
const K8S_OPTIONAL_ROUTERS = [
  { name: 'usage', specifier: './routes/k8s-usage.js', factory: 'createK8sUsageRouter' },
  { name: 'alerts', specifier: './routes/k8s-alerts.js', factory: 'createK8sAlertsRouter' },
  { name: 'policy', specifier: './routes/k8s-policy.js', factory: 'createK8sPolicyRouter' },
  // writeOnly：这个 router 内部把「写开关」做成了 router 级中间件（router.use(gate)），
  // 一旦 `app.use(router)` 无条件挂上去，它就**吃掉了 /api/k8s 之后的所有请求** ——
  // 写开关默认关闭时，后面挂的 /api/remote/*、/api/chat/* 直到文件末尾的 /api/gpu/*
  // 全部变成 403，未匹配的 /api/* 也拿不到 JSON 404。所以这里按「方法 + 路径前缀」
  // 精确转发，只让它看到自己那三条写端点的请求。
  { name: 'ops', specifier: './routes/k8s-ops.js', factory: 'createK8sOpsRouter', writeOnly: true },
  // AI Infra 能力层：写能力由 OPENLOG_K8S_INFRA 单独控制，路由内部自己判（读接口不受限）。
  // 同样用动态 import 容错：能力层任一模块缺失只让 /api/infra 降级，不影响其它功能。
  { name: 'infra', specifier: './routes/infra.js', factory: 'createInfraRouter' },
];

/** 写操作路由独占的路径前缀与方法（与 server/routes/k8s-ops.js 里的三条路由一致）。 */
const K8S_OPS_PATH_PREFIX = '/api/k8s/clusters/';
const K8S_OPS_METHODS = new Set(['POST', 'DELETE']);

/**
 * 把「写操作 router」包一层，只转发它自己的请求，其余一律放行到后续中间件。
 * 这是挂载侧的兜底：即使 k8s-ops.js 内部的闸门是 router 级的，也不会牵连别的路由。
 */
function scopeWriteRouter(router) {
  return (req, res, next) => {
    if (!K8S_OPS_METHODS.has(req.method) || !req.path.startsWith(K8S_OPS_PATH_PREFIX)) {
      next();
      return;
    }
    router(req, res, next);
  };
}

/**
 * 挂载一个可选的 K8s 路由模块：加载失败 / 工厂抛错都只 warn，返回是否挂上。
 * @param {{name: string, specifier: string, factory: string, writeOnly?: boolean}} entry
 */
async function mountOptionalK8sRouter({ name, specifier, factory: factoryName, writeOnly = false }) {
  try {
    const mod = await import(specifier);
    // 优先用具名工厂，兜底 default（测试里可能只 mock 了 default）
    const factory = mod?.[factoryName] ?? mod?.default;
    if (typeof factory !== 'function') {
      console.warn(`[K8s] ${name} 路由未挂载：${specifier} 没有导出可调用的 ${factoryName}`);
      return false;
    }
    // 注入两项：ensureSettings 读配置；saveSettings 让需要落库的路由（AI Infra 的服务定义）
    // 自己保存。其它路由只解构 ensureSettings，多传一个不影响它们。
    const router = factory({ ensureSettings, saveSettings });
    if (!router) {
      console.warn(`[K8s] ${name} 路由未挂载：${factoryName}({ ensureSettings }) 没有返回 router`);
      return false;
    }
    app.use(writeOnly ? scopeWriteRouter(router) : router);
    return true;
  } catch (e) {
    console.warn(`[K8s] ${name} 路由未挂载（其它功能不受影响）：${errorMessage(e)}`);
    return false;
  }
}

const mountedK8sRouters = [];
for (const entry of K8S_OPTIONAL_ROUTERS) {
  if (await mountOptionalK8sRouter(entry)) mountedK8sRouters.push(entry.name);
}
if (mountedK8sRouters.length > 0) {
  console.log(`[K8s] 增量路由已挂载: ${mountedK8sRouters.join('、')}`);
}

// ========================================
// Remote Server API Routes
// ========================================
// Remote Server API Routes —— 已抽到 server/routes/remote.js
// 命令安全策略与 docker /exec 共用 server/security/shell-command-policy.js
// ========================================
// 集中采集器：服务端限并发拉取所有已连接服务器的状态，前端只拿快照。
// 1000 台时这是「不再让浏览器扇出 2000 个请求」的关键。
const statsScheduler = createStatsScheduler({
  getServers: () => remote.getServers(),
  getStats: (id) => remote.getRemoteSystemStats(id),
  getMfu: (id) => getRemoteMfu(id),
  intervalMs: Number(process.env.OPENLOG_STATS_INTERVAL_MS) || 30_000,
  mfuIntervalMs: Number(process.env.OPENLOG_MFU_INTERVAL_MS) || 60_000,
  concurrency: Number(process.env.OPENLOG_STATS_CONCURRENCY) || 16,
});

app.use(createRemoteRouter({ ensureSettings, stripThinking, statsScheduler }));

// Shell 会话存储
const shellSessions = new Map();

// WebSocket 升级处理 - 为 Shell 终端
// 升级请求不经过 Express 中间件，必须在此处完成 token 鉴权
function isUpgradeAuthorized(request) {
  // 开发模式回环地址免鉴权（与 authMiddleware 口径一致）
  if (process.env.NODE_ENV !== 'production' && isLoopbackAddress(request.socket?.remoteAddress)) return true;
  // 与 wss 的 verifyClient 用**同一套**判定，避免两处口径不一致导致
  // 「子协议带 token 能过 verifyClient、却被这里 401 掉」。
  // 顺序：Sec-WebSocket-Protocol 优先，?token= 作为老客户端兼容期兜底。
  const verdict = evaluateUpgradeRequest(request, {
    expectedToken: AUTH_TOKEN,
    allowQueryFallback: true,
  });
  return verdict.ok === true;
}

server.on('upgrade', (request, socket, head) => {
  const pathname = request.url.split('?')[0];

  // 所有 WebSocket 端点升级前必须校验 token，失败直接 401 并断开，绝不升级
  if (!isUpgradeAuthorized(request)) {
    try {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    } catch {}
    socket.destroy();
    return;
  }

  // Shell WebSocket 端点: /ws/shell/:serverId
  if (pathname.startsWith('/ws/shell/')) {
    const serverId = pathname.split('/')[3];

    wss.handleUpgrade(request, socket, head, (ws) => {
      handleShellWebSocket(ws, serverId);
    });
  } else if (pathname.startsWith('/ws/aishell/')) {
    // AI Shell WebSocket 端点: /ws/aishell/:serverId
    const serverId = pathname.split('/')[3];

    wss.handleUpgrade(request, socket, head, (ws) => {
      handleAIShellWebSocket(ws, serverId);
    });
  } else if (pathname.startsWith('/ws/docker/logs/')) {
    // Docker 实时日志流端点: /ws/docker/logs/:sourceId/:containerId
    const parts = pathname.split('/');
    const sourceId = parts[4];
    const containerId = parts[5];
    if (!sourceId || !containerId) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      handleDockerLogStream(ws, sourceId, containerId);
    });
  } else if (pathname === '/ws') {
    // 原有的主 WebSocket 连接
    wss.handleUpgrade(request, socket, head, (ws) => {
      wsClients.add(ws);
      console.log('Client connected to WebSocket');

      ws.on('close', () => {
        wsClients.delete(ws);
        console.log('Client disconnected from WebSocket');
      });
    });
  } else {
    // 其他路径则关闭 socket
    socket.destroy();
  }
});

// 处理 Shell WebSocket 连接
async function handleShellWebSocket(ws, serverId) {
  console.log(`Shell WebSocket connected for server: ${serverId}`);
  
  let shellSession = null;
  
  try {
    // 创建交互式 Shell 会话
    shellSession = await remote.createShellSession(serverId, ws);
    shellSessions.set(serverId, shellSession);
    
    ws.send(JSON.stringify({ 
      type: 'shell_ready', 
      message: 'Shell session started' 
    }));
    
    // 接收客户端输入
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        
        if (msg.type === 'input' && shellSession) {
          // 发送按键到远程 Shell
          shellSession.send(msg.data);
        } else if (msg.type === 'resize' && shellSession) {
          // 调整终端大小
          shellSession.resize(msg.cols, msg.rows);
        }
      } catch (err) {
        console.error('Shell message error:', err);
      }
    });
    
    ws.on('close', () => {
      console.log(`Shell WebSocket closed for server: ${serverId}`);
      if (shellSession) {
        shellSession.close();
        shellSessions.delete(serverId);
      }
    });
    
  } catch (err) {
    console.error('Failed to create shell session:', err);
    ws.send(JSON.stringify({ 
      type: 'shell_error', 
      error: errorMessage(err) 
    }));
    ws.close();
  }
}

// AI Shell WebSocket 处理器
/**
 * AI Shell WebSocket：多步 agent 会话（见 server/ai-shell.js）。
 *
 * 客户端 → 服务端：
 *   { type:'agent_task', id, text, history, skillContent, skillName, autoRun, maxSteps }
 *   { type:'confirm', id, allow }    确认/拒绝一条 write|danger 命令
 *   { type:'cancel', id }            取消当前任务（含正在运行的命令）
 *   { type:'execute', id, command }  命令模式：直接执行（流式输出）
 *
 * 服务端 → 客户端：
 *   context_ready / step_start / thought / model_delta / command_ready /
 *   confirm_required / command_start / command_output / command_done /
 *   command_rejected / final / agent_done / cancelled / error
 */
async function handleAIShellWebSocket(ws, serverId) {
  console.log(`AI Shell WebSocket connected for server: ${serverId}`);

  ws.send(JSON.stringify({ type: 'aishell_ready', message: 'AI Shell session ready' }));

  let abortController = null;
  let pendingConfirm = null;
  /** 上次任务因步数/时长上限暂停时的进度状态：点「继续」从这里接着跑 */
  let lastResumeState = null;

  const send = (taskId, payload) => {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify({ ...payload, id: taskId }));
  };

  /** 流式执行：把 remote 的异常统一成结果对象 */
  const execStream = async (sid, command, options = {}) => {
    try {
      return await remote.execRemoteCommandStream(sid, command, options);
    } catch (err) {
      return { success: false, error: errorMessage(err), stdout: '', stderr: '', exitCode: -1 };
    }
  };

  /** 调用 LLM（流式，把增量推给前端作为「思考中」预览） */
  const callModel = async (messages, signal, taskId) => {
    const s = ensureSettings();
    const apiKey = s.openaiApiKey;
    const baseUrl = s.openaiBaseUrl || 'http://localhost:11434/v1';
    const model = s.model || 'qwen3.5:9b';
    const isLocalModel = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(baseUrl);

    if (!apiKey && !isLocalModel) {
      throw new Error('未配置 LLM API Key。请在设置页面配置。');
    }

    const OpenAI = (await import('openai')).default;
    const openai = new OpenAI({ apiKey: apiKey || 'ollama', baseURL: baseUrl });
    const stream = await openai.chat.completions.create({
      model,
      messages,
      temperature: 0.2,
      max_tokens: 1200,
      stream: true,
    }, { signal });

    let content = '';
    for await (const chunk of stream) {
      const delta = chunk.choices?.[0]?.delta?.content;
      if (delta) {
        content += delta;
        send(taskId, { type: 'model_delta', data: delta });
      }
    }
    return { content };
  };

  ws.on('message', async (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    const taskId = msg.id || Date.now().toString(36);

    // ── 取消 ────────────────────────────────────────────────────────────
    if (msg.type === 'cancel') {
      abortController?.abort();
      if (pendingConfirm) { const resolve = pendingConfirm; pendingConfirm = null; resolve(false); }
      send(taskId, { type: 'cancelled' });
      return;
    }

    // ── 确认危险/写操作 ─────────────────────────────────────────────────
    if (msg.type === 'confirm') {
      if (pendingConfirm) {
        const resolve = pendingConfirm;
        pendingConfirm = null;
        resolve(Boolean(msg.allow));
      }
      return;
    }

    // ── 命令模式：直接执行（流式）──────────────────────────────────────
    if (msg.type === 'execute') {
      const command = String(msg.command || '').trim();
      if (!command) return;
      abortController?.abort();
      abortController = new AbortController();
      const { signal } = abortController;
      const risk = classifyCommand(command);
      send(taskId, { type: 'command_start', step: 1, command, risk: risk.risk });
      try {
        const result = await execStream(serverId, command, {
          timeoutMs: 300_000,
          signal,
          onStdout: (chunk) => send(taskId, { type: 'command_output', step: 1, stream: 'stdout', data: chunk }),
          onStderr: (chunk) => send(taskId, { type: 'command_output', step: 1, stream: 'stderr', data: chunk }),
        });
        if (signal.aborted) { send(taskId, { type: 'cancelled' }); return; }
        if (result?.error) send(taskId, { type: 'command_error', step: 1, error: result.error });
        send(taskId, { type: 'command_done', step: 1, exitCode: result?.exitCode ?? -1 });
      } catch (err) {
        send(taskId, { type: 'command_error', step: 1, error: errorMessage(err) });
        send(taskId, { type: 'command_done', step: 1, exitCode: -1 });
      }
      return;
    }

    // ── agent 任务（natural_language 走兼容路径；continue_task 接着上次进度跑）──
    if (msg.type === 'agent_task' || msg.type === 'natural_language' || msg.type === 'regenerate' || msg.type === 'continue_task') {
      abortController?.abort();
      abortController = new AbortController();
      const { signal } = abortController;
      const isContinue = msg.type === 'continue_task';
      const text = String(msg.text || msg.prompt || (isContinue ? '继续完成这个任务' : ''));
      if (!text.trim()) {
        send(taskId, { type: 'error', error: '缺少任务描述' });
        return;
      }
      // 继续任务：只认没有超时/取消的暂停状态（避免接着一个已经结束的任务跑）
      const resume = isContinue ? lastResumeState : null;
      if (isContinue && !resume) {
        send(taskId, { type: 'error', error: '这个任务已经结束，没有可继续的进度；请重新描述任务。' });
        send(taskId, { type: 'agent_done', status: 'error', steps: 0 });
        return;
      }
      if (!isContinue) lastResumeState = null;

      try {
        // 探测模型窗口：16k 小模型必须按窗口裁剪，否则超长 prompt 被引擎静默截断，
        // 模型就会「抽风」（忘任务、重复、乱造命令）—— 用户反馈过这个现象。
        let windowTokens;
        try {
          const s = ensureSettings();
          const lp = await import('./llm-provider.js');
          const baseUrl = lp.normalizeBaseUrl(s.openaiBaseUrl || 'http://localhost:11434/v1');
          const probed = await lp.probeModelWindowCached(baseUrl, s.openaiApiKey, s.model);
          // 探测不到（部分离线引擎不暴露窗口）→ 用用户在设置里配的窗口兜底
          const configured = Number(s.assistantContext?.windowTokens) || 0;
          windowTokens = probed || configured || undefined;
          if (windowTokens) console.log(`[AIShell] 模型窗口 ${windowTokens} tokens（${probed ? '探测' : '配置'}）`);
        } catch (e) {
          console.warn('[AIShell] 模型窗口探测失败，按保守窗口处理:', errorMessage(e));
        }

        const result = await runAgent({
          serverId,
          text,
          history: Array.isArray(msg.history) ? msg.history : [],
          // 客户端传的是 [{type:'image_url',image_url:{url}}] 数组；校验在 runAgent 里做
          // （非法图片退回纯文本，不让整轮任务失败）
          images: Array.isArray(msg.images) ? msg.images : [],
          skillContent: msg.skillContent || '',
          skillName: msg.skillName || '',
          autoRun: msg.autoRun !== false,
          // 步数/时长上限由前端可调（默认 24 步 / 20 分钟，硬上限 64 步 / 60 分钟）
          maxSteps: Math.min(Math.max(Number(msg.maxSteps) || MAX_STEPS, 1), MAX_STEPS_CAP),
          maxWallMs: Math.min(Math.max(Number(msg.maxWallMs) || MAX_WALL_MS, 60_000), MAX_WALL_CAP_MS),
          windowTokens,
          resume,
          signal,
          send: (payload) => send(taskId, payload),
          callModel: (messages, sig) => callModel(messages, sig, taskId),
          execStream,
          confirm: (state) => new Promise((resolve) => {
            pendingConfirm = resolve;
            send(taskId, { type: 'confirm_required', ...state });
          }),
        });
        // 保存进度状态：任务因步数/时长暂停时，前端点「继续」可以接着跑
        lastResumeState = result.status === 'max_steps' ? (result.resumeState || null) : null;
        send(taskId, {
          type: 'agent_done',
          status: result.status,
          steps: result.steps,
          canContinue: Boolean(lastResumeState),
          ...(result.answer ? { answer: result.answer } : {}),
        });
      } catch (err) {
        console.error('[AIShell] agent 执行失败:', errorMessage(err));
        // 图片被引擎拒绝时单独说清：否则用户看到的是 `image_url is not supported` 这种无从下手的原文
        let errText = errorMessage(err);
        if (Array.isArray(msg.images) && msg.images.length > 0 && isImageUnsupportedError(err)) {
          const vs = ensureSettings();
          setCachedVisionSupport(vs.openaiBaseUrl, vs.model, { supported: 'no', reason: '引擎明确拒绝图片输入' });
          errText = `当前模型（${vs.model}）不支持图片输入：请换成支持视觉的模型，或去掉图片后重试。`;
        }
        send(taskId, { type: 'error', error: errText });
        send(taskId, { type: 'agent_done', status: 'error', steps: 0 });
      }
    }
  });

  ws.on('close', () => {
    abortController?.abort();
    if (pendingConfirm) { const resolve = pendingConfirm; pendingConfirm = null; resolve(false); }
    console.log(`AI Shell WebSocket closed for server: ${serverId}`);
  });

  ws.on('error', (err) => {
    console.error(`AI Shell WebSocket error for server ${serverId}:`, errorMessage(err));
  });
}

// Docker 实时日志流 WebSocket 处理器
async function handleDockerLogStream(ws, sourceId, containerId) {
  console.log(`Docker log stream WebSocket connected for source: ${sourceId}, container: ${containerId}`);

  let logStream = null;

  try {
    const source = (ensureSettings().dockerSources || []).find(s => s.id === sourceId);
    const config = source ? await resolveDockerTransport(source) : {};

    const dockerInstance = docker.getDocker(sourceId, config);
    const container = dockerInstance.getContainer(containerId);

    // 获取实时日志流
    logStream = await container.logs({
      follow: true,
      stdout: true,
      stderr: true,
      tail: 100,
      timestamps: true,
    });

    // 通知客户端流已就绪
    ws.send(JSON.stringify({ type: 'stream_ready', sourceId, containerId }));

    // 解析 Docker 多路复用流格式：[8字节头][数据]...
    // 字节 0: stream type (1=stdout, 2=stderr)
    // 字节 4-7: 数据长度 (大端序)
    let buffer = Buffer.alloc(0);

    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);

      while (buffer.length >= 8) {
        // 读取 8 字节头：stream type (1 byte) + 3 字节填充 + size (4 bytes)
        const size = buffer.readUInt32BE(4);
        if (size <= 0 || buffer.length < 8 + size) break;

        const data = buffer.slice(8, 8 + size).toString('utf8');
        buffer = buffer.slice(8 + size);

        // 解析时间戳
        const parts = data.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)\s*(.*)/);
        let timestamp, line;
        if (parts) {
          timestamp = parts[1];
          line = parts[2];
        } else {
          timestamp = new Date().toISOString();
          line = data.trim();
        }

        // 解析日志等级（多格式：JSON / 时间戳前缀 / vLLM 包装前缀 / logfmt 等）
        let level = 'INFO';
        let content = line;
        {
          const parsed = parseLogLevel(line);
          level = parsed.level;
          content = parsed.content;
        }

        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({
            type: 'log',
            timestamp,
            line,
            level,
            content,
          }));
        }
      }
    };

    const onError = (err) => {
      console.error(`Docker log stream error for ${containerId}:`, errorMessage(err));
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'stream_error', error: errorMessage(err) }));
        ws.close();
      }
    };

    const onEnd = () => {
      console.log(`Docker log stream ended for ${containerId}`);
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'stream_end' }));
        ws.close();
      }
    };

    logStream.on('data', onData);
    logStream.on('error', onError);
    logStream.on('end', onEnd);

    // 客户端断开时停止 stream
    ws.on('close', () => {
      console.log(`Docker log stream WebSocket closed for ${containerId}`);
      if (logStream) {
        logStream.removeListener('data', onData);
        logStream.removeListener('error', onError);
        logStream.removeListener('end', onEnd);
        logStream.destroy();
        logStream = null;
      }
    });

    ws.on('error', (err) => {
      console.error(`Docker log stream WS error for ${containerId}:`, errorMessage(err));
      if (logStream) {
        logStream.destroy();
        logStream = null;
      }
    });

    // 处理客户端消息（暂停/继续）
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'pause' && logStream) {
          logStream.pause();
        } else if (msg.type === 'resume' && logStream) {
          logStream.resume();
        }
      } catch {}
    });

  } catch (err) {
    console.error(`Failed to create Docker log stream for ${containerId}:`, errorMessage(err));
    ws.send(JSON.stringify({ type: 'stream_error', error: errorMessage(err) }));
    ws.close();
  }
}

// Start server
// 先初始化数据库
await initDatabase();

server.listen(PORT, HOST, async () => {
  const boundHost = server.address()?.address || HOST;
  console.log(`🚀 Give Me The Log server running on http://${boundHost}:${PORT}`);
  startLogWatcher();
  startMonitor();
  startDockerEventWatch();
  startContainerPatrol();
  startContainerLogWatch();
  startMaintenance();
  warnIfHostGpuUnconfigured();

  // 启动时自动重连之前在线的服务器
  try {
    const servers = remote.getServers();
    const toReconnect = servers.filter(s => s.status === 'connected' || s.status === 'error');
    if (toReconnect.length > 0) {
      console.log(`🔄 正在重连 ${toReconnect.length} 台之前配置过的服务器...`);
      // 限并发：1000 台同时建连会把事件循环和 1000 个 sshd 一起打满
      await mapLimit(toReconnect, Number(process.env.OPENLOG_STARTUP_CONNECT_CONCURRENCY) || 16, async (s) => {
        try {
          await remote.connectServer(s.id);
          console.log(`  ✅ ${s.name} 重连成功`);
        } catch (err) {
          console.log(`  ❌ ${s.name} 重连失败: ${errorMessage(err)}`);
        }
      });
    }
  } catch (err) {
    console.error('自动重连出错:', errorMessage(err));
  }

  // 后台自动重连：连不上的机器按 5s→5min 退避持续重试，
  // 恢复后自动回到 connected（以前只有进程重启才会再连一次）
  remote.startAutoReconnect();
  // 演示模式：集中采集器（statsScheduler）会按 30s/60s 去连**每一台真实远程主机**拉
  // stats 与 MFU（走 SSH + nvidia-smi）。演示机上既没有那些主机，也不必装这些依赖，
  // 所以不注册它 —— 远程面板的数字来自 server/demo/fixtures.js。
  // 日志那一行由 startMonitor() 的 guard 打（它就在上面几行，顺序保证只打一次）。
  if (!isDemoMode()) statsScheduler.start();
});


// ─── GPU 监控路由（已抽到 server/routes/gpu.js）───────────────────────────
app.use(gpuRouter);

/**
 * API 的 JSON 404 —— 必须注册在**所有**路由之后。
 *
 * 不注册的话，未匹配的 /api/* 会落到 Express 默认的 404 处理器，
 * 返回一份 HTML 错误页（`<title>Error</title>`）。前端的 apiFetch 会去
 * JSON.parse 这段 HTML，把「路径写错了」变成一句莫名其妙的解析错误。
 *
 * ⚠️ 位置很关键，踩过坑：最初把它放在 createRemoteRouter 之后，
 * 结果 /api/gpu/* 全部变成 404 —— 因为 GPU 路由是**单独挂在文件末尾**的
 * （上面这一行，甚至在 server.listen 之后）。教训是「最后一个路由」不能靠猜，
 * api.test.js 里有对应的回归测试。
 */
app.use((req, res, next) => {
  // 非 API 路径交回 Express 默认处理，保持原有行为不变
  if (!isApiPath(req.path)) return next();
  // P2-6：与统一错误契约同形状 —— `error` 是给人看的文案，`code` 是给程序判断的稳定标识
  res.status(404).json({
    error: `接口不存在: ${req.method} ${req.path}`,
    code: 'NOT_FOUND',
  });
});

// ─── 统一错误契约（P2-6）───────────────────────────────────────────────
// 修的是什么：`PUT /api/settings` 发非法 JSON 时，body-parser 抛的错落到
// Express 默认错误处理器 → 返回一份 **HTML** 400 错误页。前端 `apiFetch` 无条件
// `JSON.parse(res.text())`，于是「请求体写错了」被报成 `Unexpected token <`。
// 同一个坑在 404（已由上面兜底）、429（英文文案）上各踩过一次。
//
// 契约：`/api/*` 与 `/ws*` 一律 JSON `{ error, code?, detail? }`。
//   · `error`   —— 中文可读文案（前端已按这个字段解析，**必须保留**）
//   · `code`    —— 稳定标识，客户端据此分支（INVALID_JSON / PAYLOAD_TOO_LARGE / …）
//   · `detail`  —— 仅 4xx 且确有必要时出现；5xx 绝不带任何内部细节
//
// 位置：必须注册在**所有**路由与 JSON 404 之后（错误中间件靠 `next(err)` 触发，
// 放在前面会被正常请求流跳过；放在 404 之后才能兜住 404 之后的 gpu 路由）。

/** body-parser（express.json）的错误类型 → 契约化的状态码/编码/文案 */
const API_ERROR_TYPE_MAP = {
  // 请求体不是合法 JSON（最常见的「手写 curl 少了个引号」）
  'entity.parse.failed': { status: 400, code: 'INVALID_JSON', error: '请求体不是合法 JSON' },
  // 超过 express.json({ limit: '10mb' })
  'entity.too.large': { status: 413, code: 'PAYLOAD_TOO_LARGE', error: '请求体超过允许大小（上限 10MB）' },
  // Content-Encoding 不支持（例如客户端擅自 gzip 了 body）
  'encoding.unsupported': { status: 415, code: 'UNSUPPORTED_ENCODING', error: '不支持的请求体编码' },
  // 客户端中途断开
  'request.aborted': { status: 400, code: 'REQUEST_ABORTED', error: '请求在完成前被中断' },
};

/** 从错误对象上取 HTTP 状态码：只接受 4xx/5xx 的整数，其余一律 500 */
function resolveErrorStatus(err) {
  const raw = err?.status ?? err?.statusCode;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 400 && n <= 599 ? n : 500;
}

/**
 * 错误对象 → `{ status, body }`。
 *
 * 纯函数（不碰 req/res），`error-contract.test.js` 之外的单测也能直接调。
 */
function buildApiErrorBody(err, status) {
  const mapped = API_ERROR_TYPE_MAP[err?.type];
  if (mapped) {
    return {
      status: mapped.status,
      body: { error: mapped.error, code: mapped.code, detail: err?.message || undefined },
    };
  }
  if (status >= 500) {
    // 5xx 只回一个固定文案：SQL 语句、文件路径、内部地址一律留在日志里
    return { status, body: { error: '服务器内部错误', code: 'INTERNAL_ERROR' } };
  }
  if (status === 429) {
    // 限流器自己已经直接 res.json（中文文案 + Retry-After 头），这里只保证
    // 「错误路径上的 429」也是同一形状，不重复改文案
    const body = { error: err?.message || '请求过于频繁，请稍后重试', code: 'RATE_LIMITED' };
    if (err?.retryAfter) body.retryAfter = Number(err.retryAfter);
    return { status, body };
  }
  const CODE_BY_STATUS = {
    400: 'BAD_REQUEST',
    401: 'UNAUTHORIZED',
    403: 'FORBIDDEN',
    404: 'NOT_FOUND',
    405: 'METHOD_NOT_ALLOWED',
    409: 'CONFLICT',
    415: 'UNSUPPORTED_MEDIA_TYPE',
  };
  return {
    status,
    body: { error: err?.message || '请求失败', code: CODE_BY_STATUS[status] || 'CLIENT_ERROR' },
  };
}

app.use((err, req, res, next) => {
  // 响应已经开始发送（流式响应中途出错）：交给 Node/Express 默认处理，
  // 再写头只会抛 ERR_HTTP_HEADERS_SENT 掩盖真正的错误
  if (res.headersSent) return next(err);
  // 非 API 路径（SPA 深链、静态资源）保持原有 HTML 行为：
  //   · 生产模式里 GET 深链由前面的 app.get('*') 兜到 index.html，根本走不到这里；
  //   · 其它方法/其它错误交给 Express 默认处理器 —— 不能 JSON 化，否则
  //     浏览器直接访问时看到的是一坨 JSON 而不是错误页。
  if (!isApiPath(req.path)) return next(err);

  const status = resolveErrorStatus(err);
  const { status: finalStatus, body } = buildApiErrorBody(err, status);

  if (finalStatus >= 500) {
    // 完整堆栈/底层错误只进日志（这是排查的唯一入口），响应里一个字都不带
    console.error(`[Error] ${req.method} ${req.originalUrl || req.url} → ${finalStatus}:`, err);
  } else {
    console.warn(`[Error] ${req.method} ${req.originalUrl || req.url} → ${finalStatus}: ${errorMessage(err)}`);
  }

  // body-parser 阶段的错误跳过了安全头中间件，这里补一次（幂等）
  applySecurityHeaders(req, res);
  res.status(finalStatus);
  // 错误响应绝不能被缓存（否则一个 400 会被后续同 URL 请求反复命中）
  res.setHeader('Cache-Control', 'no-store');
  res.json(body);
});

// ========================================
// 周期性清理 + 优雅退出
// ========================================

// 以下 Map 的键基数没有上限，不显式清理会随进程运行时间单调增长：
//   analysisDebounce —— 键是 `${sourceId}:${消息前 120 字}`，日志内容天然不重复
//   rateLimitMap     —— 键是 `token:<sha256 前 16 位>` 或 `ip:<地址>`：token 数量
//                       本身会随客户端/拨测增长，不清理会单调膨胀（窗口过期的桶才能删）
//   alertCooldowns   —— 键是 `${sourceId}_${容器名}_${错误签名}`
// （fileOffsets 在 startLogWatcher 里已有 clear()，watchers/shellSessions 在关闭路径删除，均非泄漏）
let maintenanceTimer = null;

function pruneEphemeralMaps() {
  const now = Date.now();
  let removed = 0;
  for (const [key, ts] of analysisDebounce) {
    if (now - ts > DEBOUNCE_MS) { analysisDebounce.delete(key); removed++; }
  }
  for (const [key, record] of rateLimitMap) {
    if (now > record.resetAt) { rateLimitMap.delete(key); removed++; }
  }
  // 冷却窗口由用户按分钟配置，这里用 24h 保守兜底
  for (const [key, ts] of alertCooldowns) {
    if (now - ts > 24 * 60 * 60 * 1000) { alertCooldowns.delete(key); removed++; }
  }
  if (removed > 0) {
    console.log(`[Maintenance] 清理 ${removed} 条过期状态 (debounce=${analysisDebounce.size} rateLimit=${rateLimitMap.size} cooldown=${alertCooldowns.size})`);
  }
}

function startMaintenance() {
  if (maintenanceTimer) clearInterval(maintenanceTimer);
  const configured = Number(process.env.OPENLOG_MAINTENANCE_INTERVAL_MS);
  const interval = Number.isFinite(configured) && configured > 0 ? configured : 60_000;
  // PAI 算力日报：每天北京时间 N 点（默认 9）生成并推送到 webhook。
  // 没配 OPENLOG_PAI_DIGEST_WEBHOOK 时只生成、不推送 —— 也是一个有用的「每日跑通」检查。
  const paiDigestScheduler = createDigestScheduler({ dataDir: process.env.OPENLOG_DATA_DIR || undefined });
  paiDigestScheduler.start();

  maintenanceTimer = setInterval(() => {
    pruneEphemeralMaps();
    runRetention().catch(err => console.error('[Maintenance] 保留策略执行失败:', errorMessage(err)));
  }, interval);
  // 不要因为这个定时器而阻止进程退出
  if (maintenanceTimer.unref) maintenanceTimer.unref();
  console.log(`[Maintenance] 过期状态清理已启动，间隔 ${interval}ms`);
}

// ─── 数据保留策略（每小时最多跑一次）──────────────────────────
let lastRetentionAt = 0;
const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

/**
 * 清理过期日志/分析记录 + WAL checkpoint。
 *
 * 这条以前完全缺失：`logPersistenceMaxAge` 只在手动端点里用到，没有任何定时任务。
 * 几千台机器开着日志持久化时，log_records 会无限增长，最后磁盘和查询一起崩，
 * 所以必须由后台定期按保留天数删旧数据。
 */
async function runRetention() {
  const now = Date.now();
  if (now - lastRetentionAt < RETENTION_INTERVAL_MS) return;
  lastRetentionAt = now;
  // 数据库没连上就别跑（否则 pruneOldRecords 会拿到 null db 抛错，每 60s 刷一条日志）
  if (!isDbReady()) return;
  const settings = ensureSettings();
  const logDays = Number(settings.logPersistenceMaxAge) || 7;
  if (!settings.logPersistence && logDays <= 0) return;
  const res = await pruneOldRecords({ logDays, analysisDays: Math.max(logDays * 4, 30) });
  await checkpoint();
  if (res.logs || res.analyses) {
    console.log(`[Retention] 清理过期记录：日志 ${res.logs} 条、分析 ${res.analyses} 条（保留 ${logDays} 天）`);
  }
  // 顺带回收空闲 SSH 连接（1000 台场景下不让连接池无限膨胀）
  const closed = remote.evictIdleConnections();
  if (closed > 0) console.log(`[Retention] 回收空闲 SSH 连接 ${closed} 条`);
}

let shuttingDown = false;

async function shutdown(reason, exitCode = 0) {
  if (shuttingDown) return; // 重复信号（Ctrl-C 连按）不重入
  shuttingDown = true;
  console.log(`\n[Shutdown] 收到 ${reason}，开始优雅退出...`);

  // 兜底：任何一步挂住都不能让进程永远不退
  const force = setTimeout(() => {
    console.error('[Shutdown] 超时未退干净，强制退出');
    process.exit(exitCode || 1);
  }, 10_000);
  if (force.unref) force.unref();

  const step = async (name, fn) => {
    try { await fn(); } catch (err) { console.error(`[Shutdown] ${name} 失败: ${errorMessage(err)}`); }
  };

  await step('停止定时器', () => {
    if (monitorInterval) { clearInterval(monitorInterval); monitorInterval = null; }
    if (patrolTimer) { clearInterval(patrolTimer); patrolTimer = null; }
    if (maintenanceTimer) { clearInterval(maintenanceTimer); maintenanceTimer = null; }
    // 监控的定时器与 DB 采样器：不清掉进程会退不出去（采样器用的是 setTimeout 链）
    try { stopMonitoring(monitoringHandle); } catch { /* 已停 */ }
    monitoringHandle = null;
  });

  // 先关连接再关服务：keep-alive 连接会把 server.close() 的 callback 无限拖住
  await step('关闭 HTTP 服务', () => new Promise((resolve) => {
    server.close(() => resolve());
    const finish = setTimeout(resolve, 3000);
    if (finish.unref) finish.unref();
    if (typeof server.closeAllConnections === 'function') {
      const kill = setTimeout(() => server.closeAllConnections(), 2000);
      if (kill.unref) kill.unref();
    }
  }));

  await step('关闭 WebSocket', () => {
    for (const client of wss.clients) {
      try { client.terminate(); } catch { /* 连接可能已断开 */ }
    }
    wss.close();
  });

  await step('关闭文件监听', async () => {
    for (const watcher of watchers.values()) {
      try { await watcher.close(); } catch { /* 已关闭 */ }
    }
    watchers.clear();
  });

  await step('关闭 Shell 会话', () => {
    for (const session of shellSessions.values()) {
      try { session.close(); } catch { /* 会话可能已结束 */ }
    }
    shellSessions.clear();
  });

  await step('断开 SSH 连接', async () => {
    const count = await remote.disconnectAll();
    if (count) console.log(`[Shutdown] 已断开 ${count} 个 SSH 连接`);
  });

  await step('关闭数据库', () => closeDb());

  clearTimeout(force);
  console.log('[Shutdown] 完成');
  process.exit(exitCode);
}

process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });

process.on('uncaughtException', (err) => {
  console.error('[UncaughtException]', err);

  // 权衡：监控面板是常驻进程，网络抖动不该让它下线；但**只有**可判定为
  // socket 层瞬时的错误才继续运行，其余一律退出（Node 的默认建议：
  // 未捕获异常后进程状态未定义）。
  if (isTransientNetworkError(err)) {
    console.warn(`[UncaughtException] ${err.code} 属于瞬时网络错误，继续运行（不退出）`);
    return;
  }

  void shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (reason) => {
  // 记录但不退出：单次异步失败不应让整个监控面板下线
  console.error('[UnhandledRejection]', reason);
});
