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
