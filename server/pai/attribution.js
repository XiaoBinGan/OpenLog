/**
 * 卡级归因：把「哪张卡 0%」和「谁的哪个任务」接上。
 *
 * 为什么要单独一层：三个数据源各说一段，单独看都不解决问题。
 *
 *   cms  CARD_GPU_DUTY_CYCLE   → 节点 + 卡号 + 利用率      「这张卡在空转」
 *   quota ListNodePods         → 节点 + 卡号 + WorkloadId  「这张卡被谁占着」
 *   quota ListQuotaWorkloads   → WorkloadId + 人 + 类型     「那是谁的什么任务」
 *
 * 三者用 `节点 + 卡号` 与 `WorkloadId` 串起来，才能回答「21 张卡空转，停谁最划算」。
 * 缺任何一环，输出都只是"有 N 张卡在空转"这种无法行动的结论。
 *
 * 纯函数：三个入参都是普通数组，不读 API、不碰网络，可用真实快照回归。
 */

/** 归一化卡号：cms 返回 '0'..'15'，pods 返回 [0,1,...]，统一成字符串比较 */
const gpuKey = (v) => String(v ?? '').trim();

/**
 * 取字段，兼容三种命名。
 *
 * 同一个概念在不同层有三种写法，硬编码一种必然在某处读成 undefined：
 *   · 阿里云原始响应：`WorkloadId` / `UserName` / `WorkloadType`
 *   · quota.js 归一化后：`id` / `user` / `type`
 *   · 本项目 camelCase：`workloadId` / `userName` / `workloadType`
 * 这个函数让归因层不关心调用方传的是哪一种。
 */
function pick(obj, ...names) {
  for (const n of names) {
    if (obj && obj[n] !== undefined && obj[n] !== null && obj[n] !== '') return obj[n];
  }
  return undefined;
}

/**
 * @param {object} input
 * @param {Array<{nodeId:string, gpu:string|number, utilization:number}>} input.cards
 *        cms 的单卡利用率
 * @param {Array<{nodeId:string, workloadId:string, gpuIndexes:Array<number|string>, podName?:string}>} input.pods
 *        ListNodePods 的结果（每个节点一次）
 * @param {Array<{workloadId:string, name?:string, userName?:string, workloadType?:string, gpu?:number}>} input.workloads
 *        ListQuotaWorkloads 的结果
 * @returns {{
 *   cards: Array<object>,      每张卡的归属
 *   byWorkload: Array<object>, 按工作负载聚合（谁占了几张空转卡）
 *   byUser: Array<object>,     按人聚合
 *   unattributed: Array<object>, 有利用率但查不到归属的卡
 *   summary: object
 * }}
 */
export function attributeCards({ cards = [], pods = [], workloads = [] } = {}) {
  // ① 节点+卡号 → 工作负载（pods 可能同名节点多条，取第一条命中）
  const cardToWorkload = new Map();
  for (const p of pods) {
    const nodeId = String(p.nodeId || '');
    const wl = String(p.workloadId || '');
    if (!nodeId || !wl) continue;
    for (const idx of p.gpuIndexes || []) {
      cardToWorkload.set(`${nodeId}#${gpuKey(idx)}`, { workloadId: wl, podName: p.podName || '' });
    }
  }

  // ② 工作负载元信息（兼容三种字段命名）
  const wlById = new Map();
  for (const w of workloads) {
    const id = pick(w, 'workloadId', 'WorkloadId', 'id');
    if (id) wlById.set(String(id), w);
  }

  // ③ 合并
  const out = [];
  const unattributed = [];
  for (const c of cards) {
    const nodeId = String(c.nodeId || '');
    const key = `${nodeId}#${gpuKey(c.gpu)}`;
    const hit = cardToWorkload.get(key);
    const wl = hit ? wlById.get(hit.workloadId) : null;
    const row = {
      nodeId,
      gpu: gpuKey(c.gpu),
      utilization: Number(c.utilization) || 0,
      workloadId: hit?.workloadId || '',
      workloadName: String(pick(wl, 'name', 'workloadName', 'WorkloadName', 'Name') ?? ''),
      userName: String(pick(wl, 'userName', 'UserName', 'user') ?? ''),
      workloadType: String(pick(wl, 'workloadType', 'WorkloadType', 'type') ?? ''),
      podName: hit?.podName || '',
      attributed: Boolean(wl),
    };
    out.push(row);
    if (!wl && row.utilization > 0) unattributed.push(row);
  }

  // ④ 按工作负载聚合（只统计 0% 的卡，那是浪费口径）
  const agg = new Map();
  for (const r of out) {
    if (!r.workloadId) continue;
    const k = r.workloadId;
    if (!agg.has(k)) {
      agg.set(k, {
        workloadId: k,
        workloadName: r.workloadName,
        userName: r.userName,
        workloadType: r.workloadType,
        sampledCards: 0,
        idleCards: 0,
        avgUtilization: 0,
        nodes: new Set(),
      });
    }
    const a = agg.get(k);
    a.sampledCards += 1;
    if (r.utilization <= 0) a.idleCards += 1;
    a.avgUtilization += r.utilization;
    a.nodes.add(r.nodeId);
  }
  const byWorkload = [...agg.values()].map((a) => ({
    ...a,
    nodes: [...a.nodes],
    avgUtilization: a.sampledCards ? Math.round((a.avgUtilization / a.sampledCards) * 10) / 10 : null,
  })).sort((x, y) => (y.idleCards - x.idleCards) || (x.avgUtilization - y.avgUtilization));

  // ⑤ 按人聚合
  const users = new Map();
  for (const r of byWorkload) {
    const u = r.userName || '(未知)';
    if (!users.has(u)) users.set(u, { userName: u, workloads: 0, idleCards: 0, sampledCards: 0 });
    const v = users.get(u);
    v.workloads += 1;
    v.idleCards += r.idleCards;
    v.sampledCards += r.sampledCards;
  }

  return {
    cards: out.sort((a, b) => a.utilization - b.utilization),
    byWorkload,
    byUser: [...users.values()].sort((a, b) => b.idleCards - a.idleCards),
    unattributed,
    summary: {
      totalCards: out.length,
      idleCards: out.filter((r) => r.utilization <= 0).length,
      attributedCards: out.filter((r) => r.attributed).length,
      unattributedCards: out.length - out.filter((r) => r.attributed).length,
      workloadsWithIdle: byWorkload.filter((w) => w.idleCards > 0).length,
    },
  };
}
