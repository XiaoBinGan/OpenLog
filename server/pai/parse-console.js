/**
 * PAI 控制台文本解析（没有 AK 时的数据入口）。
 *
 * 背景：PAI 的配额/节点/实例数据走的不是公开 OpenAPI，而是控制台内部服务
 * （`pai-resource-service`，需要会话 token）。所以「粘贴解析」是当前唯一
 * 不依赖权限、又能拿到真实数据的路径。
 *
 * 设计要点：
 *   1. **容错优先**：用户从页面复制出来的文本可能用 `|`、制表符或多个空格分隔，
 *      行尾可能带「停止调度 清空节点」这类按钮文案。解析器按「找特征值」而不是
 *      「按固定列切」——列顺序变了也能活。
 *   2. **只认确定的东西**：识别不出的行直接跳过，不猜。宁可少解析几个字段，
 *      也不能把「16 卡」误读成「1 卡」这种数字错误。
 *   3. **可解释**：返回解析到的字段与丢弃的行数，便于用户判断「是不是复制少了」。
 */

/** 节点名特征：灵骏节点形如 `lingjdemo0000-mgl5qvbe885koid7-0`，也有 `i-xxx` */
const NODE_ID_RE = /\b(lingj[a-z0-9]+-[a-z0-9]*-?\d*|i-[0-9a-z]{8,})\b/i;
/** 实例 ID 特征：`dsw-xxxx` / `dlc-xxxx` / `dlcxxxx`（DLC 有的不带连字符） */
const INSTANCE_ID_RE = /\b(dsw-[a-z0-9]{8,}|dlc-?[a-z0-9]{8,})\b/i;
/** GPU 型号：GP7V / GU100 / L20 / A100 / V100 等 */
const GPU_TYPE_RE = /\b(GP7V|GU100|GU7EF|L20|A100|A800|V100|H800|H100)\b/i;

/** 把一行拆成候选单元格（三种分隔符都试一遍，取切得最多的） */
function splitCells(line) {
  const byPipe = line.split('|').map((s) => s.trim()).filter(Boolean);
  const byTab = line.split(/\t+/).map((s) => s.trim()).filter(Boolean);
  const candidates = [byPipe, byTab];
  // 多个空格（≥2）也当分隔符，但只在没有 | 和 tab 时才用，避免把「1.5 TiB」拆开
  if (byPipe.length === 1 && byTab.length === 1) {
    candidates.push(line.split(/\s{2,}/).map((s) => s.trim()).filter(Boolean));
  }
  return candidates.sort((a, b) => b.length - a.length)[0];
}

const toInt = (v) => {
  const n = Number(String(v).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? Math.round(n) : null;
};

/** 内存单位换算到 GiB（1.758 TiB → 1800 GiB；640 (GiB) → 640） */
function toGiB(text) {
  const s = String(text);
  const m = s.match(/([\d.]+)\s*(TiB|GiB|MiB|TB|GB)/i);
  if (!m) {
    const bare = Number(s.replace(/[^\d.]/g, ''));
    return Number.isFinite(bare) ? bare : null;
  }
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  const unit = m[2].toLowerCase();
  if (unit === 'tib' || unit === 'tb') return Math.round(v * 1024 * 10) / 10;
  if (unit === 'mib') return Math.round((v / 1024) * 10) / 10;
  return Math.round(v * 10) / 10;
}

/**
 * 解析节点行。
 *
 * 真实样本（243 上从 DOM 读出）：
 *   lingjdemo0000-mgl5qvbe885koid7-0 | ml.gp7vf.16.46xlarge | ai_pai_rg lingjdemo0000
 *   | 已就绪 | 6 | 6 | GP7V | 12 | 16 | 16 | 128 | 0 | 184 | 1.313 | 0 | 1.758 TiB
 *   | 1.125 | 1.5 (TiB) | D | D1 | 3 | 2026-08-17 10:07:32 | ... | 停止调度 清空节点
 *
 * 关键：GPU 卡数三连（用量/可用总量/规格总量）、CPU 三连（用量/系统/总量）、
 * 内存三连（用量/系统/总量）。所以不能靠固定下标，要找「三连数字」的位置。
 */
function parseNodeRow(line) {
  const nodeMatch = line.match(NODE_ID_RE);
  if (!nodeMatch) return null;
  const gpuType = (line.match(GPU_TYPE_RE) || [])[1] || '';
  const cells = splitCells(line);

  // 找 GPU 型号所在的下标，它后面紧跟三个数字（用量/可用/规格）
  let gpuIdx = cells.findIndex((c) => GPU_TYPE_RE.test(c) && c.length <= 8);
  if (gpuIdx < 0) return null;

  const numsAfter = (startIdx) => {
    const out = [];
    for (let i = startIdx; i < cells.length && out.length < 3; i += 1) {
      const n = toInt(cells[i]);
      if (n !== null) out.push(n);
      else break;
    }
    return out;
  };

  const gpuTriple = numsAfter(gpuIdx + 1);          // 用量 / 可用总量 / 规格总量
  if (gpuTriple.length < 3) return null;

  // CPU 三连在 GPU 三连之后
  const cpuTriple = numsAfter(gpuIdx + 4);
  // 内存：在 CPU 三连之后再找带单位的
  //
  // ⚠️ 单位推断是个坑：页面上「用量」那一格往往不带单位（显示 `1.313`），
  // 而「总量」那格带（`1.758 TiB`）。如果把 1.313 当成 GiB，就会把 1.3 TiB
  // 读成 1.3 GiB —— 差 1000 倍，后续容量预检会全错。
  // 规则：用量沿用「总量那一格的单位」。
  const memCells = cells.slice(gpuIdx + 7).filter((c) => /(TiB|GiB|MiB|TB|GB|\d)/i.test(c));
  const totalCell = memCells.find((c) => /(TiB|GiB|MiB|TB|GB)/i.test(c)) || '';
  const totalUnit = (totalCell.match(/(TiB|GiB|MiB|TB|GB)/i) || [])[1] || '';
  const scaleByUnit = (raw) => {
    const v = Number(String(raw).replace(/[^\d.]/g, ''));
    if (!Number.isFinite(v)) return null;
    const u = totalUnit.toLowerCase();
    if (u === 'tib' || u === 'tb') return Math.round(v * 1024 * 10) / 10;
    if (u === 'mib') return Math.round((v / 1024) * 10) / 10;
    return Math.round(v * 10) / 10;
  };
  const memUsedGiB = memCells.length > 0 ? scaleByUnit(memCells[0]) : null;
  const memTotalGiB = totalCell ? toGiB(totalCell) : (memCells.length > 1 ? toGiB(memCells[1]) : null);

  // 任务数 / 实例数：在 GPU 型号之前，取最后两个小整数
  const before = cells.slice(0, gpuIdx);
  const smallInts = before.map(toInt).filter((n) => n !== null && n >= 0 && n < 10000);
  const tasks = smallInts.length >= 2 ? smallInts[smallInts.length - 2] : null;
  const instances = smallInts.length >= 1 ? smallInts[smallInts.length - 1] : null;

  return {
    node: nodeMatch[1],
    gpuType,
    gpuUsed: gpuTriple[0],
    gpuAvailable: gpuTriple[1],
    gpuTotal: gpuTriple[2],
    cpuUsed: cpuTriple.length >= 3 ? cpuTriple[0] : null,
    cpuTotal: cpuTriple.length >= 3 ? cpuTriple[2] : null,
    memUsedGiB,
    memTotalGiB,
    tasks,
    instances,
    raw: line.trim().slice(0, 200),
  };
}

/**
 * 解析实例行。
 *
 * 真实样本：
 *   AICAD-img2cad-train-1 dsw-a03r7vzg0t0yof6vr4 | DSW | ai_pai_quota quota-default
 *   | 1 | Experiment 200001 | 运行中 | - | 0 | 4 | 24.000GiB | - | 已调度 | 未使用
 *   | 奚兆阳 201244770629142388 | 2026-09-16 20:47:49 | ...
 */
function parseInstanceRow(line) {
  const idMatch = line.match(INSTANCE_ID_RE);
  if (!idMatch) return null;
  const instanceId = idMatch[1];
  const isDlc = /^dlc/i.test(instanceId);
  const cells = splitCells(line);

  // 状态：中文状态词
  const statusWords = ['运行中', '已停止', '创建中', '失败', '排队中', '已删除'];
  const status = statusWords.find((w) => line.includes(w)) || '';

  // 卡数 / 核数 / 内存：在「运行中/已停止」之后的那几个数字
  const statusIdx = cells.findIndex((c) => statusWords.includes(c));
  const after = statusIdx >= 0 ? cells.slice(statusIdx + 1) : cells;
  const nums = after.map((c) => (/^\d+$/.test(c) ? Number(c) : null)).filter((n) => n !== null);
  const cards = nums.length >= 1 ? nums[0] : null;
  const cpuCores = nums.length >= 2 ? nums[1] : null;
  const memCell = after.find((c) => /(TiB|GiB|MiB)/i.test(c));
  const memGiB = memCell ? toGiB(memCell) : null;

  // 配额名：`ai_pai_quota quota-default` 这种
  const quotaMatch = line.match(/([a-z0-9_-]+)\s+(quota[a-z0-9]+)/i);

  return {
    instanceId,
    type: isDlc ? 'DLC' : 'DSW',
    name: line.split(/\s+/)[0] || '',
    quotaName: quotaMatch ? quotaMatch[1] : '',
    quotaId: quotaMatch ? quotaMatch[2] : '',
    status,
    cards,
    cpuCores,
    memGiB,
    raw: line.trim().slice(0, 200),
  };
}

/**
 * 解析整段控制台文本。
 *
 * @param {string} text 用户从 PAI 控制台复制的文本
 * @returns {{nodes: object[], instances: object[], skippedLines: number, warnings: string[]}}
 */
export function parseConsoleText(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const nodes = [];
  const instances = [];
  const warnings = [];
  let skipped = 0;

  for (const line of lines) {
    // 跳过表头（含多个列名、不含 ID）
    if (/节点名称|实例名称|任务 ID|字段名称|返回参数|请求参数/.test(line)) {
      const node = parseNodeRow(line);
      const inst = parseInstanceRow(line);
      if (node) nodes.push(node);
      else if (inst) instances.push(inst);
      else skipped += 1;
      continue;
    }
    const node = parseNodeRow(line);
    if (node) { nodes.push(node); continue; }
    const inst = parseInstanceRow(line);
    if (inst) { instances.push(inst); continue; }
    if (line.length > 20) skipped += 1;
  }

  // 去重（同一节点/实例可能出现在多行，如展开行）
  const uniqNodes = [...new Map(nodes.map((n) => [n.node, n])).values()];
  const uniqInst = [...new Map(instances.map((i) => [i.instanceId, i])).values()];

  if (uniqNodes.length === 0) warnings.push('没有解析到节点行——确认复制的是「资源观测 → 节点」表格');
  if (uniqInst.length === 0) warnings.push('没有解析到实例行——确认复制的是「任务/实例」表格');

  return { nodes: uniqNodes, instances: uniqInst, skippedLines: skipped, warnings };
}

/**
 * 把节点/实例转成求解器需要的形状。
 *
 * 「可释放」判定：实例的卡数 > 0 且（调用方给了 idleMinutes，或没有给但状态是运行中）。
 * 真正的闲置判定靠利用率数据；这里只做形状转换，不臆断谁该释放。
 */
export function toSolverInput({
  nodes = [], instances = [], idleByInstance = {},
  minIdleMinutes = 120,
  // 只有这些类型才可能被建议释放。
  //
  // 为什么默认只有 DSW：DLC 是**正在进行的训练任务**，它的「全零分钟」往往来自
  // 数据加载、checkpoint 落盘、评估阶段 —— 那是训练的正常停顿，不是浪费。
  // 停掉一个跑着的 SFT/DLC 会直接丢弃训练进度，那不是治理，是事故。
  // 训练任务的低效属于「效率优化」，属于另一条链路（应用日志 + 训练指标），
  // 不能用「利用率低」直接推导「可以停」。
  releasableTypes = ['DSW'],
} = {}) {
  const typeSet = new Set((releasableTypes || []).map((t) => String(t).toUpperCase()));
  return {
    nodes: nodes.map((n) => ({
      node: n.node,
      quota: n.quotaName || '',
      freeCards: Math.max(0, (n.gpuAvailable ?? n.gpuTotal ?? 0) - (n.gpuUsed ?? 0)),
      freeCpu: Math.max(0, (n.cpuTotal ?? 0) - (n.cpuUsed ?? 0)),
      freeMemGiB: Math.max(0, (n.memTotalGiB ?? 0) - (n.memUsedGiB ?? 0)),
      // 物理上限：给求解器夹住「释放后不可能超过节点总量」
      totalCards: Number(n.gpuTotal) || 0,
      totalCpu: Number(n.cpuTotal) || 0,
      totalMemGiB: Number(n.memTotalGiB) || 0,
    })),
    // ⚠️ 只有「真的闲置」的实例才算可释放候选。
    //
    // 这条过滤是硬要求：求解器的输出会被当成「停掉它就腾出卡」的建议，
    // 如果把 idleMinutes=0（正在训练）的实例也放进去，它就敢建议停一个
    // 跑着 Qwen SFT 的任务 —— 那不是优化，是事故。
    //
    // 阈值默认 120 分钟：交互式环境里「人在想问题」通常不超过两小时。
    releasable: instances
      .filter((i) => Number(i.cards) > 0)
      .filter((i) => {
        const t = String(i.type || '').toUpperCase();
        // 类型缺失时保守处理：不当作可释放候选（宁可少建议，不可误停）
        return t !== '' && typeSet.has(t);
      })
      .map((i) => ({
        instanceId: i.instanceId,
        node: idleByInstance[i.instanceId]?.node || i.node || '',
        cards: Number(i.cards) || 0,
        cpuCores: Number(i.cpuCores) || 0,
        memGiB: Number(i.memGiB) || 0,
        idleMinutes: Number(idleByInstance[i.instanceId]?.idleMinutes ?? i.idleMinutes) || 0,
      }))
      .filter((i) => i.idleMinutes >= minIdleMinutes),
  };
}

/**
 * 解析「资源配额」卡片（下拉选择器里的视图）。
 *
 * 真实样本（243 控制台截图）：
 *   灵骏智算-ai_pai_quota
 *   quota-default
 *   GPU卡数 (用量/总量)  76 / 96
 *   CPU核数 (用量/总量)  692 / 1104
 *   内存 (GiB) (用量/总量)  6080 / 10800
 *
 * 为什么单独一套规则：这里没有节点名/实例 ID，是「配额级聚合」，
 * 和表格行（节点级/实例级）结构完全不同。硬塞进同一个正则只会两边都不可靠。
 *
 * @param {string} text
 * @returns {Array<{quotaName:string, quotaId:string, gpuUsed:number, gpuTotal:number,
 *   cpuUsed:number|null, cpuTotal:number|null, memUsedGiB:number|null, memTotalGiB:number|null}>}
 */
export function parseQuotaCards(text) {
  const raw = String(text || '');
  if (!raw.trim()) return [];

  // 以 quotaId 出现的位置切块：一个配额一块
  // 配额 ID 允许连字符：脱敏/测试里常见 quota-test-a 这类形式（阿里云正式 ID 是纯字母数字）
  const idMatches = [...raw.matchAll(/\b(quota[a-z0-9-]{3,})\b/gi)];
  if (idMatches.length === 0) return [];

  const blocks = idMatches.map((m, i) => {
    const start = m.index ?? 0;
    const end = i + 1 < idMatches.length ? (idMatches[i + 1].index ?? raw.length) : raw.length;
    // 配额名在同一块里 quotaId 之前的那一行
    const before = raw.slice(Math.max(0, start - 120), start);
    const nameLine = before.split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
    return { quotaId: m[1], quotaName: nameLine, body: raw.slice(start, end) };
  });

  /**
   * 从一段文字里取出「用量 / [系统] / 总量」。
   *
   * 两种真实格式：
   *   灵骏：  `内存 (GiB) (用量/总量)  6080 / 10800`        ← 两段
   *   通用计算：`内存 (GiB) (用量/系统/总量)  460 / 44 / 1024`  ← 三段
   * 三段时**总量是最后一个**，不能取第二个（那会把「系统占用 44」当成总量）。
   */
  const pick = (body, label) => {
    const re = new RegExp(`${label}[^0-9]{0,32}(\\d+(?:\\s*\\/\\s*\\d+){1,2})`);
    const m = body.match(re);
    if (!m) return null;
    const nums = m[1].split('/').map((x) => Number(x.trim())).filter((n) => Number.isFinite(n));
    if (nums.length < 2) return null;
    // 两段：[用量, 总量]；三段：[用量, 系统, 总量]
    return { used: nums[0], total: nums[nums.length - 1] };
  };

  const out = [];
  for (const b of blocks) {
    const gpu = pick(b.body, 'GPU卡数') || pick(b.body, 'GPU');
    if (!gpu) continue;   // 没有 GPU 数字的不是配额卡片，跳过
    const cpu = pick(b.body, 'CPU核数') || pick(b.body, 'CPU');
    const mem = pick(b.body, '内存');
    out.push({
      quotaName: b.quotaName.replace(/^[✓✔\s]+/, '').replace(/当前$/, '').trim(),
      quotaId: b.quotaId,
      gpuUsed: gpu.used,
      gpuTotal: gpu.total,
      cpuUsed: cpu ? cpu.used : null,
      cpuTotal: cpu ? cpu.total : null,
      memUsedGiB: mem ? mem.used : null,
      memTotalGiB: mem ? mem.total : null,
    });
  }
  return out;
}
