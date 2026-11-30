/**
 * 趋势落库的回读（#7）：TSDB 样本 → /api/monitor/history 形状。
 *
 * 关键约定：
 *   1. 按时间**倒序**（与内存数组 unshift 语义一致，前端直接画）；
 *   2. 缺失的指标**不填 0** —— 填 0 会在曲线上画假的归零尖峰；
 *   3. 同一时间戳同一指标多条序列时取**最大**（最满的那块盘才有意义）；
 *   4. `?range` 解析严格，非法值返回 null 让调用方回退。
 */
import { describe, it, expect } from 'vitest';
import { samplesToHistory, parseRange, HISTORY_METRICS, COUNTER_METRICS } from '../tsdb/history.js';

const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);
const series = (name, points) => ({ name, labels: {}, points });
const pt = (offsetMs, v) => ({ t: T0 + offsetMs, v });

describe('samplesToHistory', () => {
  it('把四个指标按时间戳对齐，且最新在前', () => {
    const out = samplesToHistory([
      series(HISTORY_METRICS.cpu, [pt(0, 10), pt(30_000, 20)]),
      series(HISTORY_METRICS.memory, [pt(0, 50), pt(30_000, 60)]),
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ timestamp: new Date(T0 + 30_000).toISOString(), cpu: 20, memory: 60 });
    expect(out[1]).toEqual({ timestamp: new Date(T0).toISOString(), cpu: 10, memory: 50 });
  });

  it('缺失的指标不填 0（不能画出假归零）', () => {
    const out = samplesToHistory([
      series(HISTORY_METRICS.cpu, [pt(0, 10)]),
      series(HISTORY_METRICS.disk, [pt(30_000, 80)]),
    ]);
    expect(out[1]).not.toHaveProperty('disk');   // 只有 cpu 的那个点
    expect(out[0]).not.toHaveProperty('cpu');    // 只有 disk 的那个点
  });

  it('同一时间戳同一指标多条序列取最大值（最满的盘）', () => {
    const out = samplesToHistory([
      series(HISTORY_METRICS.disk, [pt(0, 40)]),
      series(HISTORY_METRICS.disk, [pt(0, 92)]),
    ]);
    expect(out[0].disk).toBe(92);
  });

  it('limit 生效且默认 100', () => {
    const many = Array.from({ length: 300 }, (_, i) => pt(i * 30_000, i));
    expect(samplesToHistory([series(HISTORY_METRICS.cpu, many)])).toHaveLength(100);
    expect(samplesToHistory([series(HISTORY_METRICS.cpu, many)], { limit: 5 })).toHaveLength(5);
    expect(samplesToHistory([series(HISTORY_METRICS.cpu, many)], { limit: 99999 })).toHaveLength(300);
  });

  it('忽略未知指标名与非有限值（NaN / 字符串）', () => {
    const out = samplesToHistory([
      series('openlog_unknown_metric', [pt(0, 1)]),
      series(HISTORY_METRICS.cpu, [pt(0, NaN), pt(30_000, 'abc'), pt(60_000, 5)]),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].cpu).toBe(5);
  });

  it('空输入 / 非数组 → 空数组（不炸）', () => {
    expect(samplesToHistory([])).toEqual([]);
    expect(samplesToHistory(null)).toEqual([]);
    expect(samplesToHistory(undefined)).toEqual([]);
    expect(samplesToHistory([{ name: 'x' }])).toEqual([]);
  });
});


describe('network 是 counter，要差分（v1.7.9 修正）', () => {
  it('rx + tx 差分后合成 bytes/s，与内存数组口径一致', () => {
    const out = samplesToHistory([
      series(HISTORY_METRICS.cpu, [pt(0, 10), pt(30_000, 20)]),
      series(COUNTER_METRICS.networkRx, [pt(0, 1000), pt(30_000, 4000)]),
      series(COUNTER_METRICS.networkTx, [pt(0, 500), pt(30_000, 2500)]),
    ]);
    // 最新点：rx (4000-1000)/30s = 100/s，tx (2500-500)/30s = 66.67/s，合计 166.67
    expect(out[0].network).toBeCloseTo(166.67, 1);
    // 首点没有前一个点 → 算不出速率，不能填 0（会在曲线开头画假谷底）
    expect(out[1].network).toBeUndefined();
    // 内部字段不泄漏到响应
    expect(out[0]).not.toHaveProperty('networkRx');
  });

  it('counter 回绕/重置（dv < 0）时跳过那一段，不产出负速率', () => {
    const out = samplesToHistory([
      // 只有 counter 时，回绕段被跳过 → 没有任何可呈现的点（首点也算不出速率）
      series(COUNTER_METRICS.networkRx, [pt(0, 9000), pt(30_000, 100)]),
    ]);
    expect(out).toEqual([]);

    // 混一个 gauge 时：gauge 点保留，回绕段的 network 不出现
    const mixed = samplesToHistory([
      series(HISTORY_METRICS.cpu, [pt(0, 10), pt(30_000, 20)]),
      series(COUNTER_METRICS.networkRx, [pt(0, 9000), pt(30_000, 100)]),
    ]);
    expect(mixed).toHaveLength(2);
    expect(mixed[0].cpu).toBe(20);
    expect(mixed[0].network).toBeUndefined();
  });

  it('网络指标名与 self-metrics 实际导出的名字一致', () => {
    expect(COUNTER_METRICS.networkRx).toBe('openlog_network_receive_bytes_total');
    expect(COUNTER_METRICS.networkTx).toBe('openlog_network_transmit_bytes_total');
    // gauge 表里不该再出现 network（曾经误配成 *_bytes_per_second，永远匹配不到）
    expect(Object.values(HISTORY_METRICS)).not.toContain('openlog_network_bytes_per_second');
  });
});


describe('字段名必须跟 store.queryRange 的真实输出一致', () => {
  it('接受 { ts, value }（store 的实际输出）', () => {
    const out = samplesToHistory([
      { name: HISTORY_METRICS.cpu, labels: {}, points: [{ ts: T0, value: 10 }, { ts: T0 + 30_000, value: 20 }] },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0].cpu).toBe(20);
    expect(out[1].cpu).toBe(10);
  });

  it('也接受 { t, v }（测试与上游简写）', () => {
    const out = samplesToHistory([series(HISTORY_METRICS.cpu, [pt(0, 7)])]);
    expect(out[0].cpu).toBe(7);
  });

  it('counter 同样吃两种字段名', () => {
    const out = samplesToHistory([
      { name: COUNTER_METRICS.networkRx, labels: {}, points: [{ ts: T0, value: 0 }, { ts: T0 + 1000, value: 1000 }] },
    ]);
    // 1000 bytes / 1000ms = 1000 bytes/s
    expect(out[0].network).toBeCloseTo(1000, 3);
  });
});

describe('parseRange', () => {
  it('支持 s/m/h/d', () => {
    expect(parseRange('30s')).toBe(30_000);
    expect(parseRange('5m')).toBe(300_000);
    expect(parseRange('2h')).toBe(7_200_000);
    expect(parseRange('7d')).toBe(604_800_000);
  });

  it('非法输入返回 null（调用方据此回退内存数组）', () => {
    for (const bad of ['', 'abc', '7x', '-1d', '0d', '1.5h', null, undefined, 123]) {
      expect(parseRange(bad)).toBeNull();
    }
  });

  it('带空格也能解析', () => {
    expect(parseRange(' 1h ')).toBe(3_600_000);
  });
});
