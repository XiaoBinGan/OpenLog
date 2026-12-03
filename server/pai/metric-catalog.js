/**
 * `acs_pai_quota` 指标字典 —— 云监控里到底有哪些指标、分别是什么。
 *
 * 为什么要把这张表写死在源码里：
 *   1. 阿里云控制台不提供「本 namespace 全部指标」的页面，`DescribeMetricMetaList`
 *      是唯一权威来源，但它需要凭证；页面/文档/测试不该为此持有 AK。
 *   2. 指标名是长串大写（`QUOTA_GPU_ACCELERATOR_DUTTY_UTIL`，注意官方把 DUTY 拼成了
 *      DUTTY），靠记忆或猜写必然出错，而且猜错时报的是 `InvalidMetricName` 还是空数据
 *      并不固定 —— 曾经因为写错一个字符排查了很久。
 *   3. 每个指标的 `Dimensions` 决定了能按什么维度筛，这一点比指标名更容易踩坑：
 *      `QUOTA_*` 只有 quotaId，`NODE_*` 多一个 nodeId，`CARD_*` 再多一个 gpu。
 *
 * 数据来源：`DescribeMetricMetaList`（namespace `acs_pai_quota`，region cn-wulanchabu）
 * 实拉 88 条，TotalCount=88 全量落地。字段说明：
 *   · name        指标名，请求时原样传给 MetricName
 *   · scope       QUOTA_/NODE_/CARD_/HYPER_NODE_ 前缀对应的观察尺度
 *   · use         用途分组（水位 / GPU / CPU / 内存 / 存储 / 网络 / 互联 / 用户 / 任务 / 存量）
 *   · unit        官方单位（`count` = 张/个，`%`，`MiB`，`GiB`，`core`，`W`，`℃`）
 *   · desc        官方 Description 原文（未改写，便于和文档对照）
 *   · label       官方 displayName 中文名（告警模板里用的那个）
 *   · dimensions  该指标支持的维度键，顺序与官方一致
 *   · periods     支持的聚合粒度（秒）
 *   · deprecated  官方 displayName/Description 里标了「废弃」的（实测 4 条，
 *                 都是 `*_DISK_*_IO_TOTAL`，只有 label 带「（废弃）」而 desc 不带 ——
 *                 所以判断要连 label 一起看），保留但不要新用
 *
 * 想刷新/核对有没有漂移：调 `cms.js` 的 `describeMetricMetaList({ credentials, regionId })`
 * （带 1 小时缓存，同一个进程里重复调不额外打请求），把返回的 metrics 与本文件
 * METRIC_CATALOG 逐条比对 —— `__tests__/metric-catalog.test.js` 里的结构断言就是
 * 这套比对的固化版本。实测两边 88 条的名字/Description/Unit/Dimensions 完全一致。
 */

/** 指标所属 namespace；云监控的 Namespace 参数就传这个 */
export const CMS_NAMESPACE = 'acs_pai_quota';

/** 观察尺度：前缀 → 语义 */
export const METRIC_SCOPES = {
  QUOTA: 'quota',
  NODE: 'node',
  CARD: 'card',
  HYPER_NODE: 'hypernode',
};

/**
 * 配额维度（`QUOTA_*`，45 个）—— dimensions 只有 `quotaId`，一次请求拿整个配额的水位。
 *
 * 键名是「语义名」，值是真实指标名。写代码时用键名，避免把 DUTTY 之类的官方拼写错误
 * 复制到十几个地方。
 */
export const QUOTA_METRICS = {
  // —— 水位：调度量 / 容量 / 调度率 ——
  /** 已分配 GPU 卡数（业务看到水位=这个/total） */
  GPU_ALLOCATED: 'QUOTA_GPU_ACCELERATOR_REQUEST',
  /** GPU 卡总量（配额上限） */
  GPU_TOTAL: 'QUOTA_GPU_ACCELERATOR_TOTAL',
  /** GPU 调度率 % —— 已分配/总量，云监控自己算好的 */
  GPU_REQUEST_RATE: 'QUOTA_GPU_ACCELERATOR_REQUEST_RATE',
  /** 闲时（oversold）GPU 调度量 */
  GPU_OVERSOLD_REQUEST: 'QUOTA_GPU_ACCELERATOR_OVERSOLD_REQUEST',
  /** GPU 显存调度量 GiB */
  GPU_MEM_ALLOCATED: 'QUOTA_GPU_MEMORY_ALLOCATED',
  CPU_ALLOCATED: 'QUOTA_CPU_REQUEST',
  CPU_TOTAL: 'QUOTA_CPU_TOTAL',
  CPU_REQUEST_RATE: 'QUOTA_CPU_REQUEST_RATE',
  CPU_OVERSOLD_REQUEST: 'QUOTA_CPU_OVERSOLD_REQUEST',
  MEM_ALLOCATED: 'QUOTA_MEMORY_REQUEST',
  MEM_TOTAL: 'QUOTA_MEMORY_TOTAL',
  MEM_REQUEST_RATE: 'QUOTA_MEMORY_REQUEST_RATE',
  MEM_OVERSOLD_REQUEST: 'QUOTA_MEMORY_OVERSOLD_REQUEST',

  // —— 实际使用率（「配了卡但有没有在算」看这一组）——
  GPU_UTIL: 'QUOTA_GPU_ACCELERATOR_DUTTY_UTIL',
  GPU_MEM_UTIL: 'QUOTA_GPU_ACCELERATOR_MEMORY_UTIL',
  GPU_SM_UTIL: 'QUOTA_GPU_SM_UTIL',
  GPU_TEMPERATURE: 'QUOTA_GPU_TEMPERATURE',
  GPU_POWER: 'QUOTA_GPU_POWER_USAGE',
  GPU_OFU_USED: 'QUOTA_GPU_OFU_USED',
  CPU_UTIL: 'QUOTA_CPU_UTIL',
  MEM_UTIL: 'QUOTA_MEMORY_UTIL',

  // —— 存储 / 网络 ——
  FS_FREE: 'QUOTA_FS_FREE',
  FS_TOTAL: 'QUOTA_FS_TOTAL',
  DISK_READ_BYTES: 'QUOTA_DISK_READ_BYTES_TOTAL',
  DISK_WRITE_BYTES: 'QUOTA_DISK_WRITE_BYTES_TOTAL',
  DISK_READ_OPS: 'QUOTA_DISK_READ_OPS',
  DISK_WRITE_OPS: 'QUOTA_DISK_WRITE_OPS',
  DISK_READ_IO: 'QUOTA_DISK_READ_IO_TOTAL',
  DISK_WRITE_IO: 'QUOTA_DISK_WRITE_IO_TOTAL',
  NETWORK_RECEIVE_BYTES: 'QUOTA_NETWORK_RECEVICE_BYTES_TOTAL',
  NETWORK_TRANSMIT_BYTES: 'QUOTA_NETWORK_TRANSMIT_BYTES_TOTAL',

  // —— 用户 / 子配额维度（dimensions 多一个 subUserId）——
  USER_GPU_SUBMIT: 'QUOTA_USER_GPU_SUBMIT',
  USER_GPU_SUBMIT_SELF: 'QUOTA_USER_GPU_SUBMIT_SELF',
  USER_GPU_UTIL: 'QUOTA_USER_GPU_ACCELERATOR_DUTTY_UTIL',
  USER_GPU_UTIL_SELF: 'QUOTA_USER_GPU_ACCELERATOR_DUTTY_UTIL_SELF',
  USER_CPU_SUBMIT: 'QUOTA_USER_CPU_SUBMIT',
  USER_CPU_SUBMIT_SELF: 'QUOTA_USER_CPU_SUBMIT_SELF',
  USER_CPU_UTIL: 'QUOTA_USER_CPU_UTIL',
  USER_CPU_UTIL_SELF: 'QUOTA_USER_CPU_UTIL_SELF',
  USER_MEM_SUBMIT: 'QUOTA_USER_MEMORY_SUBMIT',
  USER_MEM_SUBMIT_SELF: 'QUOTA_USER_MEMORY_SUBMIT_SELF',
  USER_MEM_UTIL: 'QUOTA_USER_MEMORY_UTIL',
  USER_MEM_UTIL_SELF: 'QUOTA_USER_MEMORY_UTIL_SELF',

  // —— 任务数 ——
  WORKLOAD_COUNT: 'QUOTA_WORKLOAD_COUNT',
  WORKLOAD_COUNT_SELF: 'QUOTA_WORKLOAD_COUNT_SELF',
};

/**
 * 节点维度（`NODE_*`，34 个）—— dimensions 多一个 `nodeId`，可定位「哪台最差」。
 */
export const NODE_METRICS = {
  GPU_ALLOCATED: 'NODE_GPU_ACCELERATOR_REQUEST',
  GPU_TOTAL: 'NODE_GPU_ACCELERATOR_TOTAL',
  GPU_REQUEST_RATE: 'NODE_GPU_ACCELERATOR_REQUEST_RATE',
  GPU_MEM_ALLOCATED: 'NODE_GPU_MEMORY_ALLOCATED',
  GPU_UTIL: 'NODE_GPU_ACCELERATOR_DUTTY_UTIL',
  GPU_MEM_UTIL: 'NODE_GPU_ACCELERATOR_MEMORY_UTIL',
  GPU_SM_UTIL: 'NODE_GPU_SM_UTIL',
  GPU_TEMPERATURE: 'NODE_GPU_TEMPERATURE',
  GPU_POWER: 'NODE_GPU_POWER_USAGE',
  GPU_OFU_USED: 'NODE_GPU_OFU_USED',

  CPU_ALLOCATED: 'NODE_CPU_REQUEST',
  CPU_TOTAL: 'NODE_CPU_TOTAL',
  CPU_REQUEST_RATE: 'NODE_CPU_REQUEST_RATE',
  CPU_UTIL: 'NODE_CPU_UTIL',
  MEM_ALLOCATED: 'NODE_MEMORY_REQUEST',
  MEM_TOTAL: 'NODE_MEMORY_TOTAL',
  MEM_REQUEST_RATE: 'NODE_MEMORY_REQUEST_RATE',
  MEM_UTIL: 'NODE_MEMORY_UTIL',

  FS_FREE: 'NODE_FS_FREE',
  FS_TOTAL: 'NODE_FS_TOTAL',
  DISK_READ_BYTES: 'NODE_DISK_READ_BYTES_TOTAL',
  DISK_WRITE_BYTES: 'NODE_DISK_WRITE_BYTES_TOTAL',
  DISK_READ_OPS: 'NODE_DISK_READ_OPS',
  DISK_WRITE_OPS: 'NODE_DISK_WRITE_OPS',
  DISK_READ_IO: 'NODE_DISK_READ_IO_TOTAL',
  DISK_WRITE_IO: 'NODE_DISK_WRITE_IO_TOTAL',
  NETWORK_RECEIVE_BYTES: 'NODE_NETWORK_RECEVICE_BYTES_TOTAL',
  NETWORK_TRANSMIT_BYTES: 'NODE_NETWORK_TRANSMIT_BYTES_TOTAL',

  /** 节点内 NVLink（多卡机内互联） */
  NVLINK_RECEIVE: 'NODE_GPU_NVLINK_RECEIVE',
  NVLINK_TRANSMIT: 'NODE_GPU_NVLINK_TRANSMIT',
  NVLINK_RX_THROUGHPUT_PS: 'NODE_GPU_NVLINK_RX_THROUGHPUT_PS',
  NVLINK_TX_THROUGHPUT_PS: 'NODE_GPU_NVLINK_TX_THROUGHPUT_PS',

  NODE_TOTAL_COUNT: 'NODE_TOTAL_COUNT',
  NODE_STATUS_COUNT: 'NODE_STATUS_COUNT',
};

/**
 * 卡维度（`CARD_*`，1 个）—— dimensions 带 `gpu`，是所有「哪张卡在空转」结论的底料。
 *
 * 只有 1 个指标，因为卡维度的唯一官方口径就是利用率；显存/温度是节点粒度的。
 */
export const CARD_METRICS = {
  /** 单卡 GPU 利用率 %，dimensions {quotaId, nodeId, gpu} */
  GPU_UTIL: 'CARD_GPU_DUTY_CYCLE',
};

/**
 * 超节点维度（`HYPER_NODE_*`，8 个）—— dimensions 用 `hypernodeName`，不是 nodeId。
 */
export const HYPER_NODE_METRICS = {
  CPU_UTIL: 'HYPER_NODE_CPU_UTIL',
  GPU_OFU_USED: 'HYPER_NODE_GPU_OFU_USED',
  /** 超节点内 NVLink 流量（跨机互联，和 NODE_ 的机内 NVLink 不是一回事） */
  NVLINK_RECEIVE: 'HYPER_NODE_GPU_NVLINK_RECEIVE',
  NVLINK_TRANSMIT: 'HYPER_NODE_GPU_NVLINK_TRANSMIT',
  NVLINK_RX_THROUGHPUT_PS: 'HYPER_NODE_GPU_NVLINK_RX_THROUGHPUT_PS',
  NVLINK_TX_THROUGHPUT_PS: 'HYPER_NODE_GPU_NVLINK_TX_THROUGHPUT_PS',
  HYPER_NODE_TOTAL_COUNT: 'HYPER_NODE_TOTAL_COUNT',
  HYPER_NODE_STATUS_COUNT: 'HYPER_NODE_STATUS_COUNT',
};


/**
 * 全量指标表（88 条，按指标名升序）—— 唯一数据源，下面所有分组都从它派生。
 *
 * 单条结构见文件头注释。不要去改 desc/label（是官方原文，改了就没法跟控制台对照）。
 */
export const METRIC_CATALOG = [
  { name: "CARD_GPU_DUTY_CYCLE", scope: "card", use: "gpu", unit: "%", desc: "某个资源配额中某台机器上指定的GPU设备的使用率", label: "GPU利用率（卡维度）", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId', 'gpu'], periods: [60, 300] },
  { name: "HYPER_NODE_CPU_UTIL", scope: "hypernode", use: "cpu", unit: "%", desc: "监控某个指定超节点的CPU使用百分比,可配置阈值告警", label: "CPU使用率(超节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'hypernodeName'], periods: [60, 300] },
  { name: "HYPER_NODE_GPU_NVLINK_RECEIVE", scope: "hypernode", use: "interconnect", unit: "MiB", desc: "NVLink接收数据量 (超节点维度)", label: "NVLink接收数据量 (超节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'hypernodeName'], periods: [60, 300] },
  { name: "HYPER_NODE_GPU_NVLINK_RX_THROUGHPUT_PS", scope: "hypernode", use: "interconnect", unit: "count", desc: "在NVLink5链路上接收到的数据包速率(超节点维度)", label: "在NVLink5链路上接收到的数据包速率(超节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'hypernodeName'], periods: [60, 300] },
  { name: "HYPER_NODE_GPU_NVLINK_TRANSMIT", scope: "hypernode", use: "interconnect", unit: "MiB", desc: "通过 NVLink 发送的数据速率（不包括协议标头）（超节点维度）", label: "NVLink发送数据量 (超节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'hypernodeName'], periods: [60, 300] },
  { name: "HYPER_NODE_GPU_NVLINK_TX_THROUGHPUT_PS", scope: "hypernode", use: "interconnect", unit: "count", desc: "在NVLink5链路上发送的数据包速率（超节点维度）", label: "在NVLink5链路上发送的数据包速率（超节点维度）", dimensions: ['userId', 'regionId', 'quotaId', 'hypernodeName'], periods: [60, 300] },
  { name: "HYPER_NODE_GPU_OFU_USED", scope: "hypernode", use: "gpu", unit: "%", desc: "监控某个指定超节点的OFU监控指标用量", label: "OFU用量(超节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'hypernodeName'], periods: [60, 300] },
  { name: "HYPER_NODE_STATUS_COUNT", scope: "hypernode", use: "inventory", unit: "count", desc: "指定Quota的特定状态超节点数量", label: "特定状态超节点总量（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'status'], periods: [600, 3600] },
  { name: "HYPER_NODE_TOTAL_COUNT", scope: "hypernode", use: "inventory", unit: "count", desc: "指定Quota的超节点数量", label: "超节点总量（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId'], periods: [600, 3600] },
  { name: "NODE_CPU_REQUEST", scope: "node", use: "watermark", unit: "core", desc: "指定Quota的CPU调度量", label: "CPU调度量(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_CPU_REQUEST_RATE", scope: "node", use: "watermark", unit: "%", desc: "指定Quota的CPU调度率", label: "CPU调度率(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_CPU_TOTAL", scope: "node", use: "watermark", unit: "core", desc: "指定Quota的CPU总量", label: "CPU总量(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_CPU_UTIL", scope: "node", use: "cpu", unit: "%", desc: "监控某个指定节点的CPU使用百分比,可配置阈值告警", label: "CPU使用率(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_DISK_READ_BYTES_TOTAL", scope: "node", use: "storage", unit: "MiB", desc: "监控某个指定节点的磁盘读取数据量(MB),可配置阈值告警", label: "磁盘读取数据量(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_DISK_READ_IO_TOTAL", scope: "node", use: "storage", unit: "count", desc: "监控某个指定节点的磁盘读IO,可配置阈值告警", label: "磁盘读IO速率(节点维度)（废弃）", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300], deprecated: true },
  { name: "NODE_DISK_READ_OPS", scope: "node", use: "storage", unit: "count/s", desc: "指定节点的磁盘读操作速率", label: "磁盘读操作速率(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_DISK_WRITE_BYTES_TOTAL", scope: "node", use: "storage", unit: "MiB", desc: "监控某个指定节点的磁盘写入数据量(MB),可配置阈值告警", label: "磁盘写入数据量(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_DISK_WRITE_IO_TOTAL", scope: "node", use: "storage", unit: "count", desc: "监控某个指定节点的磁盘写IO,可配置阈值告警", label: "磁盘写IO速率(节点维度)（废弃）", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300], deprecated: true },
  { name: "NODE_DISK_WRITE_OPS", scope: "node", use: "storage", unit: "count/s", desc: "指定节点的磁盘写操作速率", label: "磁盘写操作速率(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_FS_FREE", scope: "node", use: "storage", unit: "GiB", desc: "云盘剩余容量", label: "云盘剩余容量", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId', 'k8s_system_data'], periods: [60, 300] },
  { name: "NODE_FS_TOTAL", scope: "node", use: "storage", unit: "GiB", desc: "云盘总量", label: "云盘总量", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId', 'k8s_system_data'], periods: [60, 300] },
  { name: "NODE_GPU_ACCELERATOR_DUTTY_UTIL", scope: "node", use: "gpu", unit: "%", desc: "监控某个指定节点的GPU算力使用率,可配置阈值告警", label: "GPU算力使用率(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_ACCELERATOR_MEMORY_UTIL", scope: "node", use: "gpu", unit: "%", desc: "监控某个指定节点的GPU显存使用率,可配置阈值告警", label: "GPU显存使用率(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_ACCELERATOR_REQUEST", scope: "node", use: "watermark", unit: "count", desc: "指定Quota的GPU调度量", label: "GPU调度量(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_ACCELERATOR_REQUEST_RATE", scope: "node", use: "watermark", unit: "%", desc: "指定Quota的GPU调度率", label: "GPU调度率(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_ACCELERATOR_TOTAL", scope: "node", use: "watermark", unit: "count", desc: "指定Quota的GPU总量", label: "GPU总量(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_MEMORY_ALLOCATED", scope: "node", use: "watermark", unit: "GiB", desc: "指定节点 GPU显存总量", label: "GPU显存调度量（节点维度）", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_NVLINK_RECEIVE", scope: "node", use: "interconnect", unit: "MiB", desc: "通过 NVLink 接收的数据速率（不包括协议标头）（节点维度）", label: "NVLink接收数据量 (节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_NVLINK_RX_THROUGHPUT_PS", scope: "node", use: "interconnect", unit: "count", desc: "在NVLink5链路上接收到的数据包速率(节点维度)", label: "在NVLink5链路上接收到的数据包速率(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_NVLINK_TRANSMIT", scope: "node", use: "interconnect", unit: "MiB", desc: "通过 NVLink 发送的数据速率（不包括协议标头）（节点维度）", label: "NVLink发送数据量 (节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_NVLINK_TX_THROUGHPUT_PS", scope: "node", use: "interconnect", unit: "count", desc: "在NVLink5链路上发送的数据包速率（节点维度）", label: "在NVLink5链路上发送的数据包速率（节点维度）", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_OFU_USED", scope: "node", use: "gpu", unit: "%", desc: "指定节点的OFU监控指标用量", label: "OFU用量(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_POWER_USAGE", scope: "node", use: "gpu", unit: "W", desc: "监控某个指定节点的GPU设备功耗(W),可配置阈值告警", label: "GPU设备功耗(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_SM_UTIL", scope: "node", use: "gpu", unit: "%", desc: "监控某个指定节点的GPU SM设备使用率", label: "GPU SM设备使用率（节点维度）", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_GPU_TEMPERATURE", scope: "node", use: "gpu", unit: "℃", desc: "监控某个指定节点的GPU设备温度,可配置阈值告警", label: "GPU温度(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_MEMORY_REQUEST", scope: "node", use: "watermark", unit: "GiB", desc: "指定Quota的内存调度量", label: "内存调度量(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_MEMORY_REQUEST_RATE", scope: "node", use: "watermark", unit: "%", desc: "指定Quota的内存调度率", label: "内存调度率(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_MEMORY_TOTAL", scope: "node", use: "watermark", unit: "GiB", desc: "指定Quota的内存总量", label: "内存总量(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_MEMORY_UTIL", scope: "node", use: "memory", unit: "%", desc: "监控某个指定节点的内存使用百分比,可配置阈值告警", label: "内存使用率(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_NETWORK_RECEVICE_BYTES_TOTAL", scope: "node", use: "network", unit: "MiB", desc: "监控某个指定节点的网络接收数据量(MB),可配置阈值告警", label: "网络接收数据量(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_NETWORK_TRANSMIT_BYTES_TOTAL", scope: "node", use: "network", unit: "MB", desc: "监控某个指定节点的网络发送数据量(MB),可配置阈值告警", label: "网络发送数据量(节点维度)", dimensions: ['userId', 'regionId', 'quotaId', 'nodeId'], periods: [60, 300] },
  { name: "NODE_STATUS_COUNT", scope: "node", use: "inventory", unit: "count", desc: "指定Quota的特定状态节点数量", label: "特定状态节点总量（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'status'], periods: [600, 3600] },
  { name: "NODE_TOTAL_COUNT", scope: "node", use: "inventory", unit: "count", desc: "指定Quota的节点数量", label: "节点总量（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId'], periods: [600, 3600] },
  { name: "QUOTA_CPU_OVERSOLD_REQUEST", scope: "quota", use: "watermark", unit: "core", desc: "指定Quota的闲时CPU申请量", label: "闲时CPU调度量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_CPU_REQUEST", scope: "quota", use: "watermark", unit: "core", desc: "指定Quota的CPU调度量", label: "CPU调度量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_CPU_REQUEST_RATE", scope: "quota", use: "watermark", unit: "%", desc: "指定Quota的CPU调度率", label: "CPU调度率(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_CPU_TOTAL", scope: "quota", use: "watermark", unit: "core", desc: "指定Quota的CPU总量", label: "CPU总量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_CPU_UTIL", scope: "quota", use: "cpu", unit: "%", desc: "监控某个指定节点的CPU使用百分比,可配置阈值告警", label: "CPU使用率(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_DISK_READ_BYTES_TOTAL", scope: "quota", use: "storage", unit: "MiB", desc: "监控某个指定节点的磁盘读取数据量(MB),可配置阈值告警", label: "磁盘读取数据量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_DISK_READ_IO_TOTAL", scope: "quota", use: "storage", unit: "count", desc: "监控某个指定节点的磁盘读IO,可配置阈值告警", label: "磁盘读IO速率(Quota维度)（废弃）", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300], deprecated: true },
  { name: "QUOTA_DISK_READ_OPS", scope: "quota", use: "storage", unit: "count/s", desc: "指定Quota的磁盘读操作速率", label: "磁盘读操作速率(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_DISK_WRITE_BYTES_TOTAL", scope: "quota", use: "storage", unit: "MiB", desc: "监控某个指定节点的磁盘写入数据量(MB),可配置阈值告警", label: "磁盘写入数据量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_DISK_WRITE_IO_TOTAL", scope: "quota", use: "storage", unit: "count", desc: "监控某个指定节点的磁盘写IO,可配置阈值告警", label: "磁盘写IO速率(Quota维度)（废弃）", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300], deprecated: true },
  { name: "QUOTA_DISK_WRITE_OPS", scope: "quota", use: "storage", unit: "count/s", desc: "指定Quota的磁盘写操作速率", label: "磁盘写操作速率(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_FS_FREE", scope: "quota", use: "storage", unit: "GiB", desc: "指定Quota的云盘剩余容量", label: "云盘剩余容量（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'k8s_system_data'], periods: [60, 300] },
  { name: "QUOTA_FS_TOTAL", scope: "quota", use: "storage", unit: "GiB", desc: "指定Quota的云盘总量", label: "云盘总量（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'k8s_system_data'], periods: [60, 300] },
  { name: "QUOTA_GPU_ACCELERATOR_DUTTY_UTIL", scope: "quota", use: "gpu", unit: "%", desc: "监控某个指定节点的GPU算力使用率,可配置阈值告警", label: "GPU算力使用率(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_GPU_ACCELERATOR_MEMORY_UTIL", scope: "quota", use: "gpu", unit: "%", desc: "监控某个指定节点的GPU显存使用率,可配置阈值告警", label: "GPU显存使用率(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_GPU_ACCELERATOR_OVERSOLD_REQUEST", scope: "quota", use: "watermark", unit: "count", desc: "指定Quota的闲时GPU申请量", label: "闲时GPU调度量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_GPU_ACCELERATOR_REQUEST", scope: "quota", use: "watermark", unit: "count", desc: "指定Quota的GPU调度量", label: "GPU调度量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_GPU_ACCELERATOR_REQUEST_RATE", scope: "quota", use: "watermark", unit: "%", desc: "指定Quota的GPU调度率", label: "GPU调度率(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_GPU_ACCELERATOR_TOTAL", scope: "quota", use: "watermark", unit: "count", desc: "指定Quota的GPU总量", label: "GPU总量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_GPU_MEMORY_ALLOCATED", scope: "quota", use: "watermark", unit: "GiB", desc: "指定Quota GPU显存总量", label: "GPU显存调度量（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_GPU_OFU_USED", scope: "quota", use: "gpu", unit: "%", desc: "指定Quota的OFU监控指标用量", label: "OFU用量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_GPU_POWER_USAGE", scope: "quota", use: "gpu", unit: "W", desc: "监控某个指定节点的GPU设备功耗(Wh),可配置阈值告警", label: "GPU设备功耗(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_GPU_SM_UTIL", scope: "quota", use: "gpu", unit: "%", desc: "监控某个指定QUOTA的GPU SM设备使用率", label: "GPU SM设备使用率（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_GPU_TEMPERATURE", scope: "quota", use: "gpu", unit: "℃", desc: "监控某个指定节点的GPU设备温度,可配置阈值告警", label: "GPU温度(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_MEMORY_OVERSOLD_REQUEST", scope: "quota", use: "watermark", unit: "GiB", desc: "指定Quota的闲时内存申请量", label: "闲时内存调度量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_MEMORY_REQUEST", scope: "quota", use: "watermark", unit: "GiB", desc: "指定Quota的内存调度量", label: "内存调度量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_MEMORY_REQUEST_RATE", scope: "quota", use: "watermark", unit: "%", desc: "指定Quota的内存调度率", label: "内存调度率(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_MEMORY_TOTAL", scope: "quota", use: "watermark", unit: "GiB", desc: "指定Quota的内存总量", label: "内存总量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_MEMORY_UTIL", scope: "quota", use: "memory", unit: "%", desc: "监控某个指定节点的内存使用百分比,可配置阈值告警", label: "内存使用率(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_NETWORK_RECEVICE_BYTES_TOTAL", scope: "quota", use: "network", unit: "MiB", desc: "监控某个指定节点的网络接收数据量(MB),可配置阈值告警", label: "网络接收数据量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_NETWORK_TRANSMIT_BYTES_TOTAL", scope: "quota", use: "network", unit: "MiB", desc: "监控某个指定节点的网络发送数据量(MB),可配置阈值告警", label: "网络发送数据量(Quota维度)", dimensions: ['userId', 'regionId', 'quotaId'], periods: [60, 300] },
  { name: "QUOTA_USER_CPU_SUBMIT", scope: "quota", use: "user", unit: "core", desc: "指定Quota中用户提交的CPU资源量（包含子Quota）", label: "用户提交CPU总量（包含子Quota）（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'subUserId'], periods: [600, 3600] },
  { name: "QUOTA_USER_CPU_SUBMIT_SELF", scope: "quota", use: "user", unit: "core", desc: "指定Quota中用户提交的CPU资源量", label: "用户提交CPU总量（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'subUserId'], periods: [600, 3600] },
  { name: "QUOTA_USER_CPU_UTIL", scope: "quota", use: "user", unit: "%", desc: "指定Quota的CPU使用百分比（包含子Quota）", label: "用户CPU使用率（包含子Quota）（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'subUserId'], periods: [60, 300] },
  { name: "QUOTA_USER_CPU_UTIL_SELF", scope: "quota", use: "user", unit: "%", desc: "指定Quota的CPU使用百分比", label: "用户CPU使用率（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'subUserId'], periods: [60, 300] },
  { name: "QUOTA_USER_GPU_ACCELERATOR_DUTTY_UTIL", scope: "quota", use: "user", unit: "%", desc: "指定Quota的GPU算力使用百分比（包含子Quota）", label: "用户GPU使用率（包含子Quota）（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'subUserId'], periods: [60, 300] },
  { name: "QUOTA_USER_GPU_ACCELERATOR_DUTTY_UTIL_SELF", scope: "quota", use: "user", unit: "%", desc: "指定Quota的GPU算力使用百分比", label: "用户GPU使用率（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'subUserId'], periods: [60, 300] },
  { name: "QUOTA_USER_GPU_SUBMIT", scope: "quota", use: "user", unit: "count", desc: "指定Quota中用户提交的GPU资源量（包含子Quota）", label: "用户提交GPU总量（包含子Quota）（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'subUserId'], periods: [600, 3600] },
  { name: "QUOTA_USER_GPU_SUBMIT_SELF", scope: "quota", use: "user", unit: "count", desc: "指定Quota中用户提交的GPU资源量", label: "用户提交GPU总量（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'subUserId'], periods: [600, 3600] },
  { name: "QUOTA_USER_MEMORY_SUBMIT", scope: "quota", use: "user", unit: "GiB", desc: "指定Quota中用户提交的内存资源量（包含子Quota）", label: "用户提交内存总量（包含子Quota）（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'subUserId'], periods: [600, 3600] },
  { name: "QUOTA_USER_MEMORY_SUBMIT_SELF", scope: "quota", use: "user", unit: "GiB", desc: "指定Quota中用户提交的内存资源量", label: "用户提交内存总量（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'subUserId'], periods: [600, 3600] },
  { name: "QUOTA_USER_MEMORY_UTIL", scope: "quota", use: "user", unit: "%", desc: "指定Quota的内存使用百分比（包含子Quota）", label: "用户内存使用率（包含子Quota）（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'subUserId'], periods: [60, 300] },
  { name: "QUOTA_USER_MEMORY_UTIL_SELF", scope: "quota", use: "user", unit: "%", desc: "指定Quota的内存使用百分比", label: "用户内存使用率（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'subUserId'], periods: [60, 300] },
  { name: "QUOTA_WORKLOAD_COUNT", scope: "quota", use: "workload", unit: "count", desc: "指定Quota中用户提交的任务数（包含子Quota）", label: "任务数量（包含子Quota）（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'workloadType'], periods: [600, 3600] },
  { name: "QUOTA_WORKLOAD_COUNT_SELF", scope: "quota", use: "workload", unit: "count", desc: "指定Quota中用户提交的任务数", label: "任务数量（Quota维度）", dimensions: ['userId', 'regionId', 'quotaId', 'workloadType'], periods: [600, 3600] },
];

/** 指标总数（断言/文档里用，避免各处硬编码 88） */
export const METRIC_COUNT = METRIC_CATALOG.length;

/** 名称 → 条目 */
const METRICS_BY_NAME = new Map(METRIC_CATALOG.map((m) => [m.name, m]));

/** 全部指标名（顺序与 METRIC_CATALOG 一致） */
export const METRIC_NAMES = METRIC_CATALOG.map((m) => m.name);

/** 尺度标签 */
const SCOPE_LABELS = {
  quota: '配额',
  node: '节点',
  card: '卡',
  hypernode: '超节点',
};

/** 用途标签：分组顺序即文档里的展示顺序 */
const USE_LABELS = {
  watermark: '水位（调度量 / 容量 / 调度率）',
  gpu: 'GPU 算力与硬件',
  cpu: 'CPU',
  memory: '内存',
  storage: '磁盘与云盘',
  network: '网络',
  interconnect: 'NVLink 互联',
  user: '用户 / 子配额维度',
  workload: '任务数',
  inventory: '节点与超节点存量',
  other: '其他',
};

const byScope = (scope) => METRIC_CATALOG.filter((m) => m.scope === scope);
const byUse = (use) => METRIC_CATALOG.filter((m) => m.use === use);

/**
 * 按尺度的四大分组 —— 页面上一屏基本就是这四块。
 *
 * 每个指标在 METRIC_CATALOG 与 METRIC_GROUPS 里是同一个对象引用，
 * 所以 `METRIC_GROUPS[0].items[0] === findMetric('QUOTA_CPU_...')` 成立，不会出现两份数据。
 */
export const METRIC_GROUPS = Object.entries(SCOPE_LABELS).map(([scope, group]) => {
  const items = byScope(scope);
  return { group, scope, count: items.length, items };
});

/**
 * 按用途的分组 —— 「这张卡在空转吗」「这台机器是不是过热」这类问题按这个找指标。
 *
 * 只导出非空的组：不同账号/区域开通的指标可能有差异，空组不该出现在页面上。
 */
export const METRIC_USE_GROUPS = Object.entries(USE_LABELS)
  .map(([use, group]) => {
    const items = byUse(use);
    return { group, use, count: items.length, items };
  })
  .filter((g) => g.count > 0);

/**
 * 云监控自己会补的维度（userId 由签名身份决定，regionId 由 endpoint 决定），
 * 拼 Dimensions 时不需要传。
 */
export const IMPLICIT_DIMENSIONS = ['userId', 'regionId'];

/** 查一条指标；没有返回 undefined（不要抛错，调用方常常是在遍历一堆候选名） */
export function findMetric(name) {
  return METRICS_BY_NAME.get(String(name));
}

/** 某指标支持的维度键（副本，防止调用方改到字典） */
export function dimensionsOf(name) {
  return [...(findMetric(name)?.dimensions ?? [])];
}

/** 某指标真正需要调用方提供的维度（去掉 userId / regionId） */
export function requiredDimensionsOf(name) {
  return dimensionsOf(name).filter((d) => !IMPLICIT_DIMENSIONS.includes(d));
}

/**
 * 按指标名拼 Dimensions 对象：只保留该指标支持的键，值为 undefined / '' 的键丢掉。
 *
 * 多传的键（比如对 `QUOTA_*` 传 nodeId）会被静默丢弃 —— 云监控对多余的维度不报错、
 * 只是返回空数据，那种空最难查，所以在本地就拦掉。
 *
 * @param {string} name 指标名
 * @param {Record<string, any>} values 候选维度值，如 { quotaId, nodeId, gpu }
 * @returns {Record<string, string>}
 */
export function buildDimensions(name, values = {}) {
  const out = {};
  for (const key of requiredDimensionsOf(name)) {
    const v = values[key];
    if (v === undefined || v === null || v === '') continue;
    out[key] = String(v);
  }
  return out;
}

/** 按尺度取指标（'quota' | 'node' | 'card' | 'hypernode'） */
export function metricsOfScope(scope) {
  return byScope(scope);
}

/** 按用途取指标（见 USE_LABELS 的键） */
export function metricsOfUse(use) {
  return byUse(use);
}

/** 该指标是否被官方标了「废弃」—— 新代码不要用 */
export function isDeprecated(name) {
  return Boolean(findMetric(name)?.deprecated);
}
