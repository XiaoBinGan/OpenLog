/**
 * 算力腾挪求解器（纯函数）。
 *
 * 要回答的问题不是「谁在浪费」，而是**「停掉谁，能让谁跑起来」**——
 * 报告中那句「释放 4 张 PPU 就能让队列第 2 位出队」就是这个函数要算出来的。
 *
 * 为什么是纯函数：这是整个编排链路里唯一有算法含量的部分，必须可测、可解释。
 * 输入全是普通对象，不读 API、不写库、没有副作用 —— 用真实报告数据就能回归。
 *
 * 三条硬约束（来自阿里云调度的实际规则）：
 *   1. **单节点满足**：训练任务要求「一台节点凑齐 N 卡」，不能跨节点拼；
 *   2. **卡 / CPU / 内存同时满足**：只够卡不够内存照样调度失败（报告里队首任务就是
 *      CPU 配额不足）；
 *   3. **影响面最小**：同样能让任务出队，优先选「停更少的实例」「停闲置更久的」。
 */

/** 浮点容差：内存用 TiB 换算进 MiB 后会有小数误差 */
const EPS = 1e-6;

/**
 * 把节点空闲量算出来（含可释放实例的贡献）。
 *
 * ⚠️ 必须夹到节点的**物理上限**（totalCards / totalCpu / totalMemGiB）：
 * 如果调用方传入的「实例所在节点」与节点总量矛盾（比如把一个跨 2 机的 32 卡任务
 * 挂到 16 卡节点上），直接相加会得出「16 卡节点能放下 32 卡」这种结论 ——
 * 物理上不可能，但数字上成立。夹上限让求解器**不相信矛盾输入**，
 * 宁可判「排队」也不给出会失败的方案。
 */
function nodeCapacity(node, releaseSet) {
  let freeCards = Number(node.freeCards) || 0;
  let freeCpu = Number(node.freeCpu) || 0;
  let freeMem = Number(node.freeMemGiB) || 0;
  for (const inst of releaseSet) {
    freeCards += Number(inst.cards) || 0;
    freeCpu += Number(inst.cpuCores) || 0;
    freeMem += Number(inst.memGiB) || 0;
  }
  const capCards = Number(node.totalCards);
  const capCpu = Number(node.totalCpu);
  const capMem = Number(node.totalMemGiB);
  if (Number.isFinite(capCards) && capCards > 0) freeCards = Math.min(freeCards, capCards);
  if (Number.isFinite(capCpu) && capCpu > 0) freeCpu = Math.min(freeCpu, capCpu);
  if (Number.isFinite(capMem) && capMem > 0) freeMem = Math.min(freeMem, capMem);
  return { freeCards, freeCpu, freeMem };
}

/** 判断某节点（释放后）能否满足任务需求 */
function fitsTask(task, cap) {
  return cap.freeCards + EPS >= task.needCards
    && cap.freeCpu + EPS >= (task.needCpu || 0)
    && cap.freeMem + EPS >= (task.needMemGiB || 0);
}

/** 说明差多少（报告风格：「单台最多剩 4 张」） */
function shortfallText(task, bestCap) {
  const gaps = [];
  if (bestCap.freeCards + EPS < task.needCards) {
    gaps.push(`差 ${(task.needCards - bestCap.freeCards).toFixed(0)} 张卡`);
  }
  if (bestCap.freeCpu + EPS < (task.needCpu || 0)) {
    gaps.push(`差 ${(task.needCpu - bestCap.freeCpu).toFixed(0)} vCPU`);
  }
  if (bestCap.freeMem + EPS < (task.needMemGiB || 0)) {
    gaps.push(`差 ${(task.needMemGiB - bestCap.freeMem).toFixed(0)} GiB 内存`);
  }
  return gaps.length ? gaps.join('、') : '资源足够';
}

/**
 * 求解：对每个排队任务，找出「停哪些实例能让它出队」。
 *
 * @param {object} input
 * @param {Array<{taskId:string,name?:string,needCards:number,needCpu?:number,needMemGiB?:number}>} input.queue
 *        按队列顺序（索引 0 = 队首）
 * @param {Array<{node:string,quota?:string,freeCards:number,freeCpu:number,freeMemGiB:number}>} input.nodes
 * @param {Array<{instanceId:string,node:string,cards:number,cpuCores:number,memGiB:number,idleMinutes?:number}>} input.releasable
 *        可释放的实例（调用方已按「闲置判定」筛过）
 * @param {{maxCandidates?:number}} [opts]
 * @returns {Array<{
 *   taskId:string, queuePosition:number, canRun:boolean,
 *   release?:string[], releasedCards?:number, node?:string,
 *   reasons:string[], shortfall?:string
 * }>}
 */
export function solveQueue(input, opts = {}) {
  const queue = Array.isArray(input?.queue) ? input.queue : [];
  const nodes = Array.isArray(input?.nodes) ? input.nodes : [];
  const releasable = Array.isArray(input?.releasable) ? input.releasable : [];
  const maxCandidates = Number.isFinite(opts.maxCandidates) ? opts.maxCandidates : 6;

  return queue.map((task, index) => {
    const base = { taskId: String(task?.taskId || ''), queuePosition: index + 1 };
    if (!task || !Number.isFinite(Number(task.needCards)) || Number(task.needCards) <= 0) {
      return { ...base, canRun: false, reasons: ['任务需求未提供（needCards 缺失）'], shortfall: '需求未知' };
    }

    // 逐节点试：该节点「当前空闲 + 该节点上可释放实例」
    let best = null;
    let bestNode = '';
    let bestCap = { freeCards: -1, freeCpu: -1, freeMem: -1 };
    for (const node of nodes) {
      const onNode = releasable.filter((r) => r.node === node.node);
      // 按「闲置最久优先」排序，且优先停卡数更少的（影响面小）
      const ordered = [...onNode].sort((a, b) => {
        const idleDiff = (Number(b.idleMinutes) || 0) - (Number(a.idleMinutes) || 0);
        if (idleDiff !== 0) return idleDiff;
        return (Number(a.cards) || 0) - (Number(b.cards) || 0);
      });

      // ① 先看节点当前空闲是否已经够（不需要停任何东西）
      if (fitsTask(task, nodeCapacity(node, []))) {
        if (!best || best.length > 0) {
          best = [];
          bestNode = node.node;
          bestCap = nodeCapacity(node, []);
        }
        continue;
      }

      // ② 再试「只停 1 个」：影响面最小的解，优先闲置最久的那个
      for (const inst of ordered) {
        const cap = nodeCapacity(node, [inst]);
        if (fitsTask(task, cap)) {
          if (!best || best.length > 1) {
            best = [inst];
            bestNode = node.node;
            bestCap = cap;
          }
          break;
        }
      }

      // ③ 最后按「闲置最久优先」累加（只在②没找到时才需要）
      if (!best) {
        const chosen = [];
        for (const inst of ordered) {
          if (chosen.length >= maxCandidates) break;
          chosen.push(inst);
          const cap = nodeCapacity(node, chosen);
          if (fitsTask(task, cap)) {
            if (!best || chosen.length < best.length) {
              best = chosen;
              bestNode = node.node;
              bestCap = cap;
            }
            break;
          }
        }
      }

      // 记录「这条节点全释放后」的能力，用于最后说明差多少
      const fullCap = nodeCapacity(node, ordered);
      if (fullCap.freeCards > bestCap.freeCards
        || (fullCap.freeCards === bestCap.freeCards && fullCap.freeMem > bestCap.freeMem)) {
        bestCap = fullCap;
      }
    }

    if (best) {
      const releasedCards = best.reduce((s, i) => s + (Number(i.cards) || 0), 0);
      const nodeName = best.length > 0 ? best[0].node : bestNode;
      const nodeFree = nodes.find((n) => n.node === nodeName)?.freeCards ?? '?';
      // 不需要释放任何实例的情形要说清，否则人会以为「怎么什么都没做」
      const headline = releasedCards === 0
        ? `节点 ${nodeName}：当前空闲 ${nodeFree} 卡已满足 ${task.needCards} 卡需求，无需释放`
        : `节点 ${nodeName}：空闲 ${nodeFree} 卡 + 释放 ${releasedCards} 卡 = ${bestCap.freeCards} 卡，满足 ${task.needCards} 卡需求`;
      return {
        ...base,
        canRun: true,
        release: best.map((i) => i.instanceId),
        releasedCards,
        node: nodeName,
        reasons: [
          headline,
          ...best.map((i) => `  · ${i.instanceId}（${i.cards} 卡，闲置 ${Math.round((Number(i.idleMinutes) || 0) / 60)} 小时）`),
        ],
      };
    }

    return {
      ...base,
      canRun: false,
      reasons: [`所有节点在「释放全部可释放实例」后仍不足：${shortfallText(task, bestCap)}`],
      shortfall: shortfallText(task, bestCap),
    };
  });
}

/**
 * 汇总浪费：按卡数 × 闲置时长折算。
 *
 * @param {Array<{instanceId:string,cards:number,idleMinutes?:number}>} instances
 * @param {{pricePerCardHour?:number, hoursPerMonth?:number}} [opts]
 */
export function summarizeWaste(instances, opts = {}) {
  const price = Number.isFinite(opts.pricePerCardHour) ? Number(opts.pricePerCardHour) : 0;
  const hours = Number.isFinite(opts.hoursPerMonth) ? Number(opts.hoursPerMonth) : 730;
  const list = Array.isArray(instances) ? instances : [];
  let idleCardHours = 0;
  let idleCards = 0;
  for (const inst of list) {
    const cards = Number(inst?.cards) || 0;
    const idleH = (Number(inst?.idleMinutes) || 0) / 60;
    if (cards <= 0 || idleH <= 0) continue;
    idleCards += cards;
    idleCardHours += cards * idleH;
  }
  return {
    idleCards,
    idleCardHours: Math.round(idleCardHours),
    /** 按「闲置卡数 × 月小时数 × 单价」粗算（不是已发生金额） */
    monthlyCostEstimate: price > 0 ? Math.round(idleCards * hours * price) : null,
    pricePerCardHour: price || null,
    note: price > 0 ? '按「闲置卡数 × 月小时数 × 单价」粗算，仅供参考' : '未提供单价，无法折算金额',
  };
}
