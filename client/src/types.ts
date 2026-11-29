export interface Log {
  id: string;
  timestamp: string;
  level: 'INFO' | 'WARN' | 'WARNING' | 'ERROR' | 'DEBUG' | 'TRACE' | 'FATAL';
  message: string;
  source?: string;
  metadata?: string;
}

// Remote server types
export interface RemoteServer {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  logPath: string;
  watchFiles: string;
  lastConnected: string | null;
  status: 'connected' | 'disconnected' | 'error';
  /** 最近一次连接失败的原因（连上后清空） */
  lastError?: string | null;
  lastErrorAt?: string | null;
  /** 自动重连：下次尝试时间与连续失败次数 */
  nextRetryAt?: number | null;
  retryCount?: number;
}

export interface RemoteServerState extends RemoteServer {
  systemStats: Record<string, string> | null;
  files: RemoteFileList;
  selectedFile: string | null;
  fileContent: string;
  fileModified: boolean;
  logs: Log[];
  totalLines: number;
  logsLoading: boolean;
  filesLoading: boolean;
  editingFilePath: string | null;
}

export interface RemoteServerConfig {
  name: string;
  host: string;
  port?: number;
  username: string;
  password?: string;
  privateKey?: string;
  privateKeyPath?: string;
  logPath?: string;
  watchFiles?: string;
}

export interface RemoteFile {
  name: string;
  path: string;
  size: number;
  isLog: boolean;
  modified: string;
}

export interface RemoteDir {
  name: string;
  path: string;
}

export interface RemoteFileList {
  files: RemoteFile[];
  dirs: RemoteDir[];
  currentPath: string;
  error?: string;
}

export interface RemoteLogResult {
  logs: Log[];
  fileInfo?: {
    size: number;
    modified: string;
  };
  totalLines: number;
  error?: string;
}

export interface RemoteSearchResult {
  results: Array<{
    file: string;
    line: number;
    content: string;
  } & Log>;
  files: string[];
  total: number;
  error?: string;
}

export interface MonitorStats {
  cpu: {
    load: number;
    cores: number[];
  };
  /**
   * 内存（**可用内存口径**，宿主视角）。
   *
   * 服务端 `used = total - available`（`si.mem().available`，已扣掉可回收的
   * buff/cache）；`percent = used / total`。旧实现用的是 `si.mem().used`
   * （= total - free），把 page cache 算成已用，243 上会虚高到 94.7%
   * 而实际还有 36 GiB 可用。
   *
   * `available` 缺失/为 0 时服务端回退旧口径，并标 `basis: 'legacy'`，
   * 此时 `available` 为 `null`（"未知"，不是 0）。cgroup `--memory` 限额场景
   * 不在这个口径内，见 `server/routes/monitor.js#memorySnapshot` 注释。
   */
  memory: {
    /** total - available（legacy 回退时为 total - free） */
    used: number;
    total: number;
    free: number;
    /** 保留 1 位小数；used / total * 100 */
    percent?: number;
    /** `si.mem().available`；不可用时 null */
    available?: number | null;
    /** `si.mem().buffcache`（可回收，仅展示）；不可用时 null */
    cached?: number | null;
    /** 本轮的百分比口径 */
    basis?: 'available' | 'legacy';
  };
  disk: {
    name: string;
    used: number;
    total: number;
    usePercent: number;
  }[];
  network: {
    iface: string;
    rx: number;
    tx: number;
  }[];
  processes: {
    pid: number;
    name: string;
    cpu: number;
    mem: number;
  }[];
  gpus?: {
    index: number;
    name: string;
    vendor?: string;
    driver?: string;
    uuid?: string;
    util: number;
    memUsed: number;
    memTotal: number;
    memFree?: number;
    temp: number;
    power?: number;
    process?: string;
    processes?: {
      pid: number;
      name: string;
      usedMemory: number;
    }[];
  }[];
}

export interface MonitorHistory {
  id: number;
  timestamp: string;
  cpu: number;
  memory: number;
  disk: number;
  network: number;
  gpuUtil?: number;
}

export interface WatchSource {
  id: string;
  name: string;
  path: string;
  pattern: string;
  enabled: boolean;
  autoAnalysis: boolean;
}

export interface DockerSource {
  id: string;
  name: string;
  /** TCP 模式：Docker Server 地址 */
  host: string;
  /** TCP 模式：端口，默认 2375 */
  port: number;
  /** TCP 模式：是否使用 TLS */
  tls: boolean;
  /** TLS 模式：CA 证书（base64） */
  ca?: string;
  /** TLS 模式：客户端证书（base64） */
  cert?: string;
  /** TLS 模式：客户端私钥（base64） */
  key?: string;
  /** ✅ macOS Docker Desktop 推荐：Unix Socket 路径（优先于 TCP） */
  socketPath?: string;
  /**
   * SSH 桥模式：通过一台已配置的远程服务器访问它的 docker.sock。
   *
   * 相比 TCP 模式，不需要在远端暴露 2375（那是无鉴权的 Docker API，
   * 且开启它要重启 dockerd → 所有容器一起重启）。服务端经 SSH 通道把远端
   * docker.sock 桥成本地 socket，对 dockerode 完全透明。
   * 设置此项时 socketPath / host / port / tls 均被忽略。
   */
  via?: {
    /** 远程服务器 id（见「远程服务器」页） */
    serverId: string;
    /** 远端 docker socket 路径，默认 /var/run/docker.sock */
    socketPath?: string;
  };
  enabled: boolean;
  autoAnalysis: boolean;
  projects: string[];
  /** 容器内日志文件路径，如 /app/logs，巡检时扫描这些路径下的 *.log */
  logPaths?: string[];
}

/** 单台设备的阈值覆盖。字段缺省 = 该字段用全局值（1–100 的整数） */
export interface CapacityAlertOverride {
  memoryPercent?: number;
  diskPercent?: number;
}

/** 设备标识（`'local'` / `'remote:<serverId>'`）→ 覆盖值 */
export type CapacityAlertOverrides = Record<string, CapacityAlertOverride>;

export interface Settings {
  openaiApiKey: string;
  openaiBaseUrl: string;
  model: string;
  logPath: string;
  watchFiles: string;
  refreshInterval: string;
  autoAnalysis: boolean;
  thinkingEnabled: boolean;
  watchSources: WatchSource[];
  dockerSources: DockerSource[];
  dockerEventNotify?: boolean;
  containerPatrolEnabled?: boolean;
  containerPatrolInterval?: string;
  containerPatrolLevels?: string[];
  containerLogWatchEnabled?: boolean;
  containerLogWatchInterval?: number;
  /** 容器日志**弹窗**级别（toast）。与下面的入流级别是两个独立配置。 */
  containerLogWatchLevels?: string[];
  /** 容器日志**入流**级别（写进日志页）。默认 ERROR/FATAL/WARN。 */
  containerLogStreamLevels?: string[];
  /**
   * Kubernetes 集群（kubeconfig 原文持久化，敏感：读取时默认打码）。
   *
   * 缺省为空数组；context 为空表示用 kubeconfig 的 current-context。
   * 与 server 端 settings.k8sClusters 同名同形，字段名不得改。
   */
  k8sClusters?: { id: string; name: string; kubeconfig?: string; context?: string; enabled: boolean }[];
  /** 健康检查：退出超过多少小时算历史容器（0 = 不过滤） */
  containerHealthStaleHours?: number;
  /** 健康检查：过滤"无日志无指标"的容器（OOM/段错误不受影响） */
  containerHealthIgnoreUnobserved?: boolean;
  /** 容量告警（内存/磁盘超阈值弹强制确认框） */
  capacityAlertEnabled?: boolean;
  capacityAlertMemoryPercent?: number;
  capacityAlertDiskPercent?: number;
  /** 点「我知道了」后的静默分钟数（默认 60） */
  capacityAlertSnoozeMinutes?: number;
  /**
   * 按设备覆盖的容量告警阈值：`{ "local": { "memoryPercent": 95 }, "remote:<serverId>": { "diskPercent": 85 } }`。
   *
   * 键是设备标识，与 `utils/monitorSnapshot.ts` 的 `monitorDeviceKey()` 同口径；
   * 值里的字段全可选，缺省 = 用全局值（`capacityAlertMemoryPercent` / `capacityAlertDiskPercent`）。
   */
  capacityAlertOverrides?: CapacityAlertOverrides;
  /** 运维助手上下文配置（模型窗口 / 预算 / 压缩阈值 / 轮数 / 时长） */
  assistantContext?: {
    windowTokens?: number;
    budgetTokens?: number;
    maxOutputTokens?: number;
    autoCompact?: boolean;
    compactAt?: number;
    warnAt?: number;
    maxRounds?: number;
    maxWallMs?: number;
    toolResultChars?: number;
  };
}

export interface WebSocketMessage {
  type: 'log' | 'monitor' | 'ai_analysis' | 'docker_batch_analysis' | 'container_exited' | 'container_patrol';
  data: any;
}
