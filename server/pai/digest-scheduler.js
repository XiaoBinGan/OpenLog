/**
 * 日报定时推送。
 *
 * 设计取舍：
 *   · **不用 cron 库**：只需要「每天某个钟点跑一次」，一个 setInterval + 时间比较就够，
 *     引一个依赖不值得。
 *   · **按「北京时间 09:00」触发，不按 UTC**：这是给人看的日报，要落在上班时间。
 *   · **进程内去重**：记录上次发送的日期，同一天不会重复发（重启后也不会 —— 日期落盘）。
 *   · **失败不崩**：推送失败只记日志，下一分钟不会重试轰炸（等到明天）。
 *
 * 环境变量：
 *   OPENLOG_PAI_DIGEST_WEBHOOK   推送地址（飞书/钉钉/企微），不配则不推，只打日志
 *   OPENLOG_PAI_DIGEST_HOUR      触发小时（北京时间，默认 9）
 *   OPENLOG_PAI_DIGEST_QUOTA     配额 ID（默认 quota-default）
 *   OPENLOG_PAI_DIGEST_REGION    区域（默认 cn-wulanchabu）
 */

import fs from 'node:fs';
import path from 'node:path';
import { getAttribution } from './attribution-live.js';
import { classifyWaste, normalizePolicy, DEFAULT_POLICY } from './policy.js';
import { buildDailyDigest, consoleUrlFor, beijingTime } from './digest.js';

const CHECK_INTERVAL_MS = 60_000;   // 每分钟看一眼「到点了没」

/** 北京时间的「今天」与「小时」 */
function beijingNow(now = new Date()) {
  const d = new Date(now.getTime() + 8 * 3600_000);
  const ymd = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  return { ymd, hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

export function createDigestScheduler({ dataDir, logger = console } = {}) {
  const dir = dataDir || process.env.OPENLOG_DATA_DIR || path.join(process.cwd(), 'data');
  const stateFile = path.join(dir, 'pai-digest-last-sent.json');
  const policyFile = path.join(dir, 'pai-policy.json');

  let timer = null;
  let running = false;

  const readJson = (f, fallback) => {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
  };
  const writeJson = (f, v) => {
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2), 'utf8'); } catch { /* 落盘失败不致命 */ }
  };

  const webhook = () => process.env.OPENLOG_PAI_DIGEST_WEBHOOK || '';
  const triggerHour = () => {
    const h = Number(process.env.OPENLOG_PAI_DIGEST_HOUR);
    return Number.isFinite(h) && h >= 0 && h <= 23 ? h : 9;
  };
  const quotaId = () => process.env.OPENLOG_PAI_DIGEST_QUOTA || 'quota-default';
  const regionId = () => process.env.OPENLOG_PAI_DIGEST_REGION || 'cn-wulanchabu';

  /** 跑一次：生成 + 推送。返回结果便于手动触发时复用它。 */
  async function runOnce({ force = false } = {}) {
    const { ymd, hour } = beijingNow();
    const last = readJson(stateFile, {});

    if (!force && last.ymd === ymd) return { skipped: true, reason: '今天已发过' };
    if (!force && hour !== triggerHour()) return { skipped: true, reason: `未到 ${triggerHour()} 点（当前 ${hour} 点）` };

    const attr = await getAttribution({ quotaId: quotaId(), regionId: regionId(), windowMinutes: 60 });
    if (!attr.ok) {
      logger.warn?.(`[PAI日报] 归因失败：${attr.error}`);
      return { ok: false, error: attr.error };
    }

    const policy = normalizePolicy(readJson(policyFile, DEFAULT_POLICY));
    const classification = classifyWaste(attr, policy);
    const digest = buildDailyDigest({
      classification,
      quotaId: quotaId(),
      regionId: regionId(),
      consoleUrl: consoleUrlFor({ regionId: regionId(), workspaceId: '200001', quotaId: quotaId() }),
    });

    const url = webhook();
    if (!url) {
      logger.log?.(`[PAI日报] 未配置 OPENLOG_PAI_DIGEST_WEBHOOK，只生成不推送（${digest.level}，闲置 ${classification.idleCards} 卡）`);
      writeJson(stateFile, { ymd, at: beijingTime(), level: digest.level, sent: false });
      return { ok: true, sent: false, level: digest.level, idleCards: classification.idleCards };
    }

    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          msg_type: 'text', content: { text: digest.markdown },
          msgtype: 'markdown', markdown: { title: digest.title, text: digest.markdown },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      writeJson(stateFile, { ymd, at: beijingTime(), level: digest.level, sent: r.ok, status: r.status });
      if (!r.ok) logger.warn?.(`[PAI日报] 推送返回 HTTP ${r.status}`);
      return { ok: r.ok, sent: r.ok, level: digest.level, idleCards: classification.idleCards, status: r.status };
    } catch (err) {
      writeJson(stateFile, { ymd, at: beijingTime(), level: digest.level, sent: false, error: String(err?.message || err) });
      logger.warn?.(`[PAI日报] 推送失败：${err?.message || err}`);
      return { ok: false, sent: false, error: String(err?.message || err) };
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(async () => {
      if (running) return;         // 上一轮还没跑完，跳过（避免慢网络下堆积）
      running = true;
      try { await runOnce(); } catch (err) { logger.warn?.(`[PAI日报] 定时任务异常：${err?.message || err}`); } finally { running = false; }
    }, CHECK_INTERVAL_MS);
    timer.unref?.();               // 不阻止进程退出
    logger.log?.('[PAI日报] 定时推送已启动（每分钟检查，到点才发）');
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  return { start, stop, runOnce };
}
