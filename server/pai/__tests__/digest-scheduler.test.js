/**
 * 日报定时推送。
 *
 * 这块最容易出的错不是「不会发」，而是「发重了」和「算错时区」——
 * 一个每天准时轰炸群、或者永远在 UTC 时间（凌晨）发的日报，很快就没人看了。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../attribution-live.js', () => ({ getAttribution: vi.fn() }));
vi.mock('../policy.js', async (orig) => {
  const real = await orig();
  return { ...real, classifyWaste: vi.fn(() => ({ enabled: true, level: 'alert', items: [{ workloadId: 'x' }], counts: { critical: 0, alert: 1, warn: 0 }, idleCards: 4, affectedUsers: [{ userName: '王骁', idleCards: 4, level: 'alert' }], policy: real.DEFAULT_POLICY })) };
});

const QUIET = { log: () => {}, warn: () => {} };

describe('createDigestScheduler', () => {
  let dir;
  let live;
  let schedulerModule;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pai-digest-'));
    vi.resetModules();
    live = await import('../attribution-live.js');
    schedulerModule = await import('../digest-scheduler.js');
    live.getAttribution.mockResolvedValue({
      ok: true, window: { endTime: 'now' }, cached: false,
      allocatedCards: 91, totalCards: 96, utilizationPercent: 69.6,
      waste: { zeroUtilCards: 13 }, summary: { sampledCards: 91 },
    });
  });

  afterEach(() => {
    delete process.env.OPENLOG_PAI_DIGEST_WEBHOOK;
    delete process.env.OPENLOG_PAI_DIGEST_HOUR;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    vi.restoreAllMocks();
  });

  it('未配置 webhook 时只生成不推送，但仍记录「今天跑过」', async () => {
    const s = schedulerModule.createDigestScheduler({ dataDir: dir, logger: QUIET });
    const r = await s.runOnce({ force: true });
    expect(r.ok).toBe(true);
    expect(r.sent).toBe(false);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'pai-digest-last-sent.json'), 'utf8'));
    expect(state.ymd).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(state.sent).toBe(false);
  });

  it('同一天第二次调用直接跳过（不重复轰炸）', async () => {
    const s = schedulerModule.createDigestScheduler({ dataDir: dir, logger: QUIET });
    await s.runOnce({ force: true });
    const second = await s.runOnce();
    expect(second.skipped).toBe(true);
    expect(second.reason).toContain('今天已发过');
  });

  it('force 可以绕过「今天已发过」', async () => {
    const s = schedulerModule.createDigestScheduler({ dataDir: dir, logger: QUIET });
    await s.runOnce({ force: true });
    const again = await s.runOnce({ force: true });
    expect(again.skipped).toBeUndefined();
    expect(again.ok).toBe(true);
  });

  it('未到触发小时时跳过（默认 9 点，北京时间）', async () => {
    // 把触发小时设成一个和当前北京时间不相等的小时
    const beijingHour = new Date(Date.now() + 8 * 3600_000).getUTCHours();
    process.env.OPENLOG_PAI_DIGEST_HOUR = String((beijingHour + 5) % 24);
    const s = schedulerModule.createDigestScheduler({ dataDir: dir, logger: QUIET });
    const r = await s.runOnce();
    expect(r.skipped).toBe(true);
    expect(r.reason).toContain('未到');
  });

  it('配了 webhook 时按 markdown 推送，并同时带飞书与钉钉两套字段', async () => {
    process.env.OPENLOG_PAI_DIGEST_WEBHOOK = 'https://example.com/hook';
    const bodies = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response('{"ok":true}', { status: 200 });
    });
    const s = schedulerModule.createDigestScheduler({ dataDir: dir, logger: QUIET });
    const r = await s.runOnce({ force: true });
    expect(r.sent).toBe(true);
    expect(bodies[0].msg_type).toBe('text');            // 飞书
    expect(bodies[0].content.text).toContain('PAI 算力日报');
    expect(bodies[0].msgtype).toBe('markdown');         // 钉钉 / 企微
    expect(bodies[0].markdown.text).toContain('闲置');
  });

  it('推送失败不抛错，只记录（不阻塞下一轮）', async () => {
    process.env.OPENLOG_PAI_DIGEST_WEBHOOK = 'https://example.com/hook';
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));
    const s = schedulerModule.createDigestScheduler({ dataDir: dir, logger: QUIET });
    const r = await s.runOnce({ force: true });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('ECONNREFUSED');
  });

  it('归因失败时不写「今天已发」标记（下一分钟还会再试）', async () => {
    live.getAttribution.mockResolvedValue({ ok: false, error: '网络错误' });
    const s = schedulerModule.createDigestScheduler({ dataDir: dir, logger: QUIET });
    const r = await s.runOnce({ force: true });
    expect(r.ok).toBe(false);
    expect(fs.existsSync(path.join(dir, 'pai-digest-last-sent.json'))).toBe(false);
  });

  it('start/stop 幂等', () => {
    const s = schedulerModule.createDigestScheduler({ dataDir: dir, logger: QUIET });
    s.start(); s.start();
    s.stop(); s.stop();
    expect(true).toBe(true);   // 不抛错即通过
  });
});
