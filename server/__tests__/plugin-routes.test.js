/**
 * 插件路由注册（扩展点 3/4）—— 商业版加接口而不改 server/index.js。
 *
 * 重点：
 *   1. 前缀硬约束（防抢开源路由 —— docker 的 `:op` 抢过专用路由，就是这么坏的）；
 *   2. 空注册表时 mountPluginRouters 什么都不做（路由表等价）；
 *   3. 挂载顺序：插件路由能命中，且不影响已有路由；未注册路径仍走 404 JSON；
 *   4. 商业模块加载失败不拖垮开源核心。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import {
  registerPluginRouter,
  mountPluginRouters,
  getPluginRouteMounts,
  __resetPluginRoutersForTests,
  PLUGIN_ROUTE_PREFIX,
} from '../plugins.js';

function makeRouter(path, payload) {
  const r = express.Router();
  r.get(path, (req, res) => res.json(payload));
  return r;
}

async function startApp({ withPlugin = false } = {}) {
  const app = express();
  // 模拟开源路由（先挂）
  app.use('/api/logs', makeRouter('/probe', { core: 'logs' }));
  // 插件路由（后挂）
  if (withPlugin) mountPluginRouters(app);
  // JSON 404 兜底（最后）
  app.use((req, res) => res.status(404).json({ error: '接口不存在', code: 'NOT_FOUND' }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

beforeEach(() => __resetPluginRoutersForTests());
afterEach(() => __resetPluginRoutersForTests());

describe('插件路由注册', () => {
  it('前缀必须是 /api/enterprise —— 抢开源前缀直接抛错', () => {
    expect(PLUGIN_ROUTE_PREFIX).toBe('/api/enterprise');
    expect(() => registerPluginRouter('/api/logs', makeRouter('/x', {}))).toThrow(/必须以 \/api\/enterprise 开头/);
    expect(() => registerPluginRouter('/api/settings', makeRouter('/x', {}))).toThrow();
    expect(getPluginRouteMounts()).toEqual([]);
  });

  it('非法 router 抛错', () => {
    expect(() => registerPluginRouter('/api/enterprise/audit', null)).toThrow(/不是合法的 express Router/);
  });

  it('同挂载点重复注册抛错（避免同一路径被挂两次）', () => {
    registerPluginRouter('/api/enterprise/audit', makeRouter('/x', {}));
    expect(() => registerPluginRouter('/api/enterprise/audit', makeRouter('/x', {}))).toThrow(/重复/);
  });

  it('空注册表 → mountPluginRouters 返回 0，路由表与改动前一致', async () => {
    const app = express();
    app.use('/api/logs', makeRouter('/probe', { core: 'logs' }));
    expect(mountPluginRouters(app)).toBe(0);
    app.use((req, res) => res.status(404).json({ error: '接口不存在', code: 'NOT_FOUND' }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    expect(await (await fetch(`${base}/api/logs/probe`)).json()).toEqual({ core: 'logs' });
    const miss = await fetch(`${base}/api/enterprise/audit/export`);
    expect(miss.status).toBe(404);
    expect((await miss.json()).code).toBe('NOT_FOUND');
    await new Promise((r) => server.close(r));
  });
});

describe('挂载后', () => {
  it('插件路由能命中，开源路由不受影响，未注册路径仍 404 JSON', async () => {
    registerPluginRouter('/api/enterprise/audit', makeRouter('/export', { rows: 3 }));
    const h = await startApp({ withPlugin: true });

    const plugin = await fetch(`${h.base}/api/enterprise/audit/export`);
    expect(plugin.status).toBe(200);
    expect(await plugin.json()).toEqual({ rows: 3 });

    const core = await fetch(`${h.base}/api/logs/probe`);
    expect(await core.json()).toEqual({ core: 'logs' });

    const miss = await fetch(`${h.base}/api/enterprise/unknown`);
    expect(miss.status).toBe(404);
    expect((await miss.json()).code).toBe('NOT_FOUND');

    await h.close();
  });

  it('多个插件路由组按注册顺序挂载', async () => {
    registerPluginRouter('/api/enterprise/a', makeRouter('/x', { n: 'a' }));
    registerPluginRouter('/api/enterprise/b', makeRouter('/x', { n: 'b' }));
    const app = express();
    expect(mountPluginRouters(app)).toBe(2);
    expect(getPluginRouteMounts()).toEqual(['/api/enterprise/a', '/api/enterprise/b']);
  });
});

describe('商业模块引导', () => {
  it('OPENLOG_ENTERPRISE 不是 1 → 直接返回 false，不尝试 import', async () => {
    const { bootstrapServerPlugins } = await import('../plugins.js');
    const prev = process.env.OPENLOG_ENTERPRISE;
    delete process.env.OPENLOG_ENTERPRISE;
    try {
      expect(await bootstrapServerPlugins()).toBe(false);
    } finally {
      if (prev !== undefined) process.env.OPENLOG_ENTERPRISE = prev;
    }
  });

  it('OPENLOG_ENTERPRISE=1 但私有包不存在 → 只 warn，返回 false，不抛', async () => {
    const { bootstrapServerPlugins } = await import('../plugins.js');
    const prev = process.env.OPENLOG_ENTERPRISE;
    process.env.OPENLOG_ENTERPRISE = '1';
    try {
      expect(await bootstrapServerPlugins()).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.OPENLOG_ENTERPRISE;
      else process.env.OPENLOG_ENTERPRISE = prev;
    }
  });
});
