/**
 * 插件页面注册表 —— 开源版与商业版共用的一条扩展点。
 *
 * 为什么需要：商业版（多租户 / 审计导出 / 值班编排 / SLO）要加页面，但**不能改开源核心**，
 * 否则每次开源版更新都要手工 merge（那就退化成 fork 了）。
 *
 * 设计约束：
 *   1. **没有插件时行为与改动前完全等价** —— 空数组意味着 0 个路由、0 个侧栏项，
 *      App.tsx / Layout.tsx 走的是原来的分支，连代码都不进；
 *   2. **插件页必须自带懒加载** —— 注册表不 import 任何企业组件，避免把私有代码
 *      拖进开源 bundle；组件由插件自己在注册时用 `lazy()` 包好；
 *   3. **路径前缀受限** —— 只允许注册在 `/enterprise` 下，防止插件抢占 `/logs`、`/infra`
 *      这类已有路由（Express 那边就出过「通用 :op 抢专用路由」的坑）。
 */
import { useSyncExternalStore, type ComponentType } from 'react';

export interface PluginPage {
  /** 必须是 `/enterprise/...`，见 ALLOWED_PREFIX */
  path: string;
  /** 侧栏文案（中文） */
  label: string;
  /** 侧栏图标组件（lucide 图标，或插件自带的） */
  icon: ComponentType<{ className?: string }>;
  /** 已用 lazy() 包裹的页面组件 —— 注册表不负责加载，只负责挂载 */
  component: ComponentType;
}

const ALLOWED_PREFIX = '/enterprise';

let pages: PluginPage[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

/**
 * 注册插件页面。
 *
 * 非法路径直接抛错（启动期就失败），而不是静默忽略 —— 一个注册错路径的插件
 * 如果被静默吞掉，排查成本远高于直接崩。
 */
export function registerPluginPages(next: PluginPage[]): void {
  if (!Array.isArray(next) || next.length === 0) return;
  const accepted: PluginPage[] = [];
  for (const page of next) {
    if (!page || typeof page.path !== 'string') continue;
    if (!page.path.startsWith(ALLOWED_PREFIX + '/') && page.path !== ALLOWED_PREFIX) {
      throw new Error(
        `插件页面路径必须以 ${ALLOWED_PREFIX} 开头（收到 ${page.path}）—— 不允许占用开源版已有路由`,
      );
    }
    if (!page.label || !page.component) continue;
    if (pages.some((p) => p.path === page.path)) continue;
    accepted.push(page);
  }
  if (accepted.length === 0) return;
  pages = [...pages, ...accepted];
  emit();
}

export function getPluginPages(): readonly PluginPage[] {
  return pages;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * 侧栏与路由读它。用 useSyncExternalStore 而不是一次性读：
 * 注册可能发生在首帧之后（比如插件异步初始化），那时界面需要跟着更新。
 */
export function usePluginPages(): readonly PluginPage[] {
  return useSyncExternalStore(subscribe, getPluginPages, getPluginPages);
}

/** 测试用：清空注册表 */
export function __resetPluginPagesForTests(): void {
  pages = [];
  emit();
}

export { ALLOWED_PREFIX as PLUGIN_PATH_PREFIX };
