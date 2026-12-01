/**
 * DSW 闲置保护审计（纯函数）。
 *
 * 核心区分：**「在闲置」不等于「需要干预」**。
 * 真正该报警的是「闲置了却没有保护机制」—— 阿里云的 IdleInstanceCuller
 * 就是那个机制，它没配（或配得形同虚设）才是浪费持续一整天的原因。
 *
 * 测试数据取自 243 那份 PAI 报告的形态（21 张卡全天 0%，由 5 个 DSW 占用）。
 */
import { describe, it, expect } from 'vitest';
import {
  auditInstanceProtection,
  normalizeCuller,
  summarizeProtection,
  TERMINAL_MAX_IDLE_MINUTES,
} from '../audit.js';

const culler = (over = {}) => ({
  MaxIdleTimeInMinutes: 120,
  CpuPercentThreshold: 20,
  GpuPercentThreshold: 10,
  IdleTimeInMinutes: 0,
  ...over,
});

describe('normalizeCuller', () => {
  it('读 PascalCase 与 camelCase 两种命名', () => {
    expect(normalizeCuller(culler())).toMatchObject({ maxIdleMinutes: 120, cpuThreshold: 20, gpuThreshold: 10 });
    expect(normalizeCuller({ maxIdleTimeInMinutes: 60, cpuPercentThreshold: 5, gpuPercentThreshold: 5 }))
      .toMatchObject({ maxIdleMinutes: 60, cpuThreshold: 5, gpuThreshold: 5 });
  });

  it('未配置（缺 maxIdleTimeInMinutes / 为 0 / 非法）→ null', () => {
    expect(normalizeCuller(null)).toBeNull();
    expect(normalizeCuller({})).toBeNull();
    expect(normalizeCuller({ MaxIdleTimeInMinutes: 0 })).toBeNull();
    expect(normalizeCuller({ MaxIdleTimeInMinutes: 'abc' })).toBeNull();
  });
});

describe('auditInstanceProtection', () => {
  it('没配 culler → unprotected（最严重：闲置多久都不会停）', () => {
    const r = auditInstanceProtection({ instanceId: 'dsw-7gcttfynhtzlw1sx95', culler: null });
    expect(r.state).toBe('unprotected');
    expect(r.reasons[0]).toContain('闲置多久都不会被释放');
    expect(r.suggestion).toContain('120 分钟');
  });

  it('配了但 24 小时才停 → weak（形同虚设，正是报告里 1440 分钟全零的直接原因）', () => {
    const r = auditInstanceProtection({
      instanceId: 'dsw-x',
      culler: culler({ MaxIdleTimeInMinutes: 1440 }),
    });
    expect(r.state).toBe('weak');
    expect(r.reasons[0]).toContain('1440');
    expect(TERMINAL_MAX_IDLE_MINUTES).toBe(240);
  });

  it('GPU 阈值过低（1%）→ weak（几乎不会触发）', () => {
    const r = auditInstanceProtection({ instanceId: 'x', culler: culler({ GpuPercentThreshold: 1 }) });
    expect(r.state).toBe('weak');
    expect(r.reasons.join(' ')).toContain('GPU 阈值');
  });

  it('CPU/GPU 阈值都是 0 → weak（永远不会判定闲置）', () => {
    const r = auditInstanceProtection({
      instanceId: 'x',
      culler: culler({ CpuPercentThreshold: 0, GpuPercentThreshold: 0 }),
    });
    expect(r.state).toBe('weak');
    expect(r.reasons.join(' ')).toContain('永远不会判定为闲置');
  });

  it('配置合理 → protected，没有建议', () => {
    const r = auditInstanceProtection({ instanceId: 'x', culler: culler() });
    expect(r.state).toBe('protected');
    expect(r.reasons).toEqual([]);
    expect(r.suggestion).toBeNull();
  });
});

describe('summarizeProtection', () => {
  it('按报告形态汇总：5 个 DSW 里 3 个没保护', () => {
    const report = [
      { instanceId: 'dsw-7gcttfynhtzlw1sx95', culler: null },                                  // 4 卡 1440/1440
      { instanceId: 'dsw-m982339nwq5h7pbcn8', culler: null },                                  // 8 卡 1440/1440
      { instanceId: 'dsw-sg7pbxhmgns2sfamq6', culler: null },                                  // 1 卡 1440/1440
      { instanceId: 'dsw-7st8lquuq83ssosu47', culler: culler() },                              // 4 卡 428/1440（有人在用）
      { instanceId: 'dsw-q8gsoyhqvaceqjlgsc', culler: culler({ MaxIdleTimeInMinutes: 1440 }) }, // 2 卡 1328/1440
    ];
    const { counts, items } = summarizeProtection(report);
    expect(counts).toEqual({ total: 5, unprotected: 3, weak: 1, protected: 1 });
    expect(items.filter((i) => i.state === 'unprotected').map((i) => i.instanceId))
      .toEqual(['dsw-7gcttfynhtzlw1sx95', 'dsw-m982339nwq5h7pbcn8', 'dsw-sg7pbxhmgns2sfamq6']);
  });

  it('空输入 / 非数组不炸', () => {
    expect(summarizeProtection([]).counts).toEqual({ total: 0, unprotected: 0, weak: 0, protected: 0 });
    expect(summarizeProtection(null).counts.total).toBe(0);
  });
});
