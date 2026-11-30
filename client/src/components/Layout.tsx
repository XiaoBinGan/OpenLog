import { useState, useEffect, useRef, useCallback, Suspense } from 'react';
import { Outlet, NavLink, useNavigate, useLocation } from 'react-router-dom';
import { usePluginPages } from '../plugins';
import { AssistantProvider } from '../contexts/AssistantContext';
import { useToast } from '../contexts/ToastContext';
import { apiFetch } from '../api/client';
import { containerToastGroup, dockerContainerLink } from '../utils/alertKeys';
import {
  LayoutDashboard,
  FileText,
  Brain,
  Activity,
  Settings,
  Menu,
  X,
  Terminal,
  Server,
  History,
  MessageSquare,
  Boxes,
  Layers,
  BookOpen,
  Cpu,
} from 'lucide-react';
import clsx from 'clsx';
import GlobalStatusBar from './GlobalStatusBar';
import DemoBanner from './DemoBanner';
import { useDemoMode } from '../hooks/useDemoMode';
import AIAnalysisToast from './AIAnalysisToast';
import CapacityAlertModal from './CapacityAlertModal';
import { withWsToken, wsProtocols } from '../api/auth';

const navItems = [
  { path: '/monitor', icon: Activity, label: '系统监控' },
  { path: '/gpu', icon: Cpu, label: '算力监控' },
  { path: '/dashboard', icon: LayoutDashboard, label: '仪表盘' },
  { path: '/logs', icon: FileText, label: '日志流' },
  { path: '/remote', icon: Server, label: '远程服务器' },
  { path: '/docker', icon: Boxes, label: 'Docker 容器' },
  { path: '/k8s', icon: Layers, label: 'K8s 集群' },
  { path: '/infra', icon: Cpu, label: 'AI Infra' },
  // { path: '/dev-assistant', icon: Code2, label: '开发助手' },
  { path: '/analytics', icon: Brain, label: 'AI 分析' },
  { path: '/analysis-history', icon: History, label: '分析历史' },
  { path: '/assistant', icon: MessageSquare, label: '运维助手' },
  { path: '/skills', icon: BookOpen, label: '技能管理' },
  { path: '/settings', icon: Settings, label: '设置' },
];

function LayoutContent() {
  // 插件页面（商业版）：没有插件时数组为空，侧栏渲染结果与改动前一致
  const pluginPages = usePluginPages();
  const allNavItems = pluginPages.length
    ? [...navItems, ...pluginPages.map((p) => ({ path: p.path, icon: p.icon, label: p.label }))]
    : navItems;
  // 演示横幅通栏置顶、不属于任何模块：下面的 fixed 元素要整体下移 32px（h-8）
  const { demo } = useDemoMode();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [ws, setWs] = useState<WebSocket | null>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();

  // 统一 WebSocket 连接（带自动重连，供全局通知使用）
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout>>();
  /** docker 源 id → 显示名（导出告警时要知道「哪台机器」） */
  const sourceNamesRef = useRef<Record<string, string>>({ local: '本机 Docker' });
  /** docker 源 id → 机器 IP（导出的「机器」列用 IP，比名字更能定位） */
  const sourceHostsRef = useRef<Record<string, string>>({});

  const loadSourceNames = useCallback(async () => {
    try {
      const data = await apiFetch<{ sources?: Array<{ sourceId?: string; id?: string; sourceName?: string; name?: string; host?: string }> }>('/api/docker/containers');
      const map: Record<string, string> = { local: '本机 Docker' };
      const hosts: Record<string, string> = {};
      for (const s of data.sources || []) {
        const id = s.sourceId || s.id;
        const name = s.sourceName || s.name;
        if (id && name) map[id] = name;
        // 优先用后端解析出的 host；local 源后端给的就是本机对外 IP
        if (id && s.host) hosts[id] = s.host;
      }
      sourceNamesRef.current = map;
      sourceHostsRef.current = hosts;
    } catch { /* 拿不到名字就留空，导出时显示 ID */ }
  }, []);

  const sourceNameOf = (sourceId?: string) => (sourceId ? (sourceNamesRef.current[sourceId] || '') : '');
  const sourceHostOf = (sourceId?: string) => (sourceId ? (sourceHostsRef.current[sourceId] || '') : '');

  const connectWs = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsInstance = new WebSocket(withWsToken(`${protocol}//${window.location.host}/ws`), wsProtocols());
    wsRef.current = wsInstance;

    wsInstance.onopen = () => {
      console.log('[WS] Connected');
      // 机器名映射（导出告警时要写清是哪台机器）
      loadSourceNames();
      // 重连后检查是否有遗漏的巡检/退出事件
      apiFetch<{ results?: { containerName?: string; containerId?: string; totalUnique?: number; uniqueCount?: number; sourceId?: string }[] }>('/api/docker/patrol/last')
        .then(data => {
          const results = data.results ?? [];
          if (results.length > 0) {
            for (const r of results) {
              const cName = r.containerName || r.containerId?.slice(0, 12);
              const count = r.totalUnique || r.uniqueCount;
              const link = r.containerId ? dockerContainerLink(r.sourceId, r.containerId) : '/analytics?autoPatrol=1';
              toast.warning(
                `🐳 ${cName} · ${count} 种异常`,
                { action: { label: '查看容器 →', onClick: () => navigate(link) },
                  group: containerToastGroup(r.sourceId, r.containerId, cName),
                  nav: r.containerId ? link : undefined,
                  meta: {
                    sourceId: r.sourceId,
                    sourceName: sourceNameOf(r.sourceId), sourceHost: sourceHostOf(r.sourceId),
                    containerName: cName,
                    containerId: r.containerId,
                    level: 'WARNING',
                    errorType: '巡检异常',
                    errorContent: `${count} 种异常日志`,
                  } }
              );
            }
          }
        })
        .catch(() => {});
    };
    wsInstance.onclose = () => {
      console.log('[WS] Disconnected, 5s 后重连...');
      wsRef.current = null;
      setWs(null);
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = setTimeout(connectWs, 5000);
    };
    wsInstance.onerror = () => {
      wsInstance.close(); // 触发 onclose → 重连
    };

    // 全局监听容器退出和巡检事件
    wsInstance.addEventListener('message', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.type === 'container_exited') {
          const { containerName, containerId, exitCode, exitType, sourceId, image } = data;
          const name = containerName || containerId?.slice(0, 12);
          const label = exitType === 'oom' ? 'OOM 内存溢出'
            : exitType === 'error' ? '异常退出'
            : exitType === 'segfault' ? '段错误崩溃'
            : '已退出';
          const code = exitCode != null ? ` (${exitCode})` : '';
          // 非正常退出才给分析入口
          if (exitType && exitType !== 'normal') {
            const params = new URLSearchParams({
              autoExit: '1',
              sourceId: sourceId || '',
              containerId: containerId || '',
              containerName: name,
              exitCode: String(exitCode || ''),
              exitType: exitType,
              exitLabel: label,
              image: image || '',
            });
            toast.error(`${name} ${label}${code}`, {
              action: { label: '诊断 →', onClick: () => navigate(`/analytics?${params.toString()}`) },
              group: containerToastGroup(sourceId, containerId, name),
              // 通知列表里点它 → 直接打开这个容器的日志视图（不用再手选服务器）
              nav: containerId ? dockerContainerLink(sourceId, containerId) : undefined,
              meta: {
                sourceId, sourceName: sourceNameOf(sourceId), sourceHost: sourceHostOf(sourceId),
                containerName: name, containerId,
                level: 'ERROR',
                errorType: `${label}${code}`,
                errorContent: `容器 ${name} ${label}${code}${image ? `（镜像 ${image}）` : ''}`,
              },
            });
          } else {
            toast.error(`${name} ${label}${code}`, {
              group: containerToastGroup(sourceId, containerId, name),
              nav: containerId ? dockerContainerLink(sourceId, containerId) : undefined,
              meta: {
                sourceId, sourceName: sourceNameOf(sourceId), sourceHost: sourceHostOf(sourceId),
                containerName: name, containerId,
                level: 'INFO', errorType: label,
                errorContent: `容器 ${name} ${label}${code}`,
              },
            });
          }
        }
        if (data.type === 'container_patrol') {
          const results = data.data?.results || [];
          if (!location.pathname.startsWith('/analytics')) {
            for (const r of results) {
              const cName = r.containerName || r.containerId?.slice(0, 12);
              const count = r.totalUnique || r.uniqueCount;
              const link = r.containerId ? dockerContainerLink(r.sourceId, r.containerId) : '/analytics?autoPatrol=1';
              toast.warning(
                `🐳 ${cName} · ${count} 种异常`,
                { action: { label: '查看容器 →', onClick: () => navigate(link) },
                  group: containerToastGroup(r.sourceId, r.containerId, cName),
                  nav: r.containerId ? link : undefined,
                  meta: {
                    sourceId: r.sourceId, sourceName: sourceNameOf(r.sourceId), sourceHost: sourceHostOf(r.sourceId),
                    containerName: cName, containerId: r.containerId,
                    level: 'WARNING', errorType: '巡检异常',
                    errorContent: `容器 ${cName} 检出 ${count} 种异常日志`,
                  } }
              );
            }
          }
        }
        // 容器日志实时错误（ERROR / FATAL 一行一推）
        if (data.type === 'container_log_alert') {
          const d = data.data || {};
          const cName = d.containerName || d.containerId?.slice(0, 12) || '容器';
          const level = (d.level || 'ERROR').toUpperCase();
          const text = String(d.content || d.line || '').replace(/\s+/g, ' ').slice(0, 160);
          // suppressed 现在同时包含「单轮超过 5 条被截断的部分」和「同模板在抑制窗口内
          // 被合并的次数」（见 server/container-log-watch.js 的 P2-8 注释），
          // 所以文案不再说「同批」—— 用户要知道的是「这条错误其实还在反复发生」。
          const extra = d.suppressed > 0 ? `（同类消息已抑制 ${d.suppressed} 条）` : '';
          const notify = level === 'FATAL' ? toast.error : toast.warning;
          const link = dockerContainerLink(d.sourceId, d.containerId);
          notify(`🐳 ${cName} · ${level}`, {
            description: text + extra,
            action: { label: '查看日志 →', onClick: () => navigate(link) },
            // 同一个容器的 ERROR/警告都合并到一条（不再按 level 拆成两条）
            group: containerToastGroup(d.sourceId, d.containerId, cName),
            nav: link,
            meta: {
              sourceId: d.sourceId, sourceName: sourceNameOf(d.sourceId), sourceHost: sourceHostOf(d.sourceId),
              containerName: cName, containerId: d.containerId,
              level, errorType: '日志异常',
              errorContent: text + extra,
            },
          });
        }
      } catch {}
    });

    setWs(wsInstance);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 只依赖稳定字段而非整个对象：依赖整个对象会在每次 render 重跑（对象未 memo 化），导致重复请求甚至死循环
  }, []);

  // 挂载时连接，卸载时清理
  useEffect(() => {
    connectWs();
    return () => {
      clearTimeout(reconnectTimer.current);
      wsRef.current?.close();
    };
  }, [connectWs]);

  const handleViewLogs = () => {
    navigate('/logs');
  };

  useEffect(() => {
    const handleResize = () => {
      if (window.innerWidth < 768) {
        setSidebarOpen(false);
        setMobileOpen(false);
      } else {
        setSidebarOpen(true);
      }
    };
    
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  return (
    <div className="flex min-h-screen flex-col bg-dark-950">
      {/* 演示横幅：通栏置顶，独立于侧边栏与内容区（不属于任何模块） */}
      <DemoBanner />
      <div className="flex min-h-0 flex-1">
      {/* Desktop Sidebar */}
      <aside 
        className={clsx(
          'fixed left-0 z-40 transition-transform duration-300 h-screen top-0',
          demo ? '!top-8 !h-[calc(100vh-2rem)]' : '',
          'bg-dark-900 border-r border-dark-800',
          sidebarOpen ? 'w-64' : 'w-16',
          'hidden md:block'
        )}
      >
        <div className="flex flex-col h-full">
          {/* Logo */}
          <div className="flex items-center h-12 px-4 border-b border-dark-800">
            <Terminal className="w-8 h-8 text-accent-500 flex-shrink-0" />
            {sidebarOpen && (
              <span className="ml-3 font-semibold text-lg truncate">OpenLog</span>
            )}
          </div>
          
          {/* Navigation */}
          <nav className="flex-1 px-2 py-4 space-y-1">
            {allNavItems.map((item) => (
              // 侧边栏折叠时文字节点不渲染，只剩图标 —— 给链接一个稳定的可访问名
              <NavLink
                key={item.path}
                to={item.path}
                aria-label={item.label}
                className={({ isActive }) =>
                  clsx(
                    'flex items-center px-3 py-2.5 rounded-lg transition-all duration-200',
                    isActive
                      ? 'bg-accent-500/20 text-accent-400'
                      : 'text-dark-400 hover:bg-dark-800 hover:text-dark-200'
                  )
                }
              >
                <item.icon className="w-5 h-5 flex-shrink-0" />
                {sidebarOpen && <span className="ml-3">{item.label}</span>}
              </NavLink>
            ))}
          </nav>

          {/* Toggle Button */}
          <button
            onClick={() => setSidebarOpen(!sidebarOpen)}
            aria-label={sidebarOpen ? '收起侧边栏' : '展开侧边栏'}
            aria-expanded={sidebarOpen}
            className="flex items-center justify-center h-12 border-t border-dark-800 text-dark-500 hover:text-dark-300 transition-colors"
          >
            <Menu className="w-5 h-5" />
          </button>
        </div>
      </aside>

      {/* Mobile Overlay */}
      {mobileOpen && (
        <div 
          className={clsx("fixed inset-0 z-40 bg-black/50 md:hidden", demo ? "top-8" : "top-0")}
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* Mobile Sidebar */}
      <aside 
        className={clsx(
            'fixed left-0 z-50 w-64 bg-dark-900 border-r border-dark-800 transition-transform duration-300 md:hidden',
            // 横幅占顶部 32px 时抽屉整体下移，避免盖住「演示数据」提示
            demo ? 'top-8 h-[calc(100vh-2rem)]' : 'top-0 h-screen',
          mobileOpen ? 'translate-x-0' : '-translate-x-full'
        )}
      >
        <div className="flex flex-col h-full">
          <div className="flex items-center justify-between h-12 px-4 border-b border-dark-800">
            <div className="flex items-center">
              <Terminal className="w-8 h-8 text-accent-500" />
              <span className="ml-3 font-semibold text-lg">OpenLog</span>
            </div>
            <button aria-label="关闭导航菜单" onClick={() => setMobileOpen(false)}>
              <X className="w-5 h-5 text-dark-400" />
            </button>
          </div>
          
          {/* Device Selector (mobile) - removed as per user request */}
          
          <nav className="flex-1 px-2 py-4 space-y-1">
            {allNavItems.map((item) => (
              <NavLink
                key={item.path}
                to={item.path}
                onClick={() => setMobileOpen(false)}
                className={({ isActive }) =>
                  clsx(
                    'flex items-center px-3 py-2.5 rounded-lg transition-all duration-200',
                    isActive
                      ? 'bg-accent-500/20 text-accent-400'
                      : 'text-dark-400 hover:bg-dark-800 hover:text-dark-200'
                  )
                }
              >
                <item.icon className="w-5 h-5" />
                <span className="ml-3">{item.label}</span>
              </NavLink>
            ))}
          </nav>
        </div>
      </aside>

      {/* Main Content */}
      <main className={clsx(
        'flex-1 min-w-0 max-w-full overflow-x-hidden transition-all duration-300',
        // 顶栏是 fixed h-14：偏移放在 main 上，演示横幅才能排在它下面（不被盖住）
        demo ? 'md:pt-[5.5rem]' : 'md:pt-14',
        sidebarOpen ? 'md:ml-64' : 'md:ml-16'
      )}>

        {/* Global Status Bar (desktop only) */}
        <GlobalStatusBar demo={demo} />
        
        {/* Mobile Header */}
        <header className={clsx("sticky z-30 flex items-center h-14 px-4 bg-dark-950/80 backdrop-blur border-b border-dark-800 md:hidden", demo ? "top-8" : "top-0")}>
          <button 
            onClick={() => setMobileOpen(true)}
            aria-label="打开导航菜单"
            className="p-2 -ml-2 text-dark-400 hover:text-dark-200"
          >
            <Menu className="w-6 h-6" />
          </button>
          <span className="ml-4 font-semibold">OpenLog</span>
        </header>

        {/* Page Content */}
        <div className="p-4 md:p-6 min-w-0 max-w-full overflow-x-hidden">
          {/* 路由懒加载占位：只替换内容区，顶栏/侧边栏/通知中心不闪 */}
          <Suspense fallback={
            <div className="flex items-center justify-center min-h-[240px] text-dark-600 text-sm">加载中…</div>
          }>
            <Outlet />
          </Suspense>
        </div>
      </main>

      {/* AI 错误分析通知（右下角） */}
      <AIAnalysisToast wsRef={{ current: ws }} onViewLogs={handleViewLogs} />

      {/* 容量告警强制确认框：内存 >90% / 磁盘 >80%。
          内部用 z-[100] 压在所有页面之上；只在超标时渲染，
          正常状态下对 DOM 没有任何贡献。 */}
      <CapacityAlertModal />
      </div>
    </div>
  );
}

export default function Layout() {
  return (
    <AssistantProvider>
      <LayoutContent />
    </AssistantProvider>
  );
}
