import { useState, useEffect, useRef } from 'react';
import { 
  FileText, 
  Filter, 
  Search, 
  RefreshCw, 
  Trash2,
  AlertTriangle,
  Info,
  AlertCircle,
  Bug,
  Zap,
  ChevronRight,
  Server,
  Monitor,
  FolderOpen,
  File,
  Palette
} from 'lucide-react';
import { useDevice } from '../contexts/DeviceContext';
import { useRemote } from '../contexts/RemoteContext';
import type { Log } from '../types';
import { withWsToken, wsProtocols } from '../api/auth';
import { apiFetch } from '../api/client';
import {
  ansiToHtml,
  readAnsiColorPreference,
  stripAnsi,
  writeAnsiColorPreference,
} from '../utils/ansi';

const LEVELS = ['INFO', 'WARN', 'WARNING', 'ERROR', 'DEBUG', 'TRACE', 'FATAL'];

/**
 * 搜索 / 级别筛选的防抖窗口（毫秒）。
 * 300ms 是打字停顿的经验值：低于 200ms 连续输入会打出多次请求，
 * 高于 500ms 用户会觉得「输入了没反应」。
 */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * 本机日志每页条数（P3-8 分页）。
 *
 * 修复前：固定取最新 200 条、没有「加载更多」。服务端内存缓冲有 10000 条，
 * 用户能看到的永远只有最前面 200 条，更早的历史完全不可达 —— 而且这个 200
 * 还是写死在请求里的，既不能往前翻，也不知道「到底还有没有」。
 *
 * 现在：首屏 1 页，点「加载更多」按 PAGE_SIZE 递增 offset 追加
 * （服务端 v1.7.1 起支持 offset，非法值会回退到 0）。
 */
const PAGE_SIZE = 100;

/**
 * 实时推送（WS）行的本地缓存上限。
 *
 * 实时行**单独存放**，不混进分页结果里 —— 这是「分页 + 实时插入」能共存的关键：
 * 分页 offset 只认服务端页数据，实时插入只动列表顶部。
 */
const MAX_LIVE_ROWS = 500;

const LEVEL_COLORS = {
  ERROR: 'text-red-500 bg-red-500/10 border-red-500/30',
  FATAL: 'text-red-600 bg-red-600/10 border-red-600/30',
  WARN: 'text-yellow-500 bg-yellow-500/10 border-yellow-500/30',
  WARNING: 'text-yellow-500 bg-yellow-500/10 border-yellow-500/30',
  INFO: 'text-blue-400 bg-blue-400/10 border-blue-400/30',
  DEBUG: 'text-purple-500 bg-purple-500/10 border-purple-500/30',
  TRACE: 'text-gray-500 bg-gray-500/10 border-gray-500/30',
};

/**
 * 当前筛选条件是否匹配一条日志。
 *
 * 语义与 `server/routes/logs.js` 里 `/api/logs` 的过滤完全一致：
 * level 全等、message 子串不区分大小写。
 *
 * 只用于**实时推送**进来的行：`/api/logs` 拉回来的那一批已经是服务端过滤过的，
 * 再去过滤它没有意义 —— 而且会在「新条件请求还在路上」时把旧批次直接筛空，
 * 用户看到的就是列表突然全没了（正是本次要修的「闪白」体验）。
 */
function matchesFilters(log: Log, search: string, levelFilter: string): boolean {
  if (levelFilter && log.level !== levelFilter) return false;
  if (search) {
    return String(log.message ?? '').toLowerCase().includes(search.toLowerCase());
  }
  return true;
}

export default function Logs() {
  const { selectedDevice, isRemote } = useDevice();
  const { activeServer, loadFiles, navigateDir, goUp, loadLogs } = useRemote();

  // ── 本机设备状态 ──
  // localLogs 只放「服务端分页页数据」：实时推送行在 liveLogs，渲染时合并在顶部。
  const [localLogs, setLocalLogs] = useState<Log[]>([]);
  /**
   * 实时推送（WS）进来的行（P3-8）。
   *
   * 不塞进 localLogs 的原因：分页的 offset 语义必须只由「服务端页数据」决定。
   * WS 行一旦混进去，每来一条实时日志列表就变长一条，`offset = 已加载行数` 会被
   * 「顶歪」—— 点加载更多时要么把已看过的行再拉一次，要么跳过后面的行。
   */
  const [liveLogs, setLiveLogs] = useState<Log[]>([]);
  const [localTotal, setLocalTotal] = useState(0);
  const [localLoading, setLocalLoading] = useState(false);
  // 与 localLoading 分开：localLoading 会让「刷新」按钮转圈并可能在空列表时占满屏幕，
  // 而来回改筛选条件时只是「正在筛」，列表必须留在原地（见 fetchLocalLogs）。
  const [localFiltering, setLocalFiltering] = useState(false);
  /** 加载更多在飞：按钮 disabled + 文案「加载中…」 */
  const [localLoadingMore, setLocalLoadingMore] = useState(false);
  /** 服务端页数据是否已到末尾（到达末尾时按钮换成「已到末尾（共 N 条）」） */
  const [localEnd, setLocalEnd] = useState(false);
  /**
   * 当前列表是否**停在最早一页**（v1.7.5「跳到最早」）。
   *
   * 与 localEnd 分开：localEnd 说的是「往后没有更多了」，localEarliest 说的是
   * 「现在看的就是最老的一页」。两者都会让「加载更多」不可用，但文案不同 ——
   * 用户点完「跳到最早」看到的必须是「已到最早」，而不是含混的「已到末尾」。
   */
  const [localEarliest, setLocalEarliest] = useState(false);
  const [search, setSearch] = useState('');
  const [levelFilter, setLevelFilter] = useState<string>('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  /**
   * 「显示颜色」开关（UAT-04）。
   *
   * 243 实测：`/api/logs` 拉 86 条、**13 条**含 `\x1b[`，页面把转义序列原样渲染成
   * `␛[2m2026-11-29T23:20:40…␛[0m ␛[33m WARN␛[0m` —— 变乱码的恰好是最需要看清的
   * WARN/ERROR（Go slog / Spring Boot 的彩色日志）。
   *
   * 默认**关**（纯文本）：纯净优先，不让 15% 的彩色行毁掉另外 85% 的可读性。
   * 打开后走 `ansiToHtml()`——它返回的是**已过 sanitizeHtml 的 HTML**，所以这里的
   * `dangerouslySetInnerHTML` 与 ShellTerminal 用的是同一条安全路径。
   * 选择存 localStorage（`openlog_logs_ansi_colors`），刷新/换页后保持。
   */
  const [showAnsiColors, setShowAnsiColors] = useState<boolean>(() => readAnsiColorPreference());
  const wsRef = useRef<WebSocket | null>(null);
  // 防抖定时器句柄：依赖变化 / 卸载时必须清掉，不留悬挂的 setTimeout。
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 首次挂载标记：第一次拉取不防抖（实时模式下也不该从空白列表开始）。
  const firstFetchRef = useRef(true);
  /**
   * 分页游标：**已经从服务端页里拿到的行数**（不含 WS 行）。
   * 下一次「加载更多」的 offset 就是它 —— 所以实时插入不会改变 offset 语义。
   */
  const pagedCountRef = useRef(0);
  /**
   * 列表代际（P3-8）：每次「重置到第一页」+1，加载更多只在自己出发时的代际内有效。
   *
   * 这样「防抖搜索触发的重置」与「加载更多」互不打断：
   * 重置会把代际推高一格 → 还在飞的加载更多响应回来时对不上，直接丢弃；
   * 而重置自己的响应不受加载更多影响（加载更多不推代际）。
   */
  const generationRef = useRef(0);
  /** 加载更多自己的请求序号：同一代内连点只认最后一次 */
  const loadMoreSeqRef = useRef(0);
  /** 加载更多是否在飞（ref 版本，不依赖 state 批处理时机，防连点重复请求） */
  const loadingMoreRef = useRef(false);
  // WS 回调里要读「最新」的筛选条件：效果只在 isRemote/autoRefresh 变化时重建，
  // 闭包里的 search 会是旧的。render 阶段同步赋值，保证任何回调拿到的都是本次渲染的值。
  const filtersRef = useRef({ search, levelFilter });
  filtersRef.current = { search, levelFilter };
  
  // ── 远程设备：文件浏览器展开/折叠 ──
  const [showFileBrowser, setShowFileBrowser] = useState(false);

  // ── 远端日志派生（从 RemoteContext）──
  const remoteLogs: Log[] = activeServer?.logs ?? [];
  const remoteTotal: number = activeServer?.totalLines ?? 0;
  const remoteLoading: boolean = activeServer?.logsLoading ?? false;
  const remoteFiles = activeServer?.files;
  const remoteSelectedFile = activeServer?.selectedFile ?? null;

  // 本地 WebSocket
  useEffect(() => {
    if (!isRemote && autoRefresh) {
      connectWebSocket();
    }
    return () => {
      if (wsRef.current) wsRef.current.close();
    };
  }, [isRemote, autoRefresh]);

  /**
   * 作废「还没触发」的防抖请求。
   * 立即刷新（Enter / 刷新按钮）前先调它，否则同一个条件会连发两次。
   */
  const clearSearchTimer = () => {
    if (searchTimerRef.current) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
  };

  // 本地日志拉取：search / levelFilter 变化时 **300ms 防抖后自动请求**。
  //
  // 修复（243 报告 P1-3）：以前这里只在 `autoRefresh === false` 时拉一次，
  // 默认「实时」模式下改关键字或切换级别列表完全不动 —— 既不请求也不过滤，
  // 必须按 Enter 或点刷新才生效。现在两种模式都走这条路径。
  //
  // 远程设备仍保持手动刷新：`loadLogs` 走 SSH 读远端文件，边打字边触发会把
  // 连接池打满，所以这里直接返回（远程的 search 由 Enter / 选择文件时带上）。
  useEffect(() => {
    if (isRemote) return;
    // 依赖变化说明上一次的等待已经作废：只保留最后一次输入
    clearSearchTimer();
    if (firstFetchRef.current) {
      firstFetchRef.current = false;
      fetchLocalLogs();
      return;
    }
    searchTimerRef.current = setTimeout(() => {
      searchTimerRef.current = null;
      fetchLocalLogs();
    }, SEARCH_DEBOUNCE_MS);
    // 卸载或依赖变化时清掉定时器
    return clearSearchTimer;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- fetchLocalLogs/clearSearchTimer 每次 render 都会重建，放进依赖等于每帧重排定时器；真正需要响应的是这几个筛选条件
  }, [search, levelFilter, selectedDevice.id, isRemote]);

  // 远程：首次进入时自动加载文件列表
  useEffect(() => {
    if (isRemote && activeServer && activeServer.status === 'connected') {
      loadFiles();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 只依赖稳定字段而非整个对象（依赖对象会每次 render 重跑，可能导致重复请求或死循环）
  }, [isRemote, activeServer?.id, activeServer?.status]);

  // search / levelFilter 已在组件顶部声明

  const connectWebSocket = () => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(withWsToken(`${protocol}//${window.location.host}/ws`), wsProtocols());
    ws.onmessage = (event) => {
      const data = JSON.parse(event.data);
      if (data.type === 'log') {
        // 实时推送的行没走过服务端筛选：按当前条件本地匹配一次，
        // 否则「只看 ERROR」时新到的 INFO 也会插进列表顶部。
        const { search: currentSearch, levelFilter: currentLevel } = filtersRef.current;
        if (!matchesFilters(data.data, currentSearch, currentLevel)) return;
        // P3-8：只插到「实时行」的顶部，不碰分页页数据 —— 所以已加载的 offset
        // 语义不变，不会因为插入而重复拉取（见 pagedCountRef 的注释）。
        setLiveLogs(prev => [data.data, ...prev].slice(0, MAX_LIVE_ROWS));
        setLocalTotal(prev => prev + 1);
      }
    };
    wsRef.current = ws;
  };

  /**
   * 拉取本机日志（P3-8 分页 + v1.7.5 跳到最早）。
   *
   * - `mode: 'reset'`（默认）：回到第一页（offset=0），成功后**整体替换**列表。
   *   防抖搜索 / 级别切换 / 刷新 / 首次挂载都走这条路。
   * - `mode: 'more'`：从 `pagedCountRef` 继续往后翻一页，成功后**追加**。
   * - `mode: 'earliest'`：直接落到**最早一页**（offset = total - PAGE_SIZE），
   *   成功后**整体替换**列表；与重置共用同一套代际机制，不是新写一条路径。
   *
   * 并发语义（三条路径不能互相打断）：
   *   - 重置 / 跳到最早都会开启新代际（generationRef+1）；加载更多不推代际，只认自己
   *     出发时的代际，并且同一代内只有最后一个加载更多有效（loadMoreSeqRef）。
   *   - 所以：先发的加载更多回来时若已经被重置 / 跳转顶掉 → 丢弃；重置与跳转自己的
   *     响应则不会被加载更多顶掉。谁先回来都不影响「最终列表 = 当前筛选的某一页」。
   */
  const fetchLocalLogs = async (mode: 'reset' | 'more' | 'earliest' = 'reset') => {
    const append = mode === 'more';
    const jump = mode === 'earliest';
    // 连点兜底：按钮已经 disabled，这里再挡一层（state 可能是旧值）
    if (append && loadingMoreRef.current) return;

    // 「跳到最早」的 offset = 总条数 - 每页条数（最后一页的起点）。
    // total 只认接口响应的 total；接口不返回（0）时退化成「当前已加载条数」估算 ——
    // 这样至少能回到已加载范围的最早一页，而不是又发一次 offset=0（原地不动）。
    const estimateTotal = localTotal > 0
      ? localTotal
      : Math.max(localLogs.length, pagedCountRef.current);
    const offset = append
      ? pagedCountRef.current
      : jump
        ? Math.max(0, estimateTotal - PAGE_SIZE)
        : 0;
    // 跳转与重置一样推进代际：还在飞的加载更多 / 上一次防抖搜索响应回来时对不上代际，
    // 直接丢弃（不新造机制，沿用 generation + seq 双校验）。
    const generation = append ? generationRef.current : ++generationRef.current;
    const seq = append ? ++loadMoreSeqRef.current : 0;
    /** 这次响应回来时还作数吗？ */
    const isCurrent = () =>
      generation === generationRef.current && (!append || seq === loadMoreSeqRef.current);

    if (append) {
      loadingMoreRef.current = true;
      setLocalLoadingMore(true);
    } else {
      setLocalLoading(true);
      setLocalFiltering(true);
      // 重置 / 跳转：先把「到底」「到最早」标记清掉，让按钮回到可点状态
      // （数据等响应回来再整体替换，不在请求开始时清空列表 —— 否则每次改关键字都会闪白）
      setLocalEnd(false);
      setLocalEarliest(false);
    }

    try {
      const params = new URLSearchParams();
      if (levelFilter) params.append('level', levelFilter);
      if (search) params.append('search', search);
      params.append('limit', String(PAGE_SIZE));
      params.append('offset', String(offset));
      const data = await apiFetch<{ logs?: Log[]; total?: number }>(`/api/logs?${params}`);
      if (!isCurrent()) return;

      const rows = data.logs || [];
      const total = typeof data.total === 'number' ? data.total : 0;
      setLocalTotal(total);

      if (append) {
        pagedCountRef.current = offset + rows.length;
        setLocalLogs(prev => {
          // 两次翻页之间服务端缓冲可能变动（写入新日志 / 被清理），同一条日志
          // 不该在列表里出现两次 —— 按 id 去重后再追加。
          const seen = new Set(prev.map(log => log.id));
          return [...prev, ...rows.filter(log => !seen.has(log.id))];
        });
      } else {
        // 整体替换：重置落在第 1 页；跳到最早直接落在最后一页（游标 = 该页末尾）
        pagedCountRef.current = offset + rows.length;
        setLocalLogs(rows);
        setLocalEarliest(jump);
      }

      // 到底判定：这批是空的 / 不足一页 / 已经覆盖 total / 本来就在最早一页。
      // 注意不能用「已渲染行数 >= total」：实时行会让总数和渲染行数各自漂移。
      setLocalEnd(
        jump
        || rows.length === 0
        || rows.length < PAGE_SIZE
        || (total > 0 && offset + rows.length >= total),
      );
    } catch (err) {
      console.error('Failed to fetch local logs:', err);
    } finally {
      if (append) {
        loadingMoreRef.current = false;
        setLocalLoadingMore(false);
      } else if (generation === generationRef.current) {
        setLocalLoading(false);
        setLocalFiltering(false);
      }
    }
  };

  /** 「加载更多」：翻下一页（重置/筛选中不响应，避免两条路径抢列表） */
  const handleLoadMore = () => {
    if (isRemote) return;
    if (localLoadingMore || localLoading) return;
    // 已经在最早一页：往前没有更多了（按钮本身不渲染，这里再挡一层）
    if (localEarliest) return;
    fetchLocalLogs('more');
  };

  /**
   * 「跳到最早」：一次性把列表整体替换成**最早的一页**（v1.7.5）。
   *
   * 走与重置相同的代际：还在飞的加载更多与上一次搜索响应都会因代际对不上而作废，
   * 保证最终列表来自这次跳转、而不是被迟到的旧响应污染。
   */
  const handleJumpEarliest = () => {
    if (isRemote) return;
    if (localEarliest || localLoading) return;
    // 作废「还没触发」的防抖请求：否则它 300ms 后会把列表重置回 offset=0，
    // 用户看到的就是「点了跳到最早却回到了最新」。
    clearSearchTimer();
    fetchLocalLogs('earliest');
  };

  const clearLocalLogs = async () => {
    if (confirm('确定要清空所有日志吗？')) {
      try {
        await apiFetch('/api/logs', { method: 'DELETE' });
        // 清空也是一次列表重置：游标和代际一起归零，否则下一次「加载更多」
        // 会从旧 offset 开始（跳过清空后重新写入的日志）
        generationRef.current += 1;
        pagedCountRef.current = 0;
        setLocalLogs([]);
        setLiveLogs([]);
        setLocalTotal(0);
        setLocalEnd(false);
        setLocalEarliest(false);
      } catch (err) {
        console.error('Failed to clear local logs:', err);
      }
    }
  };

  // 触发日志刷新
  const handleRefresh = () => {
    // 用户显式刷新了：作废还在等待的防抖请求，避免同一条件连发两次
    clearSearchTimer();
    if (isRemote && remoteSelectedFile) {
      loadLogs(remoteSelectedFile, 200, search);
    } else if (!isRemote) {
      fetchLocalLogs();
    }
  };

  // 键盘搜索
  const handleSearchKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') handleRefresh();
  };

  /**
   * 切换「显示颜色」：状态与 localStorage 一次写清（不放进 setState 的 updater 里，
   * 那个函数在 StrictMode 下会被调用两次，副作用不该写在那儿）。
   */
  const toggleAnsiColors = () => {
    const next = !showAnsiColors;
    setShowAnsiColors(next);
    writeAnsiColorPreference(next);
  };

  /**
   * 渲染一行日志正文。
   *
   * - 开关**关**（默认）：`stripAnsi()` 后的纯文本。走 React 的文本节点，
   *   连 HTML 都不碰 —— 日志里的 `<` `>` 天然安全。
   * - 开关**开**：`ansiToHtml()` 的已净化 HTML，彩色显示。
   *
   * 两条路径都带 `data-testid="log-message"`，测试与「定位到某一行」的排障脚本
   * 都能稳定拿到正文节点。
   */
  const renderLogMessage = (message: string) => {
    if (showAnsiColors) {
      return (
        <p
          data-testid="log-message"
          // ansiToHtml 的返回值已过 sanitizeHtml（见 utils/ansi.ts）
          dangerouslySetInnerHTML={{ __html: ansiToHtml(message) }}
          className="text-dark-300 font-mono text-sm break-all"
        />
      );
    }
    return (
      <p data-testid="log-message" className="text-dark-300 font-mono text-sm break-all">
        {stripAnsi(message)}
      </p>
    );
  };

  const getLevelIcon = (level: string) => {
    switch (level) {
      case 'ERROR': case 'FATAL': return <AlertCircle className="w-4 h-4" />;
      case 'WARN': case 'WARNING': return <AlertTriangle className="w-4 h-4" />;
      case 'DEBUG': case 'TRACE': return <Bug className="w-4 h-4" />;
      default: return <Info className="w-4 h-4" />;
    }
  };

  const formatTimestamp = (timestamp: string) => {
    const date = new Date(timestamp);
    return date.toLocaleString('zh-CN', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
  };

  // ── 当前显示的数据源 ──
  // 本机列表**不再做渲染期过滤**：/api/logs 已按 level/search 在服务端过滤，
  // 渲染期再筛一次只会在「新条件的请求还没回来」时把旧批次筛空（闪白）。
  // 实时推送的行在 WS 回调里按同一套规则匹配（见 matchesFilters）。
  //
  // P3-8：实时行（liveLogs）永远排在分页行（localLogs）前面 —— 新推送在最顶部；
  // 同 id 去重：翻页期间服务端可能已经把这条实时日志写进缓冲，不该出现两行。
  const pagedIds = new Set(localLogs.map(log => log.id));
  const visibleLocalLogs: Log[] = [
    ...liveLogs.filter(log => !pagedIds.has(log.id)),
    ...localLogs,
  ];
  const logs: Log[] = isRemote ? remoteLogs : visibleLocalLogs;
  const total: number = isRemote ? remoteTotal : localTotal;
  const loading: boolean = isRemote ? remoteLoading : localLoading;
  /** 已从服务端分页拿到的行数（实时行不算，见 pagedCountRef） */
  const loadedPages = localLogs.length;
  /**
   * 是否已经看到最早一页：
   *   - 显式点过「跳到最早」并成功（localEarliest）；
   *   - 或服务端总数本来就不足一页 —— 此时第一页**就是**最早一页，再跳没有意义
   *     （文案仍留在「已到末尾」，只有真的跳过才说「已到最早」）。
   */
  const atEarliest = localEarliest || (localTotal > 0 && localTotal <= PAGE_SIZE);
  /**
   * 「跳到最早」可点条件：还没到最早，且当前没有列表级请求在飞。
   * 注意**不**把 localLoadingMore 算进来：加载更多在飞时用户依然可以跳（代际会作废它）。
   */
  const canJumpEarliest = !atEarliest && !localLoading;

  // ── 远程文件浏览器 ──
  const renderFileBrowser = () => {
    if (!remoteFiles) return null;
    const { files, dirs, currentPath } = remoteFiles;
    return (
      <div className="glass rounded-xl p-4 mb-4">
        <div className="flex items-center justify-between mb-3">
          <h3 className="font-semibold flex items-center gap-2">
            <FolderOpen className="w-5 h-5 text-accent-500" />
            日志文件
          </h3>
          <button onClick={() => loadFiles()} className="p-2 hover:bg-dark-800 rounded-lg transition-colors">
            <RefreshCw className="w-4 h-4 text-dark-400" />
          </button>
        </div>
        <div className="mb-2 text-sm text-dark-400 font-mono">{currentPath}</div>
        <div className="border border-dark-700 rounded-lg overflow-hidden max-h-64 overflow-y-auto">
          {/* 上级目录 */}
          {currentPath !== '/' && (
            <button onClick={goUp}
              className="w-full flex items-center gap-2 px-3 py-2 hover:bg-dark-800 transition-colors border-b border-dark-800">
              <ChevronRight className="w-4 h-4 text-dark-500" />
              <span className="text-dark-400">..</span>
            </button>
          )}
          {/* 子目录 */}
          {dirs.map(dir => (
            <button key={dir.path} onClick={() => navigateDir(dir.name)}
              className="w-full flex items-center gap-2 px-3 py-2 hover:bg-dark-800 transition-colors border-b border-dark-800">
              <FolderOpen className="w-4 h-4 text-blue-400" />
              <span className="text-dark-300">{dir.name}</span>
              <ChevronRight className="w-4 h-4 text-dark-500 ml-auto" />
            </button>
          ))}
          {/* 文件 */}
          {files.map(file => (
            <button key={file.path} onClick={() => { loadLogs(file.path, 200, search); setShowFileBrowser(false); }}
              className={`w-full flex items-center gap-2 px-3 py-2 hover:bg-dark-800 transition-colors border-b border-dark-800 ${
                remoteSelectedFile === file.path ? 'bg-accent-500/10' : ''
              }`}>
              <File className={`w-4 h-4 ${file.isLog ? 'text-green-400' : 'text-dark-500'}`} />
              <span className="text-dark-300 flex-1 text-left truncate">{file.name}</span>
              <span className="text-xs text-dark-500">{(file.size / 1024).toFixed(1)} KB</span>
            </button>
          ))}
          {files.length === 0 && dirs.length === 0 && (
            <div className="px-3 py-8 text-center text-dark-500">目录为空</div>
          )}
        </div>
        {remoteSelectedFile && (
          <div className="mt-2 text-sm text-accent-400 flex items-center gap-2">
            <File className="w-4 h-4" />
            <span className="truncate">{remoteSelectedFile}</span>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-4 animate-fade-in">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-3">
            <FileText className="w-7 h-7 text-accent-500" />
            日志流
          </h1>
          <p className="text-dark-400 flex items-center gap-2">
            {isRemote ? (
              <>
                <Server className="w-4 h-4 text-green-500" />
                远程服务器: {selectedDevice.name}
              </>
            ) : (
              <>
                <Monitor className="w-4 h-4 text-accent-500" />
                本机设备
              </>
            )}
            <span className="text-xs ml-2">共 {total} 条日志</span>
          </p>
        </div>
      </div>

      {/* Controls */}
      <div className="flex flex-wrap gap-3">
        {/* Remote file browser toggle */}
        {isRemote && (
          <button
            onClick={() => {
              setShowFileBrowser(!showFileBrowser);
              if (!showFileBrowser) loadFiles();
            }}
            className="px-4 py-2 rounded-lg bg-dark-800 text-dark-300 hover:bg-dark-700 transition-colors flex items-center gap-2"
          >
            <FolderOpen className="w-4 h-4" />
            选择文件
            {remoteSelectedFile && <span className="text-accent-400">✓</span>}
          </button>
        )}
        
        {/* Search */}
        <div className="flex-1 min-w-[200px] max-w-md">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-dark-500" />
            <input
              type="text" value={search} onChange={e => setSearch(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder="搜索日志..."
              data-testid="logs-search"
              className="w-full pl-10 pr-4 py-2 bg-dark-900 border border-dark-800 rounded-lg text-dark-200 placeholder-dark-500 focus:outline-none focus:border-accent-500"
            />
          </div>
        </div>

        {/* Level Filter */}
        <div className="relative">
          <select value={levelFilter} onChange={e => setLevelFilter(e.target.value)}
            data-testid="logs-level"
            className="appearance-none px-4 py-2 pr-10 bg-dark-900 border border-dark-800 rounded-lg text-dark-200 focus:outline-none focus:border-accent-500">
            <option value="">所有级别</option>
            {LEVELS.map(level => <option key={level} value={level}>{level}</option>)}
          </select>
          <Filter className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-dark-500 pointer-events-none" />
        </div>

        {/* Refresh */}
        <button onClick={handleRefresh} disabled={loading} data-testid="logs-refresh"
          className="px-4 py-2 rounded-lg bg-dark-800 text-dark-300 hover:bg-dark-700 transition-colors flex items-center gap-2 disabled:opacity-50">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>

        {/*
          * 「显示颜色」（UAT-04）：默认关 —— 页面上出现的是剥离 `\x1b[` 之后的纯文本。
          * 打开后按 ANSI 的 SGR 颜色码渲染成彩色 span（`ansiToHtml`，已净化）。
          * 状态存 localStorage，刷新/换页后保持；aria-pressed 让读屏用户也知道当前状态。
          */}
        <button
          type="button"
          onClick={toggleAnsiColors}
          data-testid="logs-ansi-toggle"
          aria-pressed={showAnsiColors ? 'true' : 'false'}
          title={showAnsiColors
            ? '当前：彩色显示（按日志自带的 ANSI 颜色渲染）。点击切换为纯文本'
            : '当前：纯文本（已剥离 ANSI 转义序列）。点击按日志自带的颜色渲染'}
          className={`px-4 py-2 rounded-lg transition-colors flex items-center gap-2 ${
            showAnsiColors ? 'bg-accent-500/20 text-accent-400' : 'bg-dark-800 text-dark-300 hover:bg-dark-700'
          }`}
        >
          <Palette className="w-4 h-4" /> 显示颜色
        </button>

        {/* Auto Refresh - local only */}
        {!isRemote && (
          <button onClick={() => setAutoRefresh(!autoRefresh)}
            data-testid="logs-realtime" data-active={autoRefresh ? 'true' : 'false'}
            className={`px-4 py-2 rounded-lg transition-colors flex items-center gap-2 ${
              autoRefresh ? 'bg-green-500/20 text-green-400' : 'bg-dark-800 text-dark-300 hover:bg-dark-700'
            }`}>
            <Zap className="w-4 h-4" /> 实时
          </button>
        )}

        {/* Clear - local only */}
        {!isRemote && (
          <button onClick={clearLocalLogs}
            className="px-4 py-2 rounded-lg bg-red-500/20 text-red-400 hover:bg-red-500/30 transition-colors flex items-center gap-2">
            <Trash2 className="w-4 h-4" /> 清空
          </button>
        )}
      </div>

      {/* 筛选进行中：细进度条 + 文案。列表保持上一批数据，不清空、不闪白 */}
      {!isRemote && localFiltering && (
        <div className="flex items-center gap-3" data-testid="logs-filtering">
          <div className="h-0.5 flex-1 overflow-hidden rounded-full bg-dark-800">
            <div className="h-full w-1/3 animate-pulse rounded-full bg-accent-500" />
          </div>
          <span className="text-xs text-dark-400 whitespace-nowrap">筛选中…</span>
        </div>
      )}

      {/* 过滤范围说明：说清楚「搜索的是哪一段」。
          P3-8 起支持翻页，所以不再是「只有最近 200 条」，而是「已按条件加载前 N 条」 */}
      {!isRemote && (search || levelFilter) && (
        <p className="text-xs text-dark-500" data-testid="logs-filter-scope">
          已按条件加载 {loadedPages} 条（匹配 {total} 条；更早的匹配日志点「加载更多」）
        </p>
      )}

      {/* Remote File Browser */}
      {isRemote && showFileBrowser && renderFileBrowser()}

      {/* Remote hint */}
      {isRemote && !remoteSelectedFile && (
        <div className="glass rounded-xl p-4 bg-blue-500/10 border border-blue-500/20">
          <p className="text-blue-400 text-sm">
            在 Remote 页面或点击"选择文件"按钮，选择要查看的远程日志文件
          </p>
        </div>
      )}

      {/* Log List */}
      <div className="glass rounded-xl overflow-hidden">
        <div className="max-h-[calc(100vh-300px)] overflow-y-auto" data-testid="logs-list">
          {loading && logs.length === 0 ? (
            <div className="flex items-center justify-center py-12">
              <RefreshCw className="w-8 h-8 text-accent-500 animate-spin" />
            </div>
          ) : logs.length === 0 ? (
            <div className="text-center py-12 text-dark-500">
              {isRemote && !remoteSelectedFile ? '请选择日志文件' : '暂无日志数据'}
            </div>
          ) : (
            <table className="w-full">
              <tbody className="divide-y divide-dark-800">
                {logs.map((log) => (
                  <tr key={log.id} data-testid="log-row" className="hover:bg-dark-900/50 transition-colors">
                    <td className="px-4 py-2">
                      <div className="flex items-start gap-3">
                        <span className="text-xs text-dark-500 whitespace-nowrap font-mono">
                          {formatTimestamp(log.timestamp)}
                        </span>
                        <span className={`px-2 py-0.5 rounded text-xs font-semibold border flex items-center gap-1 whitespace-nowrap ${
                          LEVEL_COLORS[log.level] || LEVEL_COLORS.INFO
                        }`}>
                          {getLevelIcon(log.level)}
                          {log.level}
                        </span>
                        <div className="flex-1 min-w-0">
                          {renderLogMessage(log.message)}
                          {log.source && <p className="text-xs text-dark-500 mt-1">{log.source}</p>}
                        </div>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* 分页（本机）—— P3-8 / v1.7.5：
          没到底 → 「加载更多」（加载中 disabled + 「加载中…」）；
          到底   → 「已到末尾（共 N 条）」，不再给一个点了没反应的按钮；
          点过「跳到最早」→ 「已到最早（共 N 条）」，「加载更多」同样不可用。
          旁边常驻「跳到最早」：到最早后置灰（不是消失，键盘用户仍能看到它的状态）。 */}
      {!isRemote && logs.length > 0 && (
        <div className="flex flex-wrap items-center justify-center gap-3" data-testid="logs-pagination">
          {localEarliest ? (
            <p className="py-2 text-sm text-dark-500" data-testid="logs-end">
              {/* 接口没返回 total 时不要谎报「共 0 条」 */}
              已到最早{total > 0 ? `（共 ${total} 条）` : ''}
            </p>
          ) : localEnd ? (
            <p className="py-2 text-sm text-dark-500" data-testid="logs-end">
              已到末尾{total > 0 ? `（共 ${total} 条）` : ''}
            </p>
          ) : (
            <button
              onClick={handleLoadMore}
              disabled={localLoadingMore || localLoading}
              data-testid="logs-load-more"
              className="px-6 py-2 rounded-lg bg-dark-800 text-dark-300 hover:bg-dark-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {localLoadingMore ? '加载中…' : '加载更多'}
            </button>
          )}

          <button
            onClick={handleJumpEarliest}
            disabled={!canJumpEarliest}
            aria-label="跳到最早的一页日志"
            title="跳到最早的一页日志"
            data-testid="logs-jump-earliest"
            data-disabled={canJumpEarliest ? 'false' : 'true'}
            className="px-6 py-2 rounded-lg bg-dark-800 text-dark-300 hover:bg-dark-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            跳到最早
          </button>
        </div>
      )}

      {/* Load More - for remote */}
      {isRemote && logs.length > 0 && logs.length < total && (
        <div className="text-center">
          <button onClick={handleRefresh} disabled={loading}
            className="px-6 py-2 rounded-lg bg-dark-800 text-dark-300 hover:bg-dark-700 transition-colors">
            加载更多
          </button>
        </div>
      )}
    </div>
  );
}
