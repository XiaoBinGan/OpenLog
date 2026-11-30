/**
 * 插件路由注册（扩展点 3/4）—— 商业版加接口而不改 server/index.js。
 *
 * 为什么需要：商业版要加 `/api/enterprise/audit/export` 这类接口。现在的做法是
 * 在 index.js 里再 `app.use(createXRouter(...))` 一行 —— 改开源文件就是 fork。
 *
 * 三条约束（都是踩过的坑换来的）：
 *   1. **挂载点固定在所有开源路由之后、JSON 404 兜底之前**。
 *      v1.7.6 踩过：404 兜底放在 createRemoteRouter 之后，结果单独挂在文件末尾的
 *      GPU 路由全部 404；所以插件路由也必须显式排在 GPU 之后。
 *   2. **前缀只允许 /api/enterprise**：防止插件抢 `/api/logs`、`/api/settings` 这类
 *      已有路由。Express 是按注册顺序匹配的，抢到了就是静默替换，排查成本极高
 *      （docker 的 `/:sourceId/:containerId/:op` 抢过专用路由，就是这么坏的）。
 *   3. **没插件时整条链路是空循环**：`mountPluginRouters` 对空数组什么都不做，
 *      路由表与改动前逐项相等。
 */

/** 插件路由允许的挂载前缀 */
export const PLUGIN_ROUTE_PREFIX = '/api/enterprise';

const mounted = [];

/**
 * 注册一个插件路由。
 * @param {string} mountPath 必须以 /api/enterprise 开头
 * @param {import('express').Router} router
 */
export function registerPluginRouter(mountPath, router) {
  if (typeof mountPath !== 'string' || !mountPath.startsWith(PLUGIN_ROUTE_PREFIX)) {
    throw new Error(
      `插件路由挂载点必须以 ${PLUGIN_ROUTE_PREFIX} 开头（收到 ${mountPath}）—— 不允许占用开源版已有路由`,
    );
  }
  if (!router || typeof router.use !== 'function') {
    throw new Error(`插件路由 ${mountPath} 不是合法的 express Router`);
  }
  if (mounted.some((m) => m.mountPath === mountPath)) {
    throw new Error(`插件路由挂载点重复: ${mountPath}`);
  }
  mounted.push({ mountPath, router });
}

/** 把所有已注册的插件路由挂到 app。空数组时什么都不做。 */
export function mountPluginRouters(app) {
  for (const { mountPath, router } of mounted) {
    app.use(mountPath, router);
  }
  return mounted.length;
}

/** 当前已注册的挂载点（测试与启动日志用） */
export function getPluginRouteMounts() {
  return mounted.map((m) => m.mountPath);
}

/**
 * 引导商业版服务端模块。
 *
 * 开源版：`OPENLOG_ENTERPRISE` 不是 1 → 直接返回，连 import 都不尝试。
 * 商业版：加载私有包，由它调用 registerPluginRouter / registerSettingsSchema。
 *
 * 加载失败只 warn —— 商业模块挂掉不能让开源核心起不来。
 */
export async function bootstrapServerPlugins() {
  if (process.env.OPENLOG_ENTERPRISE !== '1') return false;
  try {
    // 变量 specifier：开源版构建/运行时不需要解析这个包
    const specifier = '@openlog/enterprise-server';
    const mod = await import(/* webpackIgnore: true */ specifier);
    const register = mod?.registerPlugin ?? mod?.default;
    if (typeof register === 'function') {
      await register({ registerRouter: registerPluginRouter, registerSettingsSchema: mod.registerSettingsSchema });
    }
    return true;
  } catch (err) {
    console.warn(`[plugins] 商业版服务端模块加载失败，按开源版继续运行：${err?.message || err}`);
    return false;
  }
}

/** 测试用：清空注册表 */
export function __resetPluginRoutersForTests() {
  mounted.length = 0;
}

/* ══════════════════════════════════════════════════════════════
 * 钩子（扩展点 4/4）—— 商业版挂行为（审计 / RBAC / 指标），不改热路径代码
 *
 * 与路由/schema 不同，钩子挂在**热路径**上（saveLog 每条日志都走），所以：
 *   1. 没注册钩子时 `emitHook` 只做一次 Map.get + 长度判断（纳秒级）；
 *   2. **每个钩子独立 try/catch** —— 一个插件抛错不能让日志采集停摆；
 *   3. 同步钩子不允许返回 Promise（防止有人在这里 await 大查询把采集拖慢），
 *      需要异步就注册 `emitHookAsync` 那类，由调用方显式决定在哪让出。
 * ══════════════════════════════════════════════════════════════ */

/** 当前支持的钩子名（枚举，防止拼错后静默不触发） */
export const HOOK_NAMES = Object.freeze([
  'logIngested',   // (log, source) —— 日志进入内存缓冲后
  'alertRaised',   // (alerts, ctx) —— 容量告警产生后（只读，改不了告警本身）
]);

const hooks = new Map();

/**
 * 注册一个钩子。
 * @param {string} name HOOK_NAMES 之一
 * @param {(…args: any[]) => void} fn 同步函数；返回 Promise 会被 warn 并忽略
 */
export function registerHook(name, fn) {
  if (!HOOK_NAMES.includes(name)) {
    throw new Error(`未知钩子: ${name}（可选: ${HOOK_NAMES.join(' / ')}）`);
  }
  if (typeof fn !== 'function') {
    throw new Error(`钩子 ${name} 的处理函数必须是函数`);
  }
  const list = hooks.get(name);
  if (list) list.push(fn);
  else hooks.set(name, [fn]);
}

/**
 * 同步触发（fire-and-forget）。
 *
 * 返回值恒为 undefined —— 钩子的语义是「通知」，不是「拦截」。
 * 需要拦截（比如 RBAC 拒绝请求）应该用路由中间件，而不是钩子。
 */
export function emitHook(name, ...args) {
  const list = hooks.get(name);
  if (!list || list.length === 0) return;   // 零插件时的路径：一次 Map.get
  for (const fn of list) {
    try {
      const ret = fn(...args);
      if (ret && typeof ret.then === 'function') {
        // 不让它变成未处理的 rejection，也不 block 调用方
        ret.then(undefined, (err) => {
          console.warn(`[plugins] 钩子 ${name} 异步失败（已忽略）：${err?.message || err}`);
        });
        console.warn(`[plugins] 钩子 ${name} 返回了 Promise —— 热路径钩子必须是同步的，已忽略其结果`);
      }
    } catch (err) {
      // 关键：插件崩了不能影响主流程（日志采集、告警计算）
      console.warn(`[plugins] 钩子 ${name} 执行失败（已隔离）：${err?.message || err}`);
    }
  }
}

/** 已注册的钩子名（测试与启动日志用） */
export function getRegisteredHooks() {
  return [...hooks.entries()].filter(([, list]) => list.length > 0).map(([name]) => name);
}

/** 测试用：清空钩子 */
export function __resetHooksForTests() {
  hooks.clear();
}
