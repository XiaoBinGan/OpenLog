/**
 * 算力腾挪求解器 —— 用**报告里的真实数据**做回归。
 *
 * 报告结论（第 2.1 节）：
 *   · 只释放 4 卡的 AICAD img2cad → 队列第 2 位（8 卡）具备出队条件
 *   · 队首 32 卡任务即使全释放（19 张）仍排队
 *   · 第 3 位 16 卡任务单台最多空出 11 张 → 仍排队
 *
 * 如果这个函数算不出这三条，方案就是错的；算得出来，剩下的只是接线。
 */
import { describe, it, expect } from 'vitest';
import { solveQueue, summarizeWaste } from '../solver.js';

/** 报告第 1 节的节点余量（10:30 复核） */
const NODES = [
  { node: 'be885koid7-0', freeCards: 2, freeCpu: 82, freeMemGiB: 852 },
  { node: '1qicimbsg8-0', freeCards: 4, freeCpu: 28, freeMemGiB: 64 },
  { node: '7t5w0tgrf2-0', freeCards: 3, freeCpu: 36, freeMemGiB: 600 },
  { node: 'i-0jl3aqsblqwtwa0scjin', freeCards: 4, freeCpu: 80, freeMemGiB: 520 },
];

/** 报告第 2 节的 5 个全零实例（1440/1440 分钟 0%） */
const RELEASABLE = [
  { instanceId: 'dsw-7gcttfynhtzlw1sx95', node: '1qicimbsg8-0', cards: 4, cpuCores: 80, memGiB: 800, idleMinutes: 1440 },
  { instanceId: 'dsw-m982339nwq5h7pbcn8', node: 'be885koid7-0', cards: 8, cpuCores: 40, memGiB: 200, idleMinutes: 1440 },
  { instanceId: 'dsw-sg7pbxhmgns2sfamq6', node: 'be885koid7-0', cards: 1, cpuCores: 10, memGiB: 100, idleMinutes: 1440 },
  { instanceId: 'dsw-3nhs16q1l6zw04495j', node: '7t5w0tgrf2-0', cards: 4, cpuCores: 48, memGiB: 800, idleMinutes: 1440 },
  { instanceId: 'dsw-pso2ckxcmpqa8z3oo7', node: 'i-0jl3aqsblqwtwa0scjin', cards: 4, cpuCores: 48, memGiB: 460, idleMinutes: 1440 },
];

/** 报告第 6.2 节的 3 个排队任务 */
const QUEUE = [
  { taskId: 'dlc18lqgp7lboyro', name: 'Qwen3.5 4B SFT', needCards: 32, needCpu: 320, needMemGiB: 3600 },
  { taskId: 'dlc1fxnmdns18rul', name: 'wlv94-sft-8gpu-serial', needCards: 8, needCpu: 80, needMemGiB: 800 },
  { taskId: 'dlc1r1mtxny5xo66', name: 'Point2CAD SFT035', needCards: 16, needCpu: 100, needMemGiB: 1000 },
];

describe('用报告数据回归：三条结论必须对得上', () => {
  const result = solveQueue({ queue: QUEUE, nodes: NODES, releasable: RELEASABLE });

  it('队列第 2 位（8 卡任务）具备出队条件 —— 报告说两种方案都成立', () => {
    const r = result[1];
    expect(r.canRun).toBe(true);
    // 报告 2.1：释放 img2cad（4 卡，qicimbsg8-0）或 inference（8 卡，885koid7-0）都能满足
    expect(r.release).toHaveLength(1);
    expect(['dsw-7gcttfynhtzlw1sx95', 'dsw-m982339nwq5h7pbcn8']).toContain(r.release[0]);
    expect([4, 8]).toContain(r.releasedCards);
    expect(['1qicimbsg8-0', 'be885koid7-0']).toContain(r.node);
  });

  it('队首 32 卡任务仍排队（单节点凑不出 16）', () => {
    expect(result[0].canRun).toBe(false);
    expect(result[0].shortfall).toContain('卡');
  });

  it('第 3 位 16 卡任务仍排队（单台最多 11 张）', () => {
    expect(result[2].canRun).toBe(false);
  });

  it('每条建议都有可读的 reasons（人能看懂为什么）', () => {
    for (const r of result) {
      expect(r.reasons.length).toBeGreaterThan(0);
      expect(r.reasons[0]).not.toBe('');
    }
  });
});

describe('单节点约束（训练任务不能跨节点拼）', () => {
  it('两台各 4 卡的节点，凑不出 8 卡任务', () => {
    const r = solveQueue({
      queue: [{ taskId: 't1', needCards: 8 }],
      nodes: [
        { node: 'n1', freeCards: 4, freeCpu: 100, freeMemGiB: 500 },
        { node: 'n2', freeCards: 4, freeCpu: 100, freeMemGiB: 500 },
      ],
      releasable: [],
    });
    expect(r[0].canRun).toBe(false);
  });

  it('一台 12 卡空闲就能满足 8 卡任务', () => {
    const r = solveQueue({
      queue: [{ taskId: 't1', needCards: 8 }],
      nodes: [{ node: 'n1', freeCards: 12, freeCpu: 100, freeMemGiB: 500 }],
      releasable: [],
    });
    expect(r[0].canRun).toBe(true);
    expect(r[0].release).toEqual([]);           // 不需要释放任何实例
    expect(r[0].reasons[0]).toContain('无需释放');  // 也要说清为什么
  });
});

describe('CPU / 内存也要同时满足', () => {
  it('卡够但内存不够 → 不算满足', () => {
    const r = solveQueue({
      queue: [{ taskId: 't1', needCards: 8, needCpu: 80, needMemGiB: 800 }],
      nodes: [{ node: 'n1', freeCards: 8, freeCpu: 80, freeMemGiB: 64 }],
      releasable: [],
    });
    expect(r[0].canRun).toBe(false);
    expect(r[0].shortfall).toContain('GiB');
  });

  it('卡够但 CPU 不够 → 不算满足（报告里队首就是这个情况）', () => {
    const r = solveQueue({
      queue: [{ taskId: 't1', needCards: 8, needCpu: 320, needMemGiB: 800 }],
      nodes: [{ node: 'n1', freeCards: 16, freeCpu: 250, freeMemGiB: 2000 }],
      releasable: [],
    });
    expect(r[0].canRun).toBe(false);
    expect(r[0].shortfall).toContain('vCPU');
  });
});

describe('影响面最小', () => {
  it('同样满足需求时，优先停更少的实例', () => {
    const r = solveQueue({
      queue: [{ taskId: 't1', needCards: 4 }],
      nodes: [{ node: 'n1', freeCards: 0, freeCpu: 999, freeMemGiB: 9999 }],
      releasable: [
        { instanceId: 'big', node: 'n1', cards: 4, cpuCores: 10, memGiB: 10, idleMinutes: 100 },
        { instanceId: 'a1', node: 'n1', cards: 2, cpuCores: 10, memGiB: 10, idleMinutes: 900 },
        { instanceId: 'a2', node: 'n1', cards: 2, cpuCores: 10, memGiB: 10, idleMinutes: 800 },
      ],
    });
    // 可以选 big（1 个）或 a1+a2（2 个）→ 选 1 个
    expect(r[0].canRun).toBe(true);
    expect(r[0].release).toHaveLength(1);
  });

  it('闲置更久的优先被选中', () => {
    const r = solveQueue({
      queue: [{ taskId: 't1', needCards: 4 }],
      nodes: [{ node: 'n1', freeCards: 0, freeCpu: 999, freeMemGiB: 9999 }],
      releasable: [
        { instanceId: 'recent', node: 'n1', cards: 4, cpuCores: 10, memGiB: 10, idleMinutes: 60 },
        { instanceId: 'ancient', node: 'n1', cards: 4, cpuCores: 10, memGiB: 10, idleMinutes: 2880 },
      ],
    });
    expect(r[0].release).toEqual(['ancient']);
  });
});

describe('边界与健壮性', () => {
  it('空输入不炸', () => {
    expect(solveQueue({})).toEqual([]);
    expect(solveQueue({ queue: [], nodes: [], releasable: [] })).toEqual([]);
    expect(solveQueue(null)).toEqual([]);
  });

  it('任务缺 needCards 时给出明确原因，而不是静默跳过', () => {
    const r = solveQueue({ queue: [{ taskId: 'bad' }], nodes: NODES, releasable: RELEASABLE });
    expect(r[0].canRun).toBe(false);
    expect(r[0].reasons[0]).toContain('needCards');
  });

  it('可释放实例不在任何已知节点上时忽略它（不瞎算）', () => {
    const r = solveQueue({
      queue: [{ taskId: 't1', needCards: 8 }],
      nodes: [{ node: 'n1', freeCards: 0, freeCpu: 100, freeMemGiB: 500 }],
      releasable: [{ instanceId: 'ghost', node: 'n-unknown', cards: 99, cpuCores: 99, memGiB: 99, idleMinutes: 999 }],
    });
    expect(r[0].canRun).toBe(false);
  });
});

describe('浪费折算', () => {
  it('21 张卡闲置 24 小时 → 504 卡时', () => {
    const w = summarizeWaste([
      { instanceId: 'a', cards: 4, idleMinutes: 1440 },
      { instanceId: 'b', cards: 8, idleMinutes: 1440 },
      { instanceId: 'c', cards: 1, idleMinutes: 1440 },
      { instanceId: 'd', cards: 4, idleMinutes: 1440 },
      { instanceId: 'e', cards: 4, idleMinutes: 1440 },
    ]);
    expect(w.idleCards).toBe(21);
    expect(w.idleCardHours).toBe(504);
  });

  it('没给单价时不编造金额', () => {
    const w = summarizeWaste([{ instanceId: 'a', cards: 4, idleMinutes: 60 }]);
    expect(w.monthlyCostEstimate).toBeNull();
    expect(w.note).toContain('未提供单价');
  });

  it('给了单价才折算', () => {
    const w = summarizeWaste([{ instanceId: 'a', cards: 10, idleMinutes: 60 }], { pricePerCardHour: 10 });
    expect(w.monthlyCostEstimate).toBe(10 * 730 * 10);
  });

  it('闲置 0 分钟 / 0 卡的实例不计入', () => {
    const w = summarizeWaste([
      { instanceId: 'a', cards: 4, idleMinutes: 0 },
      { instanceId: 'b', cards: 0, idleMinutes: 1440 },
    ]);
    expect(w.idleCards).toBe(0);
  });
});
