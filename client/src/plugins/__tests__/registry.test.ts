/**
 * 插件页面注册表（扩展点 1/4）—— 商业版加页面而不改开源核心的那条缝。
 *
 * 测试重点不是「注册能成功」，而是：
 *   1. 没插件时注册表为空 → App/Layout 走原分支；
 *   2. 插件抢不到开源路由（路径前缀硬约束）；
 *   3. 注册失败不会留下半成品。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { Activity } from 'lucide-react';
import {
  registerPluginPages,
  getPluginPages,
  __resetPluginPagesForTests,
  PLUGIN_PATH_PREFIX,
  type PluginPage,
} from '../registry';

const Fake = () => null;
const page = (path: string, label = '审计'): PluginPage => ({ path, label, icon: Activity, component: Fake });

afterEach(() => __resetPluginPagesForTests());

describe('插件页面注册', () => {
  it('空注册表 → 空数组（App/Layout 不进插件分支）', () => {
    expect(getPluginPages()).toEqual([]);
  });

  it('注册后按注册顺序读出', () => {
    registerPluginPages([page('/enterprise/audit', '审计'), page('/enterprise/slo', 'SLO')]);
    expect(getPluginPages().map((p) => p.path)).toEqual(['/enterprise/audit', '/enterprise/slo']);
  });

  it('路径必须在 /enterprise 下 —— 抢开源路由直接抛错且不落半个注册', () => {
    expect(PLUGIN_PATH_PREFIX).toBe('/enterprise');
    expect(() => registerPluginPages([page('/logs')])).toThrow(/必须以 \/enterprise 开头/);
    expect(() => registerPluginPages([page('/infra')])).toThrow();
    expect(getPluginPages()).toEqual([]);
  });

  it('/enterprise 本身与子路径都合法', () => {
    registerPluginPages([page('/enterprise'), page('/enterprise/audit')]);
    expect(getPluginPages()).toHaveLength(2);
  });

  it('同路径重复注册被忽略（幂等，重复初始化不会出两个侧栏项）', () => {
    registerPluginPages([page('/enterprise/audit')]);
    registerPluginPages([page('/enterprise/audit', '审计（重复）')]);
    expect(getPluginPages()).toHaveLength(1);
    expect(getPluginPages()[0].label).toBe('审计');
  });

  it('缺 label / component 的项被跳过', () => {
    registerPluginPages([
      { path: '/enterprise/a', label: '', icon: Activity, component: Fake },
      { path: '/enterprise/b', label: 'B', icon: Activity, component: undefined as never },
      page('/enterprise/c'),
    ]);
    expect(getPluginPages().map((p) => p.path)).toEqual(['/enterprise/c']);
  });

  it('空数组 / 非数组调用是空操作', () => {
    registerPluginPages([]);
    registerPluginPages(undefined as never);
    expect(getPluginPages()).toEqual([]);
  });
});

describe('核心路由不被插件占用', () => {
  /** 与 client/src/App.tsx 的 <Route path> 一一对应；改 App 路由要同步这里 */
  const CORE_ROUTES = [
    '', 'dashboard', 'logs', 'remote', 'docker', 'k8s', 'infra',
    'analytics', 'analysis-history', 'assistant', 'skills',
    'monitor', 'gpu', 'settings',
  ];

  it('核心路由 14 条，且没有一条落在 /enterprise 前缀下', () => {
    expect(CORE_ROUTES).toHaveLength(14);
    expect(CORE_ROUTES.filter((r) => ('/' + r).startsWith(PLUGIN_PATH_PREFIX))).toEqual([]);
  });

  it('逐条验证插件抢不走：每一条核心路径注册都会抛错', () => {
    for (const route of CORE_ROUTES.filter(Boolean)) {
      expect(() => registerPluginPages([page('/' + route)])).toThrow();
    }
    expect(getPluginPages()).toEqual([]);
  });
});
