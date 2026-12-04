/**
 * 云服务页 —— 公有云算力治理（阿里云 PAI）。
 *
 * 为什么单独一个模块而不是塞进 K8s 页：
 *   K8s 的数据源是 kubeconfig（你能 kubectl 的集群）；云服务是**托管服务**，
 *   账号下没有 kubeconfig，只能走云厂商 OpenAPI + 监控指标。两者的鉴权、
 *   失败模式、可执行动作都不同（K8s 改对象，云上停实例），混在一起会互相拖累。
 *
 * 页面结构：
 *   ① 配额水位   各配额的 GPU / CPU / 内存（对应控制台「资源配额」下拉）
 *   ② 节点表     每台节点的卡用量、任务数、空闲卡
 *   ③ 实例表     每个实例占几卡、闲置多久、是否可释放
 *   ④ 资源预检   输入任务需求 → 立刻回答「能提吗 / 缺多少 / 停谁」
 *
 * 数据来源（三条，优先级从高到低）：
 *   · OPENLOG_DEMO=1      → /api/cloud/aliyun/state 返回内置演示数据
 *   · 手动导入控制台文本   → POST /api/cloud/aliyun/import
 *   · 配置了云账号        → 走 PAI OpenAPI 自动采集（等权限）
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Cloud, FileText, Plug, RefreshCw, Send, Settings2, TrendingDown } from 'lucide-react';
import { apiFetch } from '../api/client';
import InstanceDrawer from './cloud/InstanceDrawer';

interface QuotaRow {
  quotaName: string; quotaId: string;
  gpuUsed: number; gpuTotal: number;
  cpuUsed: number | null; cpuTotal: number | null;
  memUsedGiB: number | null; memTotalGiB: number | null;
}
interface NodeRow {
  node: string; gpuType: string;
  gpuUsed: number; gpuAvailable: number; gpuTotal: number;
  cpuUsed: number | null; cpuTotal: number | null;
  memUsedGiB: number | null; memTotalGiB: number | null;
  tasks: number | null; instances: number | null;
}
interface InstanceRow {
  instanceId: string; type: string; name: string;
  status: string; cards: number; cpuCores: number; memGiB: number;
  idleMinutes?: number; node?: string; quotaId?: string;
}
interface ClusterState {
  available: boolean;
  demo?: boolean;
  at?: string;
  quotas?: QuotaRow[];
  nodes?: NodeRow[];
  instances?: InstanceRow[];
  warnings?: string[];
  reason?: string;
}
interface LiveNode {
  nodeId: string; allocatedCards: number;
  sampledCards: number; zeroUtilCards: number;
  avgUtilization: number | null;
}
interface LiveSnapshot {
  ok: boolean;
  source?: string;
  credential?: { accessKeyIdMasked: string; isSts: boolean };
  allocatedCards: number | null;
  totalCards: number | null;
  utilizationPercent: number | null;
  window?: { startTime: string; endTime: string; period: number };
  summary?: { nodeCount: number; allocatedCardsSum: number; sampledCards: number; zeroUtilCards: number; zeroUtilRatio: number | null };
  waste?: { zeroUtilCards: number; effectiveIdleCards: number | null };
  nodes?: LiveNode[];
  cached?: boolean;
  error?: string;
}
interface AttributionWorkload {
  workloadId: string; workloadName: string; userName: string; workloadType: string;
  idleCards: number; sampledCards: number; avgUtilization: number | null; nodes?: string[];
}
interface AttributionUser {
  userName: string; workloads: number; idleCards: number; sampledCards: number;
}
interface ActionPreview {
  ok: boolean;
  action?: string;
  instanceId?: string;
  plan?: { method?: string; url?: string } | null;
  current?: { status?: string; gpuType?: string; gpuCount?: number; cpuCount?: number } | null;
  currentError?: { code?: string; permission?: { action: string; hint: string } } | null;
  idleProtection?: unknown;
  warning?: string;
}
interface ActionResponse {
  ok: boolean; action?: string; status?: number; code?: string; error?: string;
  permission?: { action: string; resource: string; hint: string } | null;
}
interface Attribution {
  ok: boolean;
  source?: string;
  summary?: { totalCards: number; idleCards: number; attributedCards: number; unattributedCards: number; workloadsWithIdle: number };
  byWorkload?: AttributionWorkload[];
  byUser?: AttributionUser[];
  nodeCount?: number; workloadCount?: number; podCount?: number;
  cached?: boolean;
  error?: string;
}
interface PaiPolicy {
  enabled: boolean; warnHours: number; alertHours: number; criticalHours: number;
  minIdleCards: number; onlyDsw: boolean;
}
interface DigestResult { ok: boolean; title?: string; markdown?: string; level?: string; hasIssue?: boolean; error?: string }
interface ReserveResult {
  ok: boolean;
  node?: string;
  release?: string[];
  releasedCards?: number;
  queuePosition?: number;
  shortfall?: string;
  reasons?: string[];
  precision?: string;
  totalFreeCards?: number;
  note?: string;
}

/** 闲置分级：0 表示「在算」，只有 DSW 闲置到一定时长才建议释放 */
function idleLevel(minutes?: number): { label: string; cls: string } | null {
  const m = Number(minutes) || 0;
  if (m <= 0) return null;
  if (m >= 1440) return { label: '全天未使用', cls: 'bg-red-500/20 text-red-300 border-red-500/40' };
  if (m >= 120) return { label: `闲置 ${Math.round(m / 60)}h`, cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
  return { label: `闲置 ${m}m`, cls: 'bg-dark-700 text-dark-400 border-dark-600' };
}

const fmtGiB = (v: number | null | undefined) => {
  if (v == null) return '—';
  return v >= 1024 ? `${(v / 1024).toFixed(2)} TiB` : `${Math.round(v)} GiB`;
};

export default function CloudPage() {
  const [state, setState] = useState<ClusterState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [need, setNeed] = useState({ cards: 8, cpu: 80, mem: 800 });
  const [result, setResult] = useState<ReserveResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [live, setLive] = useState<LiveSnapshot | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
  const [attr, setAttr] = useState<Attribution | null>(null);
  const [attrLoading, setAttrLoading] = useState(false);
  const [preview, setPreview] = useState<ActionPreview | null>(null);
  const [previewFor, setPreviewFor] = useState<string>('');
  const [acting, setActing] = useState(false);
  const [policy, setPolicy] = useState<PaiPolicy | null>(null);
  const [digest, setDigest] = useState<DigestResult | null>(null);
  const [digestLoading, setDigestLoading] = useState(false);
  const [webhook, setWebhook] = useState('');
  const [pushMsg, setPushMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [detailFor, setDetailFor] = useState<string>('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchMsg, setBatchMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [batching, setBatching] = useState(false);
  const [nodeMsg, setNodeMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [nodeBusy, setNodeBusy] = useState('');
  const [actionMsg, setActionMsg] = useState<{ ok: boolean; text: string } | null>(null);

  /**
   * 拉集群状态。
   *
   * `silent` 用于刷新/轮询：**不设置 loading、不清空旧数据**。
   * 之前每次刷新都 setLoading(true)，条件渲染把整块内容卸载再挂载 ——
   * 表现就是页面闪一下、滚动位置也丢了。
   */
  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const data = await apiFetch<ClusterState>('/api/cloud/aliyun/state');
      setState(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      // 静默刷新失败时保留旧数据，只提示错误，不清空页面
      if (!silent) setState(null);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  /**
   * 实时采集：配额利用率、每节点利用率、每卡 0% 情况。
   * 与 state 并行拉 —— state 给「分配量」，live 给「有没有在算」，
   * 两者缺一个都说明不了浪费。
   */
  const loadLive = useCallback(async (force = false, silent = false) => {
    if (!silent) setLiveLoading(true);
    try {
      // 不传 quotaId：由服务端按 OPENLOG_PAI_QUOTA 决定（资源 ID 不该出现在前端）
      const q = new URLSearchParams({ windowMinutes: '60' });
      if (force) q.set('force', '1');
      const data = await apiFetch<LiveSnapshot>(`/api/cloud/aliyun/live?${q}`);
      setLive(data);
    } catch {
      // 没有凭证/采集失败都不算页面错误 —— 粘贴导入那条路仍然可用
      setLive(null);
    } finally {
      if (!silent) setLiveLoading(false);
    }
  }, []);

  useEffect(() => { void loadLive(); }, [loadLive]);

  /**
   * 动态刷新：每 30 秒静默拉一次实时数据。
   * 用 silent=true，页面内容不卸载、不闪烁，只有数字在变。
   */
  useEffect(() => {
    const timer = setInterval(() => { void loadLive(false, true); }, 30_000);
    return () => clearInterval(timer);
  }, [loadLive]);

  useEffect(() => {
    apiFetch<{ policy: PaiPolicy }>('/api/cloud/aliyun/policy')
      .then((r) => setPolicy(r.policy))
      .catch(() => undefined);
  }, []);

  const savePolicy = async (next: PaiPolicy) => {
    setPolicy(next);
    try {
      await apiFetch('/api/cloud/aliyun/policy', { method: 'PUT', body: JSON.stringify(next) });
    } catch { /* 保存失败不回滚 UI，下次刷新会拿到服务端的值 */ }
  };

  const genDigest = async () => {
    setDigestLoading(true);
    setDigest(null);
    try {
      const d = await apiFetch<DigestResult>('/api/cloud/aliyun/digest');
      setDigest(d);
    } catch (err) {
      setDigest({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setDigestLoading(false);
    }
  };

  const pushDigest = async () => {
    setPushMsg(null);
    try {
      const r = await apiFetch<{ ok: boolean; status?: number }>('/api/cloud/aliyun/digest/send', {
        method: 'POST', body: JSON.stringify({ markdown: digest?.markdown, webhookUrl: webhook }),
      });
      setPushMsg({ ok: r.ok, text: r.ok ? '已推送' : `推送失败（HTTP ${r.status}）` });
    } catch (err) {
      setPushMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  /** 预览：不联网、不签名，只拼出将要发出的请求 + 权限缺口 */
  /** 批量停止：串行执行，逐个汇报（不因一个失败就中断） */
  /** 资源组 ID：OperateNode 必填。从当前集群推断（灵骏配额固定是这一个） */
  const rgId = 'lingjdemo0000';

  const runBatch = async (action: 'stop' | 'start') => {
    if (selected.size === 0) return;
    setBatching(true);
    setBatchMsg(null);
    try {
      const r = await apiFetch<{ ok: boolean; total: number; succeeded: number; failed: number; results: Array<{ instanceId: string; permission?: { hint: string } | null; error?: string }> }>(
        '/api/cloud/aliyun/instances/batch',
        { method: 'POST', body: JSON.stringify({ action, instanceIds: [...selected] }) },
      );
      const firstFail = r.results.find((x) => !x.permission && x.error === undefined ? false : x.permission || x.error);
      setBatchMsg({
        ok: r.ok,
        text: r.ok
          ? `已提交 ${r.succeeded} 个${action === 'stop' ? '停止' : '启动'}`
          : `${r.succeeded}/${r.total} 成功；失败原因：${firstFail?.permission?.hint || firstFail?.error || '见控制台'}`,
      });
      if (r.ok) setSelected(new Set());
      // 只静默刷新实时数据；归因要 14 次上游调用、约 4 秒，不该在每次操作后重跑
      void loadLive(false, true);
    } catch (err) {
      setBatchMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBatching(false);
    }
  };

  /**
   * 节点操作。三档风险：
   *   Cordon / Uncordon  可逆，一次点击
   *   Drain              会驱逐正在跑的任务 —— 必须手输节点名
   */
  const doNodeOp = async (nodeId: string, operation: 'Cordon' | 'Uncordon' | 'Drain') => {
    if (operation === 'Drain') {
      const typed = window.prompt(
        `清空节点会驱逐该节点上正在跑的任务。\n请输入节点名确认：\n${nodeId}`,
        '',
      );
      if (typed !== nodeId) {
        setNodeMsg({ ok: false, text: '节点名不一致，已取消' });
        return;
      }
    }
    setNodeBusy(`${nodeId}:${operation}`);
    setNodeMsg(null);
    try {
      const r = await apiFetch<{ ok: boolean; code?: string; error?: string; hint?: string; suggest?: string }>(
        `/api/cloud/aliyun/nodes/${encodeURIComponent(nodeId)}/action`,
        {
          method: 'POST',
          body: JSON.stringify({
            operation,
            resourceGroupId: rgId || undefined,
            ...(operation === 'Drain' ? { confirmNodeId: nodeId, force: true } : {}),
          }),
        },
      );
      setNodeMsg(r.ok
        ? { ok: true, text: `${operation} 已提交（${nodeId.slice(-22)}）` }
        : { ok: false, text: r.hint || r.error || `失败（${r.code}）` });
    } catch (err) {
      setNodeMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setNodeBusy('');
    }
  };

  const openPreview = async (instanceId: string) => {
    setPreviewFor(instanceId);
    setPreview(null);
    setActionMsg(null);
    try {
      const r = await apiFetch<ActionPreview>(`/api/cloud/aliyun/instances/${encodeURIComponent(instanceId)}/preview`, {
        method: 'POST', body: JSON.stringify({ action: 'stop' }),
      });
      setPreview(r);
    } catch (err) {
      setActionMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  /** 执行停止 */
  const doStop = async (instanceId: string) => {
    setActing(true);
    setActionMsg(null);
    try {
      const r = await apiFetch<ActionResponse>(`/api/cloud/aliyun/instances/${encodeURIComponent(instanceId)}/action`, {
        method: 'POST', body: JSON.stringify({ action: 'stop' }),
      });
      if (r.ok) {
        setActionMsg({ ok: true, text: `已提交停止：${instanceId}` });
        setPreview(null); setPreviewFor('');
      } else {
        setActionMsg({ ok: false, text: r.permission?.hint || r.error || `失败（${r.code || r.status}）` });
      }
    } catch (err) {
      setActionMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setActing(false);
    }
  };

  /**
   * 归因：哪张 0% 卡被谁的哪个任务占着。
   * 一次要打约 14 个上游请求（串行约 4 秒），所以只在用户点开「归因」时才拉，
   * 不在页面加载时自动触发 —— 否则每次进页面都要等 4 秒。
   */
  const loadAttribution = useCallback(async (force = false) => {
    setAttrLoading(true);
    try {
      // 不传 quotaId：由服务端按 OPENLOG_PAI_QUOTA 决定（资源 ID 不该出现在前端）
      const q = new URLSearchParams({ windowMinutes: '60' });
      if (force) q.set('force', '1');
      const data = await apiFetch<Attribution>(`/api/cloud/aliyun/attribution?${q}`);
      setAttr(data);
    } catch (err) {
      setAttr({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setAttrLoading(false);
    }
  }, []);

  // 包 useMemo：这三个派生数组进到下面的 useMemo 依赖里，
  // 每次都新建引用会让依赖永不相等（exhaustive-deps 警告的根因）。
  const quotas = useMemo(() => state?.quotas || [], [state]);
  const nodes = useMemo(() => state?.nodes || [], [state]);
  const instances = useMemo(() => state?.instances || [], [state]);

  /** 全天未使用的实例（浪费的主犯） */
  const fullyIdle = useMemo(
    () => instances.filter((i) => (Number(i.idleMinutes) || 0) >= 1440 && Number(i.cards) > 0),
    [instances],
  );
  const fullyIdleCards = fullyIdle.reduce((s, i) => s + (Number(i.cards) || 0), 0);

  const totalFreeCards = useMemo(() => {
    const fromNodes = nodes.reduce((s, n) => s + Math.max(0, (n.gpuAvailable ?? n.gpuTotal ?? 0) - (n.gpuUsed ?? 0)), 0);
    const fromQuotas = quotas.reduce((s, q) => s + Math.max(0, (q.gpuTotal || 0) - (q.gpuUsed || 0)), 0);
    return nodes.length > 0 ? fromNodes : fromQuotas;
  }, [nodes, quotas]);

  const runCheck = async () => {
    setChecking(true);
    setError('');
    try {
      const r = await apiFetch<ReserveResult>('/api/cloud/aliyun/reserve', {
        method: 'POST',
        body: JSON.stringify({ needCards: need.cards, needCpu: need.cpu, needMemGiB: need.mem }),
      });
      setResult(r);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setResult(null);
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-4 animate-fade-in">
      {/* 页头 */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-sky-500/20">
            <Cloud className="w-6 h-6 text-sky-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-dark-100">云服务</h1>
            <p className="text-xs text-dark-500">
              阿里云 PAI 算力治理 · 配额水位 · 空转识别 · 资源预检
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {state?.at && (
            <span className="text-[11px] text-dark-600">
              数据时间 {new Date(state.at).toLocaleString('zh-CN')}
            </span>
          )}
          <button
            onClick={() => { void load(true); void loadLive(false, true); }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-dark-400 hover:bg-dark-800 border border-dark-700"
            title="增量刷新：保留当前内容，只更新数字"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300 break-words">
          {error}
        </div>
      )}

      {/* 没有数据时的引导：live 有数据时不该说「什么都没有」 */}
      {!loading && (!state || !state.available) && !live?.ok && (
        <section className="glass rounded-xl p-5">
          <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-4 py-6 text-center">
            <Plug className="w-6 h-6 mx-auto text-dark-600 mb-2" />
            <p className="text-sm text-dark-300">还没有集群数据</p>
            <p className="text-xs text-dark-500 mt-1.5 max-w-lg mx-auto leading-relaxed">
              两条路：① 配置只读 AccessKey 自动采集；② 直接粘贴 PAI 控制台的配额/节点表格。
              第二条不需要任何权限。
            </p>
          </div>
        </section>
      )}

      {/* ① 配额水位 */}
      {quotas.length > 0 && (
        <section className="glass rounded-xl p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-dark-200">配额水位</h2>
            <span className="text-[11px] text-dark-600">共 {totalFreeCards} 张卡空闲</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
            {quotas.map((q) => {
              const pct = q.gpuTotal > 0 ? Math.round((q.gpuUsed / q.gpuTotal) * 100) : 0;
              return (
                <div key={q.quotaId || q.quotaName} className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
                  <p className="text-[11px] text-dark-500 truncate" title={q.quotaName}>{q.quotaName}</p>
                  <p className="text-lg font-mono text-dark-100 mt-0.5">
                    {q.gpuUsed}<span className="text-dark-500 text-sm"> / {q.gpuTotal}</span>
                  </p>
                  {q.gpuTotal > 0 && (
                    <div className="mt-1.5 h-1.5 rounded-full bg-dark-700 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${pct >= 90 ? 'bg-red-500' : pct >= 70 ? 'bg-amber-500' : 'bg-emerald-500'}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  )}
                  <p className="text-[11px] text-dark-500 mt-1.5">
                    CPU {q.cpuUsed ?? '—'}/{q.cpuTotal ?? '—'} · 内存 {fmtGiB(q.memUsedGiB)}/{fmtGiB(q.memTotalGiB)}
                  </p>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 实时利用率（云监控）*/}
      {live?.ok && (
        <section className="glass rounded-xl p-5">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-dark-200">实时利用率</h2>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                云监控
              </span>
              {live.cached && <span className="text-[10px] text-dark-600">缓存</span>}
              {live.credential && (
                <span className="text-[10px] text-dark-600 font-mono">{live.credential.accessKeyIdMasked}</span>
              )}
            </div>
            <button
              onClick={() => void loadLive(true)}
              disabled={liveLoading}
              className="text-[11px] px-2 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200 disabled:opacity-50"
            >
              {liveLoading ? '采集中…' : '强制刷新'}
            </button>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
              <p className="text-[11px] text-dark-500">配额利用率</p>
              <p className={`text-lg font-mono mt-0.5 ${
                (live.utilizationPercent ?? 0) < 60 ? 'text-amber-300' : 'text-emerald-300'
              }`}>{live.utilizationPercent?.toFixed(1) ?? '—'}%</p>
            </div>
            <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
              <p className="text-[11px] text-dark-500">已分配 / 总量</p>
              <p className="text-lg font-mono text-dark-100 mt-0.5">
                {live.allocatedCards ?? '—'}
                <span className="text-dark-500 text-sm"> / {live.totalCards ?? '—'}</span>
              </p>
            </div>
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5">
              <p className="text-[11px] text-red-300/80">一次都没算的卡</p>
              <p className="text-lg font-mono text-red-300 mt-0.5">
                {live.waste?.zeroUtilCards ?? '—'}
                <span className="text-xs text-red-300/60 ml-1">
                  /{live.summary?.sampledCards ?? '—'}
                </span>
              </p>
            </div>
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5">
              <p className="text-[11px] text-amber-300/80">等效空转卡</p>
              <p className="text-lg font-mono text-amber-300 mt-0.5">{live.waste?.effectiveIdleCards ?? '—'}</p>
            </div>
          </div>

          {live.nodes && live.nodes.length > 0 && (
            <div className="mt-3 space-y-1.5">
              {live.nodes.map((n) => {
                const util = n.avgUtilization ?? 0;
                return (
                  <div key={n.nodeId} className="flex items-center gap-3 text-[11px]">
                    <span className="font-mono text-dark-400 w-40 truncate" title={n.nodeId}>
                      {n.nodeId.replace(/^lingj[a-z0-9]+-/, '…-')}
                    </span>
                    <div className="flex-1 h-1.5 rounded-full bg-dark-700 overflow-hidden">
                      <div
                        className={`h-full ${util < 40 ? 'bg-red-500' : util < 70 ? 'bg-amber-500' : 'bg-emerald-500'}`}
                        style={{ width: `${Math.min(100, util)}%` }}
                      />
                    </div>
                    <span className="w-14 text-right font-mono text-dark-400">{util.toFixed(1)}%</span>
                    <span className={`w-16 text-right font-mono ${n.zeroUtilCards > 0 ? 'text-red-300' : 'text-dark-600'}`}>
                      {n.zeroUtilCards} × 0%
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 管控策略 + 日报 */}
      <section className="glass rounded-xl p-5">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <Settings2 className="w-4 h-4 text-sky-400" />
            <h2 className="text-sm font-semibold text-dark-200">管控策略</h2>
            <span className="text-[11px] text-dark-600">分级阈值 + 每日清单（不需要写权限）</span>
          </div>
        </div>

        {policy ? (
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-dark-500">提示（h）</span>
              <input type="number" min={0} value={policy.warnHours}
                onChange={(e) => void savePolicy({ ...policy, warnHours: Number(e.target.value) || 0 })}
                className="w-20 px-2 py-1.5 rounded-lg bg-dark-800 border border-dark-700 text-sm text-dark-200 outline-none focus:border-sky-500/60" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-dark-500">需确认（h）</span>
              <input type="number" min={0} value={policy.alertHours}
                onChange={(e) => void savePolicy({ ...policy, alertHours: Number(e.target.value) || 0 })}
                className="w-20 px-2 py-1.5 rounded-lg bg-dark-800 border border-dark-700 text-sm text-dark-200 outline-none focus:border-sky-500/60" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-dark-500">建议停（h）</span>
              <input type="number" min={0} value={policy.criticalHours}
                onChange={(e) => void savePolicy({ ...policy, criticalHours: Number(e.target.value) || 0 })}
                className="w-20 px-2 py-1.5 rounded-lg bg-dark-800 border border-dark-700 text-sm text-dark-200 outline-none focus:border-sky-500/60" />
            </label>
            <label className="flex items-center gap-1.5 pb-2">
              <input type="checkbox" checked={policy.onlyDsw}
                onChange={(e) => void savePolicy({ ...policy, onlyDsw: e.target.checked })} />
              <span className="text-[11px] text-dark-400">只统计 DSW</span>
            </label>
            <label className="flex items-center gap-1.5 pb-2">
              <input type="checkbox" checked={policy.enabled}
                onChange={(e) => void savePolicy({ ...policy, enabled: e.target.checked })} />
              <span className="text-[11px] text-dark-400">启用</span>
            </label>
            <div className="flex-1" />
            <button onClick={() => void genDigest()} disabled={digestLoading}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-500/20 border border-sky-500/40 text-xs text-sky-300 hover:bg-sky-500/30 disabled:opacity-50">
              <FileText className="w-3.5 h-3.5" />
              {digestLoading ? '生成中…' : '生成日报'}
            </button>
          </div>
        ) : <p className="text-[11px] text-dark-500">加载策略中…</p>}

        {digest && !digest.ok && (
          <p className="mt-3 text-[11px] text-red-300">{digest.error || '生成失败'}</p>
        )}

        {digest?.ok && (
          <div className="mt-3">
            <div className="flex items-center justify-between mb-1.5">
              <span className={`text-[11px] ${
                digest.level === 'critical' ? 'text-red-300' : digest.level === 'alert' ? 'text-amber-300' : 'text-emerald-300'
              }`}>{digest.title}</span>
              <div className="flex items-center gap-2">
                <input value={webhook} onChange={(e) => setWebhook(e.target.value)}
                  placeholder="Webhook 地址（飞书/钉钉/企微，可选）"
                  className="w-56 px-2 py-1 rounded border border-dark-700 bg-dark-800 text-[11px] text-dark-300 outline-none focus:border-sky-500/60" />
                <button onClick={() => void pushDigest()} disabled={!webhook.trim()}
                  className="px-2 py-1 rounded border border-dark-700 text-[11px] text-dark-400 hover:text-dark-200 disabled:opacity-40">
                  <Send className="w-3 h-3 inline mr-1" />推送
                </button>
                <button onClick={() => void navigator.clipboard?.writeText(digest.markdown || '')}
                  className="px-2 py-1 rounded border border-dark-700 text-[11px] text-dark-400 hover:text-dark-200">
                  复制
                </button>
              </div>
            </div>
            {pushMsg && (
              <p className={`text-[11px] mb-1 ${pushMsg.ok ? 'text-emerald-300' : 'text-red-300'}`}>{pushMsg.text}</p>
            )}
            <pre className="max-h-72 overflow-auto rounded-lg border border-dark-700/60 bg-dark-900/60 p-3 text-[11px] leading-relaxed text-dark-300 whitespace-pre-wrap break-words">
{digest.markdown}
            </pre>
          </div>
        )}
      </section>

      {/* 浪费归因 */}
      <section className="glass rounded-xl p-5">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-dark-200">浪费归因</h2>
            <span className="text-[10px] text-dark-600">
              把「哪张卡空转」接到「谁的哪个任务」
            </span>
            {attr?.cached && <span className="text-[10px] text-dark-600">缓存</span>}
          </div>
          <button
            onClick={() => void loadAttribution()}
            disabled={attrLoading}
            className="text-[11px] px-2.5 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200 disabled:opacity-50"
          >
            {attrLoading ? '归因中（约 4 秒）…' : attr ? '重新归因' : '开始归因'}
          </button>
        </div>

        {!attr && !attrLoading && (
          <p className="text-[11px] text-dark-500">
            点「开始归因」—— 会读取每台节点上的 Pod 与卡号映射，把 0% 的卡对应到具体工作负载和人。
            一次约 14 个上游请求，耗时 4 秒左右。
          </p>
        )}

        {attr && !attr.ok && (
          <p className="text-[11px] text-red-300">{attr.error || '归因失败'}</p>
        )}

        {attr?.ok && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5">
                <p className="text-[11px] text-red-300/80">空转卡</p>
                <p className="text-lg font-mono text-red-300 mt-0.5">
                  {attr.summary?.idleCards ?? '—'}<span className="text-xs text-red-300/60 ml-1">/{attr.summary?.totalCards ?? '—'}</span>
                </p>
              </div>
              <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
                <p className="text-[11px] text-dark-500">已归因</p>
                <p className="text-lg font-mono text-dark-100 mt-0.5">{attr.summary?.attributedCards ?? '—'}</p>
              </div>
              <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
                <p className="text-[11px] text-dark-500">涉及工作负载</p>
                <p className="text-lg font-mono text-dark-100 mt-0.5">{attr.summary?.workloadsWithIdle ?? '—'}</p>
              </div>
              <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
                <p className="text-[11px] text-dark-500">按人（空转卡）</p>
                <p className="text-sm font-mono text-dark-200 mt-0.5 truncate">
                  {attr.byUser?.filter((u) => u.idleCards > 0).slice(0, 2).map((u) => `${u.userName.split('@')[0].slice(-8)}:${u.idleCards}`).join(' · ') || '—'}
                </p>
              </div>
            </div>

            {/* 按人 */}
            {attr.byUser && attr.byUser.some((u) => u.idleCards > 0) && (
              <div>
                <p className="text-[11px] text-dark-500 mb-1.5">按人</p>
                <div className="space-y-1">
                  {attr.byUser.filter((u) => u.idleCards > 0).map((u) => (
                    <div key={u.userName} className="flex items-center gap-2 text-[11px]">
                      <span className="text-dark-400 w-52 truncate" title={u.userName}>{u.userName}</span>
                      <div className="flex-1 h-1.5 rounded-full bg-dark-700 overflow-hidden">
                        <div className="h-full bg-red-500" style={{ width: `${Math.min(100, (u.idleCards / Math.max(1, attr.summary?.idleCards ?? 1)) * 100)}%` }} />
                      </div>
                      <span className="w-20 text-right font-mono text-red-300">{u.idleCards} / {u.sampledCards} 卡</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 按工作负载 */}
            {attr.byWorkload && attr.byWorkload.filter((w) => w.idleCards > 0).length > 0 && (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <p className="text-[11px] text-dark-500">按工作负载（只列有空转卡的）</p>
                  {selected.size > 0 && (
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] text-dark-400">已选 {selected.size} 个</span>
                      <button
                        onClick={() => void runBatch('stop')}
                        disabled={batching}
                        className="px-2 py-0.5 rounded border border-red-500/40 bg-red-500/10 text-[10px] text-red-300 hover:bg-red-500/20 disabled:opacity-50"
                      >{batching ? '执行中…' : '批量停止'}</button>
                      <button
                        onClick={() => void runBatch('start')}
                        disabled={batching}
                        className="px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-[10px] text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
                      >批量启动</button>
                      <button
                        onClick={() => setSelected(new Set())}
                        className="px-2 py-0.5 rounded border border-dark-700 text-[10px] text-dark-500 hover:text-dark-300"
                      >清空</button>
                    </div>
                  )}
                </div>
                {batchMsg && (
                  <p className={`text-[10px] mb-1.5 ${batchMsg.ok ? 'text-emerald-300' : 'text-amber-300'}`}>{batchMsg.text}</p>
                )}
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-dark-500 border-b border-dark-700/60">
                        <th className="w-6 py-1.5 pr-1">
                          <input
                            type="checkbox"
                            aria-label="全选可操作实例"
                            className="cursor-pointer"
                            checked={(() => {
                              const rows = (attr.byWorkload ?? []).filter((w) => w.idleCards > 0 && w.workloadType === 'dsw');
                              return rows.length > 0 && rows.every((w) => selected.has(w.workloadId));
                            })()}
                            onChange={(e) => {
                              const rows = (attr.byWorkload ?? []).filter((w) => w.idleCards > 0 && w.workloadType === 'dsw');
                              setSelected(e.target.checked ? new Set(rows.map((w) => w.workloadId)) : new Set());
                            }}
                          />
                        </th>
                        <th className="text-left py-1.5 pr-3 font-normal">工作负载</th>
                        <th className="text-left py-1.5 pr-3 font-normal">类型</th>
                        <th className="text-right py-1.5 pr-3 font-normal">空转</th>
                        <th className="text-right py-1.5 pr-3 font-normal">均值</th>
                        <th className="text-left py-1.5 pr-3 font-normal">用户</th>
                        <th className="text-right py-1.5 font-normal">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {attr.byWorkload.filter((w) => w.idleCards > 0).map((w) => (
                        <tr key={w.workloadId} className="border-b border-dark-800/60 last:border-0">
                          <td className="py-1.5 pr-1">
                            <input
                              type="checkbox"
                              aria-label={`选择 ${w.workloadName || w.workloadId}`}
                              className="cursor-pointer"
                              disabled={w.workloadType !== 'dsw'}
                              checked={selected.has(w.workloadId)}
                              onChange={(e) => {
                                const next = new Set(selected);
                                if (e.target.checked) next.add(w.workloadId); else next.delete(w.workloadId);
                                setSelected(next);
                              }}
                            />
                          </td>
                          <td className="py-1.5 pr-3 text-dark-300 truncate max-w-[240px]" title={w.workloadId}>{w.workloadName || w.workloadId}</td>
                          <td className="py-1.5 pr-3">
                            <span className={`px-1.5 py-0.5 rounded text-[10px] ${w.workloadType === 'dlc' ? 'bg-purple-500/20 text-purple-300' : 'bg-sky-500/20 text-sky-300'}`}>
                              {w.workloadType?.toUpperCase()}
                            </span>
                          </td>
                          <td className="py-1.5 pr-3 text-right font-mono text-red-300">{w.idleCards}/{w.sampledCards}</td>
                          <td className="py-1.5 pr-3 text-right font-mono text-dark-500">{w.avgUtilization ?? '—'}%</td>
                          <td className="py-1.5 pr-3 text-dark-400 truncate max-w-[160px]" title={w.userName}>{w.userName || '—'}</td>
                          <td className="py-1.5 text-right whitespace-nowrap">
                            <button
                              onClick={() => setDetailFor(w.workloadId)}
                              disabled={w.workloadType !== 'dsw'}
                              title={w.workloadType !== 'dsw' ? '训练任务（DLC）不提供实例级操作' : ''}
                              className="text-[10px] px-2 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-sky-300 hover:border-sky-500/40 disabled:opacity-30 disabled:cursor-not-allowed mr-1"
                            >
                              详情
                            </button>
                            <button
                              onClick={() => void openPreview(w.workloadId)}
                              disabled={w.workloadType !== 'dsw'}
                              title={w.workloadType !== 'dsw' ? '训练任务（DLC）不提供一键停止 —— 会丢训练进度' : ''}
                              className="text-[10px] px-2 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-red-300 hover:border-red-500/40 disabled:opacity-30 disabled:cursor-not-allowed"
                            >
                              停止
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 实例详情抽屉 */}
      {detailFor && (
        <InstanceDrawer
          instanceId={detailFor}
          onClose={() => setDetailFor('')}
          onActionDone={() => void loadLive(false, true)}
        />
      )}

      {/* 停止预览弹窗 */}
      {previewFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4" onClick={() => { setPreviewFor(''); setPreview(null); }}>
          <div className="w-full max-w-lg rounded-xl border border-dark-700 bg-dark-900 p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-dark-100">停止实例</h3>
            <p className="text-[11px] text-dark-500 mt-1 font-mono break-all">{previewFor}</p>

            {preview ? (
              <>
                <div className="mt-3 rounded-lg border border-dark-700/60 bg-dark-800/50 px-3 py-2">
                  <p className="text-[11px] text-dark-500">将要发出的请求</p>
                  <p className="text-[11px] font-mono text-dark-300 mt-0.5 break-all">
                    {preview.plan?.method} {preview.plan?.url}
                  </p>
                </div>

                {preview.current && (
                  <div className="mt-2 text-[11px] text-dark-400">
                    当前：{preview.current.status} · {preview.current.gpuType} · {preview.current.gpuCount} 卡 · {preview.current.cpuCount} 核
                  </div>
                )}

                {preview.currentError?.permission && (
                  <div className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2">
                    <p className="text-[11px] text-amber-300">权限不足</p>
                    <p className="text-[11px] text-amber-200/80 mt-0.5">{preview.currentError.permission.hint}</p>
                  </div>
                )}

                {preview.warning && (
                  <p className="mt-2 text-[11px] text-dark-500">{preview.warning}</p>
                )}

                {actionMsg && (
                  <div className={`mt-2 rounded-lg border px-3 py-2 text-[11px] ${
                    actionMsg.ok ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300' : 'border-red-500/30 bg-red-500/10 text-red-300'
                  }`}>{actionMsg.text}</div>
                )}

                <div className="mt-4 flex justify-end gap-2">
                  <button
                    onClick={() => { setPreviewFor(''); setPreview(null); setActionMsg(null); }}
                    className="px-3 py-1.5 rounded-lg border border-dark-700 text-xs text-dark-400 hover:text-dark-200"
                  >取消</button>
                  <button
                    onClick={() => void doStop(previewFor)}
                    disabled={acting}
                    className="px-3 py-1.5 rounded-lg bg-red-500/20 border border-red-500/40 text-xs text-red-300 hover:bg-red-500/30 disabled:opacity-50"
                  >{acting ? '执行中…' : '确认停止'}</button>
                </div>
              </>
            ) : (
              <p className="mt-3 text-[11px] text-dark-500">生成预览中…</p>
            )}
          </div>
        </div>
      )}

      {/* 空转汇总 */}
      {fullyIdle.length > 0 && (
        <section className="glass rounded-xl p-5 border border-red-500/20">
          <div className="flex items-start gap-3">
            <TrendingDown className="w-5 h-5 text-red-400 flex-shrink-0 mt-0.5" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-dark-200">
                {fullyIdleCards} 张卡全天未使用
                <span className="ml-2 text-xs font-normal text-dark-500">由 {fullyIdle.length} 个实例占用</span>
              </h2>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {fullyIdle.map((i) => (
                  <span key={i.instanceId} className="text-[11px] px-2 py-0.5 rounded border border-red-500/40 bg-red-500/10 text-red-300 font-mono">
                    {i.name || i.instanceId} · {i.cards}卡
                  </span>
                ))}
              </div>
              <p className="text-[11px] text-dark-500 mt-2">
                这些实例 24 小时内每个分钟样本的 GPU 利用率都是 0% —— 占着卡但一次都没算。
              </p>
            </div>
          </div>
        </section>
      )}

      {/* ② 节点表：优先用导入的 state（含 CPU/内存明细），没有就用实时采集的节点数据 */}
      {nodes.length === 0 && live?.ok && (live.nodes?.length ?? 0) > 0 && (
        <section className="glass rounded-xl p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-dark-200">节点（{live.nodes?.length} 台）</h2>
            <span className="text-[11px] text-dark-600">来自云监控 —— 只有卡数与利用率，CPU/内存明细需导入控制台表格</span>
          </div>
          {nodeMsg && (
            <p className={`mb-2 text-[11px] ${nodeMsg.ok ? 'text-emerald-300' : 'text-amber-300'}`}>{nodeMsg.text}</p>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-dark-500 border-b border-dark-700/60">
                  <th className="text-left py-2 pr-3 font-normal">节点</th>
                  <th className="text-right py-2 pr-3 font-normal">已分配卡</th>
                  <th className="text-right py-2 pr-3 font-normal">平均利用率</th>
                  <th className="text-right py-2 pr-3 font-normal">0% 卡</th>
                  <th className="text-right py-2 font-normal">调度管控</th>
                </tr>
              </thead>
              <tbody>
                {(live.nodes || []).map((n) => {
                  const util = n.avgUtilization ?? 0;
                  return (
                    <tr key={n.nodeId} className="border-b border-dark-800/60 last:border-0">
                      <td className="py-2 pr-3 font-mono text-dark-300 truncate max-w-[280px]" title={n.nodeId}>
                        {n.nodeId.replace(/^lingj[a-z0-9]+-/, '…-')}
                      </td>
                      <td className="py-2 pr-3 text-right font-mono text-dark-200">{n.allocatedCards}</td>
                      <td className="py-2 pr-3 text-right">
                        <div className="flex items-center justify-end gap-2">
                          <div className="w-16 h-1.5 rounded-full bg-dark-700 overflow-hidden">
                            <div className={`h-full ${util < 40 ? 'bg-red-500' : util < 70 ? 'bg-amber-500' : 'bg-emerald-500'}`} style={{ width: `${Math.min(100, util)}%` }} />
                          </div>
                          <span className="font-mono text-dark-400 w-12 text-right">{util.toFixed(1)}%</span>
                        </div>
                      </td>
                      <td className={`py-2 pr-3 text-right font-mono ${n.zeroUtilCards > 0 ? 'text-red-300' : 'text-dark-600'}`}>{n.zeroUtilCards}</td>
                      <td className="py-2 text-right whitespace-nowrap">
                        <button
                          disabled={nodeBusy === `${n.nodeId}:Cordon`}
                          onClick={() => void doNodeOp(n.nodeId, 'Cordon')}
                          title="不再派新任务到该节点（已在跑的继续）"
                          className="text-[10px] px-1.5 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-amber-300 disabled:opacity-40 mr-1"
                        >停调度</button>
                        <button
                          disabled={nodeBusy === `${n.nodeId}:Uncordon`}
                          onClick={() => void doNodeOp(n.nodeId, 'Uncordon')}
                          title="重新允许任务调度到该节点"
                          className="text-[10px] px-1.5 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-emerald-300 disabled:opacity-40 mr-1"
                        >恢复</button>
                        <button
                          disabled={nodeBusy === `${n.nodeId}:Drain`}
                          onClick={() => void doNodeOp(n.nodeId, 'Drain')}
                          title="驱逐该节点上的 Pod（会中断正在跑的任务，需手输节点名确认）"
                          className="text-[10px] px-1.5 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-red-300 disabled:opacity-40"
                        >清空</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {nodes.length > 0 && (
        <section className="glass rounded-xl p-5">
          <h2 className="text-sm font-semibold text-dark-200 mb-3">节点（{nodes.length} 台）</h2>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-dark-500 border-b border-dark-700/60">
                  <th className="text-left py-2 pr-3 font-normal">节点</th>
                  <th className="text-left py-2 pr-3 font-normal">卡型</th>
                  <th className="text-right py-2 pr-3 font-normal">GPU 用量</th>
                  <th className="text-right py-2 pr-3 font-normal">空闲</th>
                  <th className="text-right py-2 pr-3 font-normal">CPU</th>
                  <th className="text-right py-2 pr-3 font-normal">内存</th>
                  <th className="text-right py-2 font-normal">任务</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((n) => {
                  const free = Math.max(0, (n.gpuAvailable ?? n.gpuTotal ?? 0) - (n.gpuUsed ?? 0));
                  const pct = n.gpuTotal > 0 ? Math.round((n.gpuUsed / n.gpuTotal) * 100) : 0;
                  return (
                    <tr key={n.node} className="border-b border-dark-800/60 last:border-0">
                      <td className="py-2 pr-3 font-mono text-dark-300 truncate max-w-[260px]" title={n.node}>
                        {n.node.replace(/^lingj[a-z0-9]+-/, '…-')}
                      </td>
                      <td className="py-2 pr-3 text-dark-400">{n.gpuType || '—'}</td>
                      <td className="py-2 pr-3 text-right">
                        <span className="font-mono text-dark-200">{n.gpuUsed}/{n.gpuTotal}</span>
                        <div className="mt-1 h-1 rounded-full bg-dark-700 overflow-hidden">
                          <div className={`h-full ${pct >= 95 ? 'bg-red-500' : pct >= 70 ? 'bg-amber-500' : 'bg-emerald-500'}`} style={{ width: `${pct}%` }} />
                        </div>
                      </td>
                      <td className={`py-2 pr-3 text-right font-mono ${free > 0 ? 'text-emerald-400' : 'text-dark-600'}`}>{free}</td>
                      <td className="py-2 pr-3 text-right font-mono text-dark-400">
                        {n.cpuUsed ?? '—'}/{n.cpuTotal ?? '—'}
                      </td>
                      <td className="py-2 pr-3 text-right font-mono text-dark-400">
                        {fmtGiB(n.memUsedGiB)}/{fmtGiB(n.memTotalGiB)}
                      </td>
                      <td className="py-2 text-right text-dark-400">{n.tasks ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* ④ 资源预检 */}
      {state?.available && (
        <section className="glass rounded-xl p-5">
          <div className="flex items-center gap-2 mb-3">
            <Send className="w-4 h-4 text-sky-400" />
            <h2 className="text-sm font-semibold text-dark-200">资源预检</h2>
            <span className="text-[11px] text-dark-600">提训练任务前先问一句：现在放得下吗</span>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            {[
              { k: 'cards' as const, label: 'GPU 卡数', unit: '卡' },
              { k: 'cpu' as const, label: 'vCPU', unit: '核' },
              { k: 'mem' as const, label: '内存', unit: 'GiB' },
            ].map((f) => (
              <label key={f.k} className="flex flex-col gap-1">
                <span className="text-[11px] text-dark-500">{f.label}</span>
                <input
                  type="number"
                  value={need[f.k]}
                  min={0}
                  onChange={(e) => setNeed((p) => ({ ...p, [f.k]: Number(e.target.value) || 0 }))}
                  className="w-28 px-2 py-1.5 rounded-lg bg-dark-800 border border-dark-700 text-sm text-dark-200 focus:border-sky-500/60 outline-none"
                />
              </label>
            ))}
            <button
              onClick={() => void runCheck()}
              disabled={checking}
              className="px-4 py-1.5 rounded-lg bg-sky-500/20 border border-sky-500/40 text-sky-300 text-xs hover:bg-sky-500/30 disabled:opacity-50"
            >
              {checking ? '检查中…' : '检查能否提交'}
            </button>
          </div>

          {result && (
            <div className={`mt-4 rounded-lg border px-3 py-3 ${
              result.ok ? 'border-emerald-500/30 bg-emerald-500/10' : 'border-amber-500/30 bg-amber-500/10'
            }`}>
              <p className={`text-sm font-medium ${result.ok ? 'text-emerald-300' : 'text-amber-300'}`}>
                {result.ok ? '✅ 现在可以提交' : '⏳ 需要排队'}
              </p>
              {(result.reasons || []).map((r, i) => (
                <p key={i} className="text-[11px] text-dark-400 mt-1 font-mono break-words">{r}</p>
              ))}
              {result.shortfall && (
                <p className="text-[11px] text-amber-300 mt-1">缺口：{result.shortfall}</p>
              )}
              {result.note && <p className="text-[11px] text-dark-500 mt-1">{result.note}</p>}
            </div>
          )}
        </section>
      )}

      {/* ③ 实例表 */}
      {instances.length > 0 && (
        <section className="glass rounded-xl p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-dark-200">实例（{instances.length} 个）</h2>
            <span className="text-[11px] text-dark-600">
              只有 DSW 且闲置 ≥ 2h 才会被建议释放（DLC 是训练中的任务，不算浪费）
            </span>
          </div>
          <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-dark-900/95 backdrop-blur">
                <tr className="text-dark-500 border-b border-dark-700/60">
                  <th className="text-left py-2 pr-3 font-normal">实例</th>
                  <th className="text-left py-2 pr-3 font-normal">类型</th>
                  <th className="text-right py-2 pr-3 font-normal">卡</th>
                  <th className="text-right py-2 pr-3 font-normal">CPU</th>
                  <th className="text-right py-2 pr-3 font-normal">内存</th>
                  <th className="text-left py-2 font-normal">状态</th>
                </tr>
              </thead>
              <tbody>
                {[...instances]
                  .sort((a, b) => (Number(b.idleMinutes) || 0) - (Number(a.idleMinutes) || 0))
                  .map((i) => {
                    const lv = idleLevel(i.idleMinutes);
                    return (
                      <tr key={i.instanceId} className="border-b border-dark-800/60 last:border-0 hover:bg-dark-800/30">
                        <td className="py-2 pr-3">
                          <p className="text-dark-300 truncate max-w-[220px]" title={`${i.name} · ${i.instanceId}`}>
                            {i.name || i.instanceId}
                          </p>
                          <p className="text-[10px] text-dark-600 font-mono">{i.instanceId}</p>
                        </td>
                        <td className="py-2 pr-3">
                          <span className={`px-1.5 py-0.5 rounded text-[10px] ${
                            i.type === 'DLC' ? 'bg-purple-500/20 text-purple-300' : 'bg-sky-500/20 text-sky-300'
                          }`}>{i.type}</span>
                        </td>
                        <td className="py-2 pr-3 text-right font-mono text-dark-300">{i.cards}</td>
                        <td className="py-2 pr-3 text-right font-mono text-dark-500">{i.cpuCores}</td>
                        <td className="py-2 pr-3 text-right font-mono text-dark-500">{fmtGiB(i.memGiB)}</td>
                        <td className="py-2">
                          {lv ? (
                            <span className={`px-1.5 py-0.5 rounded border text-[10px] ${lv.cls}`}>{lv.label}</span>
                          ) : (
                            <span className="text-[10px] text-dark-600">在算</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
