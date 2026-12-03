/**
 * server/demo/fixtures-pai.js —— 云服务（阿里云 PAI）演示数据
 *
 * 三条约束（与其它 fixture 一致，见 fixtures.js 顶部）：
 *   1. 形状与真实路由响应逐字段对齐（server/routes/cloud.js 的 /state、/reserve、/waste）
 *   2. 纯常量 + 纯函数：不联网、不读文件、不 import
 *   3. 确定性：时间从 DEMO_NOW 派生，同一函数多次调用 deepEqual
 *
 * 数据视角：一个真实的训练账号（乌兰察布 · 灵骏 96 卡 / 6 节点），
 * **故意保留故障**——这正是演示的价值：让人看到「浪费长什么样」。
 *   · 5 个实例整天没算过一次（1440/1440 分钟 0%），合计 21 卡
 *   · 3 个训练任务排队，最小需求 8 卡而单节点凑不出
 *   · 1 个实例配置了闲置自动停止但阈值形同虚设（1440 分钟才停）
 */

/** 演示数据的「当下」：固定值，保证同一函数多次调用结果一致 */
export const PAI_DEMO_NOW = '2026-11-26T02:11:00.000Z';   // = 北京时间 10:11

/** 配额水位（对应控制台「资源配额」下拉） */
export const PAI_DEMO_QUOTAS = [
  {
    quotaName: '灵骏智算-ai_pai_quota', quotaId: 'quota-default',
    gpuUsed: 90, gpuTotal: 96,
    cpuUsed: 854, cpuTotal: 1104,
    memUsedGiB: 8612, memTotalGiB: 10800,
  },
  {
    quotaName: '灵骏智算-Experiment', quotaId: 'quota-test-b',
    gpuUsed: 5, gpuTotal: 8,
    cpuUsed: 60, cpuTotal: 96,
    memUsedGiB: 1000, memTotalGiB: 1600,
  },
  {
    quotaName: '通用计算-Inference-L20', quotaId: 'quota-test-l20',
    gpuUsed: 4, gpuTotal: 8,
    cpuUsed: 48, cpuTotal: 128,
    memUsedGiB: 460, memTotalGiB: 1024,
  },
  {
    quotaName: '通用计算-CPU-Data-Processing', quotaId: 'quota-test-cpu',
    gpuUsed: 0, gpuTotal: 0,
    cpuUsed: 24, cpuTotal: 48,
    memUsedGiB: 48, memTotalGiB: 96,
  },
];

/** 6 台灵骏节点（ai_pai_quota），字段与控制台节点表一致 */
export const PAI_DEMO_NODES = [
  { node: 'lingjdemo0000-mgr6w8wbycmc5iyn-0', gpuType: 'GP7V', gpuUsed: 16, gpuAvailable: 16, gpuTotal: 16, cpuUsed: 160, cpuTotal: 184, memUsedGiB: 1339, memTotalGiB: 1800, tasks: 4, instances: 4 },
  { node: 'lingjdemo0000-mgr6w8wbjhai9h41-0', gpuType: 'GP7V', gpuUsed: 16, gpuAvailable: 16, gpuTotal: 16, cpuUsed: 160, cpuTotal: 184, memUsedGiB: 1200, memTotalGiB: 1800, tasks: 1, instances: 1 },
  { node: 'lingjdemo0000-mgl5qvbe885koid7-0', gpuType: 'GP7V', gpuUsed: 14, gpuAvailable: 16, gpuTotal: 16, cpuUsed: 102, cpuTotal: 184, memUsedGiB: 1345, memTotalGiB: 1800, tasks: 6, instances: 6 },
  { node: 'lingjdemo0000-mgl5qvbe09xq8x0t-0', gpuType: 'GP7V', gpuUsed: 16, gpuAvailable: 16, gpuTotal: 16, cpuUsed: 160, cpuTotal: 184, memUsedGiB: 1600, memTotalGiB: 1800, tasks: 1, instances: 1 },
  { node: 'lingjdemo0000-mg1yz91qicimbsg8-0', gpuType: 'GP7V', gpuUsed: 12, gpuAvailable: 16, gpuTotal: 16, cpuUsed: 156, cpuTotal: 184, memUsedGiB: 1224, memTotalGiB: 1800, tasks: 3, instances: 3 },
  { node: 'lingjdemo0000-mg1yz91qibbq2vz7-0', gpuType: 'GP7V', gpuUsed: 16, gpuAvailable: 16, gpuTotal: 16, cpuUsed: 116, cpuTotal: 184, memUsedGiB: 1192, memTotalGiB: 1800, tasks: 3, instances: 3 },
];

/** 18 个实例；idleMinutes 是过去 24 小时的「全零分钟数」 */
export const PAI_DEMO_INSTANCES = [
  { instanceId: 'dsw-7gcttfynhtzlw1sx95', type: 'DSW', name: 'AICAD img2cad', quotaId: 'quota-default', status: '运行中', cards: 4, cpuCores: 80, memGiB: 800, idleMinutes: 1440, node: 'lingjdemo0000-mg1yz91qicimbsg8-0' },
  { instanceId: 'dsw-m982339nwq5h7pbcn8', type: 'DSW', name: 'AICAD inference', quotaId: 'quota-default', status: '运行中', cards: 8, cpuCores: 40, memGiB: 200, idleMinutes: 1440, node: 'lingjdemo0000-mgl5qvbe885koid7-0' },
  { instanceId: 'dsw-sg7pbxhmgns2sfamq6', type: 'DSW', name: 'htc-test', quotaId: 'quota-default', status: '运行中', cards: 1, cpuCores: 10, memGiB: 100, idleMinutes: 1440, node: 'lingjdemo0000-mgl5qvbe885koid7-0' },
  { instanceId: 'dsw-3nhs16q1l6zw04495j', type: 'DSW', name: 'AICAD Benchmark', quotaId: 'quota-test-b', status: '运行中', cards: 4, cpuCores: 48, memGiB: 800, idleMinutes: 1440, node: '' },
  { instanceId: 'dsw-pso2ckxcmpqa8z3oo7', type: 'DSW', name: 'Text2cad infer', quotaId: 'quota-test-l20', status: '运行中', cards: 4, cpuCores: 48, memGiB: 460, idleMinutes: 1440, node: '' },
  { instanceId: 'dsw-1qzipjcdo1nhdjorug', type: 'DSW', name: 'AICAD-img2cad-train-1', quotaId: 'quota-default', status: '运行中', cards: 4, cpuCores: 40, memGiB: 400, idleMinutes: 899, node: 'lingjdemo0000-mgr6w8wbycmc5iyn-0' },
  { instanceId: 'dsw-7st8lquuq83ssosu47', type: 'DSW', name: 'draft2cad_jzy', quotaId: 'quota-default', status: '运行中', cards: 4, cpuCores: 32, memGiB: 512, idleMinutes: 428, node: 'lingjdemo0000-mgr6w8wbycmc5iyn-0' },
  { instanceId: 'dsw-q8gsoyhqvaceqjlgsc', type: 'DSW', name: 'draft2cad_jzy-2', quotaId: 'quota-default', status: '运行中', cards: 2, cpuCores: 16, memGiB: 128, idleMinutes: 1328, node: 'lingjdemo0000-mgl5qvbe09xq8x0t-0' },
  { instanceId: 'dsw-a03r7vzg0t0yof6vr4', type: 'DSW', name: 'AICAD-img2cad-train-1', quotaId: 'quota-default', status: '运行中', cards: 0, cpuCores: 4, memGiB: 24, idleMinutes: 0, node: 'lingjdemo0000-mgr6w8wbjhai9h41-0' },
  { instanceId: 'dsw-x9u40t1jdofedoo984', type: 'DSW', name: 'img2cad_lijiahao_gpt', quotaId: 'quota-default', status: '运行中', cards: 1, cpuCores: 16, memGiB: 200, idleMinutes: 1429, node: 'lingjdemo0000-mg1yz91qicimbsg8-0' },
  { instanceId: 'dsw-fz1la0njs0qg1os6p2', type: 'DSW', name: 'img2cad-helper', quotaId: 'quota-default', status: '运行中', cards: 1, cpuCores: 8, memGiB: 120, idleMinutes: 1360, node: 'lingjdemo0000-mg1yz91qibbq2vz7-0' },
  { instanceId: 'dsw-6xiqrxgcxbhqugr8se', type: 'DSW', name: 'debug', quotaId: 'quota-default', status: '运行中', cards: 1, cpuCores: 12, memGiB: 200, idleMinutes: 5, node: 'lingjdemo0000-mg1yz91qibbq2vz7-0' },
  { instanceId: 'dlc8nrkzv0sx4iqw', type: 'DLC', name: 'rule-query-gspo', quotaId: 'quota-default', status: '运行中', cards: 16, cpuCores: 160, memGiB: 1600, idleMinutes: 594, node: 'lingjdemo0000-mgl5qvbe885koid7-0' },
  // 32 卡任务跨两台节点，不挂单节点（挂单节点会让「可释放」计算出物理上不可能的结果）
  { instanceId: 'dlcp6ivwrq5drz42', type: 'DLC', name: 'Qwen3.5 4B SFT', quotaId: 'quota-default', status: '运行中', cards: 32, cpuCores: 320, memGiB: 3200, idleMinutes: 0, node: '' },
  { instanceId: 'dlcar6t57la5a47l', type: 'DLC', name: 'Point2CAD SFT033', quotaId: 'quota-default', status: '运行中', cards: 8, cpuCores: 60, memGiB: 600, idleMinutes: 0, node: 'lingjdemo0000-mgl5qvbe09xq8x0t-0' },
  { instanceId: 'dlc11imryjhl7uxm', type: 'DLC', name: 'Point2CAD CON037', quotaId: 'quota-default', status: '运行中', cards: 4, cpuCores: 40, memGiB: 400, idleMinutes: 0, node: 'lingjdemo0000-mg1yz91qicimbsg8-0' },
  { instanceId: 'dsw-iaqoxde3g85m50p2ht', type: 'DSW', name: 'CPU 预处理测试', quotaId: 'quota-test-cpu', status: '运行中', cards: 0, cpuCores: 24, memGiB: 48, idleMinutes: 0, node: '' },
  { instanceId: 'dsw-2ltmii81p7oyz0z0gj', type: 'DSW', name: 'GU100 调试', quotaId: 'quota-test-b', status: '运行中', cards: 1, cpuCores: 12, memGiB: 200, idleMinutes: 1437, node: '' },
];

/** 排队任务（队列顺序 = 数组顺序） */
export const PAI_DEMO_QUEUE = [
  { taskId: 'dlc18lqgp7lboyro', name: 'Qwen3.5 4B SFT', needCards: 32, needCpu: 320, needMemGiB: 3600, waitingSince: '2026-11-24T01:45:00.000Z' },
  { taskId: 'dlc1fxnmdns18rul', name: 'wlv94-sft-8gpu-serial', needCards: 8, needCpu: 80, needMemGiB: 800, waitingSince: '2026-11-25T03:38:00.000Z' },
  { taskId: 'dlc1r1mtxny5xo66', name: 'Point2CAD SFT035', needCards: 16, needCpu: 100, needMemGiB: 1000, waitingSince: '2026-11-25T04:26:00.000Z' },
];

/** 与 /api/cloud/aliyun/state 同形状 */
export function demoPaiState() {
  return {
    at: PAI_DEMO_NOW,
    quotas: PAI_DEMO_QUOTAS.map((q) => ({ ...q })),
    nodes: PAI_DEMO_NODES.map((n) => ({ ...n })),
    instances: PAI_DEMO_INSTANCES.map((i) => ({ ...i })),
    warnings: [],
    skippedLines: 0,
  };
}

/**
 * 演示用的「实时利用率」快照（与 /api/cloud/aliyun/live 同形状）。
 *
 * 数字与报告一致：90 张已分配里 21 张一次都没算，配额利用率 55.5%。
 * 每节点的利用率故意拉开差距 —— 演示时一眼能看出「同一配额下差异 3 倍」这件事。
 */
export function demoLiveSnapshot() {
  const nodes = [
    { nodeId: 'lingjdemo0000-mgr6w8wbycmc5iyn-0', allocatedCards: 16, sampledCards: 16, zeroUtilCards: 0, avgUtilization: 91.3 },
    { nodeId: 'lingjdemo0000-mgr6w8wbjhai9h41-0', allocatedCards: 16, sampledCards: 16, zeroUtilCards: 0, avgUtilization: 99.5 },
    { nodeId: 'lingjdemo0000-mgl5qvbe885koid7-0', allocatedCards: 14, sampledCards: 14, zeroUtilCards: 9, avgUtilization: 18.7 },
    { nodeId: 'lingjdemo0000-mgl5qvbe09xq8x0t-0', allocatedCards: 16, sampledCards: 16, zeroUtilCards: 8, avgUtilization: 12.4 },
    { nodeId: 'lingjdemo0000-mg1yz91qicimbsg8-0', allocatedCards: 12, sampledCards: 12, zeroUtilCards: 4, avgUtilization: 44.5 },
    { nodeId: 'lingjdemo0000-mg1yz91qibbq2vz7-0', allocatedCards: 16, sampledCards: 16, zeroUtilCards: 0, avgUtilization: 76.8 },
  ];
  return {
    ok: true,
    source: 'cms',
    credential: { accessKeyIdMasked: 'DEMO***', isSts: false },
    quotaId: 'quota-default',
    regionId: 'cn-wulanchabu',
    window: { startTime: '2026-11-25 02:11:00', endTime: '2026-11-26 02:11:00', period: 300 },
    allocatedCards: 90,
    totalCards: 96,
    utilizationPercent: 55.5,
    summary: {
      nodeCount: 6, allocatedCardsSum: 90,
      sampledCards: 90, zeroUtilCards: 21, zeroUtilRatio: 23.3,
    },
    nodes,
    cards: [],
    waste: { zeroUtilCards: 21, effectiveIdleCards: 40.1 },
    errors: [],
    cached: false,
  };
}
