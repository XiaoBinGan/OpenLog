/**
 * 区块：容器异常监控（异常退出通知 / 错误日志实时提醒 / 定时巡检）
 *
 * 负责什么：
 *   - 4 个容器监控开关 + 2 个间隔下拉 + 巡检的日志等级多选
 *   - 「有启用的 Docker 数据源才显示」这层门禁留在父组件（它读的是 dockerSources）
 *
 * 为什么不放在父组件：
 *   这里只有 6 个扁平字段，且互相关联（关掉某个开关要收起它下面的子选项）。这些条件渲染
 *   留在 130 行的独立文件里比塞进父组件更好读；父组件每次改别的字段也不会重画它。
 */
import { memo } from 'react';
import { AlertCircle } from 'lucide-react';
import type { Settings as SettingsType } from '../../types';

export interface ContainerMonitorSectionProps {
  dockerEventNotify?: boolean;
  containerLogWatchEnabled?: boolean;
  containerLogWatchInterval?: number;
  containerPatrolEnabled?: boolean;
  containerPatrolInterval?: string;
  containerPatrolLevels?: string[];
  /**
   * 容器日志**弹窗**级别（toast）。
   * 与 containerLogStreamLevels 是两个独立配置：弹窗要克制，入流要全一些。
   */
  containerLogWatchLevels?: string[];
  /** 容器日志**入流**级别（写进日志页）。默认 ERROR/FATAL/WARN。 */
  containerLogStreamLevels?: string[];
  /** 健康检查：退出超过多少小时算历史容器（0 = 不过滤） */
  containerHealthStaleHours?: number;
  /** 健康检查：过滤「无日志无指标」的容器 */
  containerHealthIgnoreUnobserved?: boolean;
  /** 只写 settings，不带 dirty 标记（原实现这几处也没有 setSaved(false)） */
  onPatch: (patch: Partial<SettingsType>) => void;
}

const LEVEL_ORDER = ['FATAL', 'ERROR', 'WARN', 'INFO'] as const;

/** 等级多选（巡检 / 弹窗 / 入流 三处共用，样式与行为一致）。 */
function LevelPicker({
  label,
  hint,
  value,
  fallback,
  onChange,
}: {
  label: string;
  hint?: string;
  value?: string[];
  fallback: string[];
  onChange: (next: string[]) => void;
}) {
  const current = value && value.length > 0 ? value : fallback;
  return (
    <div>
      <label className="block text-sm text-dark-400 mb-1">{label}</label>
      {hint && <p className="text-[11px] text-dark-600 mb-1.5">{hint}</p>}
      <div className="flex flex-wrap gap-2">
        {LEVEL_ORDER.map((level) => {
          const selected = current.includes(level);
          return (
            <button
              key={level}
              type="button"
              onClick={() => {
                const next = selected ? current.filter((l) => l !== level) : [...current, level];
                // 空数组会被服务端读侧归一化成默认级别，但界面上要让人看见「至少留一个」的意图
                onChange(next);
              }}
              className={`px-3 py-1 rounded text-xs font-medium transition-colors ${
                selected
                  ? level === 'FATAL'
                    ? 'bg-red-500/30 text-red-300 border border-red-500/50'
                    : level === 'ERROR'
                      ? 'bg-red-500/20 text-red-400 border border-red-500/30'
                      : level === 'WARN'
                        ? 'bg-yellow-500/20 text-yellow-400 border border-yellow-500/30'
                        : 'bg-blue-500/20 text-blue-400 border border-blue-500/30'
                  : 'bg-dark-800 text-dark-500 border border-dark-700'
              }`}
            >
              {level}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ContainerMonitorSection({
  dockerEventNotify,
  containerLogWatchEnabled,
  containerLogWatchInterval,
  containerPatrolEnabled,
  containerPatrolInterval,
  containerPatrolLevels,
  containerLogWatchLevels,
  containerLogStreamLevels,
  containerHealthStaleHours,
  containerHealthIgnoreUnobserved,
  onPatch,
}: ContainerMonitorSectionProps) {
  return (
    <div className="glass rounded-xl p-6">
      <div className="flex items-center gap-2 mb-4">
        <AlertCircle className="w-5 h-5 text-accent-500" />
        <h2 className="text-lg font-semibold">容器异常监控</h2>
      </div>

      {/* 异常退出通知 */}
      <div className="mb-4 pb-4 border-b border-dark-800">
        <div className="flex items-center justify-between">
          <div>
            <p className="font-medium">容器异常退出通知</p>
            <p className="text-sm text-dark-400">Docker 容器非正常退出时实时推送通知</p>
          </div>
          <label className="relative inline-flex items-center cursor-pointer">
            <input aria-label="容器异常退出通知"
              type="checkbox"
              checked={dockerEventNotify !== false}
              onChange={e => onPatch({ dockerEventNotify: e.target.checked })}
              className="sr-only peer"
            />
            <div className="w-10 h-5 bg-dark-700 rounded-full peer peer-checked:bg-accent-500 peer-checked:after:translate-x-5 after:content-[''] after:absolute after:top-0.5 after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all"></div>
          </label>
        </div>
      </div>

      {/* 容器日志实时错误提醒 */}
      <div className="mb-4 pb-4 border-b border-dark-800">
        <div className="flex items-center justify-between mb-2">
          <div>
            <p className="font-medium">容器错误日志实时提醒</p>
            <p className="text-sm text-dark-400">
              增量 tail 运行中容器的日志，出现 ERROR / FATAL 立刻在页面右下角弹框（含日志原文，可一键跳转日志）
            </p>
          </div>
          <label className="relative inline-flex items-center cursor-pointer">
            <input aria-label="容器错误日志实时提醒"
              type="checkbox"
              checked={containerLogWatchEnabled !== false}
              onChange={e => onPatch({ containerLogWatchEnabled: e.target.checked })}
              className="sr-only peer"
            />
            <div className="w-10 h-5 bg-dark-700 rounded-full peer peer-checked:bg-accent-500 peer-checked:after:translate-x-5 after:content-[''] after:absolute after:top-0.5 after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all"></div>
          </label>
        </div>
        {containerLogWatchEnabled !== false && (
          <>
          <div className="flex items-center gap-3">
            <label className="text-sm text-dark-400">检查间隔</label>
            <select aria-label="容器日志检查间隔"
              value={String(containerLogWatchInterval ?? 5000)}
              onChange={e => onPatch({ containerLogWatchInterval: Number(e.target.value) })}
              className="px-3 py-1.5 bg-dark-900 border border-dark-700 rounded-lg text-dark-200 text-sm"
            >
              <option value="3000">3 秒</option>
              <option value="5000">5 秒（推荐）</option>
              <option value="10000">10 秒</option>
              <option value="30000">30 秒（省资源）</option>
            </select>
            <span className="text-xs text-dark-600">命中后同一错误 60 秒内不重复弹框</span>
          </div>

          {/* 弹窗级别 vs 入流级别：两个独立配置。
              弹窗要克制（默认只 ERROR/FATAL），入流可以宽一些（默认加 WARN），
              否则要么漏信息，要么 24h 刷几十条 toast。 */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 mt-3">
            <LevelPicker
              label="弹窗级别（toast）"
              hint="命中这些级别会在右下角弹出提醒"
              value={containerLogWatchLevels}
              fallback={['ERROR', 'FATAL']}
              onChange={(next) => onPatch({ containerLogWatchLevels: next })}
            />
            <LevelPicker
              label="入流级别（写进日志页）"
              hint="命中这些级别会写进「日志流」，不弹窗"
              value={containerLogStreamLevels}
              fallback={['ERROR', 'FATAL', 'WARN']}
              onChange={(next) => onPatch({ containerLogStreamLevels: next })}
            />
          </div>
          </>
        )}
      </div>

      {/* 定时巡检配置 */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <div>
            <p className="font-medium">容器日志巡检</p>
            <p className="text-sm text-dark-400">定时扫描所有运行中容器的日志，匹配配置的异常等级</p>
          </div>
          <label className="relative inline-flex items-center cursor-pointer">
            <input aria-label="容器日志定时巡检"
              type="checkbox"
              checked={containerPatrolEnabled || false}
              onChange={e => onPatch({ containerPatrolEnabled: e.target.checked })}
              className="sr-only peer"
            />
            <div className="w-10 h-5 bg-dark-700 rounded-full peer peer-checked:bg-accent-500 peer-checked:after:translate-x-5 after:content-[''] after:absolute after:top-0.5 after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all"></div>
          </label>
        </div>

        {containerPatrolEnabled && (
          <div className="space-y-3 ml-0">
            <div>
              <label className="block text-sm text-dark-400 mb-1">巡检间隔</label>
              <select aria-label="巡检间隔"
                value={containerPatrolInterval || '300000'}
                onChange={e => onPatch({ containerPatrolInterval: e.target.value })}
                className="w-full px-3 py-2 bg-dark-900 border border-dark-700 rounded-lg text-dark-200 text-sm"
              >
                <option value="10000">10 秒（测试）</option>
                <option value="60000">1 分钟</option>
                <option value="300000">5 分钟</option>
                <option value="600000">10 分钟</option>
                <option value="1800000">30 分钟</option>
                <option value="3600000">1 小时</option>
              </select>
            </div>

            <LevelPicker
              label="匹配日志等级"
              value={containerPatrolLevels}
              fallback={['ERROR', 'FATAL']}
              onChange={(next) => onPatch({ containerPatrolLevels: next })}
            />
          </div>
        )}
      </div>

      {/* 健康检查过滤：没完成、没被采集的容器不该报错 */}
      <div className="mt-4 pt-4 border-t border-dark-800">
        <div className="mb-3">
          <p className="font-medium">健康检查过滤</p>
          <p className="text-sm text-dark-400">
            早已退出的旧容器、以及日志驱动不支持读取（没有日志也没有指标）的容器，
            不该算成「异常」。退出码 137/139（OOM / 段错误）属于硬证据，永远照报。
          </p>
        </div>
        <div className="space-y-3">
          <div>
            <label className="block text-sm text-dark-400 mb-1">退出超过多久算历史容器</label>
            <select aria-label="退出超过多久算历史容器"
              value={String(containerHealthStaleHours ?? 24)}
              onChange={e => onPatch({ containerHealthStaleHours: Number(e.target.value) })}
              className="w-full px-3 py-2 bg-dark-900 border border-dark-700 rounded-lg text-dark-200 text-sm"
            >
              <option value="0">不过滤（全部报告）</option>
              <option value="1">1 小时</option>
              <option value="6">6 小时</option>
              <option value="24">24 小时（推荐）</option>
              <option value="72">3 天</option>
              <option value="168">7 天</option>
            </select>
          </div>
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm text-dark-200">过滤未采集容器</p>
              <p className="text-xs text-dark-500">
                日志驱动非 json-file（读日志返回 501）且无退出码证据的容器不进「问题容器」
              </p>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input aria-label="过滤未采集容器"
                type="checkbox"
                checked={containerHealthIgnoreUnobserved !== false}
                onChange={e => onPatch({ containerHealthIgnoreUnobserved: e.target.checked })}
                className="sr-only peer"
              />
              <div className="w-10 h-5 bg-dark-700 rounded-full peer peer-checked:bg-accent-500 peer-checked:after:translate-x-5 after:content-[''] after:absolute after:top-0.5 after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all"></div>
            </label>
          </div>
        </div>
      </div>
    </div>
  );
}

export default memo(ContainerMonitorSection);