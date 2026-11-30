/**
 * CapacityAlertModal —— 容量告警强制确认框（内存 > 90% / 磁盘 > 80%）。
 *
 * 行为约束（来自需求原文）：
 *   · **持续展示在屏幕上**：没有倒计时、没有自动关闭、点遮罩不关。
 *     出口是「我知道了」/「稍后提醒」，以及键盘 Esc（P3-6 新增，避免焦点困死）。
 *   · **关闭后一段时间内不弹**：按告警**指纹**记在 localStorage（见 utils/capacityAlert.ts v2），
 *     刷新页面、SPA 内跳页、组件重挂都不会重新弹。
 *   · **未处理继续弹**：snooze 到点后，只要服务端仍报超标，就重新弹出来。
 *   · **恶化才提前弹**：warn 升级 critical、或百分比再涨 ≥2pp 时允许再弹一次，
 *     但同一 kind+阈值 至少间隔 10 分钟，防抖动刷屏。
 *
 * 为什么不用 toast：toast 2 秒就没了。用户正在看别的页面，抬头时早消失了 ——
 * 磁盘要满这种事不能靠"刚好看见"。所以这里做成阻塞式遮罩。
 *
 * 为什么状态放浏览器而不是服务端：服务端无条件如实报告当前是否超标，
 * 抑制逻辑是「这台浏览器上谁在什么时候关过」，多标签页/多用户不该互相影响。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Database, HardDrive, MemoryStick, ShieldAlert } from 'lucide-react';
import { apiFetch } from '../api/client';
import {
  DEFAULT_SNOOZE_MINUTES,
  MIN_REPEAT_MINUTES,
  effectiveThresholdFor,
  hasCritical,
  loadSnoozeStore,
  pruneStore,
  recordAlerts,
  remainingMinutesFor,
  saveSnoozeStore,
  visibleAlertsV2,
  type CapacityAlert,
  type SnoozeStore,
} from '../utils/capacityAlert';

/** 轮询间隔：60 秒。告警是"分钟级"的事，不需要 5 秒一次把机器查出火。 */
const POLL_MS = 60_000;
/** 每秒重算一次"抑制是否到期 / 是不是又恶化了"，不然要等下一轮轮询才重弹。 */
const TICK_MS = 1_000;

/**
 * 「稍后提醒」的时长上限（UAT-10）：15 分钟。
 *
 * 修复前两个出口**完全等价** —— 都写 `capacitySnoozeMinutes`（默认 60），
 * 差别只剩一个没人用的回调。用户点「稍后提醒」的意思是「我马上回来，等下再提醒我」，
 * 结果和「我知道了」一样静音一小时：等于把「等一下」做成了「一小时后再说」，
 * 磁盘真的写满时最后一次提醒早就滑过去了。
 *
 * 现在：「我知道了」= 完整 snooze（默认 60 分钟，尊重服务端/设置里的
 * `capacitySnoozeMinutes`）；「稍后提醒」= `min(15, snoozeMinutes)`
 * （配置本来就短于 15 分钟时不再拉长，按用户配置来）。
 */
const SHORT_SNOOZE_MAX_MINUTES = 15;

interface MonitorStatsLite {
  capacityAlerts?: CapacityAlert[];
  capacitySnoozeMinutes?: number;
}

/**
 * props 全部可选 —— Layout 里是 `<CapacityAlertModal />`（零参数），
 * 调用方契约不变；需要时可以由宿主注入数据或接管关闭动作。
 */
export interface CapacityAlertModalProps {
  /** 由调用方直接给告警（给了就不再轮询 /api/monitor/stats） */
  capacityAlerts?: CapacityAlert[];
  /** snooze 时长（分钟），默认取服务端 capacitySnoozeMinutes，再退回 60 */
  capacitySnoozeMinutes?: number;
  /** 点了「我知道了」或按了 Esc */
  onAcknowledge?: (alerts: CapacityAlert[]) => void;
  /** 点了「稍后提醒」；until 是抑制到期时间戳（= 点击时刻 + 更短的提醒间隔） */
  onSnooze?: (alerts: CapacityAlert[], until: number) => void;
  /** 关掉内置轮询（宿主自己供给数据时用） */
  autoPoll?: boolean;
}

function isValidAlert(a: unknown): a is CapacityAlert {
  const x = a as CapacityAlert | null;
  return !!x && typeof x.key === 'string' && x.key.length > 0;
}

function normalizeMinutes(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SNOOZE_MINUTES;
}

export default function CapacityAlertModal({
  capacityAlerts,
  capacitySnoozeMinutes,
  onAcknowledge,
  onSnooze,
  autoPoll = true,
}: CapacityAlertModalProps = {}) {
  const controlled = Array.isArray(capacityAlerts);
  const [polledAlerts, setPolledAlerts] = useState<CapacityAlert[]>([]);
  const [serverSnoozeMinutes, setServerSnoozeMinutes] = useState(DEFAULT_SNOOZE_MINUTES);
  const [polledReady, setPolledReady] = useState(false);
  // 抑制表：从 localStorage 初始化 —— **不是**组件 state 独占，
  // 所以页面跳转 / 组件重挂 / 刷新都不会把"关过了"这件事弄丢。
  const [store, setStore] = useState<SnoozeStore>(() => loadSnoozeStore());
  // 当前时间做成 state：每秒推进一次，抑制到期 / 继续恶化才能即时重算
  const [now, setNow] = useState(() => Date.now());
  const ackRef = useRef<HTMLButtonElement>(null);

  // ── 拉数据（只在宿主没注入时） ────────────────────────────
  useEffect(() => {
    if (!autoPoll || controlled) return undefined;
    let cancelled = false;

    const poll = async () => {
      try {
        const data = await apiFetch<MonitorStatsLite>('/api/monitor/stats');
        if (cancelled) return;
        const list = (Array.isArray(data?.capacityAlerts) ? data.capacityAlerts : []).filter(isValidAlert);
        setPolledAlerts(list);
        setServerSnoozeMinutes(normalizeMinutes(data?.capacitySnoozeMinutes));
        setPolledReady(true);

        // 只做**时间**清理（过期记录），绝不因为"这一轮没这条告警"就删记录 ——
        // v1 的"恢复即遗忘"会让一次坏轮询把 snooze 抹掉，用户又被弹一遍。
        setStore((prev) => {
          const next = pruneStore(prev);
          const changed = JSON.stringify(next.records) !== JSON.stringify(prev.records);
          if (changed) saveSnoozeStore(next);
          return changed ? next : prev;
        });
      } catch {
        // 拉不到数据就保持现状：不要因为一次网络抖动把已经弹出来的告警收掉
      }
    };

    void poll();
    const id = setInterval(() => { void poll(); }, POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [autoPoll, controlled]);

  // 每秒重算「抑制到期 / 恶化」：到点立刻弹，不必等下一轮轮询
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, []);

  const alerts = controlled ? capacityAlerts : polledAlerts;
  const loaded = controlled || polledReady;
  const snoozeMinutes = normalizeMinutes(capacitySnoozeMinutes ?? serverSnoozeMinutes);
  /**
   * 两个出口的时长（UAT-10）：
   *   「我知道了」= snoozeMinutes（默认 60，可由 props / 服务端配置）；
   *   「稍后提醒」= min(15, snoozeMinutes) —— 默认 15 分钟，配置更短就跟着更短，
   *   绝不被拉长（用户的「稍后」不该比「知道了」更久）。
   */
  const ackSnoozeMinutes = snoozeMinutes;
  const shortSnoozeMinutes = Math.min(SHORT_SNOOZE_MAX_MINUTES, snoozeMinutes);

  const visible = useMemo(
    () => visibleAlertsV2(alerts, store, now),
    [alerts, store, now],
  );

  /**
   * 关闭（所有出口都走这里，保证一定写 snooze）。
   *
   * 关键在于**按时长分流**（UAT-10）：「稍后提醒」写的抑制窗口明显短于「我知道了」，
   * 否则两个按钮就是一回事。回调契约不变 —— 两个出口仍然各自调用
   * `onAcknowledge` / `onSnooze`（哪怕当前调用方没用）。
   */
  const dismiss = useCallback((via: 'ack' | 'snooze') => {
    // 用"用户此刻看见的那批"写指纹，避免 tick 之间算法漂移
    const targets = visible;
    if (targets.length === 0) return;
    const minutes = via === 'snooze' ? shortSnoozeMinutes : ackSnoozeMinutes;
    const at = Date.now();
    const next = recordAlerts(targets, store, at, minutes);
    setStore(next);
    saveSnoozeStore(next);
    const until = at + minutes * 60_000;
    if (via === 'snooze') onSnooze?.(targets, until);
    else onAcknowledge?.(targets);
  }, [visible, store, ackSnoozeMinutes, shortSnoozeMinutes, onAcknowledge, onSnooze]);

  const open = loaded && visible.length > 0;

  // 最新一次 dismiss 的引用：键盘监听只订阅一次，不用每秒重绑
  const dismissRef = useRef<(via: 'ack' | 'snooze') => void>(() => {});
  dismissRef.current = dismiss;

  // Esc 关闭：弹窗是阻塞式的，但**不能**把用户困在这里
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Esc') {
        e.preventDefault();
        dismissRef.current('ack');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  // 打开时把焦点放到主按钮上（而不是锁死焦点）：Tab 仍可移动，Esc 一定可用
  useEffect(() => {
    if (!open) return;
    ackRef.current?.focus({ preventScroll: true });
  }, [open]);

  if (!open) return null;

  const critical = hasCritical(visible);
  const remainingList = visible
    .map((a) => remainingMinutesFor(a, store, now))
    .filter((m) => m > 0);
  const remaining = remainingList.length > 0 ? Math.min(...remainingList) : 0;

  return (
    /*
     * 遮罩层：z-index 高于通知中心(50)与 AI 分析浮层，确保在最上面。
     * **没有 onClick 关闭** —— 点外面不会误关（那可能是用户想点下面的按钮），
     * 但 Esc 可以关，且关闭一定会写 snooze。
     */
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="capacity-alert-title"
      data-testid="capacity-alert-modal"
    >
      <div
        className={`w-full max-w-lg rounded-2xl border shadow-2xl overflow-hidden ${
          critical
            ? 'border-red-500/40 bg-dark-900'
            : 'border-amber-500/40 bg-dark-900'
        }`}
      >
        {/* 标题区 */}
        <div className={`flex items-start gap-3 px-5 pt-5 pb-3 ${critical ? 'bg-red-500/10' : 'bg-amber-500/10'}`}>
          <div className={`flex-shrink-0 w-10 h-10 rounded-xl flex items-center justify-center ${
            critical ? 'bg-red-500/20 text-red-400' : 'bg-amber-500/20 text-amber-400'
          }`}>
            {critical ? <ShieldAlert className="w-5 h-5" /> : <AlertTriangle className="w-5 h-5" />}
          </div>
          <div className="min-w-0 flex-1">
            <h2 id="capacity-alert-title" className={`text-base font-semibold ${critical ? 'text-red-300' : 'text-amber-300'}`}>
              {critical ? '资源即将耗尽，请立即处理' : '资源使用已超过阈值'}
            </h2>
            <p className="mt-0.5 text-xs text-dark-400">
              {critical
                ? '继续下去可能导致服务异常或写入失败。'
                : '建议尽快清理，否则可能影响服务。'}
            </p>
          </div>
        </div>

        {/* 告警明细 */}
        <div className="px-5 py-3 space-y-2 max-h-[45vh] overflow-y-auto">
          {visible.map((a) => (
            <div
              key={a.key}
              data-testid="capacity-alert-item"
              className="flex items-start gap-2.5 rounded-xl border border-dark-700/70 bg-dark-800/50 px-3 py-2.5"
            >
              <div className="flex-shrink-0 w-7 h-7 rounded-lg bg-dark-700/60 flex items-center justify-center text-dark-300">
                {a.kind === 'memory'
                  ? <MemoryStick className="w-4 h-4" />
                  : a.kind === 'pool'
                    ? <Database className="w-4 h-4" />
                    : <HardDrive className="w-4 h-4" />}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2 flex-wrap">
                  <span className="text-sm font-medium text-dark-100">{a.title}</span>
                  <span className={`text-xs font-mono ${a.level === 'critical' ? 'text-red-400' : 'text-amber-400'}`}>
                    {a.percent}% / 阈值 {a.threshold}%
                  </span>
                </div>
                <div className="mt-0.5 text-xs text-dark-500">{a.detail}</div>
                {/*
                 * 生效阈值 + 来源：阈值可以按设备覆盖（设置 → 容量告警 → 按设备覆盖）。
                 * 只说"阈值 95%"是不够的 —— 用户需要知道这个 95 是全局设的还是给这台机器单独设的，
                 * 否则会去设置页改全局值却改不动它。格式由 utils/capacityAlert.ts 统一给出。
                 */}
                <div
                  className="mt-0.5 text-xs text-dark-600"
                  data-testid="capacity-alert-threshold-source"
                >
                  生效阈值：{effectiveThresholdFor(a).label}
                </div>
                {/* 进度条：直观看出离满还有多少 */}
                <div className="mt-1.5 h-1.5 rounded-full bg-dark-700 overflow-hidden">
                  <div
                    className={`h-full rounded-full ${a.level === 'critical' ? 'bg-red-500' : 'bg-amber-500'}`}
                    style={{ width: `${Math.min(100, Math.max(0, a.percent))}%` }}
                  />
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* 操作区：两个出口都写 snooze，「稍后提醒」不会变成"这次先算了" */}
        <div className="px-5 pb-5 pt-2">
          <div className="flex gap-2">
            <button
              ref={ackRef}
              type="button"
              onClick={() => dismiss('ack')}
              data-testid="capacity-alert-ack"
              className={`flex-1 h-10 rounded-xl text-sm font-medium transition-colors ${
                critical
                  ? 'bg-red-500/90 hover:bg-red-500 text-white'
                  : 'bg-amber-500/90 hover:bg-amber-500 text-dark-950'
              }`}
            >
              我知道了
            </button>
            <button
              type="button"
              onClick={() => dismiss('snooze')}
              data-testid="capacity-alert-snooze"
              title={`${shortSnoozeMinutes} 分钟后再次提醒`}
              aria-label={`稍后提醒（${shortSnoozeMinutes} 分钟后再次提醒）`}
              className="h-10 px-4 rounded-xl text-sm font-medium border border-dark-600 text-dark-300 hover:text-dark-100 hover:border-dark-500 transition-colors"
            >
              稍后提醒
            </button>
          </div>
          <p className="mt-2 text-center text-[11px] text-dark-600">
            「我知道了」关闭后 {ackSnoozeMinutes} 分钟内不再弹出；「稍后提醒」{shortSnoozeMinutes} 分钟后再提醒
            {remaining > 0 ? `（当前 ${remaining} 分钟后到期）` : ''}
            ；若届时仍未恢复会再次提醒；持续恶化（如告警升级）至少间隔 {MIN_REPEAT_MINUTES} 分钟再提醒。按 Esc 也可关闭
          </p>
        </div>
      </div>
    </div>
  );
}
