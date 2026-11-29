/**
 * 区块：容量告警（内存 / 磁盘阈值 + 弹窗抑制窗口 + 按设备覆盖）
 *
 * 负责什么：全局 4 个扁平字段 + `capacityAlertOverrides` 的编辑 UI。真正「要不要弹」
 * 的判定在 server/capacity-alerts.js（判超标）+ client/src/utils/capacityAlert.ts
 * （判"关过没有"），这里只负责让用户改阈值。
 *
 * 为什么阈值可改：90/80 是默认值，不是硬编码的真理。有的机器磁盘天生就该跑到 85%
 * （比如日志盘），硬钉死会让用户天天挨弹窗，最后学会无视它 —— 那比不弹更糟。
 *
 * ── 为什么要「按设备覆盖」────────────────────────────────────────
 * 全局两个数对不同机器不可能同时合适：125G 物理机常年 95%（用 90 就是每轮都刷），
 * 一台 24G 开发机 95% 才是真危险（用 90 又太晚）。覆盖表按设备存，
 * 键的口径与 `utils/monitorSnapshot.ts#monitorDeviceKey()` 一致：`'local'` / `'remote:<id>'`。
 *
 * ── 为什么本区块自己发 PUT ──────────────────────────────────────
 * 覆盖表是**行内即时保存**的（改一行就该生效，而不是等页面底部的「保存设置」），
 * 而设置页父组件的 handleSave 只下发它自己知道的那些键。为避免"改完看起来生效、
 * 父组件一保存又没了"，这里直接 PUT 这一个键，并同时 onPatch 让父组件的编辑副本同步。
 *
 * ── 为什么校验在失焦时才提交 ────────────────────────────────────
 * 输入 95 的过程中会先出现 "9"。若按每次按键提交，中间态 9% 会被落库并立刻在
 * 这台机器上触发告警 —— 校验通过 ≠ 应该马上写。所以：输入时只校验并给行内提示，
 * **失焦（或回车）时**才提交；非法值一律不提交，服务端 schema 是最后一道闸。
 */
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { Gauge } from 'lucide-react';
import { apiFetch, apiJson } from '../../api/client';
import type { CapacityAlertOverrides, Settings as SettingsType } from '../../types';

/** 本机设备标识：必须与 utils/monitorSnapshot.ts 的 monitorDeviceKey(false, …) 同值 */
const LOCAL_DEVICE_KEY = 'local';
/** 允许覆盖的两个字段（与服务端 schema 的 valueFields 一一对应） */
const OVERRIDE_FIELDS = ['memoryPercent', 'diskPercent'] as const;
type OverrideField = typeof OVERRIDE_FIELDS[number];

type DraftRow = { memoryPercent: string; diskPercent: string };
type DraftMap = Record<string, DraftRow>;
type ErrorMap = Record<string, Partial<Record<OverrideField, string>>>;
type SaveState = 'idle' | 'saving' | 'saved' | 'error';

const EMPTY_ROW: DraftRow = { memoryPercent: '', diskPercent: '' };

/** 远程设备的最小形状（只用到 id / name / host；父组件注入的和 /api/remote/servers 返回的都兼容） */
export interface CapacityAlertRemoteDevice {
  id: string;
  name?: string;
  host?: string;
}

export interface CapacityAlertSectionProps {
  capacityAlertEnabled?: boolean;
  capacityAlertMemoryPercent?: number;
  capacityAlertDiskPercent?: number;
  capacityAlertSnoozeMinutes?: number;
  /** 已保存的按设备覆盖表（`{ local: { memoryPercent: 95 } }`） */
  capacityAlertOverrides?: CapacityAlertOverrides;
  /**
   * 远程设备列表。不传就自己拉一次 `/api/remote/servers` ——
   * 设置页父组件虽然已经有这份数据，但这个区块的 props 契约里没有它，
   * 与其要求父组件改造，不如区块自己取一份（只在面板打开时取一次）。
   */
  remoteServers?: CapacityAlertRemoteDevice[];
  onPatch: (patch: Partial<SettingsType>) => void;
}

function toText(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  const n = Number(value);
  return Number.isFinite(n) ? String(n) : '';
}

/** 已保存的覆盖表 → 输入框草稿（数字转字符串，缺省字段留空 = 用全局值） */
function toDraft(overrides: CapacityAlertOverrides | undefined): DraftMap {
  const out: DraftMap = {};
  if (!overrides || typeof overrides !== 'object') return out;
  for (const [key, value] of Object.entries(overrides)) {
    if (!value || typeof value !== 'object') continue;
    out[key] = {
      memoryPercent: toText(value.memoryPercent),
      diskPercent: toText(value.diskPercent),
    };
  }
  return out;
}

/**
 * 单元格校验：空白 = 「用全局值」（合法）；其余必须是 1–100 的整数。
 *
 * 非数字也在这里挡：`type="number"` 在部分浏览器里会把 "abc" 变成空字符串，
 * 那种"看起来没填"的输入会被当成"清除覆盖"，比报错更糟。所以输入框用 text + inputMode。
 */
function parseCell(raw: string): { ok: true; value: number | undefined } | { ok: false; message: string } {
  const text = String(raw ?? '').trim();
  if (text === '') return { ok: true, value: undefined };
  if (!/^\d+$/.test(text)) {
    return { ok: false, message: '只接受 1–100 的整数（留空 = 用全局阈值）' };
  }
  const n = Number(text);
  if (n < 1 || n > 100) {
    return { ok: false, message: `超出范围 1–100（收到 ${n}），留空 = 用全局阈值` };
  }
  return { ok: true, value: n };
}

/** 草稿 → 待提交的覆盖表：只保留合法值，整行都空就不写这台设备 */
function draftToOverrides(draft: DraftMap): CapacityAlertOverrides {
  const out: CapacityAlertOverrides = {};
  for (const [key, row] of Object.entries(draft)) {
    if (!key) continue;
    const entry: { memoryPercent?: number; diskPercent?: number } = {};
    for (const field of OVERRIDE_FIELDS) {
      const parsed = parseCell(row?.[field] ?? '');
      if (parsed.ok && parsed.value !== undefined) entry[field] = parsed.value;
    }
    if (Object.keys(entry).length > 0) out[key] = entry;
  }
  return out;
}

function CapacityAlertSection({
  capacityAlertEnabled,
  capacityAlertMemoryPercent,
  capacityAlertDiskPercent,
  capacityAlertSnoozeMinutes,
  capacityAlertOverrides,
  remoteServers,
  onPatch,
}: CapacityAlertSectionProps) {
  const enabled = capacityAlertEnabled !== false;
  const mem = Number(capacityAlertMemoryPercent) > 0 ? Number(capacityAlertMemoryPercent) : 90;
  const disk = Number(capacityAlertDiskPercent) > 0 ? Number(capacityAlertDiskPercent) : 80;
  const snooze = Number(capacityAlertSnoozeMinutes) > 0 ? Number(capacityAlertSnoozeMinutes) : 60;

  const [draft, setDraft] = useState<DraftMap>(() => toDraft(capacityAlertOverrides));
  const [errors, setErrors] = useState<ErrorMap>({});
  /** 手动加进来的设备标识（父组件 / 接口里没有的设备，例如一台暂时没连上的远程机） */
  const [manualKeys, setManualKeys] = useState<string[]>([]);
  const [manualInput, setManualInput] = useState('');
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [fetchedDevices, setFetchedDevices] = useState<CapacityAlertRemoteDevice[]>([]);

  // 覆盖表在别处变了（别的标签页保存 / 首次加载完成）→ 同步草稿。
  // 只保留用户手动加进来、还一个字都没填的行，避免刚加的空白行被立刻擦掉。
  useEffect(() => {
    setDraft((prev) => {
      const next = toDraft(capacityAlertOverrides);
      for (const key of Object.keys(prev)) {
        const row = prev[key];
        if (!(key in next) && !row.memoryPercent && !row.diskPercent) next[key] = row;
      }
      return next;
    });
  }, [capacityAlertOverrides]);

  // 设备列表：父组件没给就自己拉一次（只在开关打开时值得拉）
  useEffect(() => {
    if (!enabled || remoteServers) return undefined;
    let cancelled = false;
    apiFetch<{ servers?: unknown[] }>('/api/remote/servers')
      .then((data) => {
        if (cancelled) return;
        const list = Array.isArray(data?.servers) ? data.servers : [];
        const devices: CapacityAlertRemoteDevice[] = [];
        for (const raw of list) {
          if (!raw || typeof raw !== 'object') continue;
          const row = raw as { id?: unknown; name?: unknown; host?: unknown };
          const id = String(row.id ?? '').trim();
          if (!id) continue;
          devices.push({
            id,
            name: typeof row.name === 'string' ? row.name : undefined,
            host: typeof row.host === 'string' ? row.host : undefined,
          });
        }
        setFetchedDevices(devices);
      })
      // 拿不到设备列表不是错误：本机那一行 + 手动输入设备标识仍然可用
      .catch(() => {});
    return () => { cancelled = true; };
  }, [enabled, remoteServers]);

  const deviceRows = useMemo(() => {
    const rows: { key: string; label: string }[] = [{ key: LOCAL_DEVICE_KEY, label: '本机' }];
    const remotes = remoteServers && remoteServers.length > 0 ? remoteServers : fetchedDevices;
    for (const server of remotes || []) {
      const id = String(server?.id ?? '').trim();
      if (!id) continue;
      const key = `remote:${id}`;
      if (rows.some((r) => r.key === key)) continue;
      rows.push({ key, label: server.name?.trim() || server.host?.trim() || key });
    }
    for (const key of manualKeys) {
      if (rows.some((r) => r.key === key)) continue;
      rows.push({ key, label: key });
    }
    return rows;
  }, [remoteServers, fetchedDevices, manualKeys]);

  /**
   * 提交：先 onPatch（父组件的编辑副本立刻反映），再单独 PUT 这一个键。
   * 父组件保存时不会带这个键，所以这里必须自己落库，否则「改了不生效」。
   */
  const persist = useCallback(async (next: CapacityAlertOverrides) => {
    onPatch({ capacityAlertOverrides: next });
    setSaveState('saving');
    try {
      await apiJson('/api/settings', 'PUT', { capacityAlertOverrides: next });
      setSaveState('saved');
    } catch {
      setSaveState('error');
    }
  }, [onPatch]);

  const handleCellChange = useCallback((deviceKey: string, field: OverrideField, raw: string) => {
    setDraft((prev) => ({ ...prev, [deviceKey]: { ...(prev[deviceKey] || EMPTY_ROW), [field]: raw } }));
    const parsed = parseCell(raw);
    setErrors((prev) => {
      const next: ErrorMap = { ...prev };
      const row = { ...(next[deviceKey] || {}) };
      if (parsed.ok) delete row[field];
      else row[field] = parsed.message;
      if (Object.keys(row).length === 0) delete next[deviceKey];
      else next[deviceKey] = row;
      return next;
    });
    // 非法值：只提示，**不提交**（连 onPatch 都不发，配置面不能出现半截脏值）
  }, []);

  const handleCellBlur = useCallback((deviceKey: string, field: OverrideField) => {
    const raw = draft[deviceKey]?.[field] ?? '';
    if (!parseCell(raw).ok) return; // 非法值不提交，等用户改
    void persist(draftToOverrides(mergeRow(draft, deviceKey, field, raw)));
  }, [draft, persist]);

  const handleAddManualKey = useCallback(() => {
    const raw = manualInput.trim();
    if (!raw) return;
    // 允许直接贴 `remote:<id>`；只写 id 时按远程设备处理（本机固定叫 local）
    const key = raw === LOCAL_DEVICE_KEY || raw.startsWith('remote:') ? raw : `remote:${raw}`;
    setManualInput('');
    if (deviceRows.some((r) => r.key === key)) return;
    setManualKeys((prev) => (prev.includes(key) ? prev : [...prev, key]));
    setDraft((prev) => (prev[key] ? prev : { ...prev, [key]: { ...EMPTY_ROW } }));
  }, [manualInput, deviceRows]);

  const errorTextFor = (deviceKey: string): string => {
    const row = errors[deviceKey];
    if (!row) return '';
    return OVERRIDE_FIELDS
      .filter((field) => row[field])
      .map((field) => `${field === 'memoryPercent' ? '内存' : '磁盘'}：${row[field]}`)
      .join('；');
  };

  return (
    <div className="glass rounded-xl p-6">
      <div className="flex items-center gap-2 mb-4">
        <Gauge className="w-5 h-5 text-accent-500" />
        <h2 className="text-lg font-semibold">容量告警</h2>
      </div>

      <div className="mb-4 pb-4 border-b border-dark-800">
        <div className="flex items-center justify-between">
          <div>
            <p className="font-medium">内存 / 磁盘超阈值弹窗</p>
            <p className="text-sm text-dark-400">
              超标时弹出**必须手动确认**的对话框，持续显示直到点「我知道了」；关闭后一段时间内不再弹出，到期仍超标会继续提醒
            </p>
          </div>
          <label className="relative inline-flex items-center cursor-pointer">
            <input aria-label="内存 / 磁盘超阈值弹窗"
              type="checkbox"
              checked={enabled}
              onChange={e => onPatch({ capacityAlertEnabled: e.target.checked })}
              className="sr-only peer"
            />
            <div className="w-10 h-5 bg-dark-700 rounded-full peer peer-checked:bg-accent-500 peer-checked:after:translate-x-5 after:content-[''] after:absolute after:top-0.5 after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all"></div>
          </label>
        </div>
      </div>

      {enabled && (
        <div className="space-y-4">
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-sm text-dark-400">内存阈值</label>
              <span className="text-sm font-mono text-amber-400">{mem}%</span>
            </div>
            <input aria-label="内存阈值（百分比）"
              type="range"
              min={50}
              max={99}
              step={1}
              value={mem}
              onChange={e => onPatch({ capacityAlertMemoryPercent: Number(e.target.value) })}
              className="w-full accent-amber-500"
            />
            <p className="text-xs text-dark-600 mt-1">超过该值即告警（≥95% 标为严重）</p>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-sm text-dark-400">磁盘阈值</label>
              <span className="text-sm font-mono text-amber-400">{disk}%</span>
            </div>
            <input aria-label="磁盘阈值（百分比）"
              type="range"
              min={50}
              max={99}
              step={1}
              value={disk}
              onChange={e => onPatch({ capacityAlertDiskPercent: Number(e.target.value) })}
              className="w-full accent-amber-500"
            />
            <p className="text-xs text-dark-600 mt-1">任意一块盘超过该值即告警（≥90% 标为严重）</p>
          </div>

          <div>
            <label className="block text-sm text-dark-400 mb-1">关闭后静默时长</label>
            <select aria-label="关闭告警后静默时长"
              value={String(snooze)}
              onChange={e => onPatch({ capacityAlertSnoozeMinutes: Number(e.target.value) })}
              className="w-full px-3 py-2 bg-dark-900 border border-dark-700 rounded-lg text-dark-200 text-sm"
            >
              <option value="15">15 分钟</option>
              <option value="30">30 分钟</option>
              <option value="60">1 小时（默认）</option>
              <option value="180">3 小时</option>
              <option value="720">12 小时</option>
            </select>
            <p className="text-xs text-dark-600 mt-1">
              点「我知道了」后在这段时间内不再弹出；到期若仍未恢复会重新弹出
            </p>
          </div>

          {/* ── 按设备覆盖：本机 + 已连接的远程设备（+ 手动输入设备标识） ── */}
          <div className="pt-2" data-testid="capacity-override-block">
            <p className="font-medium">按设备覆盖</p>
            <p className="text-sm text-dark-400">
              同一套阈值对不同机器不可能都合适：常年 95% 的大内存机可以放宽，小内存机该收紧。
              留空 = 用上面的全局值；覆盖只对这台设备生效
            </p>

            <div className="space-y-4 mt-2">
              {deviceRows.map((row) => {
                const rowDraft = draft[row.key] || EMPTY_ROW;
                const rowError = errorTextFor(row.key);
                return (
                  <div
                    key={row.key}
                    data-testid="capacity-override-row"
                    data-device-key={row.key}
                    className="rounded-lg border border-dark-700 px-3 py-2"
                  >
                    <div className="flex items-center justify-between">
                      <div className="min-w-0">
                        <p className="text-sm text-dark-200">{row.label}</p>
                        <p className="text-xs text-dark-600 font-mono">{row.key}</p>
                      </div>
                      <div className="flex items-center">
                        <label className="text-sm text-dark-400" htmlFor={`capacity-override-memory-${row.key}`}>
                          内存
                        </label>
                        <input
                          id={`capacity-override-memory-${row.key}`}
                          aria-label={`${row.label} 内存阈值覆盖（百分比，留空用全局值）`}
                          type="text"
                          inputMode="numeric"
                          data-testid="capacity-override-memory"
                          placeholder={String(mem)}
                          value={rowDraft.memoryPercent}
                          onChange={e => handleCellChange(row.key, 'memoryPercent', e.target.value)}
                          onBlur={() => handleCellBlur(row.key, 'memoryPercent')}
                          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                          className="w-20 px-3 py-2 bg-dark-900 border border-dark-700 rounded-lg text-dark-200 text-sm font-mono"
                        />
                        <label className="text-sm text-dark-400" htmlFor={`capacity-override-disk-${row.key}`}>
                          磁盘
                        </label>
                        <input
                          id={`capacity-override-disk-${row.key}`}
                          aria-label={`${row.label} 磁盘阈值覆盖（百分比，留空用全局值）`}
                          type="text"
                          inputMode="numeric"
                          data-testid="capacity-override-disk"
                          placeholder={String(disk)}
                          value={rowDraft.diskPercent}
                          onChange={e => handleCellChange(row.key, 'diskPercent', e.target.value)}
                          onBlur={() => handleCellBlur(row.key, 'diskPercent')}
                          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                          className="w-20 px-3 py-2 bg-dark-900 border border-dark-700 rounded-lg text-dark-200 text-sm font-mono"
                        />
                      </div>
                    </div>
                    {rowError && (
                      <p className="text-xs text-red-400 mt-1" role="alert" data-testid="capacity-override-error">
                        {rowError}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="mt-2">
              <label className="block text-sm text-dark-400 mb-1" htmlFor="capacity-override-manual">
                添加设备标识（`local` 或 `remote:` + 服务器 ID）
              </label>
              <div className="flex items-center">
                <input
                  id="capacity-override-manual"
                  aria-label="手动输入设备标识"
                  data-testid="capacity-override-manual"
                  type="text"
                  placeholder="remote:srv-1"
                  value={manualInput}
                  onChange={e => setManualInput(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddManualKey(); } }}
                  className="w-full px-3 py-2 bg-dark-900 border border-dark-700 rounded-lg text-dark-200 text-sm font-mono"
                />
                <button
                  type="button"
                  onClick={handleAddManualKey}
                  data-testid="capacity-override-add"
                  className="px-3 py-2 rounded-lg border border-dark-600 text-sm text-dark-300 hover:text-dark-100 hover:border-dark-500 transition-colors"
                >
                  添加
                </button>
              </div>
              <p className="text-xs text-dark-600 mt-1">
                设备列表里没有的机器（例如暂时离线的远程机）可以手动加一行；保存后会按这个标识查覆盖值
              </p>
              {saveState === 'error' && (
                <p className="text-xs text-red-400 mt-1" role="alert">
                  覆盖值保存失败，请稍后重试（值仍留在这里）
                </p>
              )}
              {saveState === 'saved' && (
                <p className="text-xs text-dark-600 mt-1" data-testid="capacity-override-saved">
                  覆盖值已保存
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 把一个单元格的新值并进草稿（不修改入参） */
function mergeRow(draft: DraftMap, deviceKey: string, field: OverrideField, raw: string): DraftMap {
  return { ...draft, [deviceKey]: { ...(draft[deviceKey] || EMPTY_ROW), [field]: raw } };
}

export default memo(CapacityAlertSection);
