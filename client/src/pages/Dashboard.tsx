import { useState, useEffect, useCallback } from 'react';
import { 
  Activity, 
  Cpu, 
  HardDrive, 
  Network, 
  AlertTriangle, 
  CheckCircle,
  Clock,
  Zap,
  Monitor,
  Loader,
  RotateCcw
} from 'lucide-react';
import { LineChart, Line, AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';
import { useDevice } from '../contexts/DeviceContext';
import { withWsToken, wsProtocols } from '../api/auth';
import { apiFetch } from '../api/client';

import type { MonitorStats, MonitorHistory, Log, RemoteServer } from '../types';
import { summarizeDisks } from '../utils/diskUsage';
// P3-5：顶栏（GlobalStatusBar）是本机监控的唯一采样点，卡片读同一份共享快照
import { monitorDeviceKey, useMonitorSnapshot } from '../utils/monitorSnapshot';

// ─── Panel drag-and-drop system ───────────────────────────────────────────

type PanelId =
  | 'stats-cards'
  | 'gpu-cards'
  | 'cpu-memory-chart'
  | 'network-chart'
  | 'recent-logs'
  | 'quick-stats';

const DEFAULT_PANEL_ORDER: PanelId[] = [
  'stats-cards',
  'gpu-cards',
  'cpu-memory-chart',
  'network-chart',
  'recent-logs',
  'quick-stats',
];

const PANEL_STORAGE_KEY = 'openlog-dashboard-panel-order';

function loadPanelOrder(): PanelId[] {
  try {
    const raw = localStorage.getItem(PANEL_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length === DEFAULT_PANEL_ORDER.length) {
        // Validate that all expected IDs are present
        const set = new Set(parsed);
        if (DEFAULT_PANEL_ORDER.every(id => set.has(id))) {
          return parsed as PanelId[];
        }
      }
    }
  } catch { /* ignore */ }
  return [...DEFAULT_PANEL_ORDER];
}

function savePanelOrder(order: PanelId[]) {
  localStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify(order));
}

// ─── Drag handle icon (6-dot grip) ───────────────────────────────────────

function GripIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <circle cx="4" cy="3" r="1.2" />
      <circle cx="8" cy="3" r="1.2" />
      <circle cx="12" cy="3" r="1.2" />
      <circle cx="4" cy="8" r="1.2" />
      <circle cx="8" cy="8" r="1.2" />
      <circle cx="12" cy="8" r="1.2" />
      <circle cx="4" cy="13" r="1.2" />
      <circle cx="8" cy="13" r="1.2" />
      <circle cx="12" cy="13" r="1.2" />
    </svg>
  );
}

// ─── Draggable panel wrapper ─────────────────────────────────────────────

function DraggablePanel({
  index,
  dragState,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  title,
  titleIcon,
  children,
}: {
  panelId: PanelId;
  index: number;
  length: number;
  dragState: { draggedIndex: number | null; overIndex: number | null };
  onDragStart: (e: React.DragEvent, index: number) => void;
  onDragOver: (e: React.DragEvent, index: number) => void;
  onDrop: (e: React.DragEvent, index: number) => void;
  onDragEnd: () => void;
  title?: string;
  titleIcon?: React.ReactNode;
  children: React.ReactNode;
}) {
  const isDragging = dragState.draggedIndex === index;
  const isDragOver = dragState.overIndex === index && dragState.draggedIndex !== index;

  return (
    <div
      onDragStart={(e) => onDragStart(e, index)}
      onDragOver={(e) => onDragOver(e, index)}
      onDrop={(e) => onDrop(e, index)}
      onDragEnd={onDragEnd}
      className={`relative transition-all duration-200 ${
        isDragging
          ? 'opacity-40 ring-2 ring-dashed ring-accent-500 rounded-xl'
          : 'opacity-100'
      } ${
        isDragOver ? 'scale-[1.02]' : ''
      }`}
    >
      {/* Drag handle — visible on hover */}
      {title && (
        <div className="flex items-center gap-2 mb-2 group/drag">
          <div
            draggable
            title="按住拖动排序"
            className="cursor-grab active:cursor-grabbing p-1 -ml-1 rounded opacity-0 group-hover/drag:opacity-100 transition-opacity text-dark-500 hover:text-dark-300"
          >
            <GripIcon />
          </div>
          {titleIcon}
          <h3 className="text-lg font-semibold">{title}</h3>
        </div>
      )}

      {/* Drop indicator line */}
      {isDragOver && !isDragging && (
        <div className="absolute -top-1 left-0 right-0 h-0.5 bg-accent-500 rounded-full shadow-lg shadow-accent-500/50 z-10" />
      )}

      {children}
    </div>
  );
}

// ─── Main Dashboard component ─────────────────────────────────────────────

export default function Dashboard() {
  const { selectedDevice, isRemote } = useDevice();

  // P3-5：顶栏与卡片「同屏不同数」的修法 —— 两边读同一份快照。
  // 本机 stats 不再由本页请求（见下面 fetchDeviceData 的 local 分支）：
  // 顶栏每 5s 采样一次并发布，这里只消费，所以任何一次渲染里两处百分比必然相等。
  const monitorSnapshot = useMonitorSnapshot();
  const sharedDeviceKey = monitorDeviceKey(isRemote, selectedDevice.id);

  const [stats, setStats] = useState<MonitorStats | null>(null);
  const [history, setHistory] = useState<MonitorHistory[]>([]);
  const [recentLogs, setRecentLogs] = useState<Log[]>([]);
  const [loading, setLoading] = useState(false);
  const [logWs, setLogWs] = useState<WebSocket | null>(null);

  // Panel order state
  const [panelOrder, setPanelOrder] = useState<PanelId[]>(loadPanelOrder);
  const [dragState, setDragState] = useState<{ draggedIndex: number | null; overIndex: number | null }>({
    draggedIndex: null,
    overIndex: null,
  });

  // Persist order changes
  useEffect(() => {
    savePanelOrder(panelOrder);
  }, [panelOrder]);

  // Drag handlers
  const handleDragStart = useCallback((e: React.DragEvent, index: number) => {
    setDragState({ draggedIndex: index, overIndex: null });
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(index));
    // Make drag image semi-transparent
    if (e.currentTarget instanceof HTMLElement) {
      e.dataTransfer.setDragImage(e.currentTarget, 0, 0);
    }
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent, index: number) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragState(prev => {
      if (prev.overIndex === index) return prev;
      return { ...prev, overIndex: index };
    });
  }, []);

  const handleDrop = useCallback((e: React.DragEvent, index: number) => {
    e.preventDefault();
    setDragState(prev => {
      if (prev.draggedIndex === null || prev.draggedIndex === index) {
        return { draggedIndex: null, overIndex: null };
      }
      const from = prev.draggedIndex;
      setPanelOrder(current => {
        const next = [...current];
        const [moved] = next.splice(from, 1);
        next.splice(index, 0, moved);
        return next;
      });
      return { draggedIndex: null, overIndex: null };
    });
  }, []);

  const handleDragEnd = useCallback(() => {
    setDragState({ draggedIndex: null, overIndex: null });
  }, []);

  const handleResetLayout = useCallback(() => {
    setPanelOrder([...DEFAULT_PANEL_ORDER]);
  }, []);

  // 设备切换时重新加载数据
  useEffect(() => {
    // 关闭之前的 WebSocket
    if (logWs) {
      logWs.close();
    }
    
    // 重置状态
    setStats(null);
    setHistory([]);
    setRecentLogs([]);
    setLoading(true);
    
    const fetchDeviceData = async () => {
      try {
        if (!isRemote) {
          // P3-5：本机 stats **不在这里请求**。
          // 以前 Dashboard 与顶栏各请求一次 /api/monitor/stats，两次采样时刻不同，
          // 于是出现「顶栏 4.5% / 卡片 2.7%」。现在本机 stats 由顶栏统一采样、
          // 发布到共享快照，本页只拉历史曲线和最近日志（下面那个 effect 消费快照）。
          const [historyData, logsData] = await Promise.all([
            apiFetch<MonitorHistory[]>('/api/monitor/history?limit=30'),
            apiFetch<{ logs: Log[] }>('/api/logs?limit=10'),
          ]);
          setHistory(historyData);
          setRecentLogs(logsData.logs || []);
        } else {
          // 远程已连接，走 stats API
          const [statsData] = await Promise.all([
            apiFetch<MonitorStats>(`/api/remote/servers/${selectedDevice.id}/stats`)
          ]);
          
          // 解析远程统计数据为统一格式
          const remoteStats: MonitorStats & { gpus?: { index: number; name: string; util: number; memUsed: number; memTotal: number; temp: number }[] } = {
            cpu: { load: 0, cores: [] },
            memory: { used: 0, total: 1, free: 0 },
            disk: [],
            network: [],
            processes: []
          };

          // CPU
          if (typeof statsData.cpu === 'object' && statsData.cpu) {
            remoteStats.cpu.load = statsData.cpu.load ?? 0;
            remoteStats.cpu.cores = Array.isArray(statsData.cpu.cores) ? statsData.cpu.cores : [];
          }

          // 内存
          if (typeof statsData.memory === 'object' && statsData.memory) {
            remoteStats.memory = {
              used: statsData.memory.used ?? 0,
              total: statsData.memory.total ?? 1,
              free: statsData.memory.free ?? 0
            };
          }

          // 磁盘
          if (Array.isArray(statsData.disk)) {
            remoteStats.disk = statsData.disk.map((d: any) => ({
              name: d.name ?? '/',
              used: d.used ?? 0,
              total: d.total ?? 1,
              usePercent: d.usePercent ?? 0
            }));
          }

          // 网络
          if (Array.isArray(statsData.network)) {
            remoteStats.network = statsData.network;
          }

          // GPU（API 扩展字段）
          if (Array.isArray(statsData.gpus)) {
            remoteStats.gpus = statsData.gpus;
          }
          
          setStats(remoteStats);
          
          // 远程设备没有实时 WebSocket，创建模拟历史数据
          const now = Date.now();
          // 服务端现在给的是**速率**，首次采样为 null（没有基线）。图表只能画数值，
          // 这里把 null 当 0 是刻意的；文案侧（下面的卡片）才显示「—」。
          const remoteNetworkBps = Array.isArray(statsData.network) && statsData.network[0]
            ? (statsData.network[0].rx ?? 0) + (statsData.network[0].tx ?? 0)
            : 0;
          const mockHistory: MonitorHistory[] = Array.from({ length: 30 }, (_, i) => ({
            id: i,
            timestamp: new Date(now - (29 - i) * 5000).toISOString(),
            cpu: remoteStats.cpu.load * (0.8 + Math.random() * 0.4),
            memory: (remoteStats.memory.used / remoteStats.memory.total) * 100 * (0.9 + Math.random() * 0.2),
            disk: remoteStats.disk.length > 0 ? summarizeDisks(remoteStats.disk).percent : 0,
            network: remoteNetworkBps
          }));
          setHistory(mockHistory);
          
          // 加载远程日志
          try {
            const remoteServer = selectedDevice as RemoteServer;
            const filesData = await apiFetch<{ files?: { isLog?: boolean; path: string }[] }>(
              `/api/remote/servers/${selectedDevice.id}/files?path=${encodeURIComponent(remoteServer.logPath || '/var/log')}`
            );
            const logFile = filesData.files?.find((f) => f.isLog);
            if (logFile) {
              const logsData = await apiFetch<{ logs: Log[] }>(
                `/api/remote/servers/${selectedDevice.id}/logs?file=${encodeURIComponent(logFile.path)}&lines=10`
              );
              setRecentLogs(logsData.logs || []);
            }
          } catch (err) {
            console.error('Failed to load remote logs:', err);
          }
        }
      } catch (err) {
        console.error('Failed to fetch device data:', err);
      }
      setLoading(false);
    };
    
    fetchDeviceData();
    
    // HTTP 轮询（页面隐藏时不发请求，省带宽/CPU）。
    // P3-5：本机 stats 由顶栏（GlobalStatusBar）统一采样后发布，这里只轮询
    // 历史曲线 / 最近日志；数值口径不再有第二个采样点。
    const pollInterval = setInterval(() => {
      if (!document.hidden) fetchDeviceData();
    }, 5000);
    
    // 仅用于日志的 WebSocket（不包含监控数据）
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsInstance = new WebSocket(withWsToken(`${protocol}//${window.location.host}/ws`), wsProtocols());
    
    wsInstance.onmessage = (event) => {
      const data = JSON.parse(event.data);
      if (data.type === 'log') {
        setRecentLogs(prev => [data.data, ...prev].slice(0, 20));
      }
    };
    
    setLogWs(wsInstance);
    
    return () => {
      clearInterval(pollInterval);
      if (wsInstance) {
        wsInstance.close();
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 只依赖稳定字段而非整个对象：依赖整个对象会在每次 render 重跑（对象未 memo 化），导致重复请求甚至死循环
  }, [selectedDevice.id, isRemote]);

  /**
   * P3-5：消费顶栏发布的监控快照（本机）。
   *
   * 快照对象每次采样都是新的（sampledAt 一起变），所以这里每 5s 跟着更新一次，
   * 节奏与改造前「自己每 5s 请求一次」完全一致 —— 只是数据源从「本页的请求」
   * 换成了「顶栏的请求」，于是卡片和顶栏永远来自同一次采样。
   *
   * deviceKey 不匹配时不写：刚切设备的瞬间快照还是上一台的，
   * 宁可短暂显示 loading，也不显示别的机器的 CPU。
   */
  useEffect(() => {
    if (isRemote) return;
    if (monitorSnapshot.deviceKey !== sharedDeviceKey) return;
    if (monitorSnapshot.sampledAt === 0) return;
    // 顶栏发布的是 /api/monitor/stats 的原始响应；卡片侧所有字段都做了空值兜底
    setStats(monitorSnapshot.payload as MonitorStats | null);
  }, [monitorSnapshot, isRemote, sharedDeviceKey]);

  const formatPercent = (val: number | undefined | null) => {
    if (val === undefined || val === null || isNaN(val)) return '0.0';
    return val.toFixed(1);
  };

  /**
   * 网络速率文案。
   *
   * 服务端把 rx/tx 从「累计字节」改成「bytes/s」后，首次采样必然是 null（没有基线）。
   * 之前这里直接相加，null + null 会静默变成 0，界面显示「0 B/s」——看起来像没有流量，
   * 实际是「还不知道」。所以 null 一律显示「—」，只有真拿到速率才格式化。
   */
  const netRateText = (
    net: { rx?: number | null; tx?: number | null } | undefined,
    remote: boolean,
    field: 'both' | 'tx' = 'both',
  ) => {
    if (!net) return remote ? 'N/A' : '—';
    const value = field === 'tx' ? net.tx : (net.rx ?? 0) + (net.tx ?? 0);
    if (value == null) return '—';
    return formatBytes(value) + '/s';
  };

  const formatBytes = (bytes: number) => {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  };

  const getLevelColor = (level: string) => {
    const l = level.toUpperCase();
    if (l === 'ERROR' || l === 'FATAL') return 'text-red-500';
    if (l === 'WARN' || l === 'WARNING') return 'text-yellow-500';
    if (l === 'DEBUG' || l === 'TRACE') return 'text-purple-500';
    return 'text-blue-400';
  };

  // ─── Render individual panels ──────────────────────────────────────────

  const renderPanel = (panelId: PanelId) => {
    switch (panelId) {
      // ── Stats Cards ────────────────────────────────────────────────
      case 'stats-cards':
        return (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {/* CPU —— P3-5：本机走共享快照（stats 由顶栏发布的 payload 填充），
                所以这里的百分比与顶栏 CPU 是同一个 sampledAt 的同一个数 */}
            <div className="glass rounded-xl p-4" data-testid="dashboard-cpu"
              data-sampled-at={!isRemote && monitorSnapshot.sampledAt ? monitorSnapshot.sampledAt : undefined}>
              <div className="flex items-center justify-between mb-2">
                <Cpu className="w-5 h-5 text-accent-500" />
                <span className="text-xs text-dark-400">CPU</span>
              </div>
              <div className="text-2xl font-bold">
                {formatPercent(stats?.cpu?.load)}%
              </div>
              <div className="mt-2 h-1 bg-dark-800 rounded-full overflow-hidden">
                <div 
                  className={`h-full transition-all duration-500 ${
                    (stats?.cpu?.load ?? 0) > 80 ? 'bg-red-500' : 
                    (stats?.cpu?.load ?? 0) > 50 ? 'bg-yellow-500' : 
                    'bg-gradient-to-r from-accent-500 to-accent-400'
                  }`}
                  style={{ width: `${stats?.cpu?.load ?? 0}%` }}
                />
              </div>
            </div>

            {/* Memory */}
            <div className="glass rounded-xl p-4">
              <div className="flex items-center justify-between mb-2">
                <Activity className="w-5 h-5 text-purple-500" />
                <span className="text-xs text-dark-400">内存</span>
              </div>
              <div className="text-2xl font-bold">
                {formatPercent(stats?.memory ? (stats.memory.used / (stats.memory.total || 1)) * 100 : null)}%
              </div>
              <div className="mt-2 h-1 bg-dark-800 rounded-full overflow-hidden">
                <div 
                  className={`h-full transition-all duration-500 ${
                    (stats?.memory ? (stats.memory.used / (stats.memory.total || 1)) * 100 : 0) > 80 ? 'bg-red-500' : 
                    (stats?.memory ? (stats.memory.used / (stats.memory.total || 1)) * 100 : 0) > 50 ? 'bg-yellow-500' : 
                    'bg-gradient-to-r from-purple-500 to-purple-400'
                  }`}
                  style={{ width: `${stats?.memory ? (stats.memory.used / (stats.memory.total || 1)) * 100 : 0}%` }}
                />
              </div>
            </div>

            {/* Disk —— 先去重再统计：容器/APFS 会把同一块盘重复列成多条，
                直接按条数求平均或求和都会算出 >100% 的值 */}
            {(() => {
              const summary = summarizeDisks(stats?.disk);
              const tone = summary.percent > 90
                ? 'bg-red-500'
                : summary.percent > 70
                  ? 'bg-yellow-500'
                  : 'bg-gradient-to-r from-orange-500 to-orange-400';
              return (
                <div className="glass rounded-xl p-4">
                  <div className="flex items-center justify-between mb-2">
                    <HardDrive className="w-5 h-5 text-orange-500" />
                    <span className="text-xs text-dark-400">磁盘</span>
                  </div>
                  {summary.disks.length > 0 ? (
                    <>
                      <div className="text-2xl font-bold">{summary.percent.toFixed(1)}%</div>
                      <div
                        className="text-xs text-dark-500 mt-0.5 truncate"
                        title={summary.disks.map(d => `${d.name} ${(d.usePercent ?? 0).toFixed(1)}%`).join(' / ')}
                      >
                        {summary.disks.map(d => `${d.name} ${Math.round(d.usePercent ?? 0)}%`).join(' / ')}
                      </div>
                      <div className="mt-2 h-1.5 bg-dark-800 rounded-full overflow-hidden">
                        <div
                          className={`h-full transition-all duration-500 ${tone}`}
                          style={{ width: `${Math.min(summary.percent, 100)}%` }}
                        />
                      </div>
                      <div className="text-xs text-dark-400 mt-1">
                        已用 {formatBytes(summary.used)} / {formatBytes(summary.total)} · {summary.disks.length} 个分区
                      </div>
                    </>
                  ) : (
                    <div className="text-2xl font-bold">-</div>
                  )}
                </div>
              );
            })()}

            {/* Network */}
            <div className="glass rounded-xl p-4">
              <div className="flex items-center justify-between mb-2">
                <Network className="w-5 h-5 text-green-500" />
                <span className="text-xs text-dark-400">网络</span>
              </div>
              <div className="text-2xl font-bold">
                {netRateText(stats?.network?.[0], isRemote)}
              </div>
              {!isRemote && (
                <div className="mt-2 text-xs text-dark-500">
                  ↑ {netRateText(stats?.network?.[0], false, 'tx')}
                </div>
              )}
            </div>
          </div>
        );

      // ── GPU Cards ───────────────────────────────────────────────────
      case 'gpu-cards':
        if (!stats?.gpus || stats.gpus.length === 0) return null;
        return (
          <div className="glass rounded-xl p-4">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {stats.gpus.map((gpu) => (
                <div key={gpu.index} className="bg-dark-900/50 rounded-lg p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="font-medium text-sm truncate flex-1">{gpu.name}</div>
                    <span className={`text-xs font-medium ml-2 ${
                      gpu.temp > 80 ? 'text-red-400' : gpu.temp > 60 ? 'text-yellow-400' : 'text-emerald-400'
                    }`}>
                      {gpu.temp}°C
                    </span>
                  </div>

                  {/* GPU Util */}
                  <div>
                    <div className="flex justify-between text-xs text-dark-400 mb-1">
                      <span>GPU 利用率</span>
                      <span>{gpu.util}%</span>
                    </div>
                    <div className="h-2 bg-dark-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all duration-500 ${
                          gpu.util > 90 ? 'bg-red-500' : gpu.util > 70 ? 'bg-yellow-500' : 'bg-emerald-500'
                        }`}
                        style={{ width: `${gpu.util}%` }}
                      />
                    </div>
                  </div>

                  {/* GPU Memory */}
                  <div>
                    <div className="flex justify-between text-xs text-dark-400 mb-1">
                      <span>显存</span>
                      <span>{gpu.memUsed} / {gpu.memTotal} MB</span>
                    </div>
                    <div className="h-2 bg-dark-800 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-gradient-to-r from-cyan-500 to-cyan-400 transition-all duration-500"
                        style={{ width: `${Math.min((gpu.memUsed / gpu.memTotal) * 100, 100)}%` }}
                      />
                    </div>
                  </div>

                  {/* GPU Processes */}
                  {(gpu as any).processes && (gpu as any).processes.length > 0 && (
                    <div className="pt-2 border-t border-dark-800">
                      <div className="text-[10px] text-dark-500 mb-1">进程</div>
                      {(gpu as any).processes.slice(0, 4).map((p: any, i: number) => (
                        <div key={i} className="flex items-center justify-between text-[11px]">
                          <span className="text-dark-500 w-16 flex-shrink-0">PID {p.pid}</span>
                          <span className="text-dark-300 truncate">{p.name}</span>
                          <span className="text-dark-500 ml-auto">{p.usedMemory || p.memory} MB</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        );

      // ── CPU & Memory Chart ─────────────────────────────────────────
      case 'cpu-memory-chart':
        return (
          <div className="glass rounded-xl p-4">
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={history}>
                  <defs>
                    <linearGradient id="cpuGradient" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#0ea5e9" stopOpacity={0.3}/>
                      <stop offset="95%" stopColor="#0ea5e9" stopOpacity={0}/>
                    </linearGradient>
                    <linearGradient id="memGradient" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#a855f7" stopOpacity={0.3}/>
                      <stop offset="95%" stopColor="#a855f7" stopOpacity={0}/>
                    </linearGradient>
                  </defs>
                  <XAxis dataKey="timestamp" hide />
                  <YAxis domain={[0, 100]} tickFormatter={(v) => `${v}%`} stroke="#5c5c66" fontSize={12} />
                  <Tooltip 
                    contentStyle={{ background: '#1e1e26', border: '1px solid #32323a', borderRadius: '8px' }}
                    labelFormatter={(v) => new Date(v).toLocaleTimeString()}
                    formatter={(v: number) => [`${v.toFixed(1)}%`]}
                  />
                  <Area type="monotone" dataKey="cpu" stroke="#0ea5e9" fill="url(#cpuGradient)" strokeWidth={2} name="CPU" />
                  <Area type="monotone" dataKey="memory" stroke="#a855f7" fill="url(#memGradient)" strokeWidth={2} name="内存" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>
        );

      // ── Network Chart ──────────────────────────────────────────────
      case 'network-chart':
        return (
          <div className="glass rounded-xl p-4">
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={history}>
                  <XAxis dataKey="timestamp" hide />
                  <YAxis tickFormatter={(v) => formatBytes(v)} stroke="#5c5c66" fontSize={12} />
                  <Tooltip 
                    contentStyle={{ background: '#1e1e26', border: '1px solid #32323a', borderRadius: '8px' }}
                    labelFormatter={(v) => new Date(v).toLocaleTimeString()}
                    formatter={(v: number) => [formatBytes(v) + '/s']}
                  />
                  <Line type="monotone" dataKey="network" stroke="#22c55e" strokeWidth={2} dot={false} name="流量" />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>
        );

      // ── Recent Logs ────────────────────────────────────────────────
      case 'recent-logs':
        return (
          <div className="glass rounded-xl p-4">
            <div className="space-y-2 max-h-64 overflow-y-auto">
              {recentLogs.length === 0 ? (
                <div className="text-center py-8 text-dark-500">
                  暂无日志数据
                </div>
              ) : (
                recentLogs.slice(0, 10).map((log) => (
                  <div 
                    key={log.id}
                    className="flex items-start gap-3 p-2 rounded-lg bg-dark-900/50 hover:bg-dark-800/50 transition-colors font-mono text-sm"
                  >
                    <span className="text-dark-500 text-xs whitespace-nowrap">
                      {new Date(log.timestamp).toLocaleTimeString()}
                    </span>
                    <span className={`text-xs font-semibold ${getLevelColor(log.level)}`}>
                      {log.level}
                    </span>
                    <span className="text-dark-300 flex-1 truncate">
                      {log.message}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        );

      // ── Quick Stats ────────────────────────────────────────────────
      case 'quick-stats':
        return (
          <div className="grid md:grid-cols-3 gap-4">
            <div className="glass rounded-xl p-4 flex items-center gap-4">
              <div className="p-3 rounded-lg bg-red-500/20">
                <AlertTriangle className="w-6 h-6 text-red-500" />
              </div>
              <div>
                <div className="text-2xl font-bold">
                  {recentLogs.filter(l => l.level === 'ERROR').length}
                </div>
                <div className="text-sm text-dark-400">错误日志</div>
              </div>
            </div>
            
            <div className="glass rounded-xl p-4 flex items-center gap-4">
              <div className="p-3 rounded-lg bg-yellow-500/20">
                <AlertTriangle className="w-6 h-6 text-yellow-500" />
              </div>
              <div>
                <div className="text-2xl font-bold">
                  {recentLogs.filter(l => l.level === 'WARN' || l.level === 'WARNING').length}
                </div>
                <div className="text-sm text-dark-400">警告日志</div>
              </div>
            </div>
            
            <div className="glass rounded-xl p-4 flex items-center gap-4">
              <div className="p-3 rounded-lg bg-green-500/20">
                <CheckCircle className="w-6 h-6 text-green-500" />
              </div>
              <div>
                <div className="text-2xl font-bold">
                  {recentLogs.filter(l => l.level === 'INFO').length}
                </div>
                <div className="text-sm text-dark-400">正常日志</div>
              </div>
            </div>
          </div>
        );

      default:
        return null;
    }
  };

  // Panel title/icon metadata
  const panelMeta: Record<PanelId, { title: string; icon: React.ReactNode }> = {
    'stats-cards': { title: '系统资源', icon: <Monitor className="w-5 h-5 text-accent-500" /> },
    'gpu-cards': { title: 'GPU 监控', icon: <Cpu className="w-5 h-5 text-emerald-500" /> },
    'cpu-memory-chart': { title: 'CPU & 内存使用率', icon: <Zap className="w-5 h-5 text-accent-500" /> },
    'network-chart': { title: '网络流量', icon: <Network className="w-5 h-5 text-green-500" /> },
    'recent-logs': { title: '最近日志', icon: <Clock className="w-5 h-5 text-blue-500" /> },
    'quick-stats': { title: '日志统计', icon: <Activity className="w-5 h-5 text-purple-500" /> },
  };

  // Filter out GPU panel if no GPUs
  const visiblePanels = panelOrder.filter(id => {
    if (id === 'gpu-cards') {
      return stats?.gpus && stats.gpus.length > 0;
    }
    return true;
  });

  return (
    <div className="space-y-6 animate-fade-in">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">仪表盘</h1>
          <p className="text-dark-400">
            {isRemote ? `远程服务器: ${selectedDevice.name}` : '本机设备实时状态概览'}
          </p>
        </div>
        
        <div className="flex items-center gap-3">
          {/* Reset layout button */}
          <button
            onClick={handleResetLayout}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm text-dark-400 hover:text-dark-200 hover:bg-dark-800/50 transition-colors"
            title="重置布局"
          >
            <RotateCcw className="w-4 h-4" />
            重置布局
          </button>

          {/* 状态指示 */}
          {loading ? (
            <span className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-yellow-500/20 text-yellow-400 text-sm">
              <Loader className="w-3 h-3 animate-spin" />
              加载中
            </span>
          ) : (
            <span className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-green-500/20 text-green-400 text-sm">
              <span className="w-2 h-2 rounded-full bg-green-400 animate-pulse" />
              {isRemote ? '远程已连接' : '系统正常'}
            </span>
          )}
        </div>
      </div>

      {/* Draggable Panels */}
      <div className="space-y-6">
        {visiblePanels.map((panelId, index) => (
          <DraggablePanel
            key={panelId}
            panelId={panelId}
            index={index}
            length={visiblePanels.length}
            dragState={dragState}
            onDragStart={handleDragStart}
            onDragOver={handleDragOver}
            onDrop={handleDrop}
            onDragEnd={handleDragEnd}
            title={panelMeta[panelId].title}
            titleIcon={panelMeta[panelId].icon}
          >
            {renderPanel(panelId)}
          </DraggablePanel>
        ))}
      </div>
    </div>
  );
}
