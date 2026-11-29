/**
 * 字节单位的进制语义（UAT-08）。
 *
 * `formatBytes()` 的除数是 `1024^n`，所以单位只能是二进制前缀（KiB/MiB/GiB/TiB/PiB）。
 * 旧实现标成 `KB/MB/GB`（十进制前缀），于是 243 上显示「118.84 GB」——实际是
 * 118.84 **GiB**（≈127.6 GB），与 `df -h` / 云控制台对不上账。
 *
 * 为什么断言要精确到单位后缀：`GiB` 的字符里**包含** `GB` 子串（`G i B` 没有……
 * 但 `KiB`.includes('B')、更常见的坑是 `toContain('GiB')` 也能被 `'1.0GiBx'` 命中），
 * 所以这里用 `toBe` 全等 + 「后缀不等于十进制单位」两条一起钉：
 * 只看 `toContain('GB') === false` 会被历史输出骗过去，只看 `toContain('GiB')`
 * 又漏掉「多标了一个 GB」的情况。
 */
import { describe, expect, it } from 'vitest';
import { formatBytes as apiFormatBytes } from '../apiMetrics';
import { formatBytes as dbFormatBytes } from '../dbMetrics';

/** 十进制单位后缀（旧实现标的那些）——出现即回归 */
const DECIMAL_SUFFIXES = ['KB', 'MB', 'GB', 'TB', 'PB'];

describe('apiMetrics.formatBytes —— 1024 进制必须标二进制单位', () => {
  it('1024^3 是 1.0GiB，不是 1.0GB', () => {
    const out = apiFormatBytes(1024 ** 3);
    expect(out).toBe('1.0GiB');
    expect(out.endsWith('GB')).toBe(false);
    // 后缀精确匹配：单位名是 GiB，前面没有多余的 G
    expect(out).toMatch(/\d\.\dGiB$/);
  });

  it('243 的现场数字：118.84 GiB（旧版显示成 118.84 GB）', () => {
    const bytes = 118.84 * 1024 ** 3;
    expect(apiFormatBytes(bytes)).toBe('118.8GiB');
    expect(apiFormatBytes(bytes)).not.toMatch(/GB$/);
  });

  it('各档位的单位后缀都是二进制（KiB/MiB/GiB/TiB/PiB）', () => {
    const expected: Array<[number, string]> = [
      [1024, 'KiB'],
      [1024 ** 2, 'MiB'],
      [1024 ** 3, 'GiB'],
      [1024 ** 4, 'TiB'],
      [1024 ** 5, 'PiB'],
    ];
    for (const [bytes, unit] of expected) {
      const out = apiFormatBytes(bytes);
      expect(out.endsWith(unit)).toBe(true);
      for (const decimal of DECIMAL_SUFFIXES) {
        expect(out.endsWith(decimal)).toBe(false);
      }
    }
  });

  it('1024 进制是保留的（不是被改成 1000 进制）', () => {
    // 10^9 字节：十进制会显示 1.0GB，1024 进制是 953.7MiB
    expect(apiFormatBytes(1e9)).toBe('953.7MiB');
    expect(apiFormatBytes(1e9)).not.toBe('1.0GB');
  });

  it('小于 1 KiB 仍是裸字节数（B 没有二进制/十进制歧义）', () => {
    expect(apiFormatBytes(0)).toBe('0B');
    expect(apiFormatBytes(512)).toBe('512B');
    expect(apiFormatBytes(1023)).toBe('1023B');
  });
});

describe('dbMetrics.formatBytes —— 同一套规则（带空格分隔）', () => {
  it('1024^3 → 1.0 GiB', () => {
    expect(dbFormatBytes(1024 ** 3)).toBe('1.0 GiB');
    expect(dbFormatBytes(1024 ** 3).endsWith('GB')).toBe(false);
    expect(dbFormatBytes(1024 ** 3)).toMatch(/\d\.\d GiB$/);
  });

  it('243 的表体积：118.84 GiB', () => {
    expect(dbFormatBytes(118.84 * 1024 ** 3)).toBe('118.8 GiB');
  });

  it('各档位单位都是二进制', () => {
    const expected: Array<[number, string]> = [
      [1024, 'KiB'],
      [1024 ** 2, 'MiB'],
      [1024 ** 3, 'GiB'],
      [1024 ** 4, 'TiB'],
      [1024 ** 5, 'PiB'],
    ];
    for (const [bytes, unit] of expected) {
      const out = dbFormatBytes(bytes);
      expect(out.endsWith(unit)).toBe(true);
      for (const decimal of DECIMAL_SUFFIXES) {
        expect(out.endsWith(decimal)).toBe(false);
      }
    }
  });

  it('非法值仍是占位符 —（读不到 ≠ 0 字节）', () => {
    expect(dbFormatBytes(null)).toBe('—');
    expect(dbFormatBytes(undefined)).toBe('—');
    expect(dbFormatBytes(Number.NaN)).toBe('—');
    expect(dbFormatBytes(-1)).toBe('—');
  });
});
