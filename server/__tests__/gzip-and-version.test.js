/**
 * gzip 与版本可观测（P2-2 / P3-2）。
 *
 * 两条都是「错了不会报错、只会变慢或说不清」的类型：
 *   · SSE 被 gzip 缓冲 → 助手从逐字输出退化成「全部生成完才出现」，接口仍 200；
 *   · 没有 /api/version → 线上跑的是哪一版只能靠 docker inspect + 记忆。
 * 所以这里把判定函数抽出来直接断言，而不是只看「首页能打开」。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const { shouldCompress, SSE_PATH_PREFIXES, APP_VERSION, APP_COMMIT } = await import('../runtime-info.js');

const fakeRes = (contentType) => ({
  getHeader: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : undefined),
});

describe('shouldCompress —— gzip 的边界', () => {
  it('SSE 端点一律不压（压了就不是流式了）', () => {
    for (const prefix of SSE_PATH_PREFIXES) {
      expect(shouldCompress({ url: `${prefix}/xyz` }, fakeRes('text/event-stream')), prefix).toBe(false);
    }
    expect(shouldCompress({ url: '/api/chat' }, fakeRes('application/json'))).toBe(false);
  });

  it('已经是 text/event-stream 的响应不压（URL 认不出来时的兜底）', () => {
    expect(shouldCompress({ url: '/api/anything' }, fakeRes('text/event-stream; charset=utf-8'))).toBe(false);
  });

  it('普通 JSON / 静态资源照常压', () => {
    expect(shouldCompress({ url: '/api/logs?limit=10' }, fakeRes('application/json'))).toBe(true);
    expect(shouldCompress({ url: '/assets/index-abc.js' }, fakeRes('application/javascript'))).toBe(true);
  });
});

describe('/api/version —— 线上版本可自证', () => {
  const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf8'));

  it('版本号取自 package.json（跟着镜像走，不手写）', () => {
    expect(APP_VERSION).toBe(pkg.version);
  });

  it('commit 允许构建期注入；未注入时为 null 而不是空串', () => {
    expect(APP_COMMIT === null || /^[0-9a-f]{7,40}$/.test(APP_COMMIT)).toBe(true);
  });
});
