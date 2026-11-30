# 更新日志

本项目自 2026-11 开源。版本号按 [语义化版本](https://semver.org/lang/zh-CN/)：
功能新增抬次版本号，只有修的抬补丁号。

---

## v1.7.9 — 2026-11-30

路线图里「近期」的两项，都完成并真机验证。

### #1 连接池水位接入健康检查与容量告警

`db/index.js` 的 `getDbInfo()` 早就算出了 `total/idle/waiting/max`，但只有 `/api/db/info` 用到 ——
容量告警只看内存和磁盘。池打满时接口全部卡在「等连接」上，而 CPU / 内存 / 磁盘都正常，
运维只能看到「服务没挂但不响应」，排查方向会从错误的地方开始。

- 新告警类型 `kind: 'pool'`：排队比例 ≥ 阈值（默认 20%）→ warning；池满或排队 ≥50% → critical
- `waiting = 0` 一律不告警（请求都拿到了连接）；`max` 缺失/0/非数字直接跳过（不除零）
- 池是进程级，**不受按设备阈值覆盖影响**
- 新设置键 `capacityAlertPoolWaitPercent`（1–100，默认 20）
- `/api/health` 新增 `dbPool` 字段（SQLite 下为 `null`，不是 0）
- 弹窗用 Database 图标区分

243 实测：`dbPool: {total: 3, idle: 3, waiting: 0, max: 10}`，与 `/api/db/info` 一致。

### #7 监控趋势落库与长窗口回读

`monitorHistory` 是内存数组：上限 1000 点 × 每 30s ≈ 8.3 小时，**重启即失**。
而 `server/tsdb/` 一整套（store / promql / retention）早就在跑，只是只写自身指标。

- `startMonitor` 每轮同时写一份 `systemStatsToSamples` 到 TSDB（不 await，失败只 warn 一次）
- 新增 `server/tsdb/history.js`：多序列按时间戳对齐成 history 形状
  - 最新在前；缺失指标留 `undefined` 而不是 0（填 0 会在曲线上画假归零尖峰）
  - 同时间戳多序列取**最大**（最满的那块盘才有意义）
  - `network` 是 counter（`*_total`），相邻点差分得 bytes/s；首点跳过、回绕（dv<0）跳过
- `/api/monitor/history?range=7d` 走 TSDB；不传 range 保持原行为（读内存，零额外开销）；
  TSDB 空/抛错**回退内存数组**（不能让前端显示「历史没了」）

243 实测：`?range=1h` 返回 `disk` 为数字（49.08）来自 TSDB，内存数组那条仍是数组形状。

### 三个只有真机才暴露的问题（都已修）

这三处值得单独记，因为单测全绿时它们都没被发现：

1. **写入形状错**：`startMonitor` 把简化后的 history 形状（`cpu` 是数字）喂给
   `systemStatsToSamples`，而它读 `cpu.cores` —— cpu/disk 全部产不出样本，只有 3 个 memory 样本落库。
   实测修前 3 个样本 / 修后 15 个。
2. **字段名错**：`store.queryRange` 输出 `{ ts, value }`，转换函数读的是 `{ t, v }`，
   每个点都被判成非法值过滤掉。现兼容两种。
3. **查询方式错**：用 `metricName: undefined` 全表扫时按 `ts_series.id` 取前 2000 行，
   被 `:5m_avg/:5m_max` 降采样序列占满（243 上几千个），趋势指标一条读不到。
   改为按指标名逐个查。

教训：**消费别人输出的函数，测试夹具要取自真实输出**，否则夹具和实现共享同一个错误假设。

### 验证

- 全量 **4792 通过 + 1 跳过**（225 文件）；server/client lint 0；build ✅
- 新增用例 40 条（池告警 11 / 趋势转换 15 / history 接口 6 / 其他）
- 真机：池水位字段、`?range=1h` 走 TSDB、内存数组不受影响

## v1.7.8 — 2026-11-30

### 打包脚本：构建前检查 Docker 虚拟磁盘

2026-11-29 连续两次打包失败，报错是 `npm install ... exit code 1/228`，真因却是
**Docker Desktop 虚拟磁盘 58.4G 写满**（宿主还有 234G，宿主 `df` 完全看不出来）。

`deploy/scripts/make-packages.sh` 现在：

- 构建前用**容器内 `df`** 读可用空间（阈值 `DOCKER_MIN_FREE_MB`，默认 10240）；
- 不足时给中文提示 + 三条处理路径（`docker builder prune -af` / 删不用的镜像 / 调大 Disk image size），
  并明说「空间不足时 docker build 会失败在容器内的 npm install，报 exit 1 且与真因无关」；
- `--prune`：构建前自动清构建缓存与悬空镜像；
- 构建失败时额外打印磁盘现状，避免再对着 `exit 1` 猜。

4 条不变量断言（`tests/deploy-scripts.test.ts`）钉住：检查必须存在且在构建之前、用容器内 df、
提示里必须含真因与处理路径、`--prune` 可用。

## v1.7.7 — 2026-11-29

v1.7.6 UAT 报告（14 条）里的 9 条修复，3 个并行代理按文件所有权切分。剩下 2 条（UAT-05 分析历史落库、UAT-09 时间格式）需要产品决策，未动。

### 数据可信度（P1）

- **UAT-01 内存口径**：`used = total - available`（原 `total - free` 把可回收的 page cache 算成已用）。
  243 上从 **94.7% → 71.0%**（125.56G 总 / 36.4G available）；本机 99.2% → 25.2%。
  `available` 缺失/为 0/NaN 时回退旧口径并标 `basis: 'legacy'`（`available: null` 而不是 0，避免前端读成「无可用内存」）。
  响应体新增 `available` / `cached` / `basis`；容量告警用未四舍五入的原始值判定（避免 90.04 被舍成 90.0 漏报）。
- **同步统一另外 3 处旧口径**（它们会和新卡片打架）：`startMonitor` 写的历史曲线、AI 工具 `local_system_stats`（并把
  `basis` 一起给模型，否则它会拿 94.7% 去建议清内存）、`tsdb/self-metrics` 的 `free`/`available` 语义（新增
  `openlog_memory_available_bytes` 与 `openlog_memory_basis{basis}`）；demo fixture 同步。
- **UAT-02 状态徽章不再是写死的「系统正常」**：三态（正常/降级/异常）+ unknown，来源是 `capacityAlerts` 与 `/api/health`。
  **401/403 识别为「需登录、无健康字段」→ 绝不判成异常**；不新增 `/api/monitor/stats` 请求（顶栏仍是唯一采样点）。

### 误操作与可读性（P2）

- **UAT-03** 停止/重启容器加二次确认，文案写清后果（「监控将中断，直到手动启动」/「期间约 5-10 秒不可用」）；
  `start` 不确认（恢复方向）；与既有删除确认同一口径。
- **UAT-04** 日志正文 ANSI 清洗（**展示层**，不动入库字节）：默认剥成纯文本，「显示颜色」开关走彩色渲染（过 DOMPurify），偏好存 localStorage 默认关。
- **UAT-06** 镜像名 / sha256 补 `title`，展开行新增完整镜像名 + 容器 ID + 状态。
- **UAT-07** 161 个 20×20 复选框补 `aria-label="选择容器 xxx"` + `aria-pressed`（触控尺寸与移动端「⋯」菜单另开任务）。

### 一致性（P3）

- **UAT-08 单位**：`formatBytes` 除数一直是 1024 却标 `KB/MB/GB` → 统一 `KiB/MiB/GiB/TiB`。
  涉及 `apiMetrics` / `dbMetrics` / `Monitor` / `Dashboard` / `imageAttach` 五处实现（原报告只看到前两处）。
- **UAT-10 双按钮语义**：「我知道了」= 全局时长（默认 60 分钟），「稍后提醒」= `min(15, 全局)`（默认 15 分钟），按钮 `title` 写明。
- **UAT-12 对比度**：`DockerRow` 里**承载信息**的 `text-dark-600` → `dark-400`（镜像名、状态、链路证据、空态文案）；
  装饰性（边框、底纹）与 `dark-700` 的时间戳刻意不动。

### 未修（需决策）

| 编号 | 问题 | 两个方向 |
|---|---|---|
| UAT-05 | 「分析历史」重启清零，`analysis_records` 是死表（有表有函数、无调用点） | A 落库（表已就绪，需定保留策略与默认开关）／B 改名「本次运行」+ 明示不持久 |
| UAT-09 | 日志时间列无年份、正文时区混用 | A 列头标时区 + 悬停完整 ISO（零配置）／B 设置项「本地/UTC」 |

### 验证

- 全量 **4756 通过 + 1 跳过**（222 文件）；server/client lint 0/0；build ✅
- 新增用例 77 条（内存口径 19 / 徽章+确认+行可访问性 20 / ANSI+单位+双按钮 38）
- 顺带同步 8 处既有断言（单位改名与响应体新增字段）

## v1.7.6 — 2026-11-29

外部复核（N1 / N2）两条：都是**代码问题**，不是硬件因素。

### N1 分析队列没有上限（真缺陷）

`enqueueAnalysis` 的 30s 防抖只挡「同一条消息」，互异 ERROR 会**全部入队**；而单条分析要调一次模型
（243 实测吞吐 0.5–1.2 条/分钟）。产得比消得快时队列只涨不落：50 行互异 ERROR 就是 +50，
786 条要排 11–26 小时，期间内存一直被 message 全文占着。

更糟的是 `GET /api/analysis/status` 早就有，但**前端从未消费** —— 积压对用户完全不可见，
只能靠 `docker logs` 里那句「待处理: 58」猜。

修法：

- 每源队列上限 `ANALYSIS_QUEUE_MAX`（默认 200，`OPENLOG_ANALYSIS_QUEUE_MAX` 可调）；
  满了丢**最旧**的一条（新错误通常更相关），累计 `dropped`；
- 丢弃日志按「首次 + 每 50 条」打一次，避免刷屏式 ERROR 把日志自己淹掉；
- `/api/analysis/status` 增加 `totalDropped` 与 `capacity`（`capacity: null` 表示没注入，不谎报 0）；
- 「分析历史」页新增队列状态条：`分析队列：N / 200 条待分析`，`dropped > 0` 时变琥珀色并显示
  「已丢弃 M 条（队列满，最旧的先丢）」—— 这样「少分析了几条」不再是黑盒；
- demo fixture 同步 `dropped` / `totalDropped` / `capacity`，演示模式不炸。

### N2 `/api/infra/services` 的 400 不在 OpenAPI 里（文档全局现象）

`server/openapi.js` 从**运行时路由栈**自动生成，每个 operation 硬编码 `responses: { 200 }` ——
所以「只声明 200」不是 infra 特有，是**所有接口**都缺错误码。而 `routes/infra.js` 的
「没有可用的 Kubernetes 集群」返回 400 是显式设计分支（不是异常）。

修法：生成器统一挂 `COMMON_ERROR_RESPONSES`（400/401/403/404/500），一次覆盖全部 operation，
并在注释里写清「具体某条路由是否真的会返回某个码，以该路由实现为准」—— 自动生成拿不到逐路由的响应集，
与其假装精确，不如声明公共契约。

### 顺带修的两处测试脆弱

- `demo-runtime.test.js` 对 `/api/analysis/status` 用 `toEqual` 严格匹配响应体，新增字段就红 → 改 `toMatchObject`；
- `refactor.test.js` 的「注入名必须在 index.js 顶层有定义」不认 `export const`，把 `ANALYSIS_QUEUE_MAX` 判成未定义 → 正则补 `export` 前缀。

### 验证

- 全量 **4679 通过 + 1 跳过**（214 文件）；server/client lint 0/0；build ✅
- 新增 4 条用例：status 暴露 pending/running/dropped/capacity、缺 dropped 字段按 0、无容量注入为 null、
  demo fixture 同形状

## v1.7.5 — 2026-11-29

两项产品向能力 + 一处接线缺口。两个并行代理按文件所有权切分。

### 日志页「跳到最早」

内存缓冲最多 1 万条，之前只能一路点「加载更多」翻到最早。现在有「跳到最早」按钮：
`offset = max(0, total - PAGE_SIZE)`，**整体替换**而不是追加，并与「重置」共用同一个代际（不新造机制）。

三个必须提的细节：

- 跳转前先 `clearSearchTimer()` —— 否则 300ms 后的防抖会把列表重置回 `offset=0`，表现为「点了跳到最早、闪一下又回最新」；
- 加载更多在飞时仍可跳（代际会作废旧响应），跳转在飞时按钮禁用；
- 接口不返回 `total` 时用「已加载条数」估算并 clamp 到 ≥0，避免又发 `offset=0` 原地打转。

到最早后「加载更多」不渲染、尾注显示「已到最早（共 N 条）」，点「刷新」回最新。

### 容量告警按设备覆盖阈值

新设置键 `capacityAlertOverrides`：`{ "local": { "memoryPercent": 95 }, "remote:<id>": { "diskPercent": 85 } }`，键与
`monitorDeviceKey()` 同口径，值是可选字段（缺省回落全局 1–100）。

动机：243 上内存常年 95%（125G 物理机跑满），全局 90% 对它是天天刷；一台 24G 开发机 95% 才是真危险。全局阈值只能在「太吵」和「太晚」之间二选一。

- 判定：`resolveThresholdsForDevice()` 逐字段回落，每条告警新增 `memoryThreshold` / `diskThreshold` / `thresholdSource`('device'|'global') / `deviceKey`，原字段形状不变；
- schema：`object` + `valueFields`，未知子键 400、越界 400、空壳 `{"local":{}}` 不落库；
- UI：设置页「按设备覆盖」区块（本机 + 远程设备 + 手动输入 deviceKey），输入非法只给行内提示、不提交；失焦/回车才落地（避免输入 95 时先把 9 存进去）；
- 弹窗：显示「生效阈值：内存 95%（本机覆盖）」，来源区分本机/远程/全局。

### 接线缺口：远程设备的覆盖之前是死的

容量告警原先只在**本机路径**产生（`/api/monitor/stats` 的采集处）。`/api/remote/servers/:id/stats` 与 stats-scheduler 从不判定 ——
于是 `capacityAlertOverrides['remote:<id>']` 只是「存得住、校验得住、UI 可编辑」，永远不会真的告警或静默。

现在 `routes/remote.js` 的 stats 返回前补上同一套判定（`capacityAlerts` + `capacityThresholds` 与 `/api/monitor/stats` 同形状），
判定失败只 warn、不挡 stats（监控页首要需求是看到数字）。远程内存的三种历史格式（数字 / 字符串 / 对象）都能算。

### 验证

- 全量 **4675 通过 + 1 跳过**（213 文件）；server/client lint 0/0；build ✅
- 新增用例 12 条（跳到最早 7 / 远程容量告警 5），另有代理新增的容量覆盖用例 36+12+7 等
- 远程容量告警的 5 条覆盖：全局阈值告警 / `remote:<id>` 覆盖生效 / `local` 覆盖不影响远程 / 离线不编造 / 旧字符串格式

## v1.7.4 — 2026-11-29

清理 v1.7.3 留下的两条取舍，并修一个在这一轮里由我自己引入的回归。

### `generate-sample` 恢复副作用（不再「只写内存」）

v1.7.3 为了避开 O(n²) 的逐条 `unshift` 让批量路径绕过了 `saveLog`，副作用也一起丢了：
合成日志既不入 `log_persistence`，也不进 ERROR 自动分析队列 —— 用它验证持久化链路会看不到任何效果。

现在把「内存写入」和「副作用」解耦：

- `server/index.js` 抽出 `afterLogAppended(log, source, settings)`（持久化 + 自动分析两段判据），
  新增 `saveLogBatch(entries, source)` 逐条走同一套判据；`saveLog` 改为 `unshift` + `afterLogAppended`；
- `routes/logs.js` 的 `generate-sample` 保持一次性 `bulkPrependLogs`（O(n)），
  之后调一次注入的 `saveLogBatch`（来源标成 `演示数据`，合成 ERROR 能被区分）；
- 副作用失败只 `console.warn`，不把演示接口打成 500（数据已经进了内存缓冲）；
- `saveLogBatch` 是**可选注入**，不传时行为与 v1.7.3 完全一致（老调用方/测试无需改）。

### docker 启停路由：死代码清掉 + 两条被吞掉的操作恢复

`POST /api/docker/:sourceId/:containerId/:op` 的通用路由注册在 5 条专用路由**之前**，
所以那 5 条（start/stop/restart/pause/unpause）永远不可达。清理时发现两个真问题：

1. **`pause` / `unpause` 只由那 5 条不可达路由提供** —— 通用路由的 `switch` 里没有这两个分支，
   等于这两个操作从未真正可用。现已补进 `switch`。
2. **`DELETE /api/docker/:sourceId/:containerId` 也在同一段里** —— 它靠**方法**区分，不受通用路由影响，
   是「删除容器」的唯一入口。清理死代码时被我一并删掉，导致删除功能 404（被 `error-contract-docker-skills`
   的用例当场抓到）。现已恢复，并保留 `runDockerOp` 里 404/500 的细分（`DOCKER_REMOVE_FAILED`）。

### 验证

- 全量 **4603 通过 + 1 跳过**（208 文件）；server/client lint 0/0；build ✅
- 新增用例 3 条（`saveLogBatch` 注入/抛错/未注入三种路径）
- 回归被测试当场拦下：`docker*.test.js + error-contract-docker-skills` 137 通过（含 `DELETE` 404 形状与 `DOCKER_REMOVE_FAILED`）

## v1.7.3 — 2026-11-29

v1.7.2 结余的 5 条全部处理完（82 处 5xx 契约 + 3 条深度项），**6 个并行代理**按文件所有权切分。

### 错误契约：82 处 5xx 从「底层英文 + 无 code」收敛到统一形状

路由内自捕获的 5xx 绕过了全局中间件，直接把 `err.message`（甚至英文原文）回前端且没有 `code`。现在全部收敛为
`{ error: '<中文业务描述>', code: '<PREFIX>_<WHAT>', detail?: string }`：

| 文件 | 处数 | 前缀 |
|---|---|---|
| `routes/remote.js` / `gpu.js` | 32 | `REMOTE_*` / `GPU_*` |
| `routes/infra.js` / `monitor.js` | 19 | `INFRA_*` / `MONITOR_*` |
| `routes/docker.js` / `skills.js` | 20 | `DOCKER_*` / `SKILLS_*` |
| `routes/logs.js` / `chat.js` / `assistant-memory.js` | 9 | `LOGS_*` / `CHAT_*` / `MEMORY_*` |
| `routes/k8s*.js` | 5 处 sendError + 中间件 | `K8S_*` |
| `server/index.js` | 1 | `SERVER_DB_NOT_READY` |

约定：状态码不变；`detail` 只放 `errorMessage(err)` 摘要（压单行、≤200 字、**不含 stack**）；`error` 只放中文业务描述；
既有业务 code（`CAPACITY_INSUFFICIENT` / `NOT_MANAGED` / `SNAPSHOT_OUT_OF_RANGE` / `GATE_FAILED` 等）**一个没改**；
4xx 参数校验保持原 `{ error, errors[] }` 形状；`k8s-ops` 的路由级中间件补 `INVALID_JSON` / `PAYLOAD_TOO_LARGE`。

### streamLevels 设置化（入流与弹窗彻底分离）

- 新键 `containerLogStreamLevels`（默认 `['ERROR','FATAL','WARN']`），与「弹窗级别」`containerLogWatchLevels`（默认 `['ERROR','FATAL']`）互不引用。
- 关键坑：`ContainerLogWatcher` 对空 `streamLevels` 的兜底是**回落到 toast 等级** —— 归一化后返回 `[]` 会让入流级别被弹窗级别污染。
  `resolveContainerLogStreamLevels` 显式保证「永不为空」，watcher 的空兜底走不到。
- 写侧 400（schema 校验器复用 `levelArray`）、读侧同时归一化（settings.json 被手改脏也不炸）。
- 前端补齐：`types.ts` 加两个键、`Settings.tsx` 的 PUT 白名单加两键（**不加则界面改了也不下发**）、
  `ContainerMonitorSection.tsx` 抽出可复用的 `LevelPicker`，巡检/弹窗/入流三处共用同一套渲染。

### `generate-sample` 的写放大

`count=1000` 原来逐条 `saveLog`（每次 unshift 搬 1 万元素 ≈ 1e7 次移动）+ 1000 次同步广播。改为：
一次算完 → `bulkPrependLogs()`（reverse+concat+slice，1 次 O(n) 写）→ `broadcastLogShards()`（每片 50，首片同步、其余 `setImmediate` 让出）。
`saveLog` **0 次**、广播仍 1000 条（单条 `{type:'log'}` 格式不变，前端无需改）。

### 远程 CPU 口径同源

远程也走 `utils/monitorSnapshot` 共享快照：顶栏发布、Dashboard 消费，**远程 `/stats` 请求数 2 → 1**。
设备切换判据统一为 `deviceKey === 当前设备 && sampledAt > 0`，否则三张卡显示「—」（不再是 `0.0%` 或上一台设备的数字）。
`payload` 类型收敛为 `unknown`（原 `as unknown as MonitorStatsResponse` 强转，等于把类型风险推到运行时）。

### 其他修复

- `InfraPanel` / `DiffPreview` 去掉前端重复前缀：服务端 error 现在自带「执行失败」「回滚失败」，前端再拼会显示成「执行失败：执行失败」。
- `containerLogWatchLevels` 补进 `defaultSettings`；`saveLog` 接 `normalizeStoredLevels`（存量脏级别自愈）。

### 已知取舍（显式记录）

- **`generate-sample` 不再经 `saveLog`**：合成日志不进 `log_persistence` 库、也不触发 ERROR 自动分析队列。演示接口语义上更合适（合成数据不该污染真实分析），但如果有人用它验证持久化链路，会看不到效果。
- `docker` 的 `POST /:source/:container/start|stop` 专用路由被前面的通用 `:op` 路由先匹配（**既有路由顺序问题**，非本次引入），所以这些操作返回 `DOCKER_OPERATION_FAILED` 而不是细分的 `DOCKER_START_FAILED`。
- k8s 相关 5xx 的 `error` 保留了上游英文原文（既有测试断言 `error` 含 `ECONNREFUSED` / `i/o timeout`），只在无中文时补中文前缀；4xx 未加 `code`。

### 验证

- 全量 **4600 通过 + 1 跳过**（208 文件）；server/client lint 0/0；build ✅
- 新增用例 **116 条**（remote+gpu 36 / infra 16 / docker+skills 22 / logs+chat+k8s 17 / streamLevels 13 / generate-sample 扩展 9 / 远程同源 4，另有 3 条既有断言按新契约调整）

## v1.7.2 — 2026-11-29

v1.7.1 结余的 7 条（P2-3 / P2-4 / P2-6 / P3-1 / P3-4 / P3-5 / P3-8）全部修完。**4 个并行代理**按文件所有权切分，零冲突合并。

### 安全与契约

- **P2-3 安全响应头**：`X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: no-referrer`、
  `X-XSS-Protection: 0`、`Content-Security-Policy`，`app.disable('x-powered-by')`。
  HSTS **只在 `req.secure` 或 `X-Forwarded-Proto=https` 时下发** —— tailnet 是 http，无条件下发会把浏览器永久锁死在 https。
  安全头在**错误路径上也会补**（`express.json` 位于中间件之前，body-parser 的 400/413 原本会绕过所有头，这是修掉的顺序缺陷）。
  CSP 逐条核过源码：无外部脚本、样式全部自源或内联、WS 同源、图片只有 data URL、markdown 渲染器已剥掉 `<img>`；
  唯一额外放行是 `client/index.html` 里的 Google Fonts（删掉不影响功能，只会退回系统字体）。
- **P2-6 错误契约**：统一错误中间件 —— `/api/*` 与 `/ws` 一律 JSON `{ error, code, detail? }`；
  `entity.parse.failed` → 400 `INVALID_JSON`（不再返回 HTML 400）、`entity.too.large` → 413、`encoding.unsupported` → 415、
  `request.aborted` → 400、429 → `RATE_LIMITED`、5xx → 固定「服务器内部错误」且 stack/SQL 只进日志；
  未知 API → 404 `NOT_FOUND`（带 METHOD + path）；非 API 路径 `next(err)` 交回默认处理器，SPA 深链不被截断。
- **P2-4 设置写入 schema**：30 个设置键的类型/范围/枚举白名单，`__proto__`/`constructor`/`prototype` 在 7 种层级（含数组元素、嵌套对象、深两层）一律 400；
  未知键 400；**整体拒绝**（部分合法 + 部分非法 → 全不写），避免「响应 success 但配置少半边」的静默失效；
  合并改为 `Object.assign(Object.create(null), …)` + 白名单显式赋值；顺带修掉 `containerLogWatchLevels` 漏在副作用矩阵外的 bug。
  另加「缺登记就红」的完整性测试：以后新增 `defaultSettings` 键忘了登记 schema，PUT 会 400 且测试失败。

### 日志与界面

- **P3-1 巡检日志进日志流**：`container-log-watch` 新增 `onStreamLog` 回调与 `streamLevels`，`index.js` 接线到 `saveLog()` + `broadcast()`；
  去重键 = `容器 + 消息指纹 + 行 sha1`，TTL 30 分钟、上限 500 条 —— 巡检每 5s 拉同一批 ERROR，**同一条只入流一次**。
  默认 `ERROR/FATAL/WARN` 入流、仍只有 `ERROR/FATAL` 弹窗（243 的 197 条 WARN/ERROR 终于能在日志页看到，且不刷 toast）。
  `persistLogRecord` 的 `source_type`/`source_name` 改为跟随日志记录（容器日志不再被标成文件源）。
- **P3-4 `generate-sample` 支持 `count`**：body 优先、query 兜底，严格整数判定（`parseInt('5abc')` 不再被当成 5），
  1–1000 生效、>1000 截断并返回 `truncated: true` + `requested: n`，非法回退随机 5–14。顺手排查同文件其它接口，无同类问题。
- **P3-8 日志分页**：`PAGE_SIZE=100` + 「加载更多」；WS 实时行独立成 `liveLogs`（cap 500）渲染在顶部，
  **实时插入不改变 offset 语义**；`generation + seq` 双校验丢弃过期响应；到底显示「已到末尾（共 N 条）」。
- **P3-5 CPU 口径同源**：顶栏（`GlobalStatusBar`）成为本机 `/api/monitor/stats` 的唯一生产者，仪表盘消费同一份快照
  （`useSyncExternalStore` 单例 store），`sampledAt` 就是「同一次采样」的断言 key；本机 stats 请求量减半。

### 接线与清理（本次一并完成）

- `saveLog` 接 `normalizeStoredLevels`：243 上已被写成小写/非法级别的 `logPersistenceLevels` 现在会归一、丢非法项、回退默认三级，
  不再因为 `includes()` 匹配不上而静默一条不落（存量脏数据自愈）。
- `containerLogWatchLevels` 补进 `defaultSettings`（此前只被 `||` 兜底读，schema 与副作用矩阵都覆盖不到）。
- 把 P3-5 的共享 store 从 `GlobalStatusBar.tsx` 拆到 `utils/monitorSnapshot.ts`：组件文件只导出组件，
  消除 4 条 `react-refresh/only-export-components` 告警；`MonitorStatsResponse` 类型一并迁移（去掉 `utils ← components` 反向依赖）。
- 修一处自己引入的 flaky：`ai-shell` 心跳测试用 45ms 睡眠只够触发 2 次 10ms 心跳，全量并行时会漂成 1 次；
  改为 150ms，断言仍只要求 ≥2。

### 未做（下版）

| 项 | 说明 |
|---|---|
| `routes/**` 68 处 `res.status(500).json({ error: err.message })` | 仍会把底层英文错误直接回前端且无 `code`；要 100% 统一得逐路由改，跨 20+ 文件 |
| `routes/k8s-ops.js:725` 路由级错误中间件 | 先于全局中间件接管 parse 错误，缺 `code: 'INVALID_JSON'` |
| `streamLevels` 硬编码 | 容器日志入流级别固定为 `ERROR/FATAL/WARN`，未做成设置项（避免动 schema 白名单） |
| `generate-sample count=1000` | 逐条 `saveLog` + 1000 次 WS 广播是明显写放大；建议批量写或把上限降到 500 |
| 远程设备 CPU 口径 | P3-5 只让**本机**同源；远程仍是顶栏与 Dashboard 各解析一次 |

### 验证

- 全量 **4484 通过 + 1 跳过**（202 文件）；server/client lint 0/0；build ✅
- 新增用例 121 条（安全头 11 / 错误契约 10 / 巡检入流 16 / 设置 schema 62 / 分页 6 / CPU 同源 3 / generate-sample 13）

## v1.7.1 — 2026-11-29

243 生产测试报告（`openlog-243-测试报告.md`，20 条有效缺陷）的修复版。**7 项由 6 个并行代理同时完成**，逐条对应报告编号。

### P0（阻断）——日志主链路不丢数据

- **P0-1 多行追加只采最后一行**：`readLastLine` → `readFromOffset`（按字节扫 `\n`，末尾半行不消费、偏移停在字符边界）+
  `drainFromOffset`（单轮 4MB / 5000 行 / 8 轮追平突发，剩余留给下一事件，偏移安全不重复）+ `readInitialSegment`
  （`add` 事件读已有内容，末尾回看 2MB/500 行）+ `unlink` 清理偏移。一次追加 3 行 → 入库 3 条；突发 200 行 → 200 条。
- **P0-2 持久化外键静默失败**：启动与迁移时幂等播种 `machines(id='default')`（SQLite/PG/MySQL 三方言），
  文件源不再伪造不存在的 machine；失败改为**可见**（`/api/health.logPersistence`：ok/failedCount/lastError/retryInMs），
  30s 退避且只在「由好变坏」时 warn 一次。真机症状「`/api/logs/history` 恒为 0」消除。

### P1

- **P1-1 参数未校验**：新增 `intParam()`，覆盖 `/api/logs/history`（limit/offset）、`/api/logs`、`startDate/endDate`、
  `DELETE /api/logs/history` 的 `maxAgeDays`（负数不再把 cutoff 推到未来清空整表）。`limit=abc` 不再 500。
- **P1-2 限流**：键改为 `token:<sha256 前 16 位>`（不存明文），无 token 才回退 IP；`/api/auth/token`、`/api/health`、
  非 `/api` 静态资源**豁免**；429 补 `Retry-After` / `X-RateLimit-Limit` / `X-RateLimit-Remaining`，文案改中文。
- **P1-3 搜索在实时模式无效**：`search`/`levelFilter` 变化 → 300ms 防抖自动请求（实时/手动都生效），
  请求期间保留旧列表 + 顶部进度条 + 「筛选中…」；WS 推送行本地匹配；UI 明示「仅过滤最近 200 条」。
- **P1-4 远程指标解析错位**：不再用远端 awk 猜列，把 `/proc/net/dev` 原文搬回 JS 解析；网卡名正确（过滤 tunl0/gre0/ip6tnl0），
  `rx`/`tx` 改为 **bytes/s**（按 serverId 次数差，5 分钟 TTL，<250ms 密集采样不覆盖基线），首次为 `null`；
  `cpu.cores` 用 `mpstat -P ALL`，无 sysstat 退化两次 `/proc/stat` 差分。

### P2

- **P2-1 `/api/monitor/stats` 无缓存**：TTL 3s + 单飞 + 失败 500ms 短退避 + LRU 32 键，响应体逐字节不变，
  新增 `X-Cache: hit|miss`。实测 50 并发 **5913ms → 16ms**（热缓存）。
- **P2-2 静态资源零压缩**：挂 `compression()`（threshold 1KB），**SSE 端点显式排除**（`/api/chat`、`/api/logs/stream`、`/ws`）——
  SSE 被缓冲会让助手从逐字输出退化成「生成完才出现」。
- **P2-5 远程服务器新增无校验**：`name`/`host`/`username` 必填、`port` 1–65535，400 + 字段级中文原因；
  POST/PUT 响应均脱敏（此前 POST 会回明文 password）。
- **P2-7 TSDB `count(*)` 全表扫**：PG 用 `pg_class.reltuples`、SQLite 用 `max(rowid)`、MySQL 用 `information_schema`；
  `min/max` 改 `ORDER BY ts_ms LIMIT 1`；TTL 45s + 单飞 + prune 失效；新增 `estimated` 字段。实测 **5.467ms → 0.003ms**。
- **P2-8 巡检日志无归并**：消息模板化（时间戳/UUID/十六进制/IPv4/数字 → 占位符）取指纹，首次即报、窗口内只累计，
  下次上报带 `suppressed: N`；500 条指纹 LRU。真机 24h 的 195 条重复噪音会收成 4 条 + 计数。

### P3

- **P3-2 无法确认线上版本**：新增 `/api/version`（version/commit/node/startedAt/uptime），`/api/health` 追加 `version`/`commit`。
- **P3-6 容量告警每次进页面都弹**：真凶不是组件 state，而是「恢复即遗忘」的 `pruneSnoozes`（一次坏轮询就删记录）+
  localStorage 静默失败。改为 v2 指纹抑制层（v1 纯函数保留作迁移基线）：去掉恢复即遗忘、恶化（级别↑或 +2pp）10 分钟后可再弹、
  记录损坏/存储不可写时降级内存、最多 20 条 LRU。
- **P3-7 容器无 HEALTHCHECK**：`deploy.sh`（含回滚路径）/`install.sh`/`compose.offline.yml`/`load-image.sh`/`MANUAL.md` 五处补齐；
  判据是 **status < 500 而非 200** —— 开鉴权时 `/api/health` 返回 401 属正常，判成 unhealthy 会让实例被反复重启。
- **P3-3 可访问性**：`<html lang="zh-CN">`；settings 下 44 个表单控件补中文 `aria-label`；7 个图标按钮补 label；
  新增会读穿 JSX 括号的扫描测试防回退。

### 未修（下一版）

| 编号 | 问题 | 原因 |
|---|---|---|
| P2-3 | 缺安全响应头、`X-Powered-By` 泄漏 | 需引入 `helmet` 并评估 CSP 对现有内联样式的影响 |
| P2-4 | 设置写入无键白名单/类型校验 | 涉及全部设置项 schema，需要一轮专门设计 |
| P2-6 | 错误契约不一致（HTML 400 / 英文 429） | 与 P2-3/P2-4 同批做统一错误中间件 |
| P3-1 | 容器巡检日志不进「日志流」页面 | 需要把巡检事件接入 logs 流，与 P0-1 采集链路耦合 |
| P3-4 | `generate-sample` 忽略 `count` | 演示用接口，优先级低 |
| P3-5 | 顶栏 CPU 与卡片口径不同 | 两处采样时刻不同，属展示口径问题 |
| P3-8 | 日志页无分页（固定 200 条） | 与 P1-3 同页，留待分页设计 |

### 已知限制（本轮引入或暴露）

- 远程采集耗时 +≈1s（`mpstat 1 1` 的 1 秒窗口；无 sysstat 时退化为 sleep 0.5s 的 `/proc/stat` 差分）。30s 调度 × 并发 16 台时需关注，建议下版改为「有 sysstat 才取逐核」。
- `network` 数组现在返回**所有物理网卡**（此前只返回第一块）；前端按 `slice(0,2)` 消费不受影响，其它消费方需知悉。
- 无名磁盘告警仍用 `disk:#<index>` 作为 key（`server/capacity-alerts.js:90`），两轮之间盘顺序变化会被当成新告警；需服务端改用设备序列/挂载点 hash。
- 日志首段采集上限 2MB/500 行（挂载 10GB 历史日志时不全部入库，超出部分不丢、等下次追加继续）。
- MySQL/Postgres 的播种 SQL 只做了形状断言（本机无实例），SQLite 路径是真实执行验证的。

### 验证

- 全量 **4363 通过 + 1 跳过**（195 文件）；server/client lint 0/0；build ✅
- 新增用例 187 条（P0-1/P0-2/P1-2 共 35、P1-1/P1-3 共 28、P1-4/P2-5/P2-1 共 60、P2-7 共 24、P2-8/P3-3/P3-7 共 40、P3-6 共 48、gzip/version 5，另有既有用例修正）
- 修复一处测试脆弱：`tests/deploy-scripts.test.ts` 把注释行里的 `docker inspect openlog` 当成命令断言，已排除注释

## v1.7.0 — 2026-11-29

自 v1.6.0 起 29 个提交。三块：K8s 观测与写操作、AI Infra 的「容量/足迹」判断力与回滚正确性、
以及 AI Shell 与助手正文的可读性。

只读监控的行为与响应形状一律不变，这一批是**增量**：GPU 使用率的实际值、调度策略与超卖、
以及默认关闭的写操作。

### 新增

- **GPU 使用率**（`GET /api/k8s/clusters/:id/usage`）：节点注解给出「分配了多少」，
  HAMi 调度器指标（`hami_container_device_utilization_ratio` + 每卡显存）给出「实际用了多少」，
  两者对照渲染在「GPU 分配」卡片下方。利用率一律是 0..100 的百分比，不是 0..1 的比例。
  指标抓不到（没部署 vgpu-monitor / `/metrics` 不可达 / RBAC 不足）时返回
  `{ available: false, reason }`，卡片显示这个原因而不是一排 0，其它卡片照常工作。
- **调度策略与超卖**（`GET /api/k8s/clusters/:id/policy`）：`nodeSchedulerPolicy` /
  `deviceSchedulerPolicy`（binpack / spread）与 `overcommit`（1 = 不超卖），
  每一项都带 `source`（`configmap` / `scheduler-args` / `default` / `none`）——
  从活的 ConfigMap / 调度器启动参数读到的值，不会被当成 HAMi 默认值。读不到就显示「未知」。
- **Warning 聚合**（`GET /api/k8s/clusters/:id/warning-digest?window=1h`）：把 `type=Warning`
  事件按 reason 归并成「次数 + 最后出现时间」，反复出现的 BackOff 是一行而不是四十条。
  `POST /api/k8s/clusters/:id/warning-digest/ack { reason }` 确认一组；确认状态只存在进程内存里，
  不写集群、不写库、不动 settings。
- **写操作（默认关闭）**：
  - `POST /api/k8s/clusters/:id/workloads/:ns/:kind/:name/scale`，body `{ replicas }`
  - `POST /api/k8s/clusters/:id/workloads/:ns/:kind/:name/restart`（打 `restartedAt` 注解做滚动重启）
  - `DELETE /api/k8s/clusters/:id/pods/:ns/:name`（优雅删除，30s 宽限期，不做 force delete）

  `kind` 只接受 `deployments` / `statefulsets`。没有 `OPENLOG_K8S_WRITE=1` 时三条一律
  `403 { error: '写操作未启用（设置 OPENLOG_K8S_WRITE=1 后生效）', readOnly: true }`；
  每次成功的写操作返回 `{ ok: true, auditId }` 并落一条审计记录（含改动前的副本数，
  「2 → 5」比「→ 5」可追溯得多）。
- **Pod 表操作列**：行内可以直接删 Pod；只有当服务端下发了 owner 且能确定是
  Deployment / StatefulSet 时才出现「重启」「扩缩容」。owner 推不出来（裸 Pod / static pod，
  或 Pod 的 owner 是 ReplicaSet 而无法可靠反推 Deployment 名）就只显示删除，**不猜** ——
  猜错会把重启打到别的工作负载上。操作单元格拦掉 click / keydown 冒泡，
  点操作不会顺带把该 Pod 的日志抽屉打开。
- **路由挂载容错**：`server/index.js` 用动态 import + try/catch 挂载 4 个新路由模块
  （usage / alerts / ops / policy），任何一个模块缺失、导出不对或工厂抛错，
  都只打一行 `[K8s] … 未挂载` 的 warn 然后继续启动，只读监控不受影响。

### 运维提示

- 演示模式（`OPENLOG_DEMO=1`）：写操作一律 `409`，读接口返回 fixture 或空态，不触达真实集群。
- 要用写操作，除了 `OPENLOG_K8S_WRITE=1` 还需要集群侧权限：`deploy/k8s/rbac.yaml`
  的 operator 变体（scale 子资源 patch、pods delete）。只读 ServiceAccount 继续够用于其它能力。
- 前端顺序：节点表 → GPU 分配 → GPU 使用率 → 调度策略 → Pod 表 → Warning 事件。

### 助手正文统一 MarkdownBody（深色表格排版）

工具调用卡片没问题，丑的是正文。根因不在模型，在排版层：

- **表格完全没样式** —— 助手最常输出的就是表格（节点表、配额表、清理清单），
  之前只有 `[&_code]`/`[&_h2]` 这几条零散 arbitrary variants，`table/thead/th/td` 一条都没有；
- **`prose-invert` 是空类** —— 它来自 `@tailwindcss/typography`，本项目没装这个插件；
- **三套渲染实现**：Assistant 内联 `marked`、`AIAnalysisToast` 手写正则（连表格都不支持）、
  `docker/utils.renderMarkdown`，各配一套散装类名，同一个助手在三处长得不一样。

现在收敛成一套：

| 层 | 文件 | 职责 |
|---|---|---|
| 解析 | `client/src/utils/markdown.ts` | 全站唯一入口（marked gfm + DOMPurify，异常回退转义纯文本） |
| 容器 | `client/src/components/MarkdownBody.tsx` | 只加 `.markdown-body`，不带任何内联样式 |
| 排版 | `client/src/index.css` | `.markdown-body` 完整深色规则：标题层级、列表、引用、分割线、链接、行内码、代码块（内层 code 不叠样式）、表格（深色表头 / 单元格边框 / 斑马纹 / 悬停高亮 / 表头 nowrap） |
| 调用方 | Assistant、AIAnalysisToast、Docker BatchAnalysis、DiagnosisPanel | 一律 `<MarkdownBody text={...} />` |

测试：结构 3 条（表格四件套、标题/列表/代码块/引用/链接、空文本）、净化 3 条
（script/事件属性、`javascript:` 链接、表格内的脚本）、样式回归 3 条
（`.markdown-body` 是否覆盖表格四件套、`pre code` 是否清掉行内样式、Assistant 里
**不允许再出现 `prose-invert`**）；全量 **4123 通过 + 1 跳过**。

### AI Shell：长命令心跳 + 只读进程替换不再误判 + progress 补文案

真机实测（243 / Strata）暴露的三个体验问题，全部修掉并复验：

1. **长命令没有心跳**：`du -sh /*` 实测 31.9s，界面只有「执行中…」一动不动，用户会以为卡死。
   现在每 `COMMAND_HEARTBEAT_MS`（15s）推一条 `command_progress{step,elapsedMs,command}`，
   前端显示「执行中（已运行 15s）」；`command_done` 后定时器立即清除。
   真机复验：`sleep 20 && date` 在 16.5s 收到心跳，21.6s 结束，结束后无多余心跳。
2. **只读组合被误判 `write`**：`diff - <(uname -a)` 里的 `<( )` 既不是重定向也不是普通参数，
   首 token 是 `diff`（只读），但内部命令完全没被检查 —— `autoRun=false` 时会弹确认框打断只读任务。
   现在按 shell 语义处理：`<( )` 递归判定内部命令（全只读才放行）、`>( )` 直接判 `write`、
   括号不配对保守判 `write`、嵌套超过 4 层拒绝；顺带补齐白名单（`diff`/`cmp`/`comm`/`ping`/`dig`/`pgrep` 等）。
   真机复验：`uname -a && uname -a | diff - <(uname -a)` → `RUN(read)`，不再弹确认。
3. **`progress` 事件 `message` 为空**：界面会渲染成空行。服务端补「第 N 步完成：<命令>」，
   前端补兜底文案与 `data-testid="aishell-progress-note"`。

测试：`ai-shell.test.js` 43 条（新增进程替换 6 条 + 心跳 2 条）、`aishell-elapsed.test.ts` 3 条；
全量 **4114 通过 + 1 跳过**，lint 0/0，build ✅。

### /usage 在 243 真机从 16s 降到 0.09s（P50）

部署到 243 后第一版还是 16–17s，拆开看不是代理的锅：apiserver proxy 0.14s、`nvidia-smi` 两段
0.17s，慢在两块「锦上添花」的采集：

1. **MFU 冷采样**：发现引擎端点 + 隔 2s 取两次差分，实测一次 15s+；本机节点能匹配到 SSH
   服务器记录，所以每次都真跑。→ 改成**后台采样 + 当帧返回上次结果**（按 serverId 节流 15s），
   遥测不再阻塞页面。
2. **不可达节点反复赔预算**：node2 只有 Tailscale IP，从容器里连不通，每次请求都要等一个
   1.5s 超时。→ GPU 采集超时进 **60s 冷却**，失败也写负缓存；MFU 超时进 60s 冷却。

另外两块采集从串行改并行（串行是两份预算相加）。

真机（243，HAMi + 4090/5090）`/api/k8s/clusters/:id/usage` 连续 6 次：
**0.30 / 0.09 / 0.09 / 0.24 / 1.91 / 0.10s** —— 0.09s 是常态，1.9s 那次是 60s 冷却到期后
重试不可达节点的代价（已知项，进一步做法是把重试也放后台）。

### HAMi 指标改走 apiserver 代理：`/usage` 5.1s → 0.2s

跨网部署下 `http://<podIP>:9395/metrics` 不可达（podIP 只在集群网络内），接口稳定多等
一个 SYN 超时：实测 5.13 / 5.48 / 5.16s。现在优先走
`/api/v1/namespaces/kube-system/pods/<name>:9395/proxy/metrics`（走 kubeconfig 那条连接，
跨网可用），`getText` 不可用或 RBAC 缺 `pods/proxy` 时才回落 podIP。返回值新增
`transport`（`apiserver` / `podip`）与 `proxyError`，排障一眼看得出走的哪条路。

实测同一接口：**0.16 / 0.18 / 0.24 / 0.46s**。

### 算力实测进容量预检：并列口径 + TTL/单飞/超时降级

- `collectNodeGpuUsageCached`：TTL 3s、并发单飞、超时降级（默认 800ms）。超时这一帧立刻返回，
  在飞的那条跑完写缓存，下一帧命中 —— 采集成本实测：`nvidia-smi` 0.03–0.07s、同机 SSH 0.28s、
  跨网 0.45–0.5s，贵在连接不在查询。
- `preview` 的 `placement` 新增实测对照：`candidates[].measuredMaxFreeMiB` +
  `placement.measured.{nodes,timedOut,fromCache}`，`/infra` 容量表并列「单卡剩余（分配）」与
  「实测剩余（SMI）」。**不改 `fits`**（HAMi 调度只认分配口径），差异写进 `warnings`。
- `makeGpuMemReader` 不再自带一套 csv 正则：改调 `gpu.js#buildRemoteGPUPayload`，
  与 `/gpu`、`/k8s` 的进程级显存解析同源。
- 实测：preview 0.17–0.27s（无 SSH 目标）/ 0.51–0.71s（SSH 不可达，走降级），无 800ms 卡顿。

### 真机演练挖出两个回滚缺陷（243 / infra-test）

按 `docs/INFRA.md` §6.2 在 243（RTX 4090 + 5090、HAMi）跑写入演练，全链路 7 步都绿了，
但「回滚到上一版」走出来的结果是 **Deployment/Service 被删光、配额没回来**。两个独立缺陷：

1. **`version` 语义错位**：UI 传的是历史版本号（`回滚到 v3`），服务端当成
   「往回退 3 份快照」。定义到 v4、快照 4 份时正好落到「首次创建前」的空快照 →
   `ok:true` + `delete:*`，用户以为回滚成功，实际把服务删了。
   现在 `version` = 目标定义版本号（服务端换算 `idx = current - version - 1`），
   `stepsBack` 保留「往回几份」的旧语义；目标 ≥ 当前返回 `409 ROLLBACK_TARGET_NOT_OLDER`。
2. **历史被覆盖**：`upsertService` 更新既有定义时写 `history: prev.history || []`，
   把 `apply` 刚追加的那条丢掉 —— 真机表现是「改了 4 版，历史里只有 1 条 create」，
   回滚面板上根本没有「回到哪一版」可选。改成新历史优先。

真机复验（同一集群、同一命名空间）：`2048 → 4096 → 回滚到上一版`，
`steps` 从 `delete:*` 变成 `restore:Deployment` + `restore:Service`，
集群里 `nvidia.com/gpumem` 回到 `2048`，Pod `Running / ready=true`，
HAMi 注解 `GPU-…,NVIDIA,2048,10:;`。

3. **回滚不记历史**：回滚成功后只返回 `steps`，不写定义也不追加历史 ——
   面板上的版本号与历史区一动不动，下一次选「回到上一版」的参照物还是回滚前的，
   能一路退到同一个快照。现在回滚成功会 `upsertService`（版本 +1）并追加
   `action: 'rollback'` 的历史条目（`note: 回滚到 vN`）。

新增 5 条服务端用例（`server/__tests__/infra-routes.test.js`）：目标版本取最新快照、
目标 ≥ 当前 409、`stepsBack` 兼容、`upsertService` 保留新历史、回滚写历史。

### AI Infra 面板：容量结论与流失的半成功

界面一直缺两块结论 —— 后端早就给了，前端没接：

1. **容量预检与模型足迹卡片**（`client/src/pages/infra/CapacityReport.tsx`）。
   `preview` 响应里一直有 `placement`（配额放得进卡吗）和 `footprint`（模型放得进配额吗），
   但 `normalizeGuardResult` 只取 `allowed / violations / diff / impact`，这两块被整块丢掉，
   于是「放不下」只能从 violations 里一条 `CAPACITY_INSUFFICIENT` 去猜。
   现在卡片直接给结论徽标、逐条理由、候选节点表（单卡剩余 / 落点后剩余 / 承载副本 / 是否参与判定）
   与碎片说明；足迹给三档（`fits` / `tight` / `insufficient`）+ 需要 / 配额 / 余量与分项。
   **三者口径**：没有结论显示「未验证」而不是「放得下」；`tight` 是琥珀不是绿；warnings 与 reasons 分开。
2. **网关注册的「半成功」**（`InfraPanel`）。`apply` 的 `gateway.ok:false` 意味着服务已经就绪、
   但外部访问不到（端口冲突 / reload 没打上 / 读不到 ConfigMap），审计里这条仍是 `ok:true`。
   之前面板只说「已执行 N 个步骤」，用户会以为上线成功；现在顶部给琥珀色提示写清原因与下一步。

### 文档与测试

- `docs/INFRA.md` §1 能力表按实际接线更正：9/10/12/13/14 行此前写着「暂无 UI 入口」「组件已就绪（未挂进面板）」，
  与代码不符（`CapacityReport` / `GateReport` / `AutoscaleFields` / `CachePlan` / `AuditList` 都已挂载）。
  速查表补上 `footprint` / `model-spec` / B1–B5 模块与面板四张卡的分工表。
- 新增 `client/src/pages/__tests__/infra-capacity.test.tsx`：19 条，覆盖
  「未知不折叠成放得下」「tight 不弱化成通过」「warnings 不混进 reasons」「半成功提示会消失」等错误形态。

### 运维助手：补 K8s/Infra 工具 + 修分发 bug（189s→25s）

真机实测驱动，三处修复：

1. **新增 4 个只读工具**：`k8s_clusters` / `k8s_overview` / `k8s_pods` / `infra_services`。
   此前问「集群有几个节点」，模型只能调 remote_servers + docker_list + remote_system_stats×3，
   189 秒还答的是 SSH 服务器而非 Kubernetes 节点。
2. **修 schema 放错文件的 bug**：这四个工具的 schema 一度被放进 `agent-tools.js` 的 `AGENT_TOOLS`，
   于是 `AGENT_TOOL_NAMES` 抢先分发、由不认识的执行器返回「未知 agent 工具」——
   表现为「工具可见、模型也在调、但一句答案都出不来」。schema 已移到 `ASSISTANT_TOOLS`，
   并加守卫测试断言它们**不在** `AGENT_TOOL_NAMES` 里。
3. **减少绕路**：系统提示词补工具清单与「K8s 问题用 k8s_*，不要用 remote_exec 跑 kubectl」；
   `remote_exec` 检测到 kubectl 时直接返回引导；只读工具结果按参数去重（无参工具忽略额外字段）；
   单集群时编造的 clusterId 自动兜底。

| 问题 | 改动前 | 改动后 |
|---|---|---|
| 集群有几个节点 | 189s / 19 次调用 / 答错对象 | **25s / 2 次调用 / 正确** |
| 有没有异常 Pod | 157s / 19 次调用 / 0 字正文 | **52s / 5 次调用 / 783 字结论** |

### lint 清零（318 → 0）

server 38 条、client 280 条全部处理完。清理过程中挖出一个**内容丢失的真 bug**：
`writeRemoteFile` / `uploadRemoteFile` 算了 base64 却没通过 stdin 交给远端，
远端 `base64.b64decode(sys.stdin.read())` 拿到 EOF → **写入 0 字节文件并返回 success**。
已修（`execCommand(cmd, { stdin: b64 })`）并补回归测试。

### 已知技术债（显式记录，不是"没有"）

- **190 处显式 `any`**：`@typescript-eslint/no-explicit-any` 在 client 配置里**显式关闭**，
  理由写在 `client/eslint.config.js`。190 行告警会让 lint 长期刷屏、真问题被淹没。
  收敛路径：① `api/client.ts` 响应边界用类型守卫收敛 → ② `catch (e: any)` 改
  `catch (e) + e instanceof Error`（35 处）→ ③ 回调参数从签名推导。估 2-3 天。
- **18 处 `react-hooks/exhaustive-deps`**：均为「只依赖 id/status 而非整个对象」的故意优化
  （依赖整个对象会每次 render 重跑 → 重复请求甚至死循环），逐条加带理由的 disable。
- **AMD / 昇腾适配器**：只有 fixture 验证，无硬件。
- **node2**：Ubuntu 18.04 / cgroup v1，k3s 停在 v1.30（skew）。


## v1.6.0 — 2026-11-26

AI Infra 从「能定义、能执行」补到「**能判断放不放得下**」：模型足迹预检、KV 精确计算、实测回填。

### 新增

- **模型足迹预检**（`server/infra/footprint.js`）：回答「模型放得进配额吗」——容量预检只回答
  「配额放得进卡」，两者是不同问题。按 `(权重 + 引擎开销 + KV) / gpu-memory-utilization` 估算，
  三档结论 `fits` / `tight`（放行但解释）/ `insufficient`（硬拦，给建议配额）。
  真机对账：同一个 32B-AWQ 模型，21504 MiB 与 23284 MiB 两档必须判"放不下"（实测分别 CUDA OOM 与
  KV cache 为负），28672 MiB 判"放得下"（实测进程占用 25076 MiB，估算误差 <4%）。
- **KV cache 精确计算**（`server/infra/model-spec.js`）：从 GGUF 头部 / HF `config.json` 读层数、
  KV 头数、head_dim、混合架构的全注意力层数、KV 压缩比与精度，按公式算而不是查经验表。
  真机 strata 模型：经验值 768 MiB vs 精确值 219 MiB（混合架构 48 层里只有 12 层全注意力 + GQA + int8）。
- **实测显存回填**：卸载型引擎（strata `--expert-cache`、llama.cpp mmap、vLLM `--cpu-offload-gb`）
  磁盘文件 ≠ 显存占用（63GB 文件实测只占 13.3 GiB）。跑一次基准把实测值回填成权重口径，
  之后预检的 `footprint.basis` 为 `measured`。
- **只保存定义不下发** / **删除定义**：前者让 bench 回填与"先想清楚再下发"可行；后者只删记录不动集群。
- `npm run verify`：一条命令跑完 CI 的四项检查，顺序一致、失败即停（支持 `--fast` / `--only=` / `--quiet`）。

### 修复（真机验证与 CI 暴露）

- 网关注册只接受「集群里真实存在且带 `managedBy=openlog-infra`」的服务 —— 防止残留定义把不存在的
  upstream 写进 nginx（那会导致网关 CrashLoop，本项目踩过 5916 条告警）。
- GGUF 解析三处：bool 类型（7）读取缺失、头部 512KB 不够（改 4MB + 自动翻倍）、数组未完整消费导致错位。
- 回填把压测输入长度当成服务上下文（64 tokens ≠ 引擎的 32768），会让足迹判断严重偏乐观。
- preview 用请求体而非已存定义，导致回填了却看不到效果。
- rollout 超时固定 120s 会误杀大模型（32B 冷启动实测 197s）→ 按 `model.sizeMiB` 推导。
- **门禁默认不拦 apply**（取证工具），但 UI 曾写「执行已禁用」而按钮其实可用 → 现在服务端支持
  `requireGate: true` 显式强制（无基准记录 409 `GATE_MISSING`、未通过 409 `GATE_FAILED`），
  前端拦截与文案也改成如实描述。
- **回滚忽略 `version`**：传 `version: 3` 实际只回退一步 → 现在按「往回第 N 份快照」取，
  越界返回 409 `SNAPSHOT_OUT_OF_RANGE`（不夹取，避免"成功但没到目标版本"）。
- **`replicas=0` 被校验拒绝** → 现在 0 合法（下线服务的干净方式）。
- `deploy/deploy.env.example` 补 `OPENLOG_K8S_WRITE` / `OPENLOG_K8S_INFRA` 两行。
- 白名单丢字段已踩四次（`autoscale` / `cache` / `sizeMiB`+`specPath` / `fileSizeMiB`）→ 加白名单完整性守卫测试。

### 真机验证（243，infra-test，业务零影响）

```
真实 32B vLLM   应用 7 步全绿 197s，配额实证 28672,40，推理回 "2"
基准对拍        TTFT p50 5.8ms、23.79 tok/s；推荐显存 +11% 需扩容、算力 -50% 可回收
实测回填        13330 MiB 回填后，同一配置从 insufficient（需 65743）翻转为 tight（需 13330）
```

## v1.5.0 — 2026-11-26

AI Infra 能力层：从「只看得到 / 只能扩缩容」到「定义服务 → 预检 → 执行 → 校验 → 回滚」的完整闭环，
并在真机上跑通全流程。

### 新增

- **模型服务定义**（ModelService）：模型路径/量化/上下文、引擎镜像、vGPU 配额、副本、亲和、端口、探针。
  校验 → 护栏（命名空间白名单、配额上限、归属标签、变更幅度）→ 渲染（Deployment + Service + HPA 可选）。
- **容量预检**：坚持 HAMi 单卡语义（跨卡拼显存必然调度失败），用真机 register + 当前分配算落点。
- **变更执行器**：guard → dry-run → snapshot → apply → rollout → **配额实证**（回读
  `hami.io/vgpu-devices-allocated`）→ endpoint，任一步失败自动回滚。
- **网关注册**：nginx stream 配置渲染 + 端口冲突预检 + 增量更新（只重写自己的区间）+ ConfigMap/reload。
- **变更审计**：13 字段、幂等指纹、环形 500 条、snapshot 只存 ref；审计失败不阻断运维。
- **弹性**：HPA 渲染 + vGPU 预算校验（超预算在保存期就报错）+ 冷却窗口 + 缩容一次只减 1。
- **模型缓存**：同节点多副本共享只读目录 / PVC-RWX 跨节点；每 Pod 各拷一份会明确告警（67GB×N 曾导致 DiskPressure）。
- **基准门禁**：TTFT p95 / 错误率 / 吞吐回归 / 推荐显存是否超卖；`docs/INFRA-BENCH.md` + `scripts/infra-bench-verify.mjs`。
- **加速卡抽象**：NVIDIA（HAMi 切分）/ AMD / Ascend / generic，上层零 `nvidia.com/*` 硬编码。

### 修复（真机验证暴露）

- `bench.js` 主循环用 `now()` 而非 `clockNow()` → `POST /api/infra/bench` 真机必然 500
  （测试都注入 now 所以测不出来）。
- `buildEndpoint('http://host:8000/v1')` 拼成 `/v1/v1/chat/completions`（必然 404）。
- `autoscale` / `cache` 不在校验白名单 → 被静默丢弃，HPA 与 PVC 缓存分支永远进不去。
- apply 传 `existing: null` 绕过归属校验 → 曾覆盖生产 Deployment（靠 rollout 超时后自动回滚恢复）；
  现在 apply/preview 都先读现状、fail closed，并有 5 条事故回归测试。
- 回滚：`ref.namespace` 缺失时静默跳过（表现为"回滚成功但没恢复"）；恢复时旧 resourceVersion 导致 409。
- 403 文案按路径猜动词，PATCH 被报成「缺少 GET 权限」，照着改 RBAC 会一直改不对。
- RBAC：补 create/delete（命名空间级 Role）+ services patch/update + operator services 读权限。

### 真机验证（243，infra-test 命名空间，业务零影响）

```
建服务      7 步全绿 5.9s，HAMi 注解实证 2048,10
改配额      2048→4096 patch 14.7s，注解变 4096,20
回滚        restore Deployment+Service，配额精确回到 2048,10
审计        3 条留痕（含一次失败），actor 与动作归类正确
```

## v1.4.0 — 2026-11-25

界面改版（K8s 手风琴、Pod 表不再横向溢出）+ 运维助手的三处真实卡顿修复 + 全站截图集。

### 新增

- **K8s 页改手风琴**：每个集群一行（名称 / apiserver / 连接状态 + 测试·编辑·删除），
  点开在下方内联展开全部信息。取代原来的左右分栏 —— 详情不再被压窄，Pod 表也不用横向滚动。
- **集群深链**：`/k8s?cluster=<id>` 直接展开指定集群（分享与排障用）。
- **运维助手进度反馈**：等待首字期间每 3 秒推「模型思考中…（已等待 Ns）」；
  等待人工确认时每 10 秒推「剩余 Ns，超时自动拒绝」。此前这两段等待界面完全静止。
- **全站截图集**：`docs/screenshots/`（13 张整页截图，全部来自演示模式）+ `docs/SCREENSHOTS.md`
  逐页说明 + 官网「界面实拍」区块。

### 修复

- **助手「长时间等待 + 突然结束」**：`list_metrics` / `query_metrics` / `local_*` 此前未被分类，
  落到「未知工具按写操作处理」→ 每次弹确认框并等满 180 秒；实测同一个问题要 510 秒。
  加入只读白名单后实测降到 70 秒、零确认框。
- **确认等待**：3 分钟 → 90 秒（`OPENLOG_ASSISTANT_CONFIRM_TIMEOUT_MS` 可调）。
- **工具级超时**：单次工具 45 秒（`OPENLOG_ASSISTANT_TOOL_TIMEOUT_MS` 可调），
  卡住时返回结构化错误让模型换策略，而不是把整轮拖到 180s 上限。
- **上游断连自动重试**：`Connection error` / `ECONNRESET` 在未收到正文时重试一次；
  报错中文化（「模型服务不可达：<地址> —— 检查推理服务是否在运行、地址端口是否正确」）。
- **Pod 表**：`table-fixed` + 名称列截断，状态列 w-28、命名空间 w-32，不再挤在一起/横向溢出。
- **官网发布链路**：`actions/deploy-pages@v4` 持续报 `Found 0 artifact(s)`（artifact 明明上传成功），
  改用 `peaceiris/actions-gh-pages@v4` 推 `gh-pages` 分支，不再经过 artifact 部署 API。

## v1.3.0 — 2026-11-24

K8s / HAMi 从「只看得到分配」补到「分配 vs 实测 + 调度策略 + 事件摘要 + 可选写操作」。

### 新增

- **GPU 分配 vs 实际使用**：`GET /api/k8s/clusters/:id/usage` 把 HAMi 的分配与 nvidia-smi 的
  实测并排（按物理卡、按设备 UUID join）。**HAMi v2 已移除容器级 util 指标**，实测必须走
  nvidia-smi —— 这一点写进了 `server/k8s/gpu-usage.js` 的文件头，避免以后又踩。
- **调度策略**：`GET .../policy` 从 hami-scheduler 的启动参数 / ConfigMap 读 binpack|spread 与
  overcommit，读不到时降级为默认值并说明来源。
- **Warning 事件摘要**：`GET .../warning-digest` 按 reason 聚合 + 已读标记，配前端卡片。
- **写操作（默认关闭）**：扩缩容 / 滚动重启 / 删 Pod，`OPENLOG_K8S_WRITE=1` 才生效，
  演示模式 409，每次调用写审计（内存环形 200 条）。`deploy/k8s/rbac.yaml` 新增可选
  `openlog-operator`（只多三项权限，仍禁 secrets 与 exec）。
- 前端新增三张卡片：GPU 使用率、调度策略、Warning 摘要；Pod 表增加操作列（stopPropagation，
  不会误触日志抽屉）。
- overview 的 Pod 带 `ownerKind/ownerName`（ReplicaSet 名去 hash 后需在 deployments 列表中命中）。

### 修正

- HAMi 指标采集用真机标签与端口：`app.kubernetes.io/component=hami-scheduler` / **9395**
  （此前按 `app=hami-scheduler` / 31993，243 上一直 `available:false`）。
- `deploy.sh` 透传 `OPENLOG_K8S_WRITE`；`deploy.mjs --dry-run` 不再执行 `git reset`。
- 两个依赖 `process.cwd()` 的客户端测试改按文件定位，`cd client` 跑也能通过。
- 演示模式补齐 `/usage` 与 `/warning-digest` 数据（此前是空卡片）。

## v1.2.1 — 2026-11-23

只修打包脚本的一处命名问题，没有功能改动。

- `deploy/scripts/make-packages.sh` 用 `$REF^{commit}` 解析引用：annotated tag 的
  `git rev-parse v1.2.0` 返回的是 tag 对象的 sha，导致 v1.2.0 的离线包叫
  `openlog-deploy-c6ae1a2d.tar`，而对应提交其实是 `92f53fa5`。现在包名与提交号一致。
- 已发布的 v1.2.0 包不受影响（包内镜像 tag 与包名同一串，安装行为一致）。

## v1.2.0 — 2026-11-23

只读 Kubernetes 监控（含 HAMi vGPU 分配）、演示模式、Mac 为主的双平台打包，
以及部署链路的升级安全加固。自 v1.1.1 起的全部改动都在这一个版本里。

### 概要

- **Kubernetes 监控**：kubeconfig → kube-apiserver 直连（mTLS / SA token 都支持），
  节点 / Pod / 工作负载 / Warning 事件，只读、节点上不装任何东西、不依赖 `kubectl`
- **HAMi vGPU 分配**：解析 `hami.io/node-nvidia-register` 与 `hami.io/vgpu-devices-allocated`，
  按物理卡展示「型号 / 容量 / 槽位 / 被哪些 Pod 占用多少显存与算力」
- **演示模式**：`OPENLOG_DEMO=1` 时全站使用确定性假数据（容器/GPU/日志/TSDB/K8s/助手），
  不连真实资源、不写库，顶部有通栏提示
- **双平台打包**：`deploy/scripts/make-packages.sh` 在 Apple Silicon 上一条命令出 amd64 + arm64
- **升级安全**：`deploy.mjs` 部署前漂移检测（服务端本地提交默认拦下，`--force` 才覆盖并自动建备份分支）、
  `install.sh --upgrade` 原地升级（备份 → 换镜像 → 健康检查 → 失败回滚）、MANUAL 新增升级章节

### 变更明细



只读接入 Kubernetes：节点上不装 agent，跑 OpenLog 的机器上也不需要 `kubectl`。

### 新增

- **只读 kubeconfig 接入**：粘贴 kubeconfig 后直连 kube-apiserver，支持客户端证书（mTLS，
  k3s 默认形态）与 ServiceAccount token 两种认证，另支持自定义 CA 与 `insecure-skip-tls-verify`。
  所有请求都是 GET，不往集群写任何东西，单次请求默认 10s 超时。
- **集群 / 节点 / Pod / 工作负载 / Warning 事件 / Pod 日志**六类视图：
  节点 Ready 状态、角色、版本与 conditions；Pod 的 `ready` 比例、重启次数与逐容器状态，
  并单独识别 **OOMKilled** 与 **CrashLoopBackOff**；Deployment / StatefulSet / DaemonSet 的
  期望-就绪-已更新-可用对比；只取 `type=Warning` 的事件（含 reason / 关联对象 / 次数 / 最后发生时间）；
  以及经 apiserver 直接 tail 的 Pod 日志（默认 `?tail=200`）。
- **多集群**：任意多个 kubeconfig 并存，可指定 context（留空用 `current-context`），
  逐个启用/停用，并有独立的「测试连接」探活，返回 apiserver 版本与节点数，失败给出上游原始错误。
- **只读 RBAC 资产**：`deploy/k8s/rbac.yaml`（只读 ServiceAccount + ClusterRole）、
  `deploy/k8s/make-kubeconfig.sh` 与 `deploy/k8s/README.md`（权限模型与最小 verb 说明）。

> 尚未发版：`package.json` 版本仍是 1.1.1，本节只作增量记录，正式发布时并入对应版本段。

---

### 双平台打包（Mac 为主）

策略调整：开发与验证都在 Apple Silicon Mac 上做，出包时一条命令导出两个架构。

- 新增 `deploy/scripts/make-packages.sh`：`--ref` 指定提交、`--only amd64|arm64` 只出一个、
  `--skip-build` 复用镜像、`--dry-run` 零副作用
- 每个架构独立跑三重校验（镜像元数据 / 容器内 Node / better-sqlite3 ELF `e_machine`），
  任一不过即中止，绝不产出架构标错的包
- 处理了两个 Mac 专属坑：`--platform` 拉下来的 postgres 是多平台 index（`docker save` 会失败，
  已用同平台重建收敛）；BuildKit 的 attestation manifest（构建统一带 `--provenance=false`）
- 实测：amd64 包 307M、arm64 包 295M，解包后 `sha256sum -c` 与镜像架构全部核对通过

---

### 演示模式（OPENLOG_DEMO=1）

没有真实机器/数据时页面不再全空：服务端从内置假数据回答，客户端明确告诉用户「这是演示」。

### 新增

- **前端演示横幅**：新增 `client/src/components/DemoBanner.tsx`，挂在 `Layout` 内容区顶部，
  读 `GET /api/demo` 的 `{ demo: boolean }`；`demo === true` 时显示琥珀色
  「演示数据 · 未连接任何真实服务器（OPENLOG_DEMO=1）」，可关闭（仅本次会话，刷新后重现）。
  请求失败 / 字段缺失 / 尚未加载完一律静默不显示。
- **共享演示状态**：新增 `client/src/hooks/useDemoMode.ts`，模块级缓存一次 `/api/demo` 探测
  （并发共用同一个 in-flight 请求、成功后本次会话不再请求），横幅与页面共用同一份状态；
  加载完成前按「非演示」处理 —— 宁可多一次点击，也不要把真实环境误禁成只读。
- **写操作只读适配**：演示模式下容器启动 / 停止 / 重启 / 删除（`Docker.tsx`）、
  远程 Shell 与 AI Shell（`Remote.tsx`）、K8s 集群新增 / 删除（`K8s.tsx`）全部禁用并给出
  Toast / title 提示；按钮变灰、走禁用光标，点击不发请求。服务端另有 `409 + demo: true` 兜底。
- **文档**：README（英文主版本 `## Demo mode`）与 `README.zh-CN.md`（`## 演示模式`）新增章节并加进目录。

> 尚未发版：`package.json` 版本仍是 1.1.1，本节只作增量记录，正式发布时并入对应版本段。

---

## v1.1.1 — 健康检查只说有证据的问题

「容器健康诊断」在生产上报了 51 个问题容器，点进去发现 41 个"错误"是
`(HTTP code 501) configured logging driver does not support reading` —— 那是**我们读不出日志**，
不是容器报错；剩下 10 个连一行错误都没有。51 个全部是 exited，退出时间从 4 天前到 7 个月前。
换句话说：一堆从来没被采集过的容器，把真正的当前故障埋掉了。

### 修复

- **健康检查不再把「读不到日志」当成容器报错**：`getContainerLogs()` 返回的是数组，
  `healthCheck()` 却按 `logResult.logs` 取值，恒为 `undefined` → 错误行永远是空；
  失败分支还把 `无法获取日志: …` 塞进 `errors[]`，于是 501 变成了"容器错误"。
  两处都修了。
- **`getContainerLogs()` 补上第 4 个参数**：`routes/docker.js` 一直在传
  `{ tail: 200 }` / `{ tail: 50 }`，函数签名只有 3 个参数，静默丢弃，永远按 `tail: 500` 拉。
  同时补上 `since` / `startTime` / `filterLevel`（都是前端传了、后端没生效的参数）。
- **按证据分流，不再只数退出码**：
  - `problem` —— 有证据的当前问题，照报
  - `stale` —— 退出超过 `containerHealthStaleHours`（默认 24h）的历史容器
  - `unobserved` —— 日志驱动不支持读取、且没有退出码证据，等于从未被采集
  后两类不进 `problems`、不计入 `unhealthy`，但都在 `summary.ignoredStale` /
  `summary.ignoredUnobserved` 显式计数，前端可展开看名单，不静默吞掉。
- **OOM(137) / 段错误(139) 不受过滤影响**：退出码本身就是硬证据，即使日志读不出来照报。

### 新增

- 设置项 `containerHealthStaleHours`（0 / 1 / 6 / 24 / 72 / 168 小时，0 = 不过滤）
  与 `containerHealthIgnoreUnobserved`（默认开），在设置页「容器异常监控 → 健康检查过滤」里可调。
- 健康报告与诊断 prompt 都会带上过滤条数，AI 不会再对着噪音编故事。

### 生产实测

87 个容器（12 运行中 / 75 exited），日志驱动 `json-file` 45 个、`none` 42 个。
默认参数下 `unhealthy` 从 **51 → 0**，`ignoredStale 51` / `ignoredUnobserved 0`（全部都是 4 天以上）。
关掉时间过滤（`staleHours: 0`）单独看未采集过滤：`unhealthy 51 → 9`，42 个 `none` 驱动容器被正确识别。

---

## v1.1.0 — 内置时序库

系统指标从「83 分钟的内存数组」变成真正的时序数据库，并补齐了围绕它的
抓取、查询、告警、长期存储、AI 查询。

**运行时代码零破坏性变更**：v1.0.x 的配置、数据、API 全部兼容。

### 新增

**时序库（Prometheus 兼容）**
- 持久化存储：`ts_series` / `ts_sample` 两张表，SQLite / PostgreSQL / MySQL 三方言
- 抓取器：pull 模型，从任意 `/metrics` 端点抓 Prometheus 文本格式，
  支持 bearer / basic 鉴权
- PromQL 子集：40+ 函数、聚合（`by` / `without`）、二元运算、
  向量匹配（`on` / `ignoring` / `group_left`）、**子查询** `x[5m:1m]`、
  **`@` 修饰符**（`@ <unix>` / `@ start()` / `@ end()`）
- 表达式告警：`for` 持续判定 + 分组 / 抑制 / 静默 / repeat_interval 去重
- 记录规则：结果写回时序库，可用指标名直接查询
- 保留期分层：原始 7 天 → 5 分钟粒度（max/min/avg/count 四个值）90 天
- remote write：手写 protobuf + snappy，推给 Thanos / VictoriaMetrics / Mimir

**对外接口**
- `GET /metrics` — 自身指标，Prometheus 可直接抓
- `/api/v1/query`、`query_range`、`labels`、`label/:name/values`、
  `series`、`targets`、`rules`、`alerts` — 与 Prometheus HTTP API 同形状，
  Grafana 可直接接
- `POST /api/tsdb/test-notify` — 配完 webhook 当场验证

**告警通知**
- Alertmanager 兼容的 webhook payload，钉钉/飞书写中转器即可
- 按**告警实例**（labelset）去重，不是按规则名
- 恢复通知也会发

**AI**
- `query_metrics` / `list_metrics` 两个工具：可以直接问
  「昨天下午 CPU 最高到多少」「磁盘什么时候开始涨的」
- 返回统计摘要（min/max/avg/趋势/峰值时刻）而不是几百个原始点
- 危险查询会被挡掉：子查询步长 < 1s、`{__name__=~".*"}` 全表扫、跨度 > 7 天

**前端**
- 监控页新增「时序库查询」面板：PromQL 输入 + 9 个常用查询预设 +
  图表/表格双视图

**接口监控**
- `api_metrics_minute` 的数据同时写进时序库，可以写
  `sum(rate(openlog_api_requests_5xx_total[5m])) / ... > 0.05` 这种告警
- 附带三条推荐规则：错误率 / P99 延迟 / 流量骤降

### 修复

- **SQLite 备份会丢数据**：WAL 模式下用 `cp` 复制主 db 文件拿到的是
  上次 checkpoint 的样子，未落盘的部分丢失，而且备份文件本身完全合法、
  打开不报错。现在强制走 `sqlite3 .backup` 并做 `PRAGMA integrity_check`，
  缺 sqlite3 直接失败而不是降级复制。
- 接口延迟为 `null` 时被写成 `0`（`Number(null) === 0`），
  会让「该分钟没有请求」在图上显示成「响应时间 0 秒」。
- 抑制/静默规则永远不命中：内部告警名在 `a.name` 上，规则写的是
  `{alertname: "..."}`，不合并就永远匹配不上，且不报错。
- AI 摘要把 Prometheus 的秒级时间戳当毫秒用，峰值时刻显示成 1970 年。
- 降采样批量窗口固定为一天，进程停过几天再启动时超出窗口的旧数据
  会被直接删掉而不降采样。改为自适应起点 + 水位线 + 分块推进。
- `db_metric_sample` 历史读取的报错文案是过时描述（「读取未接入」），
  实际只是 db 适配层缺失。改成准确说明。

### 测试

2608 passed / 2 skipped（130 文件）。新增 12 个测试文件：
tsdb-labels / exposition / store / promql-lexer / promql-engine / scrape /
rules / notify / retention / remote-write / ai-tools / api-tsdb-bridge。

存储层用真的 better-sqlite3 而不是 mock —— 这一层的复杂度全在 SQL 本身
（方言、冲突子句、参数顺序），mock 全绿但真库跑不通的情况见过太多次。

---

## v1.0.1 — 打包脚本与架构自检修正

**v1.0.0 的 tag 是首个开源快照，不含这些修正。用离线包请用 v1.0.1 或更新。**

### 修复

- **`.gitattributes` 钉死 LF**：Windows 工作区是 CRLF、Linux 是 LF，
  同一份源码构建出的前端 bundle 哈希不同（`index-EGEQfdxr` vs `index-D_DQ4OgQ`）。
  排查时先后误判为「构建缓存」和「架构差异」，真因是换行符。
- **`install.sh` 架构自检**：装错架构的包，`docker load` 会成功、
  `docker run` 才报 `exec format error`，而那行报错不含 architecture 字样。
  现在在导入前拦截并指出该换哪个包。
- **`deploy/scripts/make-package.sh`**：离线包装配脚本。README 改模板渲染
  （版本号 / 镜像文件名 / 架构从包内实际文件推导），打包时自动生成
  `SHA256SUMS` 并做五项自查。
  - 修 macOS bash 3.2 的多字节缺陷（`$VAR（` 会把全角括号吞进变量名）
  - 修 `pipefail` 下 `cmd | grep -q` 的 SIGPIPE 假失败

---

## v1.0.0 — 首次开源发布

- MIT LICENSE
- CONTRIBUTING.md / SECURITY.md（如实写威胁模型）
- Issue / PR 模板
- 官网 Pages
- 路由兜底：未知路径不再渲染成空白页
