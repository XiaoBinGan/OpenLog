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
  File
} from 'lucide-react';
import { useDevice } from '../contexts/DeviceContext';
import { useRemote } from '../contexts/RemoteContext';
import type { Log } from '../types';
import { withWsToken, wsProtocols } from '../api/auth';
import { apiFetch } from '../api/client';

const LEVELS = ['INFO', 'WARN', 'WARNING', 'ERROR', 'DEBUG', 'TRACE', 'FATAL'];

/**
 * 搜索 / 级别筛选的防抖窗口（毫秒）。
 * 300ms 是打字停顿的经验值：低于 200ms 连续输入会打出多次请求，
 * 高于 500ms 用户会觉得「输入了没反应」。
 */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * 本机日志一次取多少条。
 * 既是请求的 limit，也是下面「仅过滤最近 N 条」提示里的 N —— 两处必须同一个数，
 * 否则提示会撒谎。
 */
const LOCAL_FETCH_LIMIT = 200;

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
  const [localLogs, setLocalLogs] = useState<Log[]>([]);
  const [localTotal, setLocalTotal] = useState(0);
  const [localLoading, setLocalLoading] = useState(false);
  // 与 localLoading 分开：localLoading 会让「刷新」按钮转圈并可能在空列表时占满屏幕，
  // 而来回改筛选条件时只是「正在筛」，列表必须留在原地（见 fetchLocalLogs）。
  const [localFiltering, setLocalFiltering] = useState(false);
  const [search, setSearch] = useState('');
  const [levelFilter, setLevelFilter] = useState<string>('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const wsRef = useRef<WebSocket | null>(null);
  // 防抖定时器句柄：依赖变化 / 卸载时必须清掉，不留悬挂的 setTimeout。
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 首次挂载标记：第一次拉取不防抖（实时模式下也不该从空白列表开始）。
  const firstFetchRef = useRef(true);
  // 请求序号：丢弃「先发后到」的过期响应，避免慢请求把新筛选结果覆盖回旧数据。
  const requestSeqRef = useRef(0);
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
        setLocalLogs(prev => [data.data, ...prev].slice(0, 1000));
        setLocalTotal(prev => prev + 1);
      }
    };
    wsRef.current = ws;
  };

  const fetchLocalLogs = async () => {
    // 每次请求领一个序号；回来时如果已经有更新的请求发出，就丢弃这次结果。
    const seq = ++requestSeqRef.current;
    setLocalLoading(true);
    setLocalFiltering(true);
    try {
      const params = new URLSearchParams();
      if (levelFilter) params.append('level', levelFilter);
      if (search) params.append('search', search);
      params.append('limit', String(LOCAL_FETCH_LIMIT));
      const data = await apiFetch<{ logs?: Log[]; total?: number }>(`/api/logs?${params}`);
      if (seq !== requestSeqRef.current) return;
      // 注意顺序：先拿到新数据再整体替换，**不在请求开始时清空** ——
      // 否则每次改关键字都会闪白一下，看起来像「数据没了」。
      setLocalLogs(data.logs || []);
      setLocalTotal(data.total || 0);
    } catch (err) {
      console.error('Failed to fetch local logs:', err);
    } finally {
      if (seq === requestSeqRef.current) {
        setLocalLoading(false);
        setLocalFiltering(false);
      }
    }
  };

  const clearLocalLogs = async () => {
    if (confirm('确定要清空所有日志吗？')) {
      try {
        await apiFetch('/api/logs', { method: 'DELETE' });
        setLocalLogs([]);
        setLocalTotal(0);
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
  const logs: Log[] = isRemote ? remoteLogs : localLogs;
  const total: number = isRemote ? remoteTotal : localTotal;
  const loading: boolean = isRemote ? remoteLoading : localLoading;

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

      {/* 过滤范围说明：说清楚「搜索的是哪一段」，不假装是服务端全量搜索 */}
      {!isRemote && (search || levelFilter) && (
        <p className="text-xs text-dark-500" data-testid="logs-filter-scope">
          仅过滤最近 {LOCAL_FETCH_LIMIT} 条（服务端内存缓冲）+ 实时推送行本地匹配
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
                          <p className="text-dark-300 font-mono text-sm break-all">{log.message}</p>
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
