/**
 * 云服务页 —— 接入公有云（目前只有阿里云 PAI）的算力观测与治理。
 *
 * 为什么单独一个模块而不是塞进 K8s 页：
 *   K8s 页的数据源是 kubeconfig（你能 kubectl 的集群）；云服务是**托管服务**，
 *   账号下没有 kubeconfig，只能走云厂商 OpenAPI + 监控指标。两者的鉴权、
 *   失败模式、可执行动作都不同（K8s 改对象，云上停实例），混在一起会互相拖累。
 *
 * 页面结构（先骨架，数据接上后填）：
 *   ① 账号区：云账号列表（阿里云 PAI），新增/测试/删除
 *   ② 水位区：配额级 GPU 调度量 / 总量、CPU、内存（对应 PAI 控制台「资源观测」）
 *   ③ 浪费区：空转卡清单（调度量 − 算力使用）与闲置保护状态
 *   ④ 实例区：DSW/DLC 实例表（卡数、利用率、是否配了闲置自动停止）
 *
 * 数据源约定：
 *   GET  /api/cloud/accounts                     账号列表（密钥打码）
 *   POST /api/cloud/accounts                     新增/更新
 *   POST /api/cloud/accounts/:id/test            连通性测试（只读调用一次）
 *   DELETE /api/cloud/accounts/:id               删除
 *   GET  /api/cloud/aliyun/quota?account=        配额水位
 *   GET  /api/cloud/aliyun/instances?account=    DSW/DLC 实例 + 保护审计
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Cloud, Plug, RefreshCw } from 'lucide-react';
import { apiFetch, apiJson } from '../api/client';

interface CloudAccount {
  id: string;
  provider: 'aliyun';
  name: string;
  regionId: string;
  accessKeyId?: string;   // 打码返回
  enabled?: boolean;
}

interface QuotaSnapshot {
  gpu: { allocated: number; total: number; utilizationPercent?: number | null };
  cpu?: { allocated: number; total: number; percent?: number | null };
  memory?: { allocatedGiB: number; totalGiB: number; percent?: number | null };
  capturedAt?: string;
}

export default function CloudPage() {
  const [accounts, setAccounts] = useState<CloudAccount[]>([]);
  const [selected, setSelected] = useState<string>('');
  const [quota, setQuota] = useState<QuotaSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>('');
  const [notice, setNotice] = useState<string>('');

  const loadAccounts = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiFetch<{ accounts?: CloudAccount[] }>('/api/cloud/accounts');
      const list = data?.accounts || [];
      setAccounts(list);
      setSelected((prev) => prev || list[0]?.id || '');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadAccounts(); }, [loadAccounts]);

  const loadQuota = useCallback(async () => {
    if (!selected) return;
    setError('');
    try {
      const data = await apiFetch<QuotaSnapshot>(`/api/cloud/aliyun/quota?account=${encodeURIComponent(selected)}`);
      setQuota(data);
    } catch (err) {
      setQuota(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [selected]);

  const testAccount = async (id: string) => {
    setNotice('');
    setError('');
    try {
      const r = await apiJson<{ ok: boolean; message?: string }>(`/api/cloud/accounts/${id}/test`, 'POST');
      setNotice(r?.message || (r?.ok ? '连通正常' : '连通失败'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
              接入公有云算力（阿里云 PAI）：配额水位 · 空转卡识别 · 闲置保护审计
            </p>
          </div>
        </div>
        <button
          onClick={() => { void loadAccounts(); void loadQuota(); }}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-dark-400 hover:bg-dark-800 border border-dark-700"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300 break-words">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
          {notice}
        </div>
      )}

      {/* ① 账号区 */}
      <section className="glass rounded-xl p-5">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-semibold text-dark-200">云账号</h2>
          <span className="text-[11px] text-dark-600">只读凭证（PAI 读 + 云监控读）</span>
        </div>

        {accounts.length === 0 && !loading ? (
          <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-4 py-5 text-center">
            <Plug className="w-6 h-6 mx-auto text-dark-600 mb-2" />
            <p className="text-sm text-dark-300">还没有接入云账号</p>
            <p className="text-xs text-dark-500 mt-1.5 max-w-md mx-auto leading-relaxed">
              需要一个阿里云 <b>RAM 用户</b>的只读 AccessKey
              （<code className="text-dark-400">AliyunPAIReadOnlyAccess</code> +
              <code className="text-dark-400">AliyunCloudMonitorReadOnlyAccess</code>）。
              AccessKey 只用于调用 OpenAPI，不会写进任何日志。
            </p>
            <p className="text-[11px] text-dark-600 mt-2">
              暂不支持 RAM 角色 / STS —— 角色无法创建长期 AccessKey，需要管理员分配 RAM 用户。
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {accounts.map((acc) => (
              <div
                key={acc.id}
                className={`flex items-center justify-between rounded-lg border px-3 py-2 ${
                  selected === acc.id ? 'border-sky-500/40 bg-sky-500/5' : 'border-dark-700/60 bg-dark-800/40'
                }`}
              >
                <button onClick={() => setSelected(acc.id)} className="text-left min-w-0">
                  <p className="text-sm text-dark-200">{acc.name}</p>
                  <p className="text-[11px] text-dark-500 font-mono">
                    {acc.provider} · {acc.regionId} · {acc.accessKeyId || '***'}
                  </p>
                </button>
                <button
                  onClick={() => void testAccount(acc.id)}
                  className="text-xs px-2 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200"
                >
                  测试
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ② 水位区 */}
      {selected && (
        <section className="glass rounded-xl p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-dark-200">配额水位</h2>
            <button
              onClick={() => void loadQuota()}
              className="text-xs px-2 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200"
            >
              拉取
            </button>
          </div>
          {quota ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {[
                { label: 'GPU 卡数', used: quota.gpu?.allocated, total: quota.gpu?.total, extra: quota.gpu?.utilizationPercent },
                { label: 'CPU 核数', used: quota.cpu?.allocated, total: quota.cpu?.total, extra: quota.cpu?.percent },
                { label: '内存 (GiB)', used: quota.memory?.allocatedGiB, total: quota.memory?.totalGiB, extra: quota.memory?.percent },
              ].map((item) => (
                <div key={item.label} className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
                  <p className="text-[11px] text-dark-500">{item.label}</p>
                  <p className="text-lg font-mono text-dark-100 mt-0.5">
                    {item.used ?? '—'}
                    <span className="text-dark-500 text-sm"> / {item.total ?? '—'}</span>
                  </p>
                  {item.extra != null && (
                    <p className="text-[11px] text-dark-500 mt-0.5">使用率 {item.extra}%</p>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-dark-500">点「拉取」读取配额水位（需要可用凭证）</p>
          )}
        </section>
      )}

      {/* ③④ 占位：浪费与实例 */}
      <section className="glass rounded-xl p-5">
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
          <div>
            <h2 className="text-sm font-semibold text-dark-200">空转卡与闲置保护</h2>
            <p className="text-xs text-dark-500 mt-1 leading-relaxed max-w-2xl">
              这一块要等凭证接上后才有数据：对比「GPU 调度量」与「GPU 算力使用率」，
              得出已分配但没在计算的卡；再读每个 DSW 实例的闲置自动停止配置
              （<code className="text-dark-400">IdleInstanceCuller</code>），
              找出「闲置却没人保护」的那些 —— 那才是浪费持续一整天的根因。
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
