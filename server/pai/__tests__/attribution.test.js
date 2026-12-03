/**
 * 卡级归因 —— 把「哪张卡 0%」接到「谁的哪个任务」。
 *
 * 这个函数存在的理由：三个数据源单独看都无法行动。
 *   · cms 只能说「6 号节点第 7 张卡 0%」
 *   · pods 只能说「这张卡属 WorkloadId=X」
 *   · workloads 只能说「X 是王骁的 dsw」
 * 拼起来才是「王骁有个 DSW 占了 4 张卡一整天没算」。
 *
 * 测试用 2026-12-03 的真实快照形态（91 卡 / 13 张 0% / 87 张能归因）。
 */
import { describe, it, expect } from 'vitest';
import { attributeCards } from '../attribution.js';

const N1 = 'lingjdemo0000-mgl5qvbe885koid7-0';
const N2 = 'lingjdemo0000-mgr6w8wbycmc5iyn-0';

/** 两张卡 0%、两张卡满负荷 */
const CARDS = [
  { nodeId: N1, gpu: '0', utilization: 0 },
  { nodeId: N1, gpu: '1', utilization: 0 },
  { nodeId: N1, gpu: '2', utilization: 95 },
  { nodeId: N2, gpu: '0', utilization: 88 },
];

/** 卡号 → 工作负载（ListNodePods 的形状） */
const PODS = [
  { nodeId: N1, workloadId: 'dsw-wangxiao', gpuIndexes: [0, 1], podName: 'dsw-wangxiao-0' },
  { nodeId: N1, workloadId: 'dlc-running', gpuIndexes: [2], podName: 'dlc-running-master-0' },
  { nodeId: N2, workloadId: 'dlc-big', gpuIndexes: [0], podName: 'dlc-big-master-0' },
];

/** 归一化后的工作负载（quota.js normalizeWorkload 的短字段名） */
const WORKLOADS = [
  { id: 'dsw-wangxiao', name: 'AICAD_inference_wxfrom014', type: 'dsw', user: '王骁', gpuCards: 2 },
  { id: 'dlc-running', name: 'rule-query-gspo', type: 'dlc', user: 'SSO-pai-dev', gpuCards: 16 },
  { id: 'dlc-big', name: 'dlc10fqdqj2sq55c', type: 'dlc', user: '奚兆阳', gpuCards: 16 },
];

describe('attributeCards', () => {
  it('按「节点+卡号」把卡接到工作负载，并带出人名与类型', () => {
    const r = attributeCards({ cards: CARDS, pods: PODS, workloads: WORKLOADS });
    const c0 = r.cards.find((c) => c.nodeId === N1 && c.gpu === '0');
    expect(c0.workloadId).toBe('dsw-wangxiao');
    expect(c0.workloadName).toBe('AICAD_inference_wxfrom014');
    expect(c0.userName).toBe('王骁');
    expect(c0.workloadType).toBe('dsw');
    expect(c0.attributed).toBe(true);
  });

  it('汇总：0% 卡按工作负载排序（空转多的在前）', () => {
    const r = attributeCards({ cards: CARDS, pods: PODS, workloads: WORKLOADS });
    expect(r.summary.totalCards).toBe(4);
    expect(r.summary.idleCards).toBe(2);
    expect(r.byWorkload[0].workloadId).toBe('dsw-wangxiao');
    expect(r.byWorkload[0].idleCards).toBe(2);
    expect(r.byWorkload[0].avgUtilization).toBe(0);
  });

  it('按人聚合：0% 卡归属到人', () => {
    const r = attributeCards({ cards: CARDS, pods: PODS, workloads: WORKLOADS });
    const wang = r.byUser.find((u) => u.userName === '王骁');
    expect(wang.idleCards).toBe(2);
    expect(wang.workloads).toBe(1);
  });

  it('兼容三种字段命名（原始 PascalCase / 归一化短名 / camelCase）', () => {
    const raw = [{ WorkloadId: 'dsw-wangxiao', UserName: '王骁', WorkloadType: 'DSW', Name: 'raw-name' }];
    const r1 = attributeCards({ cards: CARDS, pods: PODS, workloads: raw });
    expect(r1.cards.find((c) => c.workloadId === 'dsw-wangxiao').userName).toBe('王骁');

    const camel = [{ workloadId: 'dsw-wangxiao', userName: '王骁', workloadType: 'dsw', workloadName: 'camel-name' }];
    const r2 = attributeCards({ cards: CARDS, pods: PODS, workloads: camel });
    expect(r2.cards.find((c) => c.workloadId === 'dsw-wangxiao').workloadName).toBe('camel-name');
  });

  it('查不到归属的卡：有利用率的进 unattributed，不被静默吞掉', () => {
    const podsMissing = PODS.filter((p) => p.workloadId !== 'dlc-big');
    const r = attributeCards({ cards: CARDS, pods: podsMissing, workloads: WORKLOADS });
    expect(r.summary.unattributedCards).toBeGreaterThan(0);
    const orphan = r.unattributed.find((c) => c.nodeId === N2);
    expect(orphan.utilization).toBe(88);
    expect(orphan.attributed).toBe(false);
  });

  it('未归因的 0% 卡不进 unattributed（unattributed 只关心「在算但不知是谁」）', () => {
    const noPods = [];
    const r = attributeCards({ cards: CARDS, pods: noPods, workloads: WORKLOADS });
    expect(r.summary.idleCards).toBe(2);            // 0% 仍被统计
    expect(r.unattributed.map((c) => c.utilization)).toEqual([95, 88]);  // 只列在算的
  });

  it('空输入不炸', () => {
    expect(attributeCards({}).summary.totalCards).toBe(0);
    expect(attributeCards().byWorkload).toEqual([]);
  });

  it('pods 的卡号可能是数字也可能是字符串，都能匹配', () => {
    const pods = [{ nodeId: N1, workloadId: 'dsw-wangxiao', gpuIndexes: [0, '1'] }];
    const r = attributeCards({ cards: CARDS, pods, workloads: WORKLOADS });
    expect(r.cards.filter((c) => c.workloadId === 'dsw-wangxiao')).toHaveLength(2);
  });
});
