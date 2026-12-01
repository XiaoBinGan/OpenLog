/**
 * 云服务路由 —— 公有云账号与算力观测（目前只有阿里云 PAI）。
 *
 * 为什么独立于 /api/k8s：
 *   K8s 的数据源是 kubeconfig（能 kubectl 的集群）；云服务是托管服务，
 *   没有 kubeconfig，只能走云厂商 OpenAPI + 监控指标。鉴权方式、失败模式、
 *   可执行动作都不同，混在一个路由里会让错误处理互相污染。
 *
 * 安全约束（这个路由碰的是云账号凭据，比其它路由更敏感）：
 *   1. 读接口永远不返回明文 AK/SK —— 只返回打码后的 AccessKeyId（前 6 位 + ***）
 *   2. 写接口（新增/删除账号）受 OPENLOG_CLOUD_WRITE 控制，默认关闭
 *   3. 所有出站调用都是**只读**（List* / Describe* / Get*），没有任何 Stop/Delete
 */
import express from 'express';
import { listInstances, getIdleInstanceCuller } from '../pai/client.js';
import { summarizeProtection } from '../pai/audit.js';

// 只读约束：本路由只用 listInstances / getIdleInstanceCuller 两个封装，
// 它们内部固定 Action=ListInstances / GetIdleInstanceCuller —— 没有 Stop/Delete 的入口。
// 「不出现写操作」由 server/__tests__/cloud-routes.test.js 的源码断言守住。

/** 打码：只保留前 6 位，够识别是哪个 AK，不够拿来用 */
function maskKey(value) {
  const s = String(value || '');
  if (s.length <= 8) return s ? '***' : '';
  return `${s.slice(0, 6)}***`;
}

/** 对外暴露的账号形状（永不包含 secret） */
function publicAccount(acc) {
  return {
    id: acc.id,
    provider: acc.provider || 'aliyun',
    name: acc.name || acc.regionId || acc.id,
    regionId: acc.regionId,
    accessKeyId: maskKey(acc.accessKeyId),
    enabled: acc.enabled !== false,
  };
}

export default function createCloudRouter({ ensureSettings, saveSettings }) {
  const router = express.Router();

  const writeEnabled = () => process.env.OPENLOG_CLOUD_WRITE === '1';

  /** 找到指定账号（用于出站调用，需要明文凭证） */
  function findAccount(id) {
    const list = ensureSettings()?.cloudAccounts || [];
    return list.find((a) => a.id === id) || null;
  }

  // ── 账号列表（打码）──
  router.get('/api/cloud/accounts', (req, res) => {
    const list = ensureSettings()?.cloudAccounts || [];
    res.json({ accounts: list.map(publicAccount), writeEnabled: writeEnabled() });
  });

  // ── 新增 / 更新账号 ──
  router.post('/api/cloud/accounts', (req, res) => {
    if (!writeEnabled()) {
      return res.status(403).json({
        error: '云账号写入未启用（需要 OPENLOG_CLOUD_WRITE=1）',
        code: 'CLOUD_WRITE_DISABLED',
      });
    }
    const body = req.body || {};
    const regionId = String(body.regionId || '').trim();
    const accessKeyId = String(body.accessKeyId || '').trim();
    const accessKeySecret = String(body.accessKeySecret || '').trim();
    if (!regionId || !accessKeyId || !accessKeySecret) {
      return res.status(400).json({
        error: 'regionId / accessKeyId / accessKeySecret 都是必填',
        code: 'INVALID_CLOUD_ACCOUNT',
      });
    }
    const settings = ensureSettings();
    const list = Array.isArray(settings.cloudAccounts) ? [...settings.cloudAccounts] : [];
    const id = String(body.id || `aliyun-${regionId}-${Date.now()}`);
    const next = {
      id,
      provider: 'aliyun',
      name: String(body.name || `阿里云 ${regionId}`),
      regionId,
      accessKeyId,
      accessKeySecret,
      enabled: body.enabled !== false,
    };
    const idx = list.findIndex((a) => a.id === id);
    if (idx >= 0) list[idx] = next; else list.push(next);
    saveSettings({ ...settings, cloudAccounts: list });
    res.json({ success: true, account: publicAccount(next) });
  });

  // ── 删除账号 ──
  router.delete('/api/cloud/accounts/:id', (req, res) => {
    if (!writeEnabled()) {
      return res.status(403).json({ error: '云账号写入未启用（需要 OPENLOG_CLOUD_WRITE=1）', code: 'CLOUD_WRITE_DISABLED' });
    }
    const settings = ensureSettings();
    const list = (settings.cloudAccounts || []).filter((a) => a.id !== req.params.id);
    saveSettings({ ...settings, cloudAccounts: list });
    res.json({ success: true });
  });

  // ── 连通性测试（只读：调一次 ListInstances）──
  router.post('/api/cloud/accounts/:id/test', async (req, res) => {
    const acc = findAccount(req.params.id);
    if (!acc) return res.status(404).json({ error: '云账号不存在', code: 'NOT_FOUND' });
    const result = await listInstances({
      credentials: { accessKeyId: acc.accessKeyId, accessKeySecret: acc.accessKeySecret, securityToken: acc.securityToken },
      regionId: acc.regionId,
      pageSize: 5,
    });
    if (result.ok) {
      const total = result.body?.TotalCount ?? 0;
      return res.json({ ok: true, message: `连通正常，可见 ${total} 个 DSW 实例` });
    }
    return res.status(400).json({
      ok: false,
      message: result.hint ? `${result.error}（${result.hint}）` : result.error,
      code: result.code || 'CLOUD_TEST_FAILED',
    });
  });

  /**
   * 配额水位。
   *
   * ⚠️ 目前返回 available:false —— 因为配额指标走的是**云监控**（acs_pai_quota），
   * 而不是 PAI OpenAPI；云监控采集器还没接。这里刻意返回明确的状态对象，
   * 而不是 404：前端能显示「需要接云监控」而不是一个莫名的错误。
   */
  router.get('/api/cloud/aliyun/quota', (req, res) => {
    const acc = findAccount(String(req.query.account || ''));
    if (!acc) return res.status(404).json({ error: '云账号不存在', code: 'NOT_FOUND' });
    res.json({
      available: false,
      reason: '配额指标走云监控（namespace acs_pai_quota），采集器尚未接入',
      account: publicAccount(acc),
      // 字段占位：接上采集器后直接填，前端不用改结构
      gpu: null,
      cpu: null,
      memory: null,
    });
  });

  // ── 实例清单 + 闲置保护审计 ──
  router.get('/api/cloud/aliyun/instances', async (req, res) => {
    const acc = findAccount(String(req.query.account || ''));
    if (!acc) return res.status(404).json({ error: '云账号不存在', code: 'NOT_FOUND' });

    const credentials = {
      accessKeyId: acc.accessKeyId,
      accessKeySecret: acc.accessKeySecret,
      securityToken: acc.securityToken,
    };
    const list = await listInstances({ credentials, regionId: acc.regionId, pageSize: 100 });
    if (!list.ok) {
      return res.status(502).json({
        error: `读取实例清单失败：${list.error}`,
        code: list.code || 'CLOUD_LIST_FAILED',
        detail: list.hint || undefined,
      });
    }

    const raw = list.body?.Instances || list.body?.instances || [];
    const instances = raw.map((it) => ({
      instanceId: it.InstanceId || it.instanceId || '',
      status: it.Status || it.status || '',
      gpuType: it.GpuType || it.gpuType || '',
      // 卡数字段在不同版本里叫法不同，两个都试
      gpuCount: it.GpuCount ?? it.gpuCount ?? null,
      cpuCores: it.CpuCount ?? it.cpuCount ?? null,
      memoryGiB: it.Memory ?? it.memory ?? null,
      createTime: it.CreateTime || it.createTime || it.GmtCreateTime || '',
    }));

    // 逐个读闲置保护配置（实例多时是串行，但每个实例一次调用，量可控）
    const audited = [];
    for (const inst of instances.slice(0, 50)) {
      const culler = await getIdleInstanceCuller({ credentials, regionId: acc.regionId, instanceId: inst.instanceId });
      audited.push({ ...inst, culler: culler.ok ? culler.body : null });
    }

    const summary = summarizeProtection(audited);
    res.json({ total: list.body?.TotalCount ?? instances.length, instances: audited, protection: summary });
  });

  return router;
}
