/**
 * 单个容器行（卡片）—— 头部信息 + 操作按钮 + 4 个可展开面板。
 *
 * 从 pages/Docker.tsx 的 `filtered.map(...)` 内部整块搬出，class / 文案 / 结构
 * 逐字保留。**行内不持有 state**：`drangKey` / `selected` / `expanded` /
 * `containerLogs` / `terminalOpen` / `terminalCmds` / `liveLog*` / `diagnose*`
 * 全部仍在父页面，原因见 Docker.tsx 顶部注释（多行共享同一份 cmdInput、
 * 诊断同一时刻只有一个、过滤时不能把已开的终端内容丢掉）。
 *
 * 组件用 React.memo：父页面所有回调都过 useCallback，数组/记录型 props 用
 * utils.ts 里的 EMPTY_* 常量兜底，所以未变化的行不会跟着别的行重渲染。
 */

import { memo } from 'react';
import {
  CheckCircle, GripVertical, ArrowRightLeft, Terminal, Loader,
} from 'lucide-react';
import type { ContainerRowItem, TraceResult, LiveLogLine, TermLine } from './types';
import {
  getStateColor, getStateDot, getExitLabel, logLevelColor,
} from './utils';
import ContainerActions from './ContainerActions';

/** 证据类型 → 中文短标签；界面要能一眼看出「凭什么认为这是上下游」 */
const EVIDENCE_LABEL: Record<string, string> = {
  live_tcp: '实时 TCP 连接',
  compose_depends_on: 'compose 依赖',
  docker_link: '--link',
  env_alias: '环境变量指向主机名',
  env_published_port: '环境变量指向宿主机端口',
  env_container_ip: '环境变量指向容器 IP',
};

/**
 * 一条上下游关系。
 *
 * 必须显示 evidence：链路是「推断」出来的，不给证据用户没法判断可信度，
 * 也没法在推断错的时候发现是哪里错了。
 */
function LinkRow({ item, tone }: { item: import('./types').LinkedContainer; tone: 'up' | 'down' }) {
  const name = item.names?.[0] || item.shortId || String(item.id).slice(0, 12);
  const isUp = tone === 'up';
  const badge = isUp
    ? 'bg-blue-500/15 text-blue-400 border-blue-500/20'
    : 'bg-purple-500/15 text-purple-400 border-purple-500/20';
  const conf = item.confidence === 'high' ? 'text-emerald-500' : 'text-yellow-500';
  const confText = item.confidence === 'high' ? '高置信' : '中置信';
  const kindLabel = EVIDENCE_LABEL[item.evidence?.kind] || item.evidence?.kind || '未知依据';
  return (
    <div className="flex items-start gap-1.5 max-w-full">
      <span className="text-xs text-dark-400 flex-shrink-0 w-8 text-right">{isUp ? '上游' : '下游'}</span>
      <span className={`text-xs px-2 py-0.5 rounded border truncate max-w-[220px] flex-shrink-0 ${badge}`} title={name}>
        {name}
      </span>
      <span className="text-[11px] text-dark-500 min-w-0 break-words" title={item.evidence?.detail || ''}>
        {kindLabel}
        <span className={`ml-1 ${conf}`}>· {confText}</span>
        {item.evidence?.detail ? <span className="text-dark-400"> — {item.evidence.detail}</span> : null}
      </span>
    </div>
  );
}
import LiveLogPanel from './LiveLogPanel';
import TerminalPanel from './TerminalPanel';
import DiagnosisPanel from './DiagnosisPanel';

export interface DockerRowProps {
  rowKey: string;
  container: ContainerRowItem;

  // ── 行状态（父页面持有，这里只读） ──────────────────────────
  isExpanded: boolean;
  isSelected: boolean;
  isDragSource: boolean;
  logs: any[];
  trace?: TraceResult;
  logsLoading: boolean;
  traceLoading: boolean;

  terminalOpen: boolean;
  terminalCmds: TermLine[];
  cmdInput: string;
  execLoading: boolean;

  liveLogActive: boolean;
  liveLogLines: LiveLogLine[];
  liveLogPaused: boolean;
  liveLogConnecting: boolean;

  diagnoseActive: boolean;
  diagnoseLoading: boolean;
  diagnoseText: string;
  diagnoseCopied: boolean;
  diagnoseName: string;

  opStop: boolean;
  opStart: boolean;
  opRestart: boolean;
  opRemove: boolean;

  // ── 共享回调（父页面 useCallback） ──────────────────────────
  onDragStart: (e: React.DragEvent, key: string) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragEnter: (e: React.DragEvent) => void;
  onDragLeave: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent, targetKey: string) => void;
  onDragEnd: () => void;

  onToggleSelect: (sourceId: string, container: ContainerRowItem) => void;
  onToggleExpand: (sourceId: string, container: ContainerRowItem) => void;
  onToggleTerminal: (key: string) => void;
  onRunCmd: (sourceId: string, containerId: string, key: string, cmd: string) => void;
  onSetCmdInput: (v: string) => void;
  onClearTerminal: (key: string) => void;
  onDoOp: (sourceId: string, containerId: string, op: string, key: string) => void;
  onLoadTrace: (sourceId: string, container: ContainerRowItem) => void;
  onDiagnose: (sourceId: string, containerId: string, containerName: string) => void;
  onDiagnoseCopy: () => void;
  onDiagnoseClose: () => void;
  onToggleLiveLog: (sourceId: string, containerId: string) => void;
  onPauseLiveLog: (key: string) => void;
  onResumeLiveLog: (key: string) => void;
  onClearLiveLog: (key: string) => void;
}

function DockerRow({
  rowKey,
  container: c,
  isExpanded,
  isSelected,
  isDragSource,
  logs,
  trace,
  logsLoading,
  traceLoading,
  terminalOpen,
  terminalCmds,
  cmdInput,
  execLoading,
  liveLogActive,
  liveLogLines,
  liveLogPaused,
  liveLogConnecting,
  diagnoseActive,
  diagnoseLoading,
  diagnoseText,
  diagnoseCopied,
  diagnoseName,
  opStop,
  opStart,
  opRestart,
  opRemove,
  onDragStart,
  onDragOver,
  onDragEnter,
  onDragLeave,
  onDrop,
  onDragEnd,
  onToggleSelect,
  onToggleExpand,
  onToggleTerminal,
  onRunCmd,
  onSetCmdInput,
  onClearTerminal,
  onDoOp,
  onLoadTrace,
  onDiagnose,
  onDiagnoseCopy,
  onDiagnoseClose,
  onToggleLiveLog,
  onPauseLiveLog,
  onResumeLiveLog,
  onClearLiveLog,
}: DockerRowProps) {
  const key = rowKey;
  const errorLogs = logs.filter(l => l.level === 'ERROR' || l.level === 'WARN');
  // 去重计数：忽略时间戳，只比错误模式
  const normalize = (s: string) => (s || '').replace(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\w+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\w+\s+\d{4}\s*-\s*/i, '').replace(/req_[a-f0-9]+/gi,'req_XXX').trim();
  const uniqueErrorSet = new Set(errorLogs.map(l => normalize(l.content || l.line)));

  return (
    <div
      key={key}
      onDragStart={(e) => onDragStart(e, key)}
      onDragOver={onDragOver}
      onDragEnter={onDragEnter}
      onDragLeave={onDragLeave}
      onDrop={(e) => onDrop(e, key)}
      onDragEnd={onDragEnd}
      className={`group glass rounded-xl border transition-all w-full max-w-full overflow-hidden ${
        isDragSource ? 'opacity-50 border-2 border-dashed border-blue-400' :
        isSelected ? 'border-accent-500/50 bg-accent-500/5' :
        c.exitType === 'oom' ? 'border-red-500/30 border-l-2 bg-red-500/5' :
        c.exitType === 'error' || c.exitType === 'segfault' ? 'border-orange-500/20 border-l-2 bg-orange-500/3' :
        'border-dark-800 hover:border-dark-700'
      } `}
    >
      {/* Container row */}
      <div className="flex items-center gap-3 px-4 py-3 min-w-0">
        {/* Drag handle —— 只有这里可拖，卡片其余区域（日志/诊断/终端）保持文字可选中 */}
        <div
          draggable
          title="按住拖动排序"
          className="flex-shrink-0 text-dark-700 opacity-30 group-hover:opacity-100 hover:text-dark-300 cursor-grab active:cursor-grabbing transition-opacity"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <GripVertical className="w-4 h-4" />
        </div>

        {/* Select —— UAT-07：这一页有 160+ 个 20×20 的纯图标按钮，
            以前读屏只能读出「按钮」，完全不知道选的是哪台容器。
            aria-pressed 让「已选 / 未选」也能被读出来（触控尺寸不在本轮范围）。 */}
        <button
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); onToggleSelect(c._sourceId, c); }}
          aria-label={`选择容器 ${c.names[0] || c.shortId}`}
          aria-pressed={isSelected}
          title={`选择容器 ${c.names[0] || c.shortId}`}
          className={`w-5 h-5 rounded border flex-shrink-0 flex items-center justify-center transition-colors ${
            isSelected
              ? 'bg-accent-500 border-accent-500 text-white'
              : 'border-dark-700 hover:border-dark-600'
          }`}
        >
          {isSelected && <CheckCircle className="w-3.5 h-3.5" />}
        </button>

        {/* State dot */}
        <div className={`w-2 h-2 rounded-full flex-shrink-0 ${getStateDot(c.state, c.exitType)}`} />

        {/* Info */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-dark-100 truncate">
              {c.names[0] || c.shortId}
            </span>
            <span className={`text-xs ${getStateColor(c.state, c.exitType)}`}>{c.state}</span>
            {errorLogs.length > 0 && (
              <span className="text-xs px-1.5 py-0.5 rounded bg-red-500/15 text-red-400 border border-red-500/20">
                {uniqueErrorSet.size} 种错误
              </span>
            )}
            {getExitLabel(c.exitType, c.exitCode) && (
              <span className={`text-xs px-1.5 py-0.5 rounded border ${
                c.exitType === 'oom' ? 'bg-red-500/20 text-red-300 border-red-500/30' :
                c.exitType === 'error' || c.exitType === 'segfault' ? 'bg-orange-500/15 text-orange-300 border-orange-500/20' :
                c.exitType === 'terminated' ? 'bg-yellow-500/15 text-yellow-300 border-yellow-500/20' :
                'bg-dark-600/50 text-dark-400 border-dark-600'
              }`}>
                {getExitLabel(c.exitType, c.exitCode)}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3 mt-0.5">
            {/* UAT-06：truncate 有补偿 —— 悬停/读屏能拿到完整镜像名（可能是 sha256:…）；
                UAT-12：这是元信息不是装饰，dark-600（2.5:1）提到 dark-400（≈4.6:1） */}
            <span className="text-xs text-dark-400 truncate max-w-[200px]" title={c.image}>{c.image}</span>
            <span className="text-xs text-dark-400" title={c.status}>{c.status}</span>
            <span className="text-xs text-dark-700" title={c._sourceName}>{c._sourceName}</span>
          </div>
        </div>

        {/* Actions */}
        <ContainerActions
          container={c}
          isExpanded={isExpanded}
          terminalOpen={terminalOpen}
          traceActive={!!trace}
          traceLoading={traceLoading}
          liveLogActive={liveLogActive}
          liveLogConnecting={liveLogConnecting}
          diagnoseActive={diagnoseActive}
          opStop={opStop}
          opStart={opStart}
          opRestart={opRestart}
          opRemove={opRemove}
          onToggleTerminal={onToggleTerminal}
          onDoOp={onDoOp}
          onLoadTrace={onLoadTrace}
          onDiagnose={onDiagnose}
          onToggleLiveLog={onToggleLiveLog}
          onToggleExpand={onToggleExpand}
        />
      </div>

      {/* 实时日志流面板 */}
      {liveLogActive && (
        <LiveLogPanel
          panelKey={key}
          containerName={c.names[0] || c.shortId}
          lines={liveLogLines}
          paused={liveLogPaused}
          connecting={liveLogConnecting}
          onPause={() => onPauseLiveLog(key)}
          onResume={() => onResumeLiveLog(key)}
          onClear={() => onClearLiveLog(key)}
          onClose={() => onToggleLiveLog(c._sourceId, c.id)}
        />
      )}

      {/* 终端面板 */}
      {terminalOpen && (
        <TerminalPanel
          panelKey={key}
          containerName={c.names[0] || c.shortId}
          cmds={terminalCmds}
          cmdInput={cmdInput}
          setCmdInput={onSetCmdInput}
          onRun={cmd => onRunCmd(c._sourceId, c.id, key, cmd)}
          onClear={() => onClearTerminal(key)}
          execLoading={execLoading}
        />
      )}

      {/* AI 诊断面板 */}
      {diagnoseActive && (
        <DiagnosisPanel
          panelKey={key}
          containerName={diagnoseName || c.names[0] || c.shortId}
          loading={diagnoseLoading}
          text={diagnoseText}
          copied={diagnoseCopied}
          onCopy={onDiagnoseCopy}
          onClose={onDiagnoseClose}
        />
      )}

      {/* Expanded: logs + trace */}
      {isExpanded && (
        <div className="border-t border-dark-800 w-full max-w-full overflow-hidden">
          {/*
            UAT-06：头部行里的镜像名是 `truncate max-w-[200px]`（sha256 摘要必然被截断），
            展开后用 break-all 给出**完整值** —— 行列式布局 + 省略号之外还有一条能读到
            完整镜像名的路。这里同时给出完整容器 ID：`docker rmi` / 排查告警都要用它。
          */}
          <div className="px-4 py-2 border-b border-dark-800" data-testid="docker-row-detail-meta">
            <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-xs">
              <dt className="text-dark-500">镜像</dt>
              <dd className="text-dark-300 font-mono break-all" title={c.image}>{c.image}</dd>
              <dt className="text-dark-500">容器 ID</dt>
              <dd className="text-dark-300 font-mono break-all" title={c.id}>{c.id}</dd>
              <dt className="text-dark-500">状态</dt>
              <dd className="text-dark-300">{c.status}</dd>
            </dl>
          </div>

          {/* Trace */}
          {trace && (
            <div className="px-4 py-3 bg-dark-900/50 border-b border-dark-800 w-full max-w-full overflow-hidden">
              <p className="text-xs font-medium text-dark-400 mb-2 flex items-center gap-1">
                <ArrowRightLeft className="w-3 h-3" /> 上下游链路 — {trace.serviceName}
              </p>
              {/*
                链路证据要展示出来，不能只给个名字。
                原来只有「无链路信息（检查容器 label）」这一句 —— 而真正的问题
                是它读的三个字段全都取不到（c.Networks / labels.env / depends-on），
                用户看到空结果完全无法判断是「真没关系」还是「功能坏了」。
              */}
              <div className="space-y-1.5 max-w-full">
                {(trace.upstream || []).map(u => <LinkRow key={'u' + u.id} item={u} tone="up" />)}
                {(trace.downstream || []).map(u => <LinkRow key={'d' + u.id} item={u} tone="down" />)}

                {(trace.networkPeers || []).length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 max-w-full">
                    <span className="text-xs text-dark-400 flex-shrink-0">同网（无调用证据）:</span>
                    {(trace.networkPeers || []).slice(0, 6).map(u => (
                      <span
                        key={u.id}
                        className="text-xs px-2 py-0.5 rounded bg-dark-800 text-dark-500 truncate max-w-[180px]"
                        title={`网络: ${(u.sharedNetworks || []).join(', ') || '—'}`}
                      >
                        {u.names?.[0] || u.shortId || u.id?.slice(0, 12)}
                      </span>
                    ))}
                    {(trace.networkPeers || []).length > 6 && (
                      <span className="text-xs text-dark-400">…共 {trace.networkPeers.length} 台</span>
                    )}
                    {(trace.stoppedPeerCount ?? 0) > 0 && (
                      <span className="text-xs text-dark-700" title="同网络里已退出的容器，不参与链路推断">
                        （另有 {trace.stoppedPeerCount} 台已退出）
                      </span>
                    )}
                  </div>
                )}

                {/* 结果为空时要说清「查了什么」，而不是让用户去猜是不是坏了 */}
                {(trace.upstream || []).length === 0 && (trace.downstream || []).length === 0 && (
                  <div className="text-xs text-dark-400 space-y-0.5">
                    <div>没检出上下游调用关系。</div>
                    <div className="text-dark-700">
                      已查：compose depends_on / --link / 环境变量里的地址（主机名、容器 IP、宿主机端口）· 参与推断 {trace.inspected ?? '?'} 台
                    </div>
                    {(trace.unavailable || []).length > 0 && (
                      <div className="text-yellow-600/80">{trace.unavailable!.join('；')}</div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Logs */}
          <div className="px-4 py-2 w-full max-w-full overflow-hidden">
            <p className="text-xs text-dark-400 mb-2 flex items-center gap-1">
              <Terminal className="w-3 h-3" /> 最近日志
              {logsLoading && <Loader className="w-3 h-3 animate-spin ml-1" />}
            </p>
            <div className="max-h-60 overflow-y-auto space-y-0.5 overflow-x-hidden w-full max-w-full">
              {logsLoading ? (
                <div className="text-xs text-dark-400 py-2">加载中...</div>
              ) : logs.length === 0 ? (
                <div className="text-xs text-dark-400 py-2">无日志</div>
              ) : logs.slice(-30).map((l, i) => (
                <div key={i} className="flex items-center gap-2 text-xs font-mono py-0.5 w-full max-w-full min-w-0 overflow-hidden">
                  <span className="text-dark-700 flex-shrink-0 w-36 select-none">{l.timestamp?.slice(0, 19) || '-'}</span>
                  <span className={`flex-shrink-0 w-12 font-medium ${logLevelColor(l.level)}`}>[{l.level}]</span>
                  <span className="text-dark-300 truncate flex-1 min-w-0 block" title={l.content || l.line}>{l.content || l.line}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default memo(DockerRow);
