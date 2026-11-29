import { useState, useEffect, useCallback, useMemo } from 'react';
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
// UAT-02：健康徽章复用容量告警的**同一份**类型定义（不新造字段、不新造接口）
import type { CapacityAlert } from '../utils/capacityAlert';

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

// ─── 远程 stats payload（P3-5 后半）────────────────────────────────────────
//
// 远程设备以前也是两份采样：顶栏打 `/api/remote/servers/:id/stats`，本页远程分支
// 再打一次 —— 于是「远程设备」同屏上同样是两个数（和本机改造前一模一样的问题）。
//
// 现在顶栏是唯一生产者：远程响应用 `deviceKey: 'remote:<id>'` 发布到同一个
// `utils/monitorSnapshot`，本页只消费。百分比直接取快照里的 cpu/memory/disk
// （顶栏解析后发布的规范值），payload 只用来摊平「分区明细 / 网络 / GPU」。
//
// 为什么 payload 是 unknown：远程接口历史上输出过结构化与字符串两种格式
// （cpu: 0.12 | "0.1" | {load}），和 `MonitorStatsResponse` 并不是同一个类型；
// 为了不改共享 store 的导出签名，这里由消费方自己解析。

interface RemoteStatsPayload {
  offline?: boolean;
  cpu?: number | string | { load?: number; cores?: number[] };
  memory?: number | string | { used?: number; total?: number; free?: number };
  disk?: number | string | { name?: string; used?: number; total?: number; usePercent?: number }[];
  network?: { iface?: string; rx?: number | null; tx?: number | null }[];
  gpus?: MonitorStats['gpus'];
}

/**
 * 把远程 stats 的原始响应摊平成 MonitorStats（规则与顶栏一致：
 * 新格式取字段，旧字符串格式用同样的正则抠数字）。
 * 拿不到任何结构（payload 为空 / 不是对象）时返回 null —— 卡片据此显示「—」。
 */
function parseRemoteStatsPayload(payload: unknown): MonitorStats | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = payload as RemoteStatsPayload;
  if (raw.offline) return null;

  const stats: MonitorStats = {
    cpu: { load: 0, cores: [] },
    memory: { used: 0, total: 1, free: 0 },
    disk: [],
    network: [],
    processes: [],
  };

  // CPU —— 新格式 {load, cores} / 旧格式 "0.1"
  if (raw.cpu && typeof raw.cpu === 'object') {
    stats.cpu.load = raw.cpu.load ?? 0;
    stats.cpu.cores = Array.isArray(raw.cpu.cores) ? raw.cpu.cores : [];
  } else if (raw.cpu != null) {
    stats.cpu.load = parseFloat(String(raw.cpu).match(/([\d.]+)/)?.[1] ?? '0') || 0;
  }

  // 内存 —— 新格式 {used,total,free} / 旧格式 "12950.0/128568.0 MB (10.1%)"
  if (raw.memory && typeof raw.memory === 'object') {
    stats.memory = {
      used: raw.memory.used ?? 0,
      total: raw.memory.total ?? 1,
      free: raw.memory.free ?? 0,
    };
  } else if (raw.memory != null) {
    const match = String(raw.memory).match(/\(([\d.]+)%\)/);
    const pct = match ? parseFloat(match[1]) : 0;
    // 旧格式只有百分比：折算成 used/total 让下游的比值口径统一
    stats.memory = { used: pct, total: 100, free: 100 - pct };
  }

  // 磁盘 —— 新格式 [{name,used,total,usePercent}] / 旧格式 "388G/1.8T (23%)"（无分区明细）
  if (Array.isArray(raw.disk)) {
    stats.disk = raw.disk.map((d) => ({
      name: d?.name ?? '/',
      used: d?.used ?? 0,
      total: d?.total ?? 1,
      usePercent: d?.usePercent ?? 0,
    }));
  }

  // 网络（服务端给的是速率，首次采样可能为 null）
  if (Array.isArray(raw.network)) {
    stats.network = raw.network.map((n) => ({
      iface: n?.iface ?? '',
      rx: (n?.rx ?? 0) as number,
      tx: (n?.tx ?? 0) as number,
    }));
  }

  // GPU（API 扩展字段）
  if (Array.isArray(raw.gpus)) {
    stats.gpus = raw.gpus;
  }

  return stats;
}

/**
 * 远程设备没有实时 WebSocket，曲线用模拟历史 —— 但**基线必须来自这次采样**，
 * 不能是「本页自己再请求一次」的结果，否则一次渲染里出现两套数。
 */
function buildRemoteMockHistory(
  snapshot: { cpu: number; memory: number; disk: number; network: number },
): MonitorHistory[] {
  const now = Date.now();
  return Array.from({ length: 30 }, (_, i) => ({
    id: i,
    timestamp: new Date(now - (29 - i) * 5000).toISOString(),
    cpu: snapshot.cpu * (0.8 + Math.random() * 0.4),
    memory: snapshot.memory * (0.9 + Math.random() * 0.2),
    disk: snapshot.disk,
    network: snapshot.network,
  }));
}

// ─── 系统健康徽章（UAT-02） ───────────────────────────────────────────────
/**
 * 原来这里是一句**写死的**「系统正常」：本机永远绿灯，而同屏的容量弹窗可能
 * 正写着「资源即将耗尽」—— 两个组件互相打脸，用户没有任何办法判断该信谁。
 *
 * 现在改成三态判定，数据来源只用**已经真实存在**的两处，不新造接口：
 *   · 容量告警：`/api/monitor/stats` 响应里的 `capacityAlerts`（本机由顶栏发布到
 *     共享快照、Dashboard 本来就在消费的 stats；字段缺失时按「无告警」处理）；
 *   · 进程健康：`/api/health` 的 `dbReady` / `logPersistence.ok`（额外拉一次）。
 *
 * 判定矩阵（严重度优先，前一条命中即定级）：
 *   critical 容量告警                     → error（红）
 *   logPersistence.ok === false           → error（红）
 *   warning 容量告警                      → degraded（琥珀）
 *   dbReady === false                     → degraded（琥珀）
 *   以上都没有（且有任一来源可用）          → ok（绿）
 *   远程设备                               → remote（不做本机健康判定）
 *   两处来源都没有数据                      → unknown（灰）
 *
 * 为什么 401 不算异常：`/api/health` 在鉴权后面，没带 token 时本来就是 401，
 * 而 401 的响应体里没有任何健康字段。把它当成「故障」会让**未登录的人一进页面
 * 就看到红色异常**，这是比写死「系统正常」更糟的假阳性。所以只降级成「未知」。
 */
interface HealthProbeFields {
  dbReady?: boolean;
  logPersistence?: { ok?: boolean; lastError?: string } | null;
}

type HealthProbe =
  | { status: 'known'; fields: HealthProbeFields }
  | { status: 'unknown'; reason: string };

/** 健康检查轮询间隔：进程级状态，不需要 5s 一次把服务端查出火 */
const HEALTH_POLL_MS = 60_000;

function useHealthProbe(): HealthProbe {
  const [probe, setProbe] = useState<HealthProbe>({
    status: 'unknown',
    reason: '健康检查尚未返回',
  });

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const data = await apiFetch<HealthProbeFields>('/api/health');
        if (cancelled) return;
        setProbe({ status: 'known', fields: data && typeof data === 'object' ? data : {} });
      } catch (err) {
        if (cancelled) return;
        const status = (err as { status?: number } | null)?.status;
        setProbe({
          status: 'unknown',
          reason: status === 401 || status === 403
            ? '健康检查需要登录（401/403，响应体里没有健康字段）'
            : '健康检查不可达',
        });
      }
    };

    void load();
    // 页面隐藏时不打，与本页其它轮询保持同一条约定
    const id = setInterval(() => { if (!document.hidden) void load(); }, HEALTH_POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, []);

  return probe;
}

type HealthState = 'ok' | 'degraded' | 'error' | 'remote' | 'unknown';

interface HealthVerdict {
  state: HealthState;
  label: string;
  /** 判定依据，写进徽章 title —— 用户要能追问「你凭什么说正常」 */
  title: string;
  pillClass: string;
  dotClass: string;
}

const HEALTH_PILL: Record<HealthState, Omit<HealthVerdict, 'state' | 'title'>> = {
  error: { pillClass: 'bg-red-500/20 text-red-400', dotClass: 'bg-red-400 animate-pulse', label: '系统异常' },
  degraded: { pillClass: 'bg-yellow-500/20 text-yellow-400', dotClass: 'bg-yellow-400', label: '系统降级' },
  ok: { pillClass: 'bg-green-500/20 text-green-400', dotClass: 'bg-green-400 animate-pulse', label: '系统正常' },
  unknown: { pillClass: 'bg-dark-700/60 text-dark-400', dotClass: 'bg-dark-500', label: '健康状态未知' },
  remote: { pillClass: 'bg-blue-500/20 text-blue-400', dotClass: 'bg-blue-400', label: '远程已连接' },
};

function computeHealthVerdict({
  isRemote,
  capacityAlerts,
  capacityKnown,
  probe,
}: {
  isRemote: boolean;
  capacityAlerts: CapacityAlert[];
  capacityKnown: boolean;
  probe: HealthProbe;
}): HealthVerdict {
  if (isRemote) {
    // 远程设备的历史 stats 口径不同（顶栏解析的是 /api/remote/servers/:id/stats），
    // 拿它做本机健康判定会得出「远程机器健康」这种没意义也没依据的结论。
    return {
      ...HEALTH_PILL.remote,
      state: 'remote',
      title: '远程设备不做本机健康判定',
    };
  }

  // 级别统一小写再比：服务端契约是 critical / warning，但演示数据与旧的设备覆盖
  // 里出现过 `warn` 这种写法 —— 认不出来就会把一条真告警算成「没有告警」。
  const levelOf = (a: CapacityAlert) => String((a as { level?: unknown })?.level ?? '').toLowerCase();
  const criticalAlerts = capacityAlerts.filter(a => levelOf(a) === 'critical');
  const warnAlerts = capacityAlerts.filter(a => levelOf(a) === 'warning' || levelOf(a) === 'warn');
  const persistenceOk = probe.status === 'known' ? probe.fields.logPersistence?.ok : undefined;
  const dbReady = probe.status === 'known' ? probe.fields.dbReady : undefined;

  const reasons: string[] = [];
  if (criticalAlerts.length > 0) reasons.push(`${criticalAlerts.length} 条容量告警（critical）`);
  if (warnAlerts.length > 0) reasons.push(`${warnAlerts.length} 条容量告警（warning）`);
  if (persistenceOk === false) {
    const detail = probe.status === 'known' ? probe.fields.logPersistence?.lastError : undefined;
    reasons.push(`日志持久化失败（logPersistence.ok=false${detail ? `：${detail}` : ''}）`);
  }
  if (dbReady === false) reasons.push('数据库未就绪（dbReady=false）');

  let state: HealthState;
  if (criticalAlerts.length > 0 || persistenceOk === false) state = 'error';
  else if (warnAlerts.length > 0 || dbReady === false) state = 'degraded';
  else if (capacityKnown || probe.status === 'known') state = 'ok';
  else state = 'unknown';

  if (state === 'ok') {
    // 「正常」也必须说清是**哪几个来源**都说正常，否则又是一种写死
    if (capacityKnown) reasons.push('容量告警 0 条');
    if (probe.status === 'known') reasons.push('数据库就绪', '日志持久化正常');
  }
  if (state === 'unknown') {
    reasons.push(probe.status === 'unknown' ? probe.reason : '容量数据尚未返回');
  }

  return {
    ...HEALTH_PILL[state],
    state,
    title: state === 'ok' || state === 'unknown'
      ? reasons.join(' · ')
      : `判定依据：${reasons.join(' · ')}`,
  };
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
          // P3-5（后半）：远程 stats **不在这里请求**。
          // 顶栏（GlobalStatusBar）已经轮询 `/api/remote/servers/:id/stats` 并把解析结果
          // 发布到共享快照（deviceKey = `remote:<id>`），本页只消费同一份，
          // 于是「远程顶栏 CPU」和「远程卡片 CPU」永远来自同一次采样。
          // 这里只拉远程日志（stats + 日志原本是 2 个请求，现在只剩日志）。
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
   * P3-5：消费顶栏发布的监控快照 —— 本机与远程都走同一条路。
   *
   * 快照对象每次采样都是新的（sampledAt 一起变），所以这里每 5s 跟着更新一次，
   * 节奏与改造前「自己每 5s 请求一次」完全一致 —— 只是数据源从「本页的请求」
   * 换成了「顶栏的请求」，于是卡片和顶栏永远来自同一次采样。
   *
   * deviceKey 不匹配时不写（并且主动清空）：刚切设备的瞬间快照还是上一台的，
   * 宁可短暂显示「—」，也不显示别的机器的 CPU。
   */
  useEffect(() => {
    if (monitorSnapshot.deviceKey !== sharedDeviceKey || monitorSnapshot.sampledAt === 0) {
      // 切设备瞬间 / 首次采样未到：清空，卡片渲染「—」（不是 0%）
      setStats(null);
      return;
    }

    if (isRemote) {
      // payload 是顶栏原样透传的远程响应，这里只取「分区明细 / 网络 / GPU」；
      // 百分比一律用快照里的规范值（见下面 sharedCpu 等）。
      const parsed = parseRemoteStatsPayload(monitorSnapshot.payload);
      setStats(parsed);
      if (parsed) {
        // 远程没有实时 WebSocket，曲线仍是模拟历史 —— 但基线来自这次采样，
        // 不再是「本页再请求一次」的另一个数。
        const firstNet = parsed.network[0];
        setHistory(buildRemoteMockHistory({
          cpu: monitorSnapshot.cpu,
          memory: monitorSnapshot.memory,
          disk: monitorSnapshot.disk,
          network: firstNet ? (firstNet.rx ?? 0) + (firstNet.tx ?? 0) : 0,
        }));
      }
      return;
    }

    // 本机：顶栏发布的是 /api/monitor/stats 的原始响应；卡片侧所有字段都做了空值兜底
    setStats(monitorSnapshot.payload as MonitorStats | null);
  }, [monitorSnapshot, isRemote, sharedDeviceKey]);

  // 同一份快照 → 同一组数字（本机/远程都一样）。
  // 快照不是当前设备的 / 还没采到 → null → 卡片显示「—」，绝不显示 0.0%。
  const sharedSnapshotLive =
    monitorSnapshot.deviceKey === sharedDeviceKey && monitorSnapshot.sampledAt > 0;
  const sharedCpu: number | null = sharedSnapshotLive ? monitorSnapshot.cpu : null;
  const sharedMemory: number | null = sharedSnapshotLive ? monitorSnapshot.memory : null;
  const sharedDisk: number | null = sharedSnapshotLive ? monitorSnapshot.disk : null;

  // ── UAT-02：健康徽章的数据来源 ──────────────────────────────────────
  // 容量告警来自 Dashboard 本来就在消费的 stats（= /api/monitor/stats 响应，
  // 缺失该字段就是「没有告警」）；stats 为 null 表示「这一轮根本还没拿到数据」，
  // 与「拿到了、但一条告警都没有」必须区分 —— 否则加载失败也会显示绿灯。
  const healthProbe = useHealthProbe();
  const capacityAlerts = useMemo<CapacityAlert[]>(() => {
    const raw = (stats as (MonitorStats & { capacityAlerts?: unknown }) | null)?.capacityAlerts;
    if (!Array.isArray(raw)) return [];
    return (raw as CapacityAlert[]).filter(a => a && typeof a === 'object' && typeof a.level === 'string');
  }, [stats]);
  const healthVerdict = computeHealthVerdict({
    isRemote,
    capacityAlerts,
    capacityKnown: stats !== null,
    probe: healthProbe,
  });

  /**
   * 百分比文案：没有采样就是「—」。
   * 以前这里把 null 兜成 0.0% —— 加载中会看起来「一切正常」，这是最坏的默认值。
   */
  const percentText = (val: number | null | undefined) => {
    if (val === null || val === undefined || !Number.isFinite(val)) return '—';
    return `${val.toFixed(1)}%`;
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
    // 除数是 1024 → 单位用二进制名（UAT-08）
    const sizes = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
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
            {/* CPU —— P3-5（前后半）：本机与远程都读共享快照的 cpu，
                与顶栏 CPU 是同一个对象 / 同一个 sampledAt；无采样时显示「—」 */}
            <div className="glass rounded-xl p-4" data-testid="dashboard-cpu"
              data-sampled-at={sharedSnapshotLive ? monitorSnapshot.sampledAt : undefined}>
              <div className="flex items-center justify-between mb-2">
                <Cpu className="w-5 h-5 text-accent-500" />
                <span className="text-xs text-dark-400">CPU</span>
              </div>
              <div className="text-2xl font-bold">
                {percentText(sharedCpu)}
              </div>
              <div className="mt-2 h-1 bg-dark-800 rounded-full overflow-hidden">
                <div 
                  className={`h-full transition-all duration-500 ${
                    (sharedCpu ?? 0) > 80 ? 'bg-red-500' : 
                    (sharedCpu ?? 0) > 50 ? 'bg-yellow-500' : 
                    'bg-gradient-to-r from-accent-500 to-accent-400'
                  }`}
                  style={{ width: `${Math.min(sharedCpu ?? 0, 100)}%` }}
                />
              </div>
            </div>

            {/* Memory —— 同样是快照的 memory（远程不再由本页自己解析算第二遍） */}
            <div className="glass rounded-xl p-4" data-testid="dashboard-memory"
              data-sampled-at={sharedSnapshotLive ? monitorSnapshot.sampledAt : undefined}>
              <div className="flex items-center justify-between mb-2">
                <Activity className="w-5 h-5 text-purple-500" />
                <span className="text-xs text-dark-400">内存</span>
              </div>
              <div className="text-2xl font-bold">
                {percentText(sharedMemory)}
              </div>
              <div className="mt-2 h-1 bg-dark-800 rounded-full overflow-hidden">
                <div 
                  className={`h-full transition-all duration-500 ${
                    (sharedMemory ?? 0) > 80 ? 'bg-red-500' : 
                    (sharedMemory ?? 0) > 50 ? 'bg-yellow-500' : 
                    'bg-gradient-to-r from-purple-500 to-purple-400'
                  }`}
                  style={{ width: `${Math.min(sharedMemory ?? 0, 100)}%` }}
                />
              </div>
            </div>

            {/* Disk —— 百分比取快照（顶栏已按 summarizeDisks / 旧格式正则算好），
                分区明细仍来自 payload；先去重再统计：容器/APFS 会把同一块盘
                重复列成多条，直接求和会算出 >100% 的值 */}
            {(() => {
              const summary = summarizeDisks(stats?.disk);
              const tone = (sharedDisk ?? 0) > 90
                ? 'bg-red-500'
                : (sharedDisk ?? 0) > 70
                  ? 'bg-yellow-500'
                  : 'bg-gradient-to-r from-orange-500 to-orange-400';
              return (
                <div className="glass rounded-xl p-4" data-testid="dashboard-disk"
                  data-sampled-at={sharedSnapshotLive ? monitorSnapshot.sampledAt : undefined}>
                  <div className="flex items-center justify-between mb-2">
                    <HardDrive className="w-5 h-5 text-orange-500" />
                    <span className="text-xs text-dark-400">磁盘</span>
                  </div>
                  {sharedDisk === null ? (
                    <div className="text-2xl font-bold">—</div>
                  ) : (
                    <>
                      <div className="text-2xl font-bold">{sharedDisk.toFixed(1)}%</div>
                      {summary.disks.length > 0 && (
                        <>
                          <div
                            className="text-xs text-dark-500 mt-0.5 truncate"
                            title={summary.disks.map(d => `${d.name} ${(d.usePercent ?? 0).toFixed(1)}%`).join(' / ')}
                          >
                            {summary.disks.map(d => `${d.name} ${Math.round(d.usePercent ?? 0)}%`).join(' / ')}
                          </div>
                          <div className="mt-2 h-1.5 bg-dark-800 rounded-full overflow-hidden">
                            <div
                              className={`h-full transition-all duration-500 ${tone}`}
                              style={{ width: `${Math.min(sharedDisk, 100)}%` }}
                            />
                          </div>
                          <div className="text-xs text-dark-400 mt-1">
                            已用 {formatBytes(summary.used)} / {formatBytes(summary.total)} · {summary.disks.length} 个分区
                          </div>
                        </>
                      )}
                    </>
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

          {/* 状态指示 —— UAT-02：本机不再写死「系统正常」，
              data-state 是判定结果，title 是判定依据（见 computeHealthVerdict） */}
          {loading ? (
            <span className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-yellow-500/20 text-yellow-400 text-sm">
              <Loader className="w-3 h-3 animate-spin" />
              加载中
            </span>
          ) : (
            <span
              className={`flex items-center gap-2 px-3 py-1.5 rounded-full text-sm ${healthVerdict.pillClass}`}
              data-testid="dashboard-health-badge"
              data-state={healthVerdict.state}
              data-alert-count={capacityAlerts.length}
              title={healthVerdict.title}
              role="status"
              aria-label={`系统健康：${healthVerdict.label}。${healthVerdict.title}`}
            >
              <span className={`w-2 h-2 rounded-full ${healthVerdict.dotClass}`} />
              {healthVerdict.label}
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
