/**
 * 连接池水位告警（#1）。
 *
 * 为什么值得单列：池打满时接口全部卡在「等连接」上，但 CPU / 内存 / 磁盘都正常 ——
 * 没有这条告警，运维只能看到「服务没挂但不响应」，排查方向会从错误的地方开始。
 *
 * 覆盖：阈值判定、critical 分级、SQLite（无池）不误报、无池字段不炸、按设备覆盖不污染。
 */
import { describe, it, expect } from 'vitest';
import { evaluateCapacityAlerts } from '../capacity-alerts.js';

const T = { memoryPercent: 90, diskPercent: 80, poolWaitPercent: 20 };

function poolAlerts(input, thresholds = T) {
  return evaluateCapacityAlerts(input, thresholds).filter((a) => a.kind === 'pool');
}

describe('连接池告警规则', () => {
  it('排队比例达到阈值（20%）→ warning', () => {
    const [a] = poolAlerts({ memoryPercent: 10, disks: [], dbPool: { total: 3, idle: 1, waiting: 2, max: 10 } });
    expect(a).toBeDefined();
    expect(a.level).toBe('warning');
    expect(a.title).toBe('数据库连接池排队');
    expect(a.percent).toBe(20);
    expect(a.threshold).toBe(20);
  });

  it('排队比例低于阈值 → 不告警', () => {
    expect(poolAlerts({ memoryPercent: 10, disks: [], dbPool: { total: 3, idle: 2, waiting: 1, max: 10 } })).toHaveLength(0);
  });

  it('池满（total === max）→ critical，文案指向 OPENLOG_PG_POOL_MAX', () => {
    const [a] = poolAlerts({ memoryPercent: 10, disks: [], dbPool: { total: 10, idle: 0, waiting: 4, max: 10 } });
    expect(a.level).toBe('critical');
    expect(a.title).toBe('数据库连接池已满');
    expect(a.detail).toContain('OPENLOG_PG_POOL_MAX');
  });

  it('排队 ≥50% 但没满 → 也是 critical（新请求已开始超时）', () => {
    const [a] = poolAlerts({ memoryPercent: 10, disks: [], dbPool: { total: 11, idle: 5, waiting: 6, max: 12 } });
    expect(a.level).toBe('critical');
  });

  it('waiting=0 一律不告警（池满但没有排队 = 请求都拿到了连接）', () => {
    expect(poolAlerts({ memoryPercent: 10, disks: [], dbPool: { total: 10, idle: 0, waiting: 0, max: 10 } })).toHaveLength(0);
  });

  it('SQLite（dbPool 为 null）不告警', () => {
    expect(poolAlerts({ memoryPercent: 10, disks: [], dbPool: null })).toHaveLength(0);
  });

  it('没有 dbPool 字段（老调用方）不炸', () => {
    expect(() => evaluateCapacityAlerts({ memoryPercent: 10, disks: [] }, T)).not.toThrow();
    expect(poolAlerts({ memoryPercent: 10, disks: [] })).toHaveLength(0);
  });

  it('max 缺失 / 0 / 非数字 → 跳过（不能除零出 Infinity）', () => {
    for (const max of [null, 0, undefined, 'abc', NaN]) {
      const r = poolAlerts({ memoryPercent: 10, disks: [], dbPool: { total: 5, waiting: 3, max } });
      expect(r).toHaveLength(0);
    }
  });

  it('阈值未配置时用默认 20%', () => {
    const r = evaluateCapacityAlerts(
      { memoryPercent: 10, disks: [], dbPool: { total: 3, idle: 1, waiting: 3, max: 10 } },
      { memoryPercent: 90, diskPercent: 80 },
    ).filter((a) => a.kind === 'pool');
    expect(r[0].threshold).toBe(20);
  });

  it('内存 + 磁盘 + 池同时告警时都能出（池不会挤掉别的）', () => {
    const r = evaluateCapacityAlerts(
      {
        memoryPercent: 95,
        disks: [{ name: '/', usePercent: 92 }],
        dbPool: { total: 10, idle: 0, waiting: 5, max: 10 },
      },
      T,
    );
    expect(r.map((a) => a.kind).sort()).toEqual(['disk', 'memory', 'pool']);
  });

  it('池告警不受按设备阈值覆盖影响（池是进程级，与设备无关）', () => {
    const r = evaluateCapacityAlerts(
      { memoryPercent: 10, disks: [], dbPool: { total: 3, idle: 1, waiting: 2, max: 10 } },
      T,
      { deviceKey: 'local', overrides: { local: { memoryPercent: 99, diskPercent: 99 } } },
    ).filter((a) => a.kind === 'pool');
    expect(r).toHaveLength(1);
    expect(r[0].threshold).toBe(20);
  });
});
