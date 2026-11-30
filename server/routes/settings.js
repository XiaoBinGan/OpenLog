/**
 * routes/settings.js — 配置读取与保存
 *
 * 从 server/index.js 抽出。`PUT /api/settings` 的价值几乎全在它的副作用上 ——
 * 它是一堆定时器/监听器的重启开关，因此依赖面比其它路由宽得多，
 * 全部通过工厂显式注入，让「改配置会触发什么」一眼可见：
 *
 *   ensureSettings            —— 读取当前生效配置（settings 是可重新赋值的绑定）
 *   saveSettings              —— 持久化到 settings.json
 *   startLogWatcher           —— watchSources / logPath / watchFiles 变化时重启日志监控
 *   restartDockerEventWatch   —— dockerSources / dockerEventNotify 变化时重启事件监听
 *   restartContainerPatrol    —— dockerSources / 巡检配置变化时重启容器巡检
 *   startMonitor              —— refreshInterval 变化时重启系统监控
 *
 * docker 模块直接 import（它是无状态的函数集合 + 一个导出的 Map）。
 *
 * ── 写入校验（P2-4）────────────────────────────────────────────
 * 事故背景（243 实测）：
 *   PUT /api/settings {"logPersistenceLevels":["NOT_A_LEVEL",123,null]}  → 200 且原样落库
 *   PUT /api/settings {"__proto__":{...},"qaArbitraryKey":{...}}         → 200，任意键被合进内存设置
 *   PUT /api/settings {"refreshInterval":"abc"}                          → 200 接受
 *
 * 三条都不是「脏数据不好看」这种口味问题：
 *   1. `saveLog()` 用 `settings.logPersistenceLevels.includes(log.level)` 过滤，
 *      数组里塞非字符串/未知等级之后**永真不成立**，日志持久化静默失效，而配置页显示「已开启」；
 *   2. 任意键合并进内存设置 = 配置面变成「任意写」入口，任何拿到 token 的调用方都能给
 *      settings 对象塞进后续代码会读的键（`__proto__` 更是直接改原型）；
 *   3. `refreshInterval: 'abc'` → `parseInt('abc')` = NaN → `setInterval(fn, NaN)` = 1ms 忙轮询。
 *
 * 因此这里加一层**写入白名单 + 逐键类型校验**：
 *   · 未知键 → 400 UNKNOWN_SETTING_KEY（默认拒绝，见 COMPAT_IGNORED_KEYS 的两种例外）
 *   · `__proto__` / `constructor` / `prototype` 出现在**任何层级** → 400 PROTO_POLLUTION
 *   · 任一键不合法 → **整体拒绝**，一个键都不写（不做「半写」）
 *   · 合并用 `Object.create(null)` 承载补丁 + 显式白名单赋值，不用裸 `obj[key] = value`
 *   · 成功响应形状与脱敏逻辑保持不变
 *
 * 校验逻辑是纯函数（`validateSettingsPatch`），不依赖 express / 数据库，
 * 单测见 server/__tests__/settings-validation.test.js。
 */
import express from 'express';
import * as docker from '../docker.js';
import { clampContextConfig, pickPersistableConfig, CONTEXT_DEFAULTS, CONTEXT_BOUNDS } from './context-config.js';
// 日志等级的**唯一**事实来源：saveLog / 容器巡检 / log-level 解析都从这里取。
// 白名单必须引用它，否则「代码里能识别的等级」和「设置里允许的等级」会各写一份再分叉。
import { LEVELS as LOG_LEVELS } from '../log-level.js';

/** 需要脱敏、且拒绝把脱敏值写回配置的字段。 */
export const SENSITIVE_KEYS = ['openaiApiKey'];

const K8S_KUBECONFIG_MASK = '***kubeconfig***';
/** 脱敏值的地板长度：短于此且含 `***` 视为「客户端把打码值原样写回」，忽略而不是报错。 */
const MASK_PLACEHOLDER_MAX_LEN = 30;

/** 原型污染三兄弟：任何层级出现都拒绝。 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 校验失败时统一的错误码。 */
export const SETTINGS_ERROR_CODES = {
  UNKNOWN_KEY: 'UNKNOWN_SETTING_KEY',
  PROTO_POLLUTION: 'PROTO_POLLUTION',
  INVALID_VALUE: 'INVALID_SETTING_VALUE',
  INVALID_BODY: 'INVALID_SETTINGS_BODY',
};

/**
 * 「客户端可能带、但服务端不落库」的兼容键。
 *
 * 为什么允许忽略而不是 400：这些键是**派生值**，客户端从 `/api/chat/context-config`
 * 的响应里拿到后在保存时原样带回来（Assistant.tsx 的齿轮面板就是
 * `{ assistantContext: { ...effConfig, ...patch } }`）。它们是 clamp 的产物而不是输入，
 * 400 只会让「保存齿轮配置」这个正常操作失败。
 *
 * 只允许这两个，且只允许出现在 assistantContext 内部 —— 顶层没有历史键。
 */
export const ASSISTANT_CONTEXT_DERIVED_KEYS = ['compactAtTokens', 'warnAtTokens'];

/* ══════════════════════════════════════════════════════════════
 * 一、设置 schema 表
 * ══════════════════════════════════════════════════════════════
 * 键的完整来源：server/index.js 的 defaultSettings（唯一事实来源）+ 各路由
 * 直接 `ensureSettings().xxx` 读取的字段。新增设置项必须同时在这里登记，
 * 否则 PUT 会以 UNKNOWN_SETTING_KEY 拒绝 —— 这是有意的：
 * 「设置键」是要被持久化、被多处读取的公共契约，不该靠顺手 `currentSettings[key] = value` 悄悄长出来。
 *
 * type 取值：
 *   string      —— 字符串（trim 后非空，可限长）
 *   url         —— http(s) URL
 *   boolean     —— 布尔（只接受 true/false 与字符串 "true"/"false"）
 *   number      —— 有限数字（可限 min/max；`integer: true` 要求整数）
 *   intString   —— 数字或数字字符串，**统一存成字符串**（历史默认值就是 '5000' 这种形态）
 *   levelArray  —— 日志等级数组，元素必须是 LOG_LEVELS 里的等级（大小写不敏感，存大写、去重）
 *   stringArray —— 字符串数组（projects / logPaths 这类清单）
 *   object      —— 普通对象；给了 fields 就逐字段校验（`via` / `infra`）
 *   objectArray —— 对象数组，逐项校验形状（至少要求 id 非空）
 *   assistantContext —— 嵌套对象专用：只认 CONTEXT_DEFAULTS 里的字段，派生字段忽略，范围交给 clamp
 */
export const SETTINGS_SCHEMA = {
  /* ── 模型 / AI ─────────────────────────────────────────── */
  // 空字符串 = 清空（本地引擎不需要鉴权）
  openaiApiKey: { type: 'string', label: 'OpenAI API Key', allowEmpty: true, maxLength: 4096, sensitive: true },
  // 空字符串 = 回落到代码默认 http://localhost:11434/v1（index.js 用 `||` 兜底）
  openaiBaseUrl: { type: 'url', label: '模型接口地址', allowEmpty: true, maxLength: 2048, protocols: ['http:', 'https:'] },
  model: { type: 'string', label: '模型名', maxLength: 200 },
  thinkingEnabled: { type: 'boolean', label: '思考模式开关' },

  /* ── 日志文件监控 ──────────────────────────────────────── */
  logPath: { type: 'string', label: '日志目录', maxLength: 1024 },
  watchFiles: { type: 'string', label: '日志文件名匹配', maxLength: 256 },
  // 1000ms 下限：低于它就是忙轮询（'abc' → NaN → setInterval(fn, NaN) = 1ms）
  refreshInterval: { type: 'intString', label: '刷新间隔（ms）', min: 1000, max: 600000 },
  autoAnalysis: { type: 'boolean', label: '自动分析开关' },
  watchSources: {
    type: 'objectArray',
    label: '日志源列表',
    item: {
      requireId: true,
      fields: {
        name: { type: 'string', label: 'name', maxLength: 200 },
        // 新名 path/pattern 与旧名 logPath/watchFiles 同时放行：
        // settings-migrations.js 的契约是「补新名、留旧名」，回退到旧版本时旧名仍要被接受
        path: { type: 'string', label: 'path', maxLength: 1024 },
        pattern: { type: 'string', label: 'pattern', maxLength: 256 },
        logPath: { type: 'string', label: 'logPath（旧名）', maxLength: 1024 },
        watchFiles: { type: 'string', label: 'watchFiles（旧名）', maxLength: 256 },
        enabled: { type: 'boolean', label: 'enabled' },
        autoAnalysis: { type: 'boolean', label: 'autoAnalysis' },
      },
    },
  },

  /* ── 日志持久化 ────────────────────────────────────────── */
  logPersistence: { type: 'boolean', label: '日志持久化开关' },
  // 元素只能是 saveLog() 实际比较的等级（大写归一化），否则 includes() 永假 → 静默不落库
  logPersistenceLevels: { type: 'levelArray', label: '持久化等级' },
  logPersistenceMaxAge: { type: 'number', integer: true, label: '持久化保留天数', min: 0, max: 3650 },

  /* ── Docker ───────────────────────────────────────────── */
  dockerSources: {
    type: 'objectArray',
    label: 'Docker 数据源列表',
    item: {
      requireId: true,
      fields: {
        name: { type: 'string', label: 'name', maxLength: 200 },
        host: { type: 'string', label: 'host', maxLength: 512, allowEmpty: true },
        port: { type: 'number', integer: true, label: 'port', min: 1, max: 65535 },
        tls: { type: 'boolean', label: 'tls' },
        socketPath: { type: 'string', label: 'socketPath', maxLength: 1024, allowEmpty: true },
        enabled: { type: 'boolean', label: 'enabled' },
        autoAnalysis: { type: 'boolean', label: 'autoAnalysis' },
        projects: { type: 'stringArray', label: 'projects' },
        logPaths: { type: 'stringArray', label: 'logPaths' },
        // SSH 桥模式：{ serverId, socketPath? }
        via: {
          type: 'object',
          label: 'via',
          fields: {
            serverId: { type: 'string', label: 'via.serverId', maxLength: 128 },
            socketPath: { type: 'string', label: 'via.socketPath', maxLength: 1024, allowEmpty: true },
          },
        },
      },
    },
  },
  dockerEventNotify: { type: 'boolean', label: '容器退出通知开关' },

  /* ── 容器巡检 ──────────────────────────────────────────── */
  containerPatrolEnabled: { type: 'boolean', label: '容器巡检开关' },
  containerPatrolInterval: { type: 'intString', label: '容器巡检间隔（ms）', min: 1000, max: 86400000 },
  containerPatrolLevels: { type: 'levelArray', label: '容器巡检等级' },
  containerLogWatchEnabled: { type: 'boolean', label: '容器实时错误提醒开关' },
  containerLogWatchInterval: { type: 'number', integer: true, label: '容器实时轮询间隔（ms）', min: 1000, max: 3600000 },
  containerLogWatchLevels: { type: 'levelArray', label: '容器实时提醒等级' },
  // 容器日志「入日志流」的等级：与上面的弹窗等级是**两个独立键**，共用同一套 levelArray
  // 校验规则（大小写归一、去重、非白名单值整体 400），但默认可不同 —— 弹窗默认两级，
  // 入流默认三级（WARN 不弹窗，但要在日志页里查得到）。缺这个登记会导致
  // PUT /api/settings 以 UNKNOWN_SETTING_KEY 拒绝，所以 index.js 的 defaultSettings
  // 与这里是成对维护的（完整性测试见 settings-validation.test.js 的「schema 覆盖度」）。
  containerLogStreamLevels: { type: 'levelArray', label: '容器日志入流等级' },
  containerHealthStaleHours: { type: 'number', integer: true, label: '历史容器判定小时数', min: 0, max: 8760 },
  containerHealthIgnoreUnobserved: { type: 'boolean', label: '忽略无观测容器' },

  /* ── 容量告警 ──────────────────────────────────────────── */
  capacityAlertEnabled: { type: 'boolean', label: '容量告警开关' },
  capacityAlertMemoryPercent: { type: 'number', label: '内存告警阈值（%）', min: 1, max: 100 },
  capacityAlertDiskPercent: { type: 'number', label: '磁盘告警阈值（%）', min: 1, max: 100 },
  capacityAlertSnoozeMinutes: { type: 'number', integer: true, label: '告警静默分钟数', min: 0, max: 10080 },
  /**
   * 按设备覆盖阈值：`{ "local": { "memoryPercent": 95 }, "remote:<serverId>": { "diskPercent": 85 } }`
   *
   * 键是**设备标识**，口径必须与前端 `client/src/utils/monitorSnapshot.ts` 的
   * `monitorDeviceKey()` 一致（`'local'` / `'remote:<id>'`），否则设置里存的键和采样时
   * 查的键对不上，覆盖会静默失效。
   *
   * 值是对象、字段全可选（缺省 = 用全局值）。这里用 `valueFields` 而不是普通 `fields`：
   * 普通 `fields` 是"固定字段名"，而这一层的字段名是设备标识（数量会变），只有**子键**
   * 是固定的。未知子键必须 400 —— 把 `memoryPercent` 写成 `memory` 时，静默忽略等于
   * 让用户以为覆盖生效了，而告警行为一点没变。
   */
  capacityAlertOverrides: {
    type: 'object',
    label: '按设备容量告警阈值覆盖',
    valueFields: {
      memoryPercent: { type: 'number', integer: true, label: '内存告警阈值（%）', min: 1, max: 100 },
      diskPercent: { type: 'number', integer: true, label: '磁盘告警阈值（%）', min: 1, max: 100 },
    },
  },

  /* ── 运维助手上下文 ────────────────────────────────────── */
  // 只做类型校验，**范围交给 clampContextConfig**：那里越界是「夹紧 + warnings」而不是报错，
  // 前端齿轮面板依赖这个语义（用后端夹紧后的结果刷新显示）。范围常量见 CONTEXT_BOUNDS。
  assistantContext: {
    type: 'assistantContext',
    label: '助手上下文配置',
    // 范围**不**在路由里强制：越界由 clampContextConfig 夹紧并回 warnings，前端齿轮依赖这个语义。
    // 这里把区间作为元数据挂在 schema 上，让「设置页展示的合法区间」只有一处定义。
    bounds: CONTEXT_BOUNDS,
    fields: Object.fromEntries(Object.keys(CONTEXT_DEFAULTS).map((key) => [
      key,
      key === 'autoCompact'
        ? { type: 'boolean', label: `assistantContext.${key}` }
        : {
          type: 'number',
          label: `assistantContext.${key}`,
          integer: !['compactAt', 'warnAt'].includes(key),
        },
    ])),
  },

  /* ── Kubernetes ───────────────────────────────────────── */
  k8sClusters: {
    type: 'objectArray',
    label: 'K8s 集群列表',
    item: {
      requireId: true,
      fields: {
        name: { type: 'string', label: 'name', maxLength: 200 },
        kubeconfig: { type: 'string', label: 'kubeconfig', allowEmpty: true, maxLength: 1024 * 1024 },
        context: { type: 'string', label: 'context', maxLength: 512, allowEmpty: true },
        enabled: { type: 'boolean', label: 'enabled' },
      },
    },
  },

  /* ── 服务端自管结构（客户端从不发送，但确实是 settings 里的键）────
   * 由 routes/infra.js、routes/k8s.js 内部 saveSettings({...}) 写入，
   * 不经 PUT /api/settings。这里登记它们只为「已存在的键不能算未知」，
   * 形状只做粗校验（对象/对象数组）—— 细粒度 schema 属于各自路由，放这里会分叉。
   */
  infra: { type: 'object', label: 'Infra 基线/阈值', serverManaged: true },
  infraServices: {
    type: 'objectArray',
    label: 'Infra 服务定义',
    serverManaged: true,
    item: { requireId: true, fields: {} },
  },
};

/* ══════════════════════════════════════════════════════════════
 * 一·五、插件 schema 注册（商业版扩展点 2/4）
 *
 * 为什么需要：商业版要加设置项（多租户 / 审计保留期 / 值班策略），但不能改这个文件 ——
 * 一改就要跟开源版的每次 schema 变更做手工 merge，那就退化成 fork 了。
 *
 * 三条约束：
 *   1. **没注册插件时 `getSettingsSchema()` 返回的就是 `SETTINGS_SCHEMA` 本体**
 *      （引用相等，零拷贝、零开销，行为与改动前逐字节相同）；
 *   2. 插件键必须以 `enterprise.` 开头 —— 否则超市版可以覆盖 `logPersistenceLevels`
 *      这类开源键，把校验规则换掉；
 *   3. 插件声明的 type 必须是已知校验器，否则在**注册期**就报错，而不是等到用户保存时才 500。
 * ══════════════════════════════════════════════════════════════ */

/** 商业版设置键前缀 */
export const PLUGIN_SETTINGS_PREFIX = 'enterprise.';

/** 插件注册的 schema 条目（key → rule） */
const pluginSchemaEntries = new Map();
/** 合并后的视图：未注册任何插件时 === SETTINGS_SCHEMA（同一个引用） */
let mergedSchema = SETTINGS_SCHEMA;
let mergedKeys = null;

/**
 * 注册商业版设置项。
 * @param {Record<string, object>} entries 形如 `{ 'enterprise.auditRetentionDays': { type: 'number', ... } }`
 */
export function registerSettingsSchema(entries) {
  if (!entries || typeof entries !== 'object') return;
  const staged = [];
  for (const [key, rule] of Object.entries(entries)) {
    if (!key.startsWith(PLUGIN_SETTINGS_PREFIX)) {
      throw new Error(
        `插件设置键必须以 ${PLUGIN_SETTINGS_PREFIX} 开头（收到 ${key}）—— 不允许覆盖开源版已有设置项`,
      );
    }
    if (!rule || typeof rule !== 'object') continue;
    if (!VALIDATORS[rule.type]) {
      throw new Error(`插件设置键 ${key} 声明了未知类型 ${rule.type}（已知：${Object.keys(VALIDATORS).join(' / ')}）`);
    }
    if (SETTINGS_SCHEMA[key]) {
      throw new Error(`插件设置键 ${key} 与开源版设置键重名`);
    }
    staged.push([key, rule]);
  }
  if (staged.length === 0) return;
  for (const [key, rule] of staged) pluginSchemaEntries.set(key, rule);
  mergedSchema = { ...SETTINGS_SCHEMA, ...Object.fromEntries(pluginSchemaEntries) };
  mergedKeys = Object.keys(mergedSchema);
}

/** 当前生效的 schema（含插件）。无插件时返回 SETTINGS_SCHEMA 本体。 */
export function getSettingsSchema() {
  return mergedSchema;
}

/** 当前生效的键白名单（含插件）。无插件时返回同一个冻结数组。 */
export function getSettingsKeys() {
  return mergedKeys || SETTINGS_KEYS;
}

/** 测试用：清空插件注册 */
export function __resetPluginSettingsSchemaForTests() {
  pluginSchemaEntries.clear();
  mergedSchema = SETTINGS_SCHEMA;
  mergedKeys = null;
}

/** 设置键白名单（合并时按它显式赋值）。**只含开源版基础键** —— 插件键走 getSettingsKeys()。 */
export const SETTINGS_KEYS = Object.freeze(Object.keys(SETTINGS_SCHEMA));

/* ══════════════════════════════════════════════════════════════
 * 二、校验原语
 * ══════════════════════════════════════════════════════════════ */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function typeOf(value) {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

const ok = (value) => ({ ok: true, value });
const bad = (message, code = SETTINGS_ERROR_CODES.INVALID_VALUE) => ({ ok: false, message, code });

/** 数字 / 数字字符串 → 有限数字；其它（含 true、''、'abc'、Infinity）→ null。 */
function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function checkRange(n, rule) {
  if (rule.min !== undefined && n < rule.min) return `${rule.label} 不能小于 ${rule.min}（收到 ${n}）`;
  if (rule.max !== undefined && n > rule.max) return `${rule.label} 不能大于 ${rule.max}（收到 ${n}）`;
  if (rule.integer && !Number.isInteger(n)) return `${rule.label} 必须是整数（收到 ${n}）`;
  return null;
}

/**
 * 校验「键是任意标识、值形状固定」的对象（目前只有 `capacityAlertOverrides`）。
 *
 * 为什么单独写而不是复用 `fields`：`fields` 校验的是**固定字段名**是否存在，
 * 而这里的键是设备标识（`local` / `remote:<id>`，数量随用户连接多少台机器变化），
 * 需要校验的是**每个值**里的子键集合。混用会让「未知设备」被当成未知字段拒掉。
 *
 * 两条硬约束：
 *   · 子键必须是 schema 里列出的（`memoryPercent` / `diskPercent`），否则报 UNKNOWN_SETTING_KEY
 *     —— 写错字段名却 200，等于让用户以为覆盖生效了；
 *   · 值是空对象（或所有字段都非法）时不保留这个键：`{"local":{}}` 没有任何语义，
 *     留着只会让设置文件越长越乱。
 */
function validateValueKeyedObject(value, rule) {
  const out = {};
  for (const deviceKey of Object.keys(value)) {
    const key = deviceKey.trim();
    if (key === '') return bad(`${rule.label} 的设备标识不能为空字符串`);
    const row = value[deviceKey];
    if (row === undefined || row === null) continue;
    if (!isPlainObject(row)) {
      return bad(`${rule.label}["${key}"] 必须是对象（收到 ${typeOf(row)}）`);
    }
    const next = {};
    for (const field of Object.keys(row)) {
      const fieldRule = rule.valueFields[field];
      if (!fieldRule) {
        return {
          ok: false,
          code: SETTINGS_ERROR_CODES.UNKNOWN_KEY,
          message: `不支持的设置项: ${rule.label}.${key}.${field}（只允许 ${Object.keys(rule.valueFields).join(' / ')}）`,
          key: `${key}.${field}`,
        };
      }
      if (row[field] === undefined) continue;
      const res = VALIDATORS[fieldRule.type](row[field], { ...fieldRule, label: `${rule.label}.${key}.${field}` });
      if (!res.ok) return { ...res, key: `${key}.${field}` };
      next[field] = res.value;
    }
    if (Object.keys(next).length > 0) out[key] = next;
  }
  return ok(out);
}

const VALIDATORS = {
  string(value, rule) {
    if (typeof value !== 'string') return bad(`${rule.label} 必须是字符串（收到 ${typeOf(value)}）`);
    const s = value.trim();
    if (!rule.allowEmpty && s === '') return bad(`${rule.label} 不能为空字符串`);
    if (rule.maxLength && s.length > rule.maxLength) return bad(`${rule.label} 长度不能超过 ${rule.maxLength}`);
    return ok(s);
  },

  stringArray(value, rule) {
    if (!Array.isArray(value)) return bad(`${rule.label} 必须是字符串数组（收到 ${typeOf(value)}）`);
    for (let i = 0; i < value.length; i++) {
      if (typeof value[i] !== 'string') return bad(`${rule.label}[${i}] 必须是字符串（收到 ${typeOf(value[i])}）`);
    }
    return ok(value.map((s) => s.trim()).filter((s) => s !== ''));
  },

  url(value, rule) {
    if (typeof value !== 'string') return bad(`${rule.label} 必须是字符串（收到 ${typeOf(value)}）`);
    const s = value.trim();
    if (s === '') {
      return rule.allowEmpty ? ok('') : bad(`${rule.label} 不能为空字符串`);
    }
    if (rule.maxLength && s.length > rule.maxLength) return bad(`${rule.label} 长度不能超过 ${rule.maxLength}`);
    let parsed;
    try {
      parsed = new URL(s);
    } catch {
      return bad(`${rule.label} 必须是合法 URL（需带 http:// 或 https:// 前缀，收到 ${JSON.stringify(s)}）`);
    }
    const protocols = rule.protocols || ['http:', 'https:'];
    if (!protocols.includes(parsed.protocol)) {
      return bad(`${rule.label} 只支持 ${protocols.join(' / ')}（收到 ${parsed.protocol}）`);
    }
    // 保留用户原文（不做 URL 规范化），避免把 /v1 之类的路径后缀改写掉
    return ok(s);
  },

  boolean(value, rule) {
    if (typeof value === 'boolean') return ok(value);
    if (typeof value === 'string') {
      const s = value.trim().toLowerCase();
      if (s === 'true') return ok(true);
      if (s === 'false') return ok(false);
    }
    // 数字 1/0、'yes'、null 一律拒绝：布尔设置只有两个真值，模糊转换只会让线上配置不可预测
    return bad(`${rule.label} 必须是布尔值 true/false（收到 ${JSON.stringify(value)}）`);
  },

  number(value, rule) {
    const n = toFiniteNumber(value);
    if (n === null) return bad(`${rule.label} 必须是数字（收到 ${JSON.stringify(value)}）`);
    const rangeError = checkRange(n, rule);
    return rangeError ? bad(rangeError) : ok(n);
  },

  intString(value, rule) {
    const n = toFiniteNumber(value);
    if (n === null) return bad(`${rule.label} 必须是数字或数字字符串（收到 ${JSON.stringify(value)}）`);
    const rangeError = checkRange(n, { ...rule, integer: true });
    if (rangeError) return bad(rangeError);
    // 存成字符串：默认值就是 '5000' 这种形态，GET 回来类型必须稳定
    return ok(String(n));
  },

  levelArray(value, rule) {
    if (!Array.isArray(value)) return bad(`${rule.label} 必须是字符串数组（收到 ${typeOf(value)}）`);
    const out = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (typeof item !== 'string') {
        return bad(`${rule.label}[${i}] 必须是字符串（收到 ${typeOf(item)}）`);
      }
      const level = item.trim().toUpperCase();
      if (!LOG_LEVELS.includes(level)) {
        return bad(`${rule.label}[${i}] 不是合法的日志级别: ${JSON.stringify(item)}（可选: ${LOG_LEVELS.join(' / ')}）`);
      }
      // 去重：重复等级没有语义，留着只会让「已选 N 项」的 UI 显示错
      if (!out.includes(level)) out.push(level);
    }
    // 空数组是合法的（= 一个等级都不落库 / 一个都不巡检），不是错误
    return ok(out);
  },

  object(value, rule) {
    if (!isPlainObject(value)) return bad(`${rule.label} 必须是对象（收到 ${typeOf(value)}）`);
    // 动态键对象（`capacityAlertOverrides`）：键是设备标识、**值**的形状才是固定的。
    // 未知子键返回 UNKNOWN_SETTING_KEY（400），与顶层未知键同一个错误码语义。
    if (rule.valueFields) return validateValueKeyedObject(value, rule);
    for (const [field, fieldRule] of Object.entries(rule.fields || {})) {
      if (!Object.hasOwn(value, field) || value[field] === undefined) continue;
      const res = VALIDATORS[fieldRule.type](value[field], fieldRule);
      if (!res.ok) return bad(`${rule.label}.${field}: ${res.message}`);
    }
    return ok(value);
  },

  objectArray(value, rule) {
    if (!Array.isArray(value)) return bad(`${rule.label} 必须是对象数组（收到 ${typeOf(value)}）`);
    const out = [];
    for (let i = 0; i < value.length; i++) {
      const row = value[i];
      if (!isPlainObject(row)) return bad(`${rule.label}[${i}] 必须是对象（收到 ${typeOf(row)}）`);
      const itemRule = rule.item || {};
      const next = {};

      if (itemRule.requireId) {
        if (typeof row.id !== 'string' || row.id.trim() === '') {
          return bad(`${rule.label}[${i}].id 必须是非空字符串（收到 ${JSON.stringify(row.id)}）`);
        }
        next.id = row.id.trim();
      }

      for (const [field, fieldRule] of Object.entries(itemRule.fields || {})) {
        if (!Object.hasOwn(row, field) || row[field] === undefined) continue;
        const res = VALIDATORS[fieldRule.type](row[field], fieldRule);
        if (!res.ok) return bad(`${rule.label}[${i}]: ${res.message}`);
        next[field] = res.value;
      }

      // 数组元素是**数据行**不是设置键：额外字段原样保留（旧字段名 / 前端新增字段），
      // 但顶层键与这里的所有层级都已经过原型污染检查。
      for (const key of Object.keys(row)) {
        if (!Object.hasOwn(next, key)) next[key] = row[key];
      }
      out.push(next);
    }
    return ok(out);
  },

  assistantContext(value, rule) {
    if (!isPlainObject(value)) return bad(`${rule.label} 必须是对象（收到 ${typeOf(value)}）`);
    const out = {};
    const ignored = [];
    for (const key of Object.keys(value)) {
      if (ASSISTANT_CONTEXT_DERIVED_KEYS.includes(key)) {
        ignored.push(`assistantContext.${key}`);
        continue;
      }
      const fieldRule = rule.fields[key];
      if (!fieldRule) {
        return {
          ok: false,
          code: SETTINGS_ERROR_CODES.UNKNOWN_KEY,
          message: `不支持的设置项: assistantContext.${key}`,
          key: `assistantContext.${key}`,
        };
      }
      if (value[key] === undefined) continue;
      const res = VALIDATORS[fieldRule.type](value[key], fieldRule);
      if (!res.ok) return { ok: false, code: res.code, message: res.message, key: `assistantContext.${key}` };
      out[key] = res.value;
    }
    return { ok: true, value: out, ignored };
  },
};

/* ══════════════════════════════════════════════════════════════
 * 三、原型污染检查
 * ══════════════════════════════════════════════════════════════ */

/**
 * 递归找出请求体里所有 `__proto__` / `constructor` / `prototype` 键路径。
 *
 * 为什么必须逐层查而不是只看顶层：`{"dockerSources":[{"__proto__":{"x":1}}]}`
 * 顶层键是合法的 `dockerSources`，污染发生在数组元素被 `{...prev, ...c}` 展开时。
 *
 * 注意用 `Object.keys`：`JSON.parse('{"__proto__":{}}')` 得到的是**自有**的
 * `__proto__` 数据属性（不是原型），Object.keys 能看到它。
 */
export function findForbiddenKeyPaths(value, basePath = '', depth = 0) {
  if (depth > 12 || value === null || typeof value !== 'object') return [];
  const hits = [];
  for (const key of Object.keys(value)) {
    const path = basePath ? `${basePath}.${key}` : key;
    if (FORBIDDEN_KEYS.has(key)) hits.push(path);
    hits.push(...findForbiddenKeyPaths(value[key], path, depth + 1));
  }
  return hits;
}

/* ══════════════════════════════════════════════════════════════
 * 四、存量数据的只读修复
 * ══════════════════════════════════════════════════════════════ */

/**
 * 把已经被人写坏的等级数组过滤成合法值（大写、去重）。
 *
 * 为什么读侧是「过滤」而写侧是「整体 400」：两者语义不同。
 * 写侧可以要求调用方改好再重试；读侧（saveLog / 容器巡检）不能因为库里一条脏数据
 * 就抛错或让整个采集停摆，只能退化成「这条不匹配」。
 *
 * 注意与写侧的一致性：过滤后的空数组**不回落**到默认值 —— 空数组是合法的
 * 「一个等级都不落库」，回落会让用户的显式选择被悄悄改掉。只有**不是数组**时才用 fallback。
 *
 * 现状：server/index.js 的 saveLog 仍直接 `levels.includes(log.level)`，
 * 且 index.js 不在本次改动的独占文件范围内 —— 那边接线
 * `normalizeStoredLevels(settings.logPersistenceLevels, ['ERROR','FATAL','WARN'])`
 * 之后，「243 上已经写坏的存量配置」才算彻底闭环（新写入已由 validateSettingsPatch 挡住）。
 */
export function normalizeStoredLevels(value, fallback = []) {
  if (!Array.isArray(value)) return [...fallback];
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const level = item.trim().toUpperCase();
    if (LOG_LEVELS.includes(level) && !out.includes(level)) out.push(level);
  }
  return out;
}

/* ══════════════════════════════════════════════════════════════
 * 五、PUT /api/settings 的校验入口（纯函数）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 校验一份设置补丁。
 *
 * 契约：**全有或全无** —— 返回 ok:true 时 value 里只有合法且已归一化的键；
 * 返回 ok:false 时调用方必须一个键都不写。
 *
 * 为什么整体拒绝而不是逐键过滤 / 逐键接收：
 *   · 逐键过滤（丢掉非法值、写合法值）会让「客户端发的」和「落库的」不一致，而响应仍是
 *     success:true —— 前端显示「已保存」，配置却少了半边，正是 P2-4 要消灭的那类静默失效；
 *   · 逐键接收（写合法键 + 响应里列出被拒键）在语义上仍然是半写：一次 400 之后配置已经变了，
 *     调用方没法用「重试整份请求」来纠正，只能去猜哪些生效了；
 *   · 整体拒绝是幂等可重试的：要么一次全对，要么配置完全没动。
 *
 * @param {unknown} body 请求体（req.body）
 * @returns {{ok:true, value:object, ignored:string[]} | {ok:false, status:number, body:object}}
 */
export function validateSettingsPatch(body) {
  if (!isPlainObject(body)) {
    return {
      ok: false,
      status: 400,
      body: {
        error: '请求体必须是 JSON 对象',
        code: SETTINGS_ERROR_CODES.INVALID_BODY,
        details: [{ key: '', code: SETTINGS_ERROR_CODES.INVALID_BODY, message: `收到 ${typeOf(body)}` }],
      },
    };
  }

  // 原型污染优先判定：一旦命中，不必再关心具体是哪个键的类型不对
  const protoHits = findForbiddenKeyPaths(body);
  if (protoHits.length > 0) {
    return {
      ok: false,
      status: 400,
      body: {
        error: `请求体包含被禁止的键: ${protoHits[0]}`,
        code: SETTINGS_ERROR_CODES.PROTO_POLLUTION,
        details: protoHits.map((path) => ({
          key: path,
          code: SETTINGS_ERROR_CODES.PROTO_POLLUTION,
          message: `${path} 不允许出现在设置请求里`,
        })),
      },
    };
  }

  // 用 null 原型承载补丁：即使某天漏掉某个键的校验，赋值也不会命中原型链
  const value = Object.create(null);
  const ignored = [];
  const details = [];

  // 用合并后的视图：没注册插件时它就是 SETTINGS_SCHEMA 本体
  const schema = getSettingsSchema();
  for (const key of Object.keys(body)) {
    const rule = schema[key];
    if (!rule) {
      details.push({
        key,
        code: SETTINGS_ERROR_CODES.UNKNOWN_KEY,
        message: `不支持的设置项: ${key}`,
      });
      continue;
    }

    const raw = body[key];

    // 敏感字段：客户端把 GET 拿到的打码值（含 ***）原样写回时**忽略**而不是报错。
    // 这是唯一的「静默忽略」场景，因为它的正确语义就是「保持服务端旧值」。
    if (rule.sensitive && typeof raw === 'string' && raw.includes('***') && raw.length < MASK_PLACEHOLDER_MAX_LEN) {
      ignored.push(key);
      continue;
    }

    const res = VALIDATORS[rule.type](raw, { ...rule, label: rule.label || key }, key);
    if (!res.ok) {
      details.push({
        key: res.key || key,
        code: res.code || SETTINGS_ERROR_CODES.INVALID_VALUE,
        message: res.message,
      });
      continue;
    }
    value[key] = res.value;
    if (Array.isArray(res.ignored)) ignored.push(...res.ignored);
  }

  if (details.length > 0) {
    return {
      ok: false,
      status: 400,
      body: {
        error: details[0].message,
        code: details[0].code,
        details,
      },
    };
  }

  return { ok: true, value, ignored };
}

/* ══════════════════════════════════════════════════════════════
 * 六、脱敏 + 路由
 * ══════════════════════════════════════════════════════════════ */

/**
 * 返回给客户端的配置副本：敏感字段只留首 4 位与末 4 位。
 *
 * GET 与 PUT 必须共用这一个函数。此前 PUT 返回的是未经脱敏的整个 settings 对象，
 * 会把明文 openaiApiKey 回显在响应体里 —— 同一个 key 在 GET 里是脱敏的，
 * 在 PUT 里却是明文，只要两处各写一遍就一定会再次分叉。
 */
function sanitizeSettings(source) {
  const sanitized = { ...source };
  if (sanitized.openaiApiKey && sanitized.openaiApiKey.length > 8) {
    sanitized.openaiApiKey = sanitized.openaiApiKey.slice(0, 4) + '***' + sanitized.openaiApiKey.slice(-4);
  }

  // kubeconfig 里有 client-key-data / token，绝不能经 GET /api/settings 下发。
  // 只保留元信息，明文统一替换为占位符（PUT 时按 id 保留服务端旧值，见下）。
  if (Array.isArray(sanitized.k8sClusters)) {
    sanitized.k8sClusters = sanitized.k8sClusters.map((c) => {
      if (!c || typeof c !== 'object') return c;
      return { ...c, kubeconfig: c.kubeconfig ? K8S_KUBECONFIG_MASK : '' };
    });
  }
  return sanitized;
}

export default function createSettingsRouter({
  ensureSettings,
  saveSettings,
  startLogWatcher,
  restartDockerEventWatch,
  restartContainerPatrol,
  restartContainerLogWatch,
  startMonitor,
}) {
  const router = express.Router();

  router.get('/api/settings', (req, res) => {
    res.json(sanitizeSettings(ensureSettings()));
  });

  router.put('/api/settings', (req, res) => {
    // ① 先校验整份补丁：不合法就一个键都不写
    const validated = validateSettingsPatch(req.body || {});
    if (!validated.ok) {
      return res.status(validated.status).json(validated.body);
    }

    // updates 是 null 原型的已校验补丁；ignored 是「语义上保持旧值」的键
    const updates = validated.value;
    const currentSettings = ensureSettings();
    // 新对象承接合并结果：不再原地改 currentSettings（失败时内存里不会留下半份配置）
    const nextSettings = Object.assign(Object.create(null), currentSettings);

    // ② 助手上下文配置是嵌套对象：先与现值合并再夹紧，避免只传部分字段时把其它项清掉
    let contextWarnings = [];
    if (Object.hasOwn(updates, 'assistantContext')) {
      const merged = { ...(currentSettings.assistantContext || {}), ...updates.assistantContext };
      const clamped = clampContextConfig(merged);
      nextSettings.assistantContext = pickPersistableConfig(clamped.config);
      contextWarnings = clamped.warnings;
    }

    // ③ k8sClusters：前端拿到的是打码后的 kubeconfig，回写时按 id 保留服务端旧值，
    //    否则「保存设置」会把集群凭据清空。
    if (Object.hasOwn(updates, 'k8sClusters')) {
      const prevList = Array.isArray(currentSettings.k8sClusters) ? currentSettings.k8sClusters : [];
      const prevById = new Map(prevList.map((c) => [c && c.id, c]));
      nextSettings.k8sClusters = updates.k8sClusters.map((c) => {
        const prev = prevById.get(c.id);
        const incoming = typeof c.kubeconfig === 'string' ? c.kubeconfig : '';
        const masked = incoming === K8S_KUBECONFIG_MASK || incoming.includes('***') || incoming.trim() === '';
        return { ...(prev || {}), ...c, kubeconfig: masked ? (prev && prev.kubeconfig) || '' : incoming };
      });
    }

    // ④ 其余键：**显式白名单**赋值（SETTINGS_KEYS 已经在校验阶段限定了取值的键集，
    //    这里再按同一张表遍历，保证「能写的键」只有一处定义）
    for (const key of SETTINGS_KEYS) {
      if (key === 'assistantContext' || key === 'k8sClusters') continue;
      if (Object.hasOwn(updates, key)) nextSettings[key] = updates[key];
    }

    // ⑤ 持久化到文件/数据库（null 原型交给 saveSettings 里的一次展开，落库前已是普通对象语义）
    const persisted = { ...nextSettings };
    saveSettings(persisted);

    // ⑥ 重启受影响的定时器/监听器 —— 只按「本次真的写了哪些键」触发
    const touched = (key) => Object.hasOwn(updates, key);

    // 重启日志监控（watchSources 变化）
    if (touched('watchSources') || touched('logPath') || touched('watchFiles')) {
      startLogWatcher();
    }

    // 重置 Docker 连接池（dockerSources 变化）
    if (touched('dockerSources')) {
      // docker.js 里的 dockerInstances 是导出的 Map
      if (docker.dockerInstances) {
        docker.dockerInstances.forEach((_, k) => docker.dockerInstances.delete(k));
      }
      restartDockerEventWatch();
      restartContainerPatrol();
      restartContainerLogWatch?.();
    }

    if (touched('dockerEventNotify')) {
      restartDockerEventWatch();
    }

    if (touched('containerPatrolEnabled') || touched('containerPatrolInterval') || touched('containerPatrolLevels')) {
      restartContainerPatrol();
    }

    // 实时错误提醒：开关 / 间隔 / 等级变化都要重建定时器
    // 入流等级（containerLogStreamLevels）只在构造 watcher 时读一次，所以也必须重建，
    // 否则「改完设置要重启容器才生效」。
    if (
      touched('containerLogWatchEnabled')
      || touched('containerLogWatchInterval')
      || touched('containerLogWatchLevels')
      || touched('containerLogStreamLevels')
    ) {
      restartContainerLogWatch?.();
    }

    if (touched('refreshInterval')) {
      startMonitor();
    }

    // 注意：这里曾写作 res.json({ success: true, settings })，引用了一个只有
    // index.js 模块作用域里才存在的 settings 绑定 —— 文件搬家后就成了 ReferenceError。
    // 现在显式取当前值，并且与 GET 一样脱敏。
    //
    // 响应形状严格保持 { success, settings, contextWarnings }：被忽略的键
    // （打码值回写 / assistantContext 派生字段）不新增响应字段，只在 validateSettingsPatch
    // 里以 ignored 返回，便于单测断言；改名/加字段会把「保存设置」的客户端契约再分叉一次。
    res.json({
      success: true,
      settings: sanitizeSettings(ensureSettings()),
      contextWarnings,
    });
  });

  return router;
}
