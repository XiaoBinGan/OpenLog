/**
 * 设置的加载时机 —— 「重启后配置变回默认值」的根因回归。
 *
 * 事故：用户配好中转站 `https://relay.example.com/v1`，每次重启服务后都变回
 * Ollama 的 `http://localhost:11434/v1`。DB 里明明是对的。
 *
 * 根因：模块顶层有一句 `applyAcceleratorResourceKeys(ensureSettings()?...)`，
 * 它在 `initDatabase()` 之前执行。那时 `getDb()` 抛错 → `loadSettings()` 返回 null →
 * `settings = defaultSettings` 被永久锁死；等 DB 就绪后 `if (!settings)` 不再进入。
 *
 * 三条约束：
 *   1. ensureSettings 在 DB 未就绪时返回临时副本，不赋值给模块变量
 *   2. 模块顶层不再调用 ensureSettings
 *   3. 首次应用（加速卡键）挪到 initDatabase 里、await initDb() 之后
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC = fs.readFileSync(path.join(process.cwd(), 'server/index.js'), 'utf8');

describe('设置加载时机', () => {
  it('ensureSettings 在 DB 未就绪时不缓存默认值', () => {
    const start = SRC.indexOf('function ensureSettings()');
    const block = SRC.slice(start, start + 1200);
    expect(block, '应有 isDbReady() 判断').toMatch(/if \(!isDbReady\(\)\)/);
    expect(block, '未就绪时返回临时副本，不赋值给 settings').toMatch(/return \{ \.\.\.defaultSettings \};/);
  });

  it('模块顶层不再直接调用 ensureSettings()（那时 DB 还没初始化）', () => {
    // 顶层调用会出现在 app.use 之前、非函数体内
    const beforeAppUse = SRC.slice(0, SRC.indexOf('app.use(createSettingsRouter'));
    // 允许出现在函数体内（缩进的），不允许裸顶层调用
    const topLevelCalls = beforeAppUse
      .split('\n')
      .filter((line) => /^[a-zA-Z_$][\w$.]*\(ensureSettings\(\)/.test(line.trim()) && !line.startsWith(' '));
    expect(topLevelCalls, `顶层不应直接调 ensureSettings：${topLevelCalls.join(' | ')}`).toHaveLength(0);
  });

  it('加速卡键在 initDatabase 里、await initDb() 之后应用', () => {
    const initStart = SRC.indexOf('async function initDatabase()');
    const block = SRC.slice(initStart, initStart + 900);
    expect(block).toContain('await initDb()');
    expect(block).toContain('applyAcceleratorResourceKeys');
    // 顺序：initDb 必须在 applyAcceleratorResourceKeys 之前
    expect(block.indexOf('await initDb()')).toBeLessThan(block.indexOf('applyAcceleratorResourceKeys'));
  });
});
