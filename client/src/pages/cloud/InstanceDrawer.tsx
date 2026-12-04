/**
 * 实例详情抽屉。
 *
 * 设计原则：**入口一律存在，权限不足只说清缺什么**。
 * 没权限时如果直接把按钮藏掉，用户根本不知道要去申请哪个 RAM action ——
 * 所以这里保留全部操作入口，读不到的项用 `gaps` 里的原因说明替代。
 *
 * 三类动作的语义差别（决定要不要二次确认）：
 *   · 停止/启动    可回滚，一次点击即可
 *   · 配闲置自动停  阿里云自己执行，配错了删掉就行
 *   · 删除实例      不可恢复，必须手输实例 ID
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Clock, Loader2, ShieldCheck, X } from 'lucide-react';
import { apiFetch } from '../../api/client';

interface Gap {
  api: string;
  for: string;
  code?: string;
  error?: string;
  permission?: { action: string; hint: string } | null;
}
interface Detail {
  ok: boolean;
  instanceId: string;
  instance: {
    Status?: string; GpuType?: string; GpuCount?: number; CpuCount?: number;
    Memory?: number; CreateTime?: string; InstanceName?: string;
  } | null;
  idleProtection: {
    CpuPercentThreshold?: number; GpuPercentThreshold?: number;
    MaxIdleTimeInMinutes?: number; IdleTimeInMinutes?: number;
  } | null;
  shutdownTimer: { DueTime?: string } | null;
  events: Array<{ Time?: string; Reason?: string; Message?: string }> | null;
  gaps: Gap[];
}

interface Props {
  instanceId: string;
  onClose: () => void;
  onActionDone?: () => void;
}

const fmtGiB = (v?: number) => (v == null ? '—' : `${Math.round(v / 1024)} GiB`);

export default function InstanceDrawer({ instanceId, onClose, onActionDone }: Props) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [culler, setCuller] = useState({ cpu: 20, gpu: 10, minutes: 120 });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await apiFetch<Detail>(`/api/cloud/aliyun/instances/${encodeURIComponent(instanceId)}`);
      setDetail(d);
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  }, [instanceId]);

  useEffect(() => { void load(); }, [load]);

  const act = async (path: string, init: RequestInit, okText: string) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await apiFetch<{ ok: boolean; code?: string; error?: string; permission?: { hint: string } | null }>(path, init);
      if (r.ok) {
        setMsg({ ok: true, text: okText });
        onActionDone?.();
        void load();
      } else {
        setMsg({ ok: false, text: r.permission?.hint || r.error || `失败（${r.code || '未知'}）` });
      }
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const base = `/api/cloud/aliyun/instances/${encodeURIComponent(instanceId)}`;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60" onClick={onClose}>
      <div
        className="w-full max-w-xl h-full overflow-y-auto bg-dark-900 border-l border-dark-700 p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between mb-4">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-dark-100">实例详情</h2>
            <p className="text-[11px] text-dark-500 font-mono break-all mt-0.5">{instanceId}</p>
          </div>
          <button onClick={onClose} className="p-1 rounded hover:bg-dark-800 text-dark-500">
            <X className="w-4 h-4" />
          </button>
        </div>

        {loading && (
          <div className="flex items-center gap-2 text-xs text-dark-500">
            <Loader2 className="w-4 h-4 animate-spin" />读取中…
          </div>
        )}

        {msg && (
          <div className={`mb-3 rounded-lg border px-3 py-2 text-[11px] ${
            msg.ok ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
          }`}>{msg.text}</div>
        )}

        {detail && (
          <div className="space-y-4">
            {/* 基本信息 */}
            <section>
              <h3 className="text-[11px] text-dark-500 mb-1.5">基本信息</h3>
              {detail.instance ? (
                <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 text-[11px] text-dark-300 space-y-1">
                  <div className="flex justify-between"><span>状态</span><span className="font-mono">{detail.instance.Status || '—'}</span></div>
                  <div className="flex justify-between"><span>规格</span><span className="font-mono">{detail.instance.GpuType || '—'} · {detail.instance.GpuCount ?? '—'} 卡 · {detail.instance.CpuCount ?? '—'} 核</span></div>
                  <div className="flex justify-between"><span>内存</span><span className="font-mono">{fmtGiB(detail.instance.Memory)}</span></div>
                  <div className="flex justify-between"><span>创建于</span><span className="font-mono">{(detail.instance.CreateTime || '—').slice(0, 19)}</span></div>
                </div>
              ) : (
                <p className="text-[11px] text-dark-500">读不到配置（见下方权限缺口）</p>
              )}
            </section>

            {/* 操作 */}
            <section>
              <h3 className="text-[11px] text-dark-500 mb-1.5">操作</h3>
              <div className="flex gap-2">
                <button
                  disabled={busy}
                  onClick={() => void act(`${base}/action`, { method: 'POST', body: JSON.stringify({ action: 'stop' }) }, '已提交停止')}
                  className="px-3 py-1.5 rounded-lg border border-red-500/40 bg-red-500/10 text-[11px] text-red-300 hover:bg-red-500/20 disabled:opacity-50"
                >停止</button>
                <button
                  disabled={busy}
                  onClick={() => void act(`${base}/action`, { method: 'POST', body: JSON.stringify({ action: 'start' }) }, '已提交启动')}
                  className="px-3 py-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-[11px] text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
                >启动</button>
              </div>
              <p className="text-[10px] text-dark-600 mt-1">停止可恢复（StartInstance），但实例内的运行状态会丢失。</p>
            </section>

            {/* 闲置自动停止 */}
            <section>
              <h3 className="text-[11px] text-dark-500 mb-1.5">闲置自动停止（阿里云执行）</h3>
              {detail.idleProtection ? (
                <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 text-[11px] text-dark-300 space-y-1">
                  <div className="flex justify-between"><span>阈值</span><span className="font-mono">CPU &lt; {detail.idleProtection.CpuPercentThreshold}% 且 GPU &lt; {detail.idleProtection.GpuPercentThreshold}%</span></div>
                  <div className="flex justify-between"><span>时长</span><span className="font-mono">{detail.idleProtection.MaxIdleTimeInMinutes} 分钟</span></div>
                  <div className="flex justify-between"><span>已闲置</span><span className="font-mono">{detail.idleProtection.IdleTimeInMinutes ?? 0} 分钟</span></div>
                </div>
              ) : (
                <p className="text-[11px] text-amber-300/80">未配置 —— 这个实例闲置多久都不会被自动停止</p>
              )}

              <div className="mt-2 flex items-end gap-2">
                {[
                  { k: 'cpu' as const, label: 'CPU%' },
                  { k: 'gpu' as const, label: 'GPU%' },
                  { k: 'minutes' as const, label: '分钟' },
                ].map((f) => (
                  <label key={f.k} className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-dark-600">{f.label}</span>
                    <input
                      type="number" value={culler[f.k]} min={1}
                      onChange={(e) => setCuller((p) => ({ ...p, [f.k]: Number(e.target.value) || 1 }))}
                      className="w-16 px-1.5 py-1 rounded bg-dark-800 border border-dark-700 text-[11px] text-dark-200 outline-none focus:border-sky-500/60"
                    />
                  </label>
                ))}
                <button
                  disabled={busy}
                  onClick={() => void act(`${base}/culler`, {
                    method: 'PUT',
                    body: JSON.stringify({ cpuPercentThreshold: culler.cpu, gpuPercentThreshold: culler.gpu, maxIdleTimeInMinutes: culler.minutes }),
                  }, '已配置闲置自动停止')}
                  className="px-2.5 py-1 rounded border border-sky-500/40 bg-sky-500/10 text-[11px] text-sky-300 hover:bg-sky-500/20 disabled:opacity-50"
                >保存策略</button>
                {detail.idleProtection && (
                  <button
                    disabled={busy}
                    onClick={() => void act(`${base}/culler`, { method: 'DELETE' }, '已取消闲置自动停止')}
                    className="px-2.5 py-1 rounded border border-dark-700 text-[11px] text-dark-400 hover:text-red-300 disabled:opacity-50"
                  >取消</button>
                )}
              </div>
            </section>

            {/* 定时关机 */}
            <section>
              <h3 className="text-[11px] text-dark-500 mb-1.5">定时关机</h3>
              {detail.shutdownTimer?.DueTime ? (
                <div className="flex items-center justify-between rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 text-[11px] text-dark-300">
                  <span className="flex items-center gap-1.5"><Clock className="w-3.5 h-3.5" />{detail.shutdownTimer.DueTime.slice(0, 19)}</span>
                  <button
                    disabled={busy}
                    onClick={() => void act(`${base}/shutdown-timer`, { method: 'DELETE' }, '已取消定时关机')}
                    className="px-2 py-0.5 rounded border border-dark-700 text-[10px] text-dark-400 hover:text-red-300"
                  >取消</button>
                </div>
              ) : (
                <p className="text-[11px] text-dark-500">未设置</p>
              )}
            </section>

            {/* 事件 */}
            {detail.events && detail.events.length > 0 && (
              <section>
                <h3 className="text-[11px] text-dark-500 mb-1.5">最近事件</h3>
                <div className="max-h-40 overflow-y-auto rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 space-y-1">
                  {detail.events.slice(0, 10).map((e, i) => (
                    <div key={i} className="text-[10px] text-dark-400">
                      <span className="text-dark-600">{(e.Time || '').slice(11, 19)}</span>
                      {' '}<span className="text-amber-300/80">{e.Reason || ''}</span>
                      {' '}{e.Message || ''}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* 权限缺口 —— 保留入口，但说清缺什么 */}
            {detail.gaps.length > 0 && (
              <section>
                <h3 className="text-[11px] text-dark-500 mb-1.5 flex items-center gap-1">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                  权限缺口（{detail.gaps.length}）
                </h3>
                <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 space-y-1">
                  {detail.gaps.map((g) => (
                    <div key={g.api} className="text-[10px] text-amber-200/80">
                      <span className="font-mono text-amber-300">{g.permission?.action || g.code}</span>
                      <span className="text-dark-500"> — {g.for}</span>
                    </div>
                  ))}
                  <p className="text-[10px] text-dark-500 pt-1">
                    功能入口都在，只是当前 AK 未被授权这些 action。补上 RAM 策略后无需改代码即可用。
                  </p>
                </div>
              </section>
            )}

            {detail.gaps.length === 0 && (
              <p className="text-[10px] text-emerald-400/70 flex items-center gap-1">
                <ShieldCheck className="w-3 h-3" />全部读接口正常，权限完整
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
