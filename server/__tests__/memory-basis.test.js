/**
 * 内存口径：可用内存（UAT-01 / P1 数据可信度）
 *
 * 事故：`server/routes/monitor.js` 原来用 `si.mem().used` 算内存占用，而
 * systeminformation 的 `used = total - free`（只扣 MemFree），把内核随时能回收的
 * page cache / SReclaimable 也算成"已用"。243 生产实测同一时刻：
 *
 *   OpenLog 内存卡片   118.84 / 125.56 GB = 94.7%
 *   free -h            used 71Gi、buff/cache 47Gi、available 36Gi
 *   /proc/meminfo      MemAvailable 36.4Gi
 *
 * 于是每个新会话必弹「资源即将耗尽，请立即处理」全屏遮罩，运维去清一台还有
 * 36 GiB 可用的机器；1000 台规模下带缓存负载的机器长期"超标"，告警失去意义。
 *
 * 这里锁死新口径：
 *   1. used = total - available，percent = used / total；
 *   2. available 缺失 / 0 / 非有限 → 回退 used = total - free 且 basis = 'legacy'，
 *      **不能**出现 NaN、也不能算出 0%；
 *   3. 容量告警判定用的是新口径（同样的内存状态，告警该弹才弹）。
 *
 * 注意这是**宿主视角**：`/proc/meminfo` 的 MemAvailable 不按 cgroup 隔离。
 * 容器加 `--memory` 限额后 available 不反映限额，要改读 memory.max / memory.current
 * —— 见 `routes/monitor.js#memorySnapshot` 注释，别把这个口径当通用。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// 打桩系统库：真跑会去扫本机硬件，数值不可控
const siMock = {
  currentLoad: vi.fn(),
  mem: vi.fn(),
  fsSize: vi.fn(),
  networkStats: vi.fn(),
  processes: vi.fn(),
  time: vi.fn(),
};
vi.mock('systeminformation', () => ({ default: siMock, ...siMock }));

// 非 production 不会走宿主机 SSH 兜底，但打桩保证任何分支都不碰网络
vi.mock('../gpu-host-ssh.js', () => ({ queryHostGpu: vi.fn(async () => []) }));

// 本机可能真的装了 nvidia-smi（Lead 的机器就有），不打桩会被真实硬件破坏
const execFileSyncMock = vi.fn(() => { throw new Error('nvidia-smi not found'); });
vi.mock('node:child_process', () => ({ execFileSync: execFileSyncMock, default: { execFileSync: execFileSyncMock } }));

const { collectSystemStats, memorySnapshot } = await import('../routes/monitor.js');
const { evaluateCapacityAlerts, normalizeThresholds } = await import('../capacity-alerts.js');

const GIB = 1024 ** 3;

beforeEach(() => {
  siMock.currentLoad.mockResolvedValue({ currentLoad: 12.5, cpus: [{ load: 10 }] });
  siMock.fsSize.mockResolvedValue([{ fs: '/dev/sda3', used: 1e9, size: 4e9, use: 25 }]);
  siMock.networkStats.mockResolvedValue([{ iface: 'eth0', rx_sec: 1000, tx_sec: 500 }]);
  siMock.processes.mockResolvedValue({ list: [{ pid: 1, name: 'node', cpu: 1, mem: 2 }], all: 1 });
  siMock.time.mockReturnValue({ uptime: 86400 });
  siMock.mem.mockResolvedValue({ total: 100, free: 10, available: 40, buffcache: 50 });
});

/** 采一次，settings 用于容量告警阈值 */
function collect(settings = {}) {
  return collectSystemStats({ settings });
}

/** 所有数值字段都必须是有限数 —— 这是「不能出现 NaN」的硬约束 */
function expectNoNaN(memory) {
  for (const field of ['used', 'total', 'free', 'percent']) {
    expect(Number.isFinite(memory[field]), `${field} 必须是有限数，实际 ${memory[field]}`).toBe(true);
  }
  // available / cached 允许为 null（"未知"），但不允许 NaN / undefined 之外的怪值
  for (const field of ['available', 'cached']) {
    const v = memory[field];
    expect(v === null || Number.isFinite(v), `${field} 只能是有限数或 null，实际 ${v}`).toBe(true);
  }
}

describe('memorySnapshot —— 可用内存口径', () => {
  it('available 可用时 used = total - available，basis = available', () => {
    const m = memorySnapshot({ total: 100, free: 10, available: 40, buffcache: 50 });
    expect(m.used).toBe(60);
    expect(m.percent).toBe(60);
    expect(m.total).toBe(100);
    expect(m.free).toBe(10);
    expect(m.available).toBe(40);
    expect(m.cached).toBe(50);
    expect(m.basis).toBe('available');
    expectNoNaN(m);
  });

  it('percentRaw 保留精度，percent 只保留 1 位小数', () => {
    // 125.56GiB 总、36.4GiB 可用 → (125.56-36.4)/125.56 ≈ 71.01%
    const m = memorySnapshot({ total: 125.56 * GIB, free: 6.7 * GIB, available: 36.4 * GIB, buffcache: 47.6 * GIB });
    expect(m.basis).toBe('available');
    expect(m.percent).toBeCloseTo(71.0, 1);
    expect(m.percentRaw).toBeGreaterThan(m.percent - 0.05);
    expect(m.percentRaw).toBeLessThan(m.percent + 0.05);
  });

  it('available 缺失 → 回退 used = total - free，basis = legacy，available 为 null（不是 0）', () => {
    const m = memorySnapshot({ total: 100, free: 10, buffcache: 50 });
    expect(m.used).toBe(90);
    expect(m.percent).toBe(90);
    expect(m.basis).toBe('legacy');
    expect(m.available).toBeNull();
    expect(m.cached).toBe(50);
    expectNoNaN(m);
  });

  it.each([
    ['0', 0],
    ['负数', -1],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['undefined', undefined],
    ['字符串脏值', 'abc'],
  ])('available = %s 时回退 legacy 且不产生 NaN', (_label, available) => {
    const m = memorySnapshot({ total: 100, free: 10, available, buffcache: 50 });
    expect(m.basis).toBe('legacy');
    expect(m.used).toBe(90);
    expect(m.percent).toBe(90);
    expect(m.available).toBeNull();
    expectNoNaN(m);
  });

  it('total 缺失 / 0 时 percent 是 0 而不是 NaN', () => {
    const m = memorySnapshot({ total: 0, free: 0, available: 10 });
    expect(m.total).toBe(1);
    expect(m.percent).toBe(0);
    expectNoNaN(m);
    const m2 = memorySnapshot({});
    expect(m2.total).toBe(1);
    expect(m2.percent).toBe(0);
    expectNoNaN(m2);
  });

  it('available > total（脏数据）时 used 被夹到 0，percent 不会变负', () => {
    const m = memorySnapshot({ total: 100, free: 10, available: 400, buffcache: 0 });
    expect(m.used).toBe(0);
    expect(m.percent).toBe(0);
    expect(m.basis).toBe('available');
  });
});

describe('collectSystemStats —— 响应体 memory 字段', () => {
  it('100/10/40/50 → used 60、percent 60、available 40、basis available', async () => {
    const stats = await collect();
    expect(stats.memory.used).toBe(60);
    expect(stats.memory.percent).toBe(60);
    expect(stats.memory.available).toBe(40);
    expect(stats.memory.cached).toBe(50);
    expect(stats.memory.basis).toBe('available');
    // 既有字段一个不少，名字不变
    expect(stats.memory.total).toBe(100);
    expect(stats.memory.free).toBe(10);
    expectNoNaN(stats.memory);
    // percentRaw 是内部量，不许漏进响应体
    expect(stats.memory.percentRaw).toBeUndefined();
  });

  it('available 缺失时响应体标 legacy，used 退回 total - free', async () => {
    siMock.mem.mockResolvedValue({ total: 100, free: 10, buffcache: 50 });
    const stats = await collect();
    expect(stats.memory).toMatchObject({ used: 90, total: 100, free: 10, percent: 90, basis: 'legacy', available: null });
    expectNoNaN(stats.memory);
  });

  it('243 回归：同样一台机器不再报 94.7%', async () => {
    siMock.mem.mockResolvedValue({
      total: 125.56 * GIB,
      free: 6.7 * GIB,
      available: 36.4 * GIB,
      buffcache: 47.6 * GIB,
    });
    const stats = await collect();
    expect(stats.memory.basis).toBe('available');
    // 旧口径 (total-free)/total ≈ 94.7%；新口径 ≈ 71%
    expect(stats.memory.percent).toBeGreaterThan(70);
    expect(stats.memory.percent).toBeLessThan(72);
    expect(stats.memory.percent).not.toBe(94.7);
    expect(stats.memory.available).toBeCloseTo(36.4 * GIB, 0);
  });
});

describe('容量告警用新口径', () => {
  it('60% 时 90% 阈值不告警', async () => {
    const stats = await collect({ capacityAlertEnabled: true });
    expect(stats.memory.percent).toBe(60);
    expect(stats.capacityThresholds.memoryPercent).toBe(90);
    expect(stats.capacityAlerts.filter((a) => a.kind === 'memory')).toEqual([]);
  });

  it('available = 5（95%）时告警，且 percent 与新口径一致', async () => {
    siMock.mem.mockResolvedValue({ total: 100, free: 1, available: 5, buffcache: 90 });
    const stats = await collect({ capacityAlertEnabled: true });
    expect(stats.memory.percent).toBe(95);
    const mem = stats.capacityAlerts.find((a) => a.kind === 'memory');
    expect(mem).toBeTruthy();
    expect(mem.level).toBe('critical');
    expect(mem.percent).toBe(95);
    expect(mem.threshold).toBe(90);
  });

  it('legacy 回退时告警仍按回退后的百分比判（95% 照样弹）', async () => {
    siMock.mem.mockResolvedValue({ total: 100, free: 5, buffcache: 40 });
    const stats = await collect({ capacityAlertEnabled: true });
    expect(stats.memory.basis).toBe('legacy');
    expect(stats.memory.percent).toBe(95);
    expect(stats.capacityAlerts.some((a) => a.kind === 'memory')).toBe(true);
  });

  it('自定义阈值 70% 时，71% 的新口径会告警（此前 90 阈值下静默）', async () => {
    siMock.mem.mockResolvedValue({ total: 100, free: 6, available: 29, buffcache: 60 });
    const stats = await collect({ capacityAlertEnabled: true, capacityAlertMemoryPercent: 70 });
    expect(stats.capacityThresholds.memoryPercent).toBe(70);
    expect(stats.memory.percent).toBe(71);
    expect(stats.capacityAlerts.some((a) => a.kind === 'memory')).toBe(true);
  });

  it('直接对接 evaluateCapacityAlerts：口径由调用方传入的百分比决定', () => {
    const thresholds = normalizeThresholds({});
    // 60% → 不告警
    expect(evaluateCapacityAlerts({ memoryPercent: 60, disks: [] }, thresholds)).toEqual([]);
    // 95% → 告警（critical）
    expect(evaluateCapacityAlerts({ memoryPercent: 95, disks: [] }, thresholds)[0].level).toBe('critical');
  });
});
