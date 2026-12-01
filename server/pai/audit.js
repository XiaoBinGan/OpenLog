/**
 * DSW 闲置保护的审计（纯函数，不碰网络）。
 *
 * 要回答的问题不是「哪个实例在闲置」，而是**「哪个实例闲置了却没人保护它」**——
 * 后者才是浪费的根因。阿里云为此提供了 IdleInstanceCuller（闲置自动停止），
 * 参数是 CPU 阈值 + GPU 阈值 + 最长闲置分钟数；两者都低于阈值才算闲置。
 *
 * 所以审计的三类结论：
 *   · 未保护：没配 culler → 闲置多久都不会被停
 *   · 形同虚设：配了但阈值/时长不合理（比如 24 小时才停、GPU 阈值 1%）
 *   · 已保护：配置合理
 *
 * 纯函数：输入是 API 返回的原始对象（PascalCase）或归一化后的（camelCase），两种都吃。
 */

/** 判定为「合理保护」的经验阈值 —— 超过这些值就提示「形同虚设」 */
export const TERMINAL_MAX_IDLE_MINUTES = 240;   // 超过 4 小时才停，等于没保护
export const TERMINAL_GPU_THRESHOLD = 3;        // GPU 阈值低于 3%，几乎不会触发

/** 从 API 响应里取字段（兼容 PascalCase / camelCase） */
function pick(obj, ...names) {
  for (const n of names) {
    if (obj && obj[n] !== undefined && obj[n] !== null) return obj[n];
  }
  return undefined;
}

/** 归一化一个 culler 配置；未配置返回 null */
export function normalizeCuller(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const maxIdle = Number(pick(raw, 'MaxIdleTimeInMinutes', 'maxIdleTimeInMinutes'));
  if (!Number.isFinite(maxIdle) || maxIdle <= 0) return null;
  return {
    cpuThreshold: Number(pick(raw, 'CpuPercentThreshold', 'cpuPercentThreshold')) || 0,
    gpuThreshold: Number(pick(raw, 'GpuPercentThreshold', 'gpuPercentThreshold')) || 0,
    maxIdleMinutes: maxIdle,
    idleMinutes: Number(pick(raw, 'IdleTimeInMinutes', 'idleTimeInMinutes')) || 0,
  };
}

/**
 * 审计一个实例的闲置保护状态。
 *
 * @param {{instanceId: string, culler?: object|null, gpuUtilization?: number|null}} input
 * @returns {{instanceId: string, state: 'unprotected'|'weak'|'protected',
 *   reasons: string[], suggestion: string|null}}
 */
export function auditInstanceProtection(input) {
  const instanceId = String(pick(input, 'instanceId') || '');
  const culler = normalizeCuller(input?.culler);
  const reasons = [];

  if (!culler) {
    return {
      instanceId,
      state: 'unprotected',
      reasons: ['未配置闲置自动停止：闲置多久都不会被释放'],
      suggestion: '建议配置：CPU < 20% 且 GPU < 10%，持续 120 分钟自动停止',
    };
  }

  if (culler.maxIdleMinutes > TERMINAL_MAX_IDLE_MINUTES) {
    reasons.push(`最长闲置 ${culler.maxIdleMinutes} 分钟才停（超过 ${TERMINAL_MAX_IDLE_MINUTES} 分钟基本等于没保护）`);
  }
  if (culler.gpuThreshold > 0 && culler.gpuThreshold < TERMINAL_GPU_THRESHOLD) {
    reasons.push(`GPU 阈值 ${culler.gpuThreshold}% 过低，几乎不会触发`);
  }
  if (culler.cpuThreshold === 0 && culler.gpuThreshold === 0) {
    reasons.push('CPU/GPU 阈值都是 0，永远不会判定为闲置');
  }

  if (reasons.length > 0) {
    return {
      instanceId,
      state: 'weak',
      reasons,
      suggestion: `建议收紧：CPU < 20% 且 GPU < 10%，持续 120 分钟（当前 ${culler.maxIdleMinutes} 分钟 / GPU ${culler.gpuThreshold}%）`,
    };
  }

  return { instanceId, state: 'protected', reasons: [], suggestion: null };
}

/**
 * 汇总一批实例的审计结果。
 * @param {Array<{instanceId: string, culler?: object|null}>} instances
 */
export function summarizeProtection(instances) {
  const list = Array.isArray(instances) ? instances : [];
  const audited = list.map((it) => auditInstanceProtection(it));
  const counts = { total: audited.length, unprotected: 0, weak: 0, protected: 0 };
  for (const a of audited) counts[a.state] += 1;
  return { counts, items: audited };
}
