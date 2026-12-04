/**
 * 实例管控接口的完整性。
 *
 * 用户的要求是「可以提示没权限，但功能必须都有」——所以这里守两件事：
 *   1. 每个操作入口都被暴露（不是等有权限了再加，而是先都有）
 *   2. 没权限时返回结构化缺口（permission.action），而不是 500 或静默空
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC = fs.readFileSync(path.join(process.cwd(), 'server/routes/cloud.js'), 'utf8');

describe('实例管控 · 功能齐全', () => {
  const routes = [
    ['GET', '/api/cloud/aliyun/instances/:id'],
    ['GET', '/api/cloud/aliyun/instances/:id/culler'],
    ['PUT', '/api/cloud/aliyun/instances/:id/culler'],
    ['DELETE', '/api/cloud/aliyun/instances/:id/culler'],
    ['PUT', '/api/cloud/aliyun/instances/:id/shutdown-timer'],
    ['DELETE', '/api/cloud/aliyun/instances/:id/shutdown-timer'],
    ['POST', '/api/cloud/aliyun/instances/:id/preview'],
    ['POST', '/api/cloud/aliyun/instances/:id/action'],
    ['POST', '/api/cloud/aliyun/instances/batch'],
    ['GET', '/api/cloud/aliyun/instances-statistics'],
  ];

  it.each(routes)('%s %s 已暴露', (method, p) => {
    const re = new RegExp(`router\\.${method.toLowerCase()}\\('${p.replace(/[/:]/g, (m) => (m === ':' ? ':' : '\\/'))}`);
    expect(SRC).toMatch(new RegExp(`router\\.${method.toLowerCase()}\\('${p.replace(/\//g, '\\/')}'`));
  });

  it('详情接口汇总权限缺口而不是直接失败', () => {
    expect(SRC).toContain('gaps');
    expect(SRC).toContain('explainPermission');
  });

  it('culler 写入支持 dryRun（没权限也能预览将要发出的请求）', () => {
    expect(SRC).toMatch(/createIdleInstanceCuller\(dryRun/);
    expect(SRC).toMatch(/deleteIdleInstanceCuller\(dryRun/);
  });

  it('批量操作逐个汇报成败，不因一个失败就中断', () => {
    expect(SRC).toContain('succeeded');
    expect(SRC).toContain('failed');
    expect(SRC).toMatch(/for \(const instanceId of ids\)/);
  });

  it('批量上限 50（避免一次点太多把上游打爆）', () => {
    expect(SRC).toMatch(/ids\.length > 50/);
  });

  it('定时关机要求 dueTime，缺失时明确报错', () => {
    expect(SRC).toMatch(/dueTime 必填/);
  });
});
