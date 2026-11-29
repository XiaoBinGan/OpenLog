import clsx from 'clsx';
import { Monitor, Server, Activity, HardDrive, Cpu, ChevronDown } from 'lucide-react';
import { useDevice } from '../contexts/DeviceContext';
import { apiFetch } from '../api/client';
import { summarizeDisks } from '../utils/diskUsage';
import { useState } from 'react';
import { usePolling } from '../utils/usePolling';
import NotificationCenter from './NotificationCenter';
import {
  useMonitorSnapshot,
  monitorDeviceKey,
  publishMonitorSnapshot,
  type MonitorStatsResponse,
} from '../utils/monitorSnapshot';

interface QuickStats {
  cpu: number;
  memory: number;
  disk: number;
}

/**
 * /api/remote/servers/:id/stats（远程）—— 历史上输出过两种格式，
 * 所以每个字段都可能是对象或字符串。
 *
 * P3-5 后半：远程也走共享快照。以前顶栏打一次、Dashboard 远程分支再打一次，
 * 于是「远程设备」同屏同样是两个数。现在远程解析后同样 publishMonitorSnapshot，
 * `deviceKey` 用 `remote:<id>`；Dashboard 只消费，不再自己请求远程 stats。
 */
interface RemoteStatsResponse {
  offline?: boolean;
  cpu?: number | string | { load?: number };
  memory?: number | string | { used: number; total?: number };
  disk?: number | string | { used?: number; total?: number }[];
}

// ─── 共享监控快照（243 报告 P3-5）────────────────────────────────────────
//
// 现象：同一屏上顶栏显示 `CPU: 4.5%`，仪表盘卡片显示 `2.7%`。
//
// 根因不是解析口径，而是**两份数据**：GlobalStatusBar 和 Dashboard 各自每 5s
// 请求一次 /api/monitor/stats，两次请求的打点时刻差了几百毫秒到几秒，采样结果
// 本来就不可能相等。只要还是两次请求，任何「对齐小数位」的修补都治不好。
//
// 修法：把「当前设备的监控快照」提成一个模块级单例 store，
//   - GlobalStatusBar 是唯一生产者（它本来就每 5s 轮询一次，职责不变）；
//   - Dashboard 只消费同一份快照，不再自己请求本机 stats；
//   - `sampledAt` 就是「同一次采样」的断言 key：两处渲染出的数字来自同一个对象，
//     所以任何一次渲染里两边必然相等。
//
// 为什么用 useSyncExternalStore 而不是新建 Context Provider：顶栏是 Layout 的直接
// 子节点、仪表盘在 <Outlet /> 里，两者是兄弟；用 Context 得改 Layout/Provider 层级，
// 会牵到其它页面与 Provider 顺序。单例 store 的改动面只有「谁发布、谁消费」两处，
// 且不引入任何新依赖。



const EMPTY_QUICK_STATS: QuickStats = { cpu: 0, memory: 0, disk: 0 };

export default function GlobalStatusBar({ demo = false }: { demo?: boolean }) {
  const { selectedDevice, setSelectedDevice, devices, isRemote, getDeviceStatusColor } = useDevice();
  const [showDropdown, setShowDropdown] = useState(false);

  const deviceKey = monitorDeviceKey(isRemote, selectedDevice.id);
  const monitorSnapshot = useMonitorSnapshot();
  // 快照还是别的设备的（刚切设备 / 首次还没采到）→ 当作「无数据」，
  // 宁可显示「—」也不显示上一台机器的数字（与 Dashboard 卡片同一判据）
  const hasLiveStats = monitorSnapshot.deviceKey === deviceKey && monitorSnapshot.sampledAt > 0;
  const stats: QuickStats = hasLiveStats
    ? { cpu: monitorSnapshot.cpu, memory: monitorSnapshot.memory, disk: monitorSnapshot.disk }
    : EMPTY_QUICK_STATS;
  /** 没有属于当前设备的采样就显示「—」：0.0% 会让人误以为「一切正常」 */
  const pctText = (val: number) => (hasLiveStats ? `${val.toFixed(1)}%` : '—');

  // 获取快速统计（页面隐藏时暂停，切回来立刻补一次）
  // P3-5：这里同时是「唯一采样点」—— 解析结果发布到共享快照，仪表盘读同一份。
  usePolling(async () => {
    try {
      if (isRemote) {
        const data = await apiFetch<RemoteStatsResponse>(`/api/remote/servers/${selectedDevice.id}/stats`);
        if (data.offline) return; // 未连接，静默跳过

        // 解析远程统计 - 新结构化格式
        let cpu = 0, memory = 0, disk = 0;

        if (data.cpu) {
          // 新格式: {load: 0.2, cores: []} 或旧格式: "0.1"
          cpu = typeof data.cpu === 'object' ? data.cpu.load ?? 0 : parseFloat(String(data.cpu).match(/([\d.]+)/)?.[1] || '0');
        }

        if (data.memory) {
          // 新格式: {used: ..., total: ...} 或旧格式: "12950.0/128568.0 MB (10.1%)"
          if (typeof data.memory === 'object') {
            memory = (data.memory.used / (data.memory.total || 1)) * 100;
          } else {
            const match = String(data.memory).match(/\(([\d.]+)%\)/);
            if (match) memory = parseFloat(match[1]);
          }
        }

        if (data.disk) {
          // 新格式: [{usePercent: 23}] 或旧格式: "388G/1.8T (23%)"
          if (Array.isArray(data.disk)) {
            // 同一块盘的重复条目（bind mount / APFS 卷）由 summarizeDisks 去重，
            // 直接求和会算出 476.9% 这类不可能的值
            disk = summarizeDisks(data.disk).percent;
          } else {
            const match = String(data.disk).match(/(\d+)%/);
            if (match) disk = parseFloat(match[1]);
          }
        }

        // P3-5（后半）：远程也发布到同一个共享快照 —— 本机与远程只有「解析规则」
        // 不同（远程要兼容旧的字符串格式），「谁是唯一采样点」完全一致。
        // payload 原样透传远程响应：Dashboard 需要分区明细 / 网络 / GPU，
        // 而远程响应的形状（cpu 可能是 number|string|object）与 MonitorStatsResponse
        // 并不等价，所以这里显式 cast 成 unknown 形态由消费方自行解析（见 Dashboard
        // 的 parseRemoteStatsPayload），不为了迁就类型而改写共享 store 的导出签名。
        publishMonitorSnapshot({
          deviceKey,
          cpu,
          memory,
          disk,
          payload: data as unknown as MonitorStatsResponse,
        });
      } else {
        // 轮询失败时静默跳过（保留原有的诊断日志），不抛到外层
        const data = await apiFetch<MonitorStatsResponse>('/api/monitor/stats').catch((err: unknown) => {
          console.error('Monitor stats request failed:', (err as Error).message);
          return null;
        });
        if (!data) return;
        const disks = data.disk ?? [];
        publishMonitorSnapshot({
          deviceKey,
          cpu: data.cpu?.load || 0,
          memory: data.memory ? (data.memory.used / (data.memory.total || 1)) * 100 : 0,
          // 服务端已去重，这里再兜一层（旧版服务端 / 重复 bind mount 都不会算成 >100%）
          disk: summarizeDisks(disks).percent,
          // 原始响应一并发布：仪表盘卡片的 used/total、分区明细、gpus 都来自它
          payload: data,
        });
      }
    } catch {
      // 静默跳过（未连接、网络波动等）
    }
  }, 5000, [selectedDevice.id, isRemote]);

  // 设备列表刷新交给 DeviceContext（它内部已经每 30s 轮询一次），这里不再重复拉一遍 ——
  // 之前 GlobalStatusBar 与 DeviceContext 各拉一次 /api/remote/servers，等于双倍请求。

  return (
    <div
      className={clsx(
        'fixed left-0 right-0 h-14 bg-dark-900/95 backdrop-blur border-b border-dark-800 z-30 hidden md:flex items-center px-6 gap-8',
        // 演示横幅占了视口顶部 32px（h-8），状态栏整体下移，避免互相遮挡
        demo ? 'top-8' : 'top-0',
      )}
    >
      {/* Logo / Title - 左侧 */}
      <div className="flex items-center gap-2 text-sm font-bold text-accent-400">
        <span>📊</span>
        <span>OpenLog</span>
      </div>

      {/* 快速统计 - 中间 */}
      <div className="flex items-center gap-6 text-sm ml-auto">
        {/* P3-5：CPU 数字来自共享快照（与仪表盘卡片同一个对象 / 同一个 sampledAt），
            title 里标出采样时刻 —— 「两处数字为什么必须一样」是可验证的。 */}
        <div
          className="flex items-center gap-1.5"
          data-testid="global-status-cpu"
          data-sampled-at={hasLiveStats ? monitorSnapshot.sampledAt : undefined}
          title={hasLiveStats
            ? `采样于 ${new Date(monitorSnapshot.sampledAt).toLocaleTimeString('zh-CN')}`
            : '等待首次采样'}
        >
          <Cpu className={`w-4 h-4 ${stats.cpu > 80 ? 'text-red-400' : stats.cpu > 50 ? 'text-yellow-400' : 'text-accent-400'}`} />
          <span className="text-dark-400">CPU:</span>
          <span className={`font-mono font-semibold ${stats.cpu > 80 ? 'text-red-400' : stats.cpu > 50 ? 'text-yellow-400' : 'text-dark-200'}`}>
            {pctText(stats.cpu)}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <Activity className={`w-4 h-4 ${stats.memory > 80 ? 'text-red-400' : stats.memory > 50 ? 'text-yellow-400' : 'text-purple-400'}`} />
          <span className="text-dark-400">内存:</span>
          <span className={`font-mono font-semibold ${stats.memory > 80 ? 'text-red-400' : stats.memory > 50 ? 'text-yellow-400' : 'text-dark-200'}`}>
            {pctText(stats.memory)}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <HardDrive className={`w-4 h-4 ${stats.disk > 90 ? 'text-red-400' : stats.disk > 70 ? 'text-yellow-400' : 'text-orange-400'}`} />
          <span className="text-dark-400">磁盘:</span>
          <span className={`font-mono font-semibold ${stats.disk > 90 ? 'text-red-400' : stats.disk > 70 ? 'text-yellow-400' : 'text-dark-200'}`}>
            {pctText(stats.disk)}
          </span>
        </div>

        {/* 通知中心：铃铛 + 未读红点（仅图标，放在磁盘右侧） */}
        <NotificationCenter />
      </div>

      {/* 分隔线 */}
      <div className="w-px h-8 bg-dark-700" />

      {/* 设备选择器 - 右侧 */}
      <div className="relative">
        <button
          onClick={() => setShowDropdown(!showDropdown)}
          className="flex items-center gap-2.5 px-4 py-2 rounded-lg bg-gradient-to-r from-accent-600/20 to-accent-500/20 hover:from-accent-600/30 hover:to-accent-500/30 border border-accent-500/30 transition-all"
        >
          {selectedDevice.id === 'local' ? (
            <Monitor className="w-4 h-4 text-accent-400" />
          ) : (
            <Server className="w-4 h-4 text-green-400" />
          )}
          <span className="text-sm font-semibold text-accent-100">{selectedDevice.name}</span>
          <span className={`w-2.5 h-2.5 rounded-full ${getDeviceStatusColor(selectedDevice)} animate-pulse`} />
          <ChevronDown className={`w-4 h-4 text-accent-400 transition-transform duration-200 ${showDropdown ? 'rotate-180' : ''}`} />
        </button>

        {showDropdown && (
          <>
            {/* 背景遮罩 */}
            <div
              className="fixed inset-0 z-40"
              onClick={() => setShowDropdown(false)}
            />

            {/* 下拉菜单 */}
            <div className="absolute top-full mt-3 right-0 min-w-[280px] bg-dark-900 border border-dark-700 rounded-xl shadow-2xl z-50 overflow-hidden animate-scale-in">
              <div className="px-4 py-3 bg-dark-800/50 border-b border-dark-700">
                <p className="text-xs font-semibold text-accent-400 uppercase tracking-wide">📡 选择监控设备</p>
              </div>

              <div className="py-1 max-h-[400px] overflow-y-auto">
                {devices.map((device) => (
                  <button
                    key={device.id}
                    onClick={() => {
                      setSelectedDevice(device);
                      setShowDropdown(false);
                    }}
                    className={`w-full flex items-center gap-3 px-4 py-3 transition-all border-l-2 ${
                      selectedDevice.id === device.id
                        ? 'bg-accent-500/15 border-l-accent-500 text-accent-100'
                        : 'border-l-transparent text-dark-300 hover:bg-dark-800/50'
                    }`}
                  >
                    {device.id === 'local' ? (
                      <Monitor className="w-4 h-4 flex-shrink-0 text-blue-400" />
                    ) : (
                      <Server className="w-4 h-4 flex-shrink-0 text-green-400" />
                    )}

                    <div className="flex-1 text-left">
                      <p className="text-sm font-medium">{device.name}</p>
                      {device.id !== 'local' && (
                        <p className="text-xs text-dark-500 mt-0.5">
                          {(device as any).host || 'Remote Server'}
                        </p>
                      )}
                    </div>

                    <span className={`w-2 h-2 rounded-full ${getDeviceStatusColor(device)} flex-shrink-0`} />
                  </button>
                ))}
              </div>

              {devices.length === 1 && (
                <div className="px-4 py-4 text-xs text-dark-500 text-center border-t border-dark-800 bg-dark-800/30">
                  💡 暂无远程服务器连接
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
