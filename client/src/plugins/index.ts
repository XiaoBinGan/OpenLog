/**
 * 插件引导：开源版这里什么都不做。
 *
 * 商业版构建时通过 `VITE_OPENLOG_ENTERPRISE=1` + Vite alias 把
 * `@openlog/enterprise-client` 指向私有包；开源版构建时这个常量被静态替换成 `'0'`，
 * 整个 `if` 分支连同 dynamic import 一起被 tree-shake —— 产物里不会出现对私有包的引用，
 * 也不会在 vite build 阶段因为「解析不到这个模块」而失败。
 */
import { registerPluginPages, type PluginPage } from './registry';

export const ENTERPRISE_BUILD = import.meta.env.VITE_OPENLOG_ENTERPRISE === '1';

export interface PluginHost {
  registerPages: (pages: PluginPage[]) => void;
}

export async function bootstrapPlugins(): Promise<void> {
  if (!ENTERPRISE_BUILD) return;
  try {
    // 变量路径 + @vite-ignore：只在商业版构建时才需要解析这个包
    const specifier = '@openlog/enterprise-client';
    const mod: { registerPlugin?: (host: PluginHost) => void } = await import(/* @vite-ignore */ specifier);
    mod.registerPlugin?.({ registerPages: registerPluginPages });
  } catch (err) {
    // 插件加载失败不能挡住主界面：开源核心必须照常可用
    console.warn('[plugins] 商业版插件加载失败，按开源版继续运行：', err);
  }
}

export { registerPluginPages, getPluginPages, usePluginPages } from './registry';
export type { PluginPage } from './registry';
