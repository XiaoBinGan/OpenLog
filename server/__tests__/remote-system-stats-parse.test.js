/**
 * 远程服务器指标解析（P1-4）
 *
 * 243 生产实测的原始返回：
 *   "network":[{"iface":"69448299","rx":69448299,"tx":22274522}]
 *   "cpu":{"load":1.5,"cores":[]}
 * 即：网卡名解析错位（把累计收包字节当成了网卡名），rx/tx 是累计字节而不是速率，
 * 逐核使用率永远是空的。
 *
 * 这个文件全部喂**真机格式的样本**，不连 SSH：
 *   - /proc/net/dev 两行表头 + 真实列序
 *   - mpstat -P ALL 1 1 的真实输出
 *   - 无 sysstat 时的 /proc/stat 两次采样
 * 断言的都是「语义」：iface 必须是 eth0 这种名字；rx/tx 是 bytes/s；首次是 null。
 */
import { describe, it, expect, beforeEach } from 'vitest';

const {
  parseProcNetDev,
  computeNetworkRates,
  createNetworkRateTracker,
  parseMpstatCores,
  parseProcStatSnapshots,
  computeCoreUsage,
  extractSection,
  isPhysicalInterface,
  _resetNetworkRateCache,
} = await import('../remote.js');

/** 一份典型的 Linux /proc/net/dev（列序与内核一致） */
const PROC_NET_DEV = [
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '    lo: 1234567    9000    0    0    0     0          0         0  1234567    9000    0    0    0     0       0          0',
  '  eth0: 69448299  222745    0    0    0     0          0         0  22274522  180000    0    0    0     0       0          0',
  'docker0:      100       2    0    0    0     0          0         0       200       2    0    0    0     0       0          0',
  ' veth1a2b3c:     42       1    0    0    0     0          0         0        84       1    0    0    0     0       0          0',
].join('\n');

const MPSTAT_ALL = [
  'Linux 5.15.0-91-generic (t4-box) \t11/29/2026 \t_x86_64_\t(4 CPU)',
  '',
  '17:45:01     CPU    %usr   %nice    %sys %iowait    %irq   %soft  %steal  %guest  %gnice   %idle',
  '17:45:01     all    12.34    0.00    2.00    0.25    0.00    0.50    0.00    0.00    0.00   84.91',
  '17:45:01       0    50.00    0.00    0.00    0.00    0.00    0.00    0.00    0.00    0.00   50.00',
  '17:45:01       1     0.00    0.00    0.00    0.00    0.00    0.00    0.00    0.00    0.00  100.00',
  '17:45:01       2    33.30    0.00    0.00    0.00    0.00    0.00    0.00    0.00    0.00   66.70',
  '17:45:01       3    99.90    0.00    0.00    0.00    0.00    0.00    0.00    0.00    0.00    0.10',
].join('\n');

beforeEach(() => {
  _resetNetworkRateCache();
});

describe('parseProcNetDev —— /proc/net/dev 列解析', () => {
  it('iface 是网卡名（eth0），rx_bytes/tx_bytes 取第 1/第 9 列', () => {
    const rows = parseProcNetDev(PROC_NET_DEV);
    const eth0 = rows.find(r => r.iface === 'eth0');
    // 回归：旧实现把 $2（=69448299，收包字节）当网卡名，界面显示网卡叫 69448299
    expect(eth0).toEqual({ iface: 'eth0', rxBytes: 69448299, txBytes: 22274522 });
    expect(rows.map(r => r.iface)).toEqual(['lo', 'eth0', 'docker0', 'veth1a2b3c']);
  });

  it('表头 / 空行 / 列数不足的行不会解析出垃圾条目', () => {
    const rows = parseProcNetDev([
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '',
      '  eth0: 1 2 3',
      '  eth1: abc def ghi jkl mno pqr stu vwx yzz',
    ].join('\n'));
    expect(rows).toEqual([]);
  });

  it('空输入 / undefined 安全返回 []', () => {
    expect(parseProcNetDev('')).toEqual([]);
    expect(parseProcNetDev(undefined)).toEqual([]);
  });
});

describe('isPhysicalInterface —— 只看真实网卡', () => {
  it('保留 eth0/ens33/eno1/enp3s0/bond0/wlan0', () => {
    for (const name of ['eth0', 'ens33', 'eno1', 'enp3s0', 'bond0', 'wlan0', 'ib0']) {
      expect(isPhysicalInterface(name)).toBe(true);
    }
  });

  it('过滤 lo / docker / veth / br- / virbr / tun / tap', () => {
    for (const name of ['lo', 'docker0', 'veth1a2b3c', 'br-1a2b3c', 'virbr0', 'tun0', 'tap0', 'dummy0', 'cni0', 'flannel.1', 'cali1234']) {
      expect(isPhysicalInterface(name)).toBe(false);
    }
  });

  it('过滤内核伪接口（容器里真实见到：tunl0/gre0/gretap0/erspan0/ip_vti0/ip6tnl0/sit0）', () => {
    // alpine 容器实测 /proc/net/dev 里这些接口排在 eth0 **之前**，
    // 不过滤的话前端会把 tunl0 当成「第一块网卡」显示。
    for (const name of ['tunl0', 'sit0', 'gre0', 'gretap0', 'erspan0', 'ip_vti0', 'ip6_vti0', 'ip6tnl0', 'ip6gre0', 'nflog', 'nlmon', 'lxcbr0', 'lxdbr0']) {
      expect(isPhysicalInterface(name)).toBe(false);
    }
  });

  it('真实网卡名里含 lo/br 子串时不会被误杀（旧实现是子串匹配）', () => {
    expect(isPhysicalInterface('enlownet0')).toBe(true);
  });
});

describe('computeNetworkRates —— rx/tx 是速率（bytes/s）', () => {
  it('没有基线（首次采样）→ null，绝不把累计字节当速率', () => {
    const cur = parseProcNetDev(PROC_NET_DEV);
    const rates = computeNetworkRates(undefined, cur, 0);
    expect(rates.find(r => r.iface === 'eth0')).toEqual({ iface: 'eth0', rx: null, tx: null });
  });

  it('第二次采样 = 差值 / 间隔', () => {
    const prev = [{ iface: 'eth0', rxBytes: 1000, txBytes: 500 }];
    const cur = [{ iface: 'eth0', rxBytes: 3000, txBytes: 1500 }];
    // 间隔 1s：收 2000 B/s、发 1000 B/s
    expect(computeNetworkRates(prev, cur, 1000)).toEqual([{ iface: 'eth0', rx: 2000, tx: 1000 }]);
    // 间隔 2s：同样的差值就是一半速率
    expect(computeNetworkRates(prev, cur, 2000)).toEqual([{ iface: 'eth0', rx: 1000, tx: 500 }]);
  });

  it('计数器回绕/网卡重置（差值变小）→ null，不输出负速率', () => {
    const prev = [{ iface: 'eth0', rxBytes: 9000, txBytes: 8000 }];
    const cur = [{ iface: 'eth0', rxBytes: 100, txBytes: 50 }];
    expect(computeNetworkRates(prev, cur, 1000)).toEqual([{ iface: 'eth0', rx: null, tx: null }]);
  });

  it('新出现的网卡没有自己的基线 → null', () => {
    const prev = [{ iface: 'eth0', rxBytes: 1, txBytes: 1 }];
    const cur = [{ iface: 'eth0', rxBytes: 11, txBytes: 11 }, { iface: 'eth1', rxBytes: 99, txBytes: 99 }];
    const rates = computeNetworkRates(prev, cur, 1000);
    expect(rates[0]).toEqual({ iface: 'eth0', rx: 10, tx: 10 });
    expect(rates[1]).toEqual({ iface: 'eth1', rx: null, tx: null });
  });
});

describe('createNetworkRateTracker —— 按 serverId 缓存上一次采样', () => {
  it('首次 null，第二次为差值/秒（同一台机器）', () => {
    let clock = 1_000_000;
    const tracker = createNetworkRateTracker({ now: () => clock });
    const counters = parseProcNetDev(PROC_NET_DEV).filter(r => isPhysicalInterface(r.iface));

    const first = tracker.update('srv-t4', counters);
    expect(first).toEqual([{ iface: 'eth0', rx: null, tx: null }]);

    // 1 秒后：eth0 多收 2048 字节、多发 1024 字节
    clock += 1000;
    const second = tracker.update('srv-t4', [
      { iface: 'eth0', rxBytes: 69448299 + 2048, txBytes: 22274522 + 1024 },
    ]);
    expect(second).toEqual([{ iface: 'eth0', rx: 2048, tx: 1024 }]);
  });

  it('不同 serverId 各自独立（不会拿 A 的基线算 B 的速率）', () => {
    let clock = 0;
    const tracker = createNetworkRateTracker({ now: () => clock });
    tracker.update('srv-a', [{ iface: 'eth0', rxBytes: 1000, txBytes: 1000 }]);
    clock += 1000;
    const b = tracker.update('srv-b', [{ iface: 'eth0', rxBytes: 9999, txBytes: 9999 }]);
    expect(b).toEqual([{ iface: 'eth0', rx: null, tx: null }]);
    expect(tracker.size()).toBe(2);
  });

  it('并发/极短间隔的采样不覆盖基线（避免速率变成几百毫秒的抖动）', () => {
    let clock = 0;
    const tracker = createNetworkRateTracker({ now: () => clock });
    tracker.update('srv-a', [{ iface: 'eth0', rxBytes: 0, txBytes: 0 }]);

    // 100ms 后第二次采样：照常给速率，但基线仍是 t=0 那份
    clock += 100;
    const soon = tracker.update('srv-a', [{ iface: 'eth0', rxBytes: 100, txBytes: 100 }]);
    expect(soon).toEqual([{ iface: 'eth0', rx: 1000, tx: 1000 }]);

    // 再 5s：差值相对的是 t=0 的基线（1000 字节 / 5.1s = 196 B/s），不是那 100ms
    clock += 5000;
    const later = tracker.update('srv-a', [{ iface: 'eth0', rxBytes: 1000, txBytes: 1000 }]);
    expect(later).toEqual([{ iface: 'eth0', rx: 196, tx: 196 }]);
  });

  it('空采样不覆盖基线（一次权限失败不会让下一次也变「首次」）', () => {
    let clock = 0;
    const tracker = createNetworkRateTracker({ now: () => clock });
    tracker.update('srv-a', [{ iface: 'eth0', rxBytes: 1000, txBytes: 1000 }]);
    clock += 1000;
    expect(tracker.update('srv-a', [])).toEqual([]);
    clock += 1000;
    const rates = tracker.update('srv-a', [{ iface: 'eth0', rxBytes: 3000, txBytes: 2000 }]);
    // 基线仍是 t=0 那份，间隔 2s：(3000-1000)/2 = 1000 B/s
    expect(rates).toEqual([{ iface: 'eth0', rx: 1000, tx: 500 }]);
  });

  it('超过 5 分钟没访问的条目会被清理（内存不无限增长）', () => {
    let clock = 0;
    const tracker = createNetworkRateTracker({ now: () => clock, idleTtlMs: 5 * 60 * 1000 });
    tracker.update('srv-old', [{ iface: 'eth0', rxBytes: 1, txBytes: 1 }]);
    tracker.update('srv-fresh', [{ iface: 'eth0', rxBytes: 1, txBytes: 1 }]);
    expect(tracker.size()).toBe(2);

    clock = 5 * 60 * 1000 + 1;
    tracker.update('srv-fresh', [{ iface: 'eth0', rxBytes: 2, txBytes: 2 }]);
    expect(tracker.size()).toBe(1);
    expect(tracker._samples.has('srv-old')).toBe(false);
  });
});

describe('parseMpstatCores —— mpstat -P ALL 1 1', () => {
  it('逐核使用率（100 - %idle），跳过 all 汇总与表头', () => {
    expect(parseMpstatCores(MPSTAT_ALL)).toEqual([50, 0, 33.3, 99.9]);
  });

  it('空样本 → []（不填假数据）', () => {
    expect(parseMpstatCores('')).toEqual([]);
    expect(parseMpstatCores(undefined)).toEqual([]);
    // 只有汇总行（没 -P ALL 时的输出）也拿不到逐核数据
    expect(parseMpstatCores('17:45:01     all    1.00    0.00    0.00    0.00    0.00    0.00    0.00    0.00    0.00   99.00')).toEqual([]);
    // command -v mpstat 失败时的报错文本
    expect(parseMpstatCores('sh: mpstat: not found')).toEqual([]);
  });
});

describe('无 mpstat 时的退化路径（两次 /proc/stat）', () => {
  const SNAP = [
    'SNAP1:cpu0:1000:800',
    'SNAP1:cpu1:1000:500',
    'SNAP2:cpu0:2000:1400',
    'SNAP2:cpu1:2000:1500',
  ].join('\n');

  it('按两次累计值算每核使用率', () => {
    // cpu0：dTotal 1000、dIdle 600 → 40%；cpu1：dIdle 1000 → 0%
    expect(computeCoreUsage(...Object.values(parseProcStatSnapshots(SNAP)))).toEqual([40, 0]);
  });

  it('缺一次采样 / 总时间没增长 → []', () => {
    const { snap1 } = parseProcStatSnapshots('SNAP1:cpu0:1000:800');
    expect(computeCoreUsage(snap1, [])).toEqual([]);
    expect(computeCoreUsage(snap1, snap1)).toEqual([]);
  });
});

describe('extractSection —— 从远端输出里切出 BEGIN/END 区块', () => {
  it('只返回区块内的原始行（/proc/net/dev 那种多行输出）', () => {
    const lines = ['CPU:1.5', 'NETDEV_BEGIN', '  eth0: 1 2 3 4 5 6 7 8 9 10', 'NETDEV_END', 'PROC:1:node:1:2'];
    const section = extractSection(lines, 'NETDEV');
    expect(section.trim()).toBe('eth0: 1 2 3 4 5 6 7 8 9 10');
    expect(parseProcNetDev(section)).toEqual([{ iface: 'eth0', rxBytes: 1, txBytes: 9 }]);
  });

  it('没有该区块 → 空字符串', () => {
    expect(extractSection(['CPU:1.5'], 'MPSTAT')).toBe('');
    expect(extractSection(undefined, 'MPSTAT')).toBe('');
  });
});
