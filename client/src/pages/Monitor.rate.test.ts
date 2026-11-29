/**
 * Monitor.tsx 的速率显示语义（P1-4 前端部分）
 *
 * 243 上界面显示的是「下行 66.2 MB/s」，但那是**累计收包字节数**
 * （69448299 B）被当成速率格式化的结果。后端现在对首次采样返回 `rx: null`，
 * 前端必须把它显示成「—（首次采样）」，且单位换算只能发生在确认是速率之后。
 *
 * 这里只测纯格式化函数（不渲染组件，node 环境即可）：
 * 页面模块本身会被 import 一次，确认这些 helper 是可被独立引用的。
 */
import { describe, it, expect } from 'vitest';
import { formatBytes, formatRate, netRateForHistory } from './Monitor';

describe('formatRate —— null 是「首次采样」，不是 0', () => {
  it('null / undefined → 首次采样文案（不显示 0，也不显示累计值）', () => {
    expect(formatRate(null)).toBe('—（首次采样）');
    expect(formatRate(undefined)).toBe('—（首次采样）');
  });

  it('真实速率才做单位换算（bytes/s）', () => {
    expect(formatRate(0)).toBe('0 B/s');
    expect(formatRate(512)).toBe('512 B/s');
    expect(formatRate(1024)).toBe('1 KiB/s');
    expect(formatRate(2048)).toBe('2 KiB/s');
    // 69448299 只有在确认是「每秒」之后才允许做单位换算（此时是 66.23 MiB/s）
    expect(formatRate(69448299)).toBe('66.23 MiB/s');
  });

  it('NaN / 负数 → 未知（不输出 NaN MB/s 之类的脏数据）', () => {
    expect(formatRate(NaN)).toBe('—');
    expect(formatRate(-1)).toBe('—');
  });
});

describe('formatBytes —— 累计字节仍按容量格式化（磁盘/内存用）', () => {
  it('0 / undefined 仍是 0 B（这个函数不负责速率语义）', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(2048)).toBe('2 KiB');
    expect(formatBytes(69448299)).toBe('66.23 MiB');
  });
});

describe('netRateForHistory —— 历史曲线不会被 null 污染', () => {
  it('首次采样（rx/tx 都是 null）记 0', () => {
    expect(netRateForHistory({ rx: null, tx: null })).toBe(0);
    expect(netRateForHistory(undefined)).toBe(0);
  });

  it('已知速率就是 rx+tx（bytes/s）', () => {
    expect(netRateForHistory({ rx: 100, tx: 50 })).toBe(150);
    expect(netRateForHistory({ rx: 0, tx: 0 })).toBe(0);
  });

  it('只有一半已知时不会算出 NaN', () => {
    expect(netRateForHistory({ rx: 100, tx: null })).toBe(100);
    expect(netRateForHistory({ rx: null, tx: 50 })).toBe(50);
    expect(netRateForHistory({ rx: NaN, tx: 50 })).toBe(50);
  });
});
