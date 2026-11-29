/**
 * monitorSnapshot.ts —— 顶栏与仪表盘共用的「同一次采样」快照。
 *
 * 为什么单独一个文件：之前 store 与 `GlobalStatusBar` 组件写在同一个 .tsx 里，
 * 触发 `react-refresh/only-export-components` 告警（组件文件只该导出组件）。
 * 拆出来之后：谁都能 import，但组件文件只导出组件。
 *
 * 为什么用 useSyncExternalStore 而不是 Context Provider：顶栏是 Layout 的直接子节点、
 * 仪表盘在 `<Outlet />` 里，两者是兄弟；用 Context 得改 Layout/Provider 层级，
 * 会牵到其它页面与 Provider 顺序。单例 store 的改动面只有「谁发布、谁消费」两处。
 *
 * 解决的具体问题（P3-5，243 实测）：顶栏显示 `CPU 4.5%`、卡片显示 `2.7%` ——
 * 两处各自请求 `/api/monitor/stats`，是两份不同时刻的采样。现在顶栏是唯一生产者，
 * 卡片消费同一对象，`sampledAt` 就是「同一次采样」的断言 key。
 */
import { useSyncExternalStore } from 'react';
/**
 * /api/monitor/stats（本机）—— 服务端始终返回结构化格式。
 * 定义放这里而不是组件文件：Dashboard 与 GlobalStatusBar 都要用，
 * 从组件 import 类型会把「数据形状」绑在 UI 上，也会形成 utils ← components 的反向依赖。
 */
export interface MonitorStatsResponse {
  cpu?: { load?: number; cores?: number[] };
  memory?: { used: number; total?: number };
  disk?: { name?: string; used?: number; total?: number; usePercent?: number }[];
  network?: unknown[];
  processes?: unknown[];
  gpus?: unknown[];
}

export interface MonitorSnapshot {
  /** 设备口径：`local` 或 `remote:<id>`，避免切设备瞬间读到上一台的数字 */
  deviceKey: string;
  /** 采样时刻（ms）。同一次渲染里两处必须是同一个值 */
  sampledAt: number;
  cpu: number;
  memory: number;
  disk: number;
  /**
   * 原始响应。本机是 `/api/monitor/stats`，远程是 `/api/remote/servers/:id/stats` ——
   * 两者形状不同（远程历史上还输出过字符串字段），所以这里是 `unknown`：
   * 发布方原样放，消费方自己解析（`parseRemoteStatsPayload` / 本机直接用）。
   * 之前写死成 `MonitorStatsResponse` 只能靠 `as unknown as` 强转，等于把风险推到运行时。
   */
  payload: unknown;
}

const EMPTY_SNAPSHOT: MonitorSnapshot = {
  deviceKey: '',
  sampledAt: 0,
  cpu: 0,
  memory: 0,
  disk: 0,
  payload: null,
};

let snapshot: MonitorSnapshot = EMPTY_SNAPSHOT;
const snapshotListeners = new Set<() => void>();

/** 顶栏与卡片共用的设备口径 key（两边必须用同一个函数算，避免拼法不一致） */
export function monitorDeviceKey(isRemote: boolean, deviceId: string): string {
  return isRemote ? `remote:${deviceId}` : 'local';
}

/** 发布一次新的采样结果（只应由 GlobalStatusBar 的轮询调用） */
export function publishMonitorSnapshot(
  next: Omit<MonitorSnapshot, 'sampledAt'> & { sampledAt?: number },
): void {
  snapshot = { ...next, sampledAt: next.sampledAt ?? Date.now() };
  for (const listener of snapshotListeners) listener();
}

function subscribeMonitorSnapshot(listener: () => void): () => void {
  snapshotListeners.add(listener);
  return () => { snapshotListeners.delete(listener); };
}

function getMonitorSnapshot(): MonitorSnapshot {
  return snapshot;
}

/** 读取当前监控快照 —— 顶栏与仪表盘卡片读的是**同一个对象**（P3-5）。 */
export function useMonitorSnapshot(): MonitorSnapshot {
  return useSyncExternalStore(subscribeMonitorSnapshot, getMonitorSnapshot, getMonitorSnapshot);
}

/** 测试用：清空 store，避免用例之间互相污染 */
export function __resetMonitorSnapshotForTests(): void {
  snapshot = EMPTY_SNAPSHOT;
}
