/**
 * capacityAlert.ts —— 「生效阈值 + 来源」格式化（纯函数）
 *
 * 为什么单独测：弹窗里那半句「（本机覆盖）」是判断依据，不是装饰。
 * 显示错了用户会去改全局值却怎么也不生效（真正生效的是设备覆盖），
 * 这类"看起来改了其实没用"比不显示更糟。
 */
import { describe, it, expect } from 'vitest';
import { effectiveThresholdFor, type CapacityAlert } from '../capacityAlert';

const base = (patch: Partial<CapacityAlert> = {}): CapacityAlert => ({
  key: 'memory',
  kind: 'memory',
  name: '内存',
  percent: 96,
  threshold: 90,
  level: 'critical',
  title: '内存使用率过高',
  detail: '当前 96%',
  ...patch,
});

describe('effectiveThresholdFor', () => {
  it('本机覆盖：取 memoryThreshold，标签「本机覆盖」', () => {
    const r = effectiveThresholdFor(base({
      threshold: 95, memoryThreshold: 95, diskThreshold: 80, thresholdSource: 'device', deviceKey: 'local',
    }));
    expect(r).toEqual({ percent: 95, source: 'device', sourceLabel: '本机覆盖', label: '内存 95%（本机覆盖）' });
  });

  it('全局：标签「全局」', () => {
    const r = effectiveThresholdFor(base({ memoryThreshold: 90, thresholdSource: 'global', deviceKey: 'local' }));
    expect(r.label).toBe('内存 90%（全局）');
    expect(r.source).toBe('global');
  });

  it('磁盘告警取 diskThreshold（不是 threshold，也不是 memoryThreshold）', () => {
    const r = effectiveThresholdFor(base({
      key: 'disk:/data',
      kind: 'disk',
      name: '/data',
      threshold: 85,
      memoryThreshold: 95,
      diskThreshold: 85,
      thresholdSource: 'device',
      deviceKey: 'local',
    }));
    expect(r.label).toBe('磁盘 85%（本机覆盖）');
  });

  it('远程设备的覆盖标成「远程设备覆盖」', () => {
    const r = effectiveThresholdFor(base({
      threshold: 95, memoryThreshold: 95, thresholdSource: 'device', deviceKey: 'remote:srv-1',
    }));
    expect(r.label).toBe('内存 95%（远程设备覆盖）');
  });

  it('缺字段（老服务端 / 演示数据）→ 退回 threshold 并标「全局」，绝不猜是覆盖', () => {
    const r = effectiveThresholdFor(base({ threshold: 90 }));
    expect(r.percent).toBe(90);
    expect(r.source).toBe('global');
    expect(r.label).toBe('内存 90%（全局）');
  });

  it('阈值带小数时按 0.1 归一（与指纹口径一致）', () => {
    expect(effectiveThresholdFor(base({ memoryThreshold: 94.96, thresholdSource: 'device' })).percent).toBe(95);
  });

  it('空输入不抛异常', () => {
    expect(effectiveThresholdFor(null).label).toBe('磁盘 0%（全局）');
    expect(effectiveThresholdFor(undefined).percent).toBe(0);
  });
});
