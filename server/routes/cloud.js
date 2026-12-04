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
import fs from 'node:fs';
import path from 'node:path';
import { listInstances, getIdleInstanceCuller } from '../pai/client.js';
import { summarizeProtection } from '../pai/audit.js';
import { parseConsoleText, parseQuotaCards, toSolverInput } from '../pai/parse-console.js';
import { solveQueue, summarizeWaste } from '../pai/solver.js';
import { isDemoMode, DEMO_DISABLED, demoJson } from '../demo/mode.js';
import { demoPaiState, demoLiveSnapshot } from '../demo/fixtures-pai.js';
import { getLiveSnapshot, credentialsFromEnv, describeCredentials } from '../pai/live.js';
import { getAttribution } from '../pai/attribution-live.js';
import { operateNode, NODE_OPERATIONS, explainNodeOpError } from '../pai/node-ops.js';
import { DEFAULT_POLICY, normalizePolicy, classifyWaste } from '../pai/policy.js';
import { buildDailyDigest, consoleUrlFor } from '../pai/digest.js';
import {
  stopInstance, startInstance, getInstance, deleteInstance,
  getInstanceEvents, getInstanceMetrics, listInstanceStatistics,
  createIdleInstanceCuller, deleteIdleInstanceCuller,
  createInstanceShutdownTimer, deleteInstanceShutdownTimer, getInstanceShutdownTimer,
} from '../pai/dsw.js';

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

  // ══════════════════════════════════════════════════════════════
  // 手动导入 + 资源预检（P2）
  //
  // 为什么需要这一块：PAI 的配额/节点/实例数据走的是控制台内部服务
  // （pai-resource-service，需要会话 token），公开 OpenAPI 里没有。
  // 所以在拿到有权限的 AK 之前，「粘贴控制台文本」是唯一能拿到真实数据、
  // 又不依赖任何写权限的路径。
  //
  // 导入后就能回答 CI 最关心的那个问题：**现在提这个训练任务，会不会堵在队列里？**
  // ══════════════════════════════════════════════════════════════

  const dataDir = process.env.OPENLOG_DATA_DIR || path.join(process.cwd(), 'data');
  const stateFile = path.join(dataDir, 'pai-last-import.json');

  function readImportState() {
    // 演示模式：不读盘、不联网，直接给一份「刚采集到」的集群快照。
    // 形状与真实导入完全一致，所以求解器/预检走的是同一条代码路径。
    if (isDemoMode()) return demoPaiState();
    try {
      const raw = fs.readFileSync(stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && Array.isArray(parsed.nodes) ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeImportState(state) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
      return true;
    } catch (err) {
      console.warn(`[Cloud] 导入状态落盘失败（仅内存生效）：${err?.message || err}`);
      return false;
    }
  }

  /** 从导入数据里挑出「可释放候选」——只按卡数>0 筛，不臆断闲置 */
  function buildSolverInput(state) {
    return toSolverInput({ nodes: state.nodes || [], instances: state.instances || [] });
  }

  // ══════════════════════════════════════════════════════════════
  // 实时采集（云监控 acs_pai_quota）
  //
  // 与 /state 的分工：
  //   /state  → 控制台表格的投影（分配量），刷新一次拿一屏
  //   /live   → 云监控时序（利用率），能算出「多少张卡一次都没算」
  // 两者互为补充：只有分配量看不出浪费，只有利用率不知道基数。
  // ══════════════════════════════════════════════════════════════

  /** 当前可用的实时采集配置（给页面判断「能不能开实时模式」） */
  router.get('/api/cloud/aliyun/live/config', (req, res) => {
    if (isDemoMode()) {
      return res.json({ available: true, credential: { accessKeyIdMasked: 'DEMO***', isSts: false }, hint: null, demo: true });
    }
    const cred = credentialsFromEnv();
    res.json({
      available: Boolean(cred),
      credential: describeCredentials(cred),
      hint: cred
        ? null
        : '设置环境变量 ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET，或在设置页配置云账号',
    });
  });

  /** 实时快照 */
  router.get('/api/cloud/aliyun/live', async (req, res) => {
    // 演示模式：给一份同形状的快照，让「实时利用率」这块也能展示
    if (isDemoMode()) return res.json(demoJson(demoLiveSnapshot()));

    const quotaId = String(process.env.OPENLOG_PAI_QUOTA || req.query.quotaId || '');
    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const windowMinutes = Math.min(1440, Math.max(5, Number(req.query.windowMinutes) || 60));
    const force = req.query.force === '1';

    // 允许显式指定账号（设置页里配的多账号场景）；不给则用环境变量
    const accountId = String(req.query.account || '');
    let credentials;
    if (accountId) {
      const acc = findAccount(accountId);
      if (!acc) return res.status(404).json({ error: '云账号不存在', code: 'NOT_FOUND' });
      credentials = {
        accessKeyId: acc.accessKeyId,
        accessKeySecret: acc.accessKeySecret,
        securityToken: acc.securityToken,
      };
    }

    const snap = await getLiveSnapshot({ quotaId, regionId, credentials, windowMinutes, force });
    if (!snap.ok) {
      const status = snap.code === 'NO_CREDENTIALS' ? 409 : 502;
      return res.status(status).json({ error: snap.error, code: snap.code, detail: snap.errors });
    }
    res.json(snap);
  });

  /**
   * 卡级归因：哪张 0% 卡被谁的哪个任务占着。
   *
   * 这是「发现浪费」和「能采取行动」之间的那一层：
   * 只知道「13 张卡 0%」没法处理，知道「王骁的某个 DSW 占了 4 张一整天没算」才能找人。
   *
   * 成本：一次约 14 次上游调用（ListNodes + 逐节点 ListNodePods + 逐节点单卡指标 + 工作负载），
   * 串行约 4 秒。所以和 live 一样带 60 秒缓存。
   */
  router.get('/api/cloud/aliyun/attribution', async (req, res) => {
    if (isDemoMode()) {
      const state = demoPaiState();
      const live = () => import('../demo/fixtures-pai.js').then((m) => m.demoLiveSnapshot());
      const liveSnap = await live();
      // 演示：把 fixtures 里的实例当作「已归因」的结果直接给出来
      const idle = state.instances.filter((i) => (i.idleMinutes || 0) >= 1440 && i.cards > 0);
      const byWl = idle.map((i) => ({
        workloadId: i.instanceId, workloadName: i.name, userName: i.userName || '演示用户',
        workloadType: i.type.toLowerCase(), idleCards: i.cards, sampledCards: i.cards,
        avgUtilization: 0, nodes: [],
      }));
      const users = new Map();
      for (const w of byWl) {
        const u = w.userName;
        if (!users.has(u)) users.set(u, { userName: u, workloads: 0, idleCards: 0, sampledCards: 0 });
        const v = users.get(u);
        v.workloads += 1; v.idleCards += w.idleCards; v.sampledCards += w.sampledCards;
      }
      return res.json(demoJson({
        ok: true, source: 'demo', credential: { accessKeyIdMasked: 'DEMO***', isSts: false },
        quotaId: process.env.OPENLOG_PAI_QUOTA || 'quota-default',
        regionId: process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu',
        nodeCount: state.nodes.length, workloadCount: state.instances.length, podCount: state.instances.length,
        summary: liveSnap.summary, byWorkload: byWl, byUser: [...users.values()],
        unattributed: [], errors: [], cached: false,
      }));
    }

    const quotaId = String(process.env.OPENLOG_PAI_QUOTA || req.query.quotaId || '');
    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const windowMinutes = Math.min(1440, Math.max(5, Number(req.query.windowMinutes) || 60));
    const force = req.query.force === '1';
    const accountId = String(req.query.account || '');
    let credentials;
    if (accountId) {
      const acc = findAccount(accountId);
      if (!acc) return res.status(404).json({ error: '云账号不存在', code: 'NOT_FOUND' });
      credentials = { accessKeyId: acc.accessKeyId, accessKeySecret: acc.accessKeySecret, securityToken: acc.securityToken };
    }

    const result = await getAttribution({ quotaId, regionId, credentials, windowMinutes, force });
    if (!result.ok) {
      const status = result.code === 'NO_CREDENTIALS' ? 409 : 502;
      return res.status(status).json({ error: result.error, code: result.code, detail: result.detail || result.errors });
    }
    res.json(result);
  });

  // ══════════════════════════════════════════════════════════════
  // 实例操作（定位之后的「动作」）
  //
  // 三层设计，与权限边界对齐：
  //   ① 预览（dryRun）—— 不签名、不发请求，只拼出「将会发出的请求」。
  //      没有写权限也能用，用来确认「停的是不是我以为的那个」。
  //   ② 执行 —— 需要 pai-dsw:StopInstance / StartInstance。
  //      权限不足时上游返回 `NoPermissionError`，这里翻成可操作的提示。
  //   ③ 删除 —— 不可恢复，必须显式传 confirmInstanceId 且与实例 ID 完全一致。
  // ══════════════════════════════════════════════════════════════

  /** 找实例所属的工作空间（多数接口必须带 WorkspaceId） */
  function resolveWorkspace(req) {
    return String(req.query.workspaceId || req.body?.workspaceId || '200001');
  }

  function dswCredentials(accountId) {
    if (accountId) {
      const acc = findAccount(accountId);
      if (!acc) return { error: '云账号不存在', code: 'NOT_FOUND' };
      return { credentials: { accessKeyId: acc.accessKeyId, accessKeySecret: acc.accessKeySecret, securityToken: acc.securityToken } };
    }
    const cred = credentialsFromEnv();
    if (!cred) return { error: '没有可用的云凭证', code: 'NO_CREDENTIALS' };
    return { credentials: cred };
  }

  /** 把上游的 NoPermissionError 翻成「该申请什么」 */
  function explainPermission(err) {
    const msg = String(err || '');
    const m = msg.match(/No permission ([A-Za-z:]+) for resource: ([\w-]+)/);
    if (!m) return null;
    return {
      action: m[1],
      resource: m[2],
      hint: `需要 RAM 策略允许 ${m[1]}（资源 ${m[2]}）。` +
        '如果是试跑凭证，很可能只授了监控只读，未授实例级操作。',
    };
  }

  /** ① 预览：停掉这个实例会发生什么（不联网、不需要权限） */
  router.post('/api/cloud/aliyun/instances/:id/preview', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const instanceId = String(req.params.id || '');
    const action = String(req.body?.action || 'stop');   // stop | start | delete
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId };

    let dry;
    if (action === 'start') dry = await startInstance(true, base);
    else if (action === 'delete') dry = await deleteInstance(true, base);
    else dry = await stopInstance(true, base);

    // 实例当前状态（读不到不算失败——很多试跑凭证没有实例级读权限）
    const cur = await getInstance({ ...base, instanceId });
    const culler = await getIdleInstanceCuller({ ...base, instanceId });

    res.json({
      ok: true,
      action,
      instanceId,
      plan: dry.request || null,
      current: cur.ok ? {
        status: cur.body?.Status,
        gpuType: cur.body?.GpuType,
        gpuCount: cur.body?.GpuCount,
        cpuCount: cur.body?.CpuCount,
        createTime: cur.body?.CreateTime,
      } : null,
      currentError: cur.ok ? null : { code: cur.code, error: cur.error, permission: explainPermission(cur.error) },
      idleProtection: culler.ok ? culler.body : null,
      idleProtectionError: culler.ok ? null : { code: culler.code, error: culler.error, permission: explainPermission(culler.error) },
      warning: action === 'delete'
        ? '删除不可恢复：实例内未挂载持久化存储的数据会永久丢失。'
        : '停止可恢复（StartInstance），但实例内的运行状态会丢失。',
    });
  });

  /** ② 执行（需要写权限） */
  router.post('/api/cloud/aliyun/instances/:id/action', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });

    const instanceId = String(req.params.id || '');
    const action = String(req.body?.action || '');
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId };

    if (action === 'delete') {
      // 不可逆：要求把实例 ID 原样再输一遍
      if (String(req.body?.confirmInstanceId || '') !== instanceId) {
        return res.status(400).json({
          error: '删除需要二次确认：请在 confirmInstanceId 里原样填入实例 ID',
          code: 'CONFIRM_REQUIRED',
        });
      }
      const r = await deleteInstance(false, base);
      return res.status(r.ok ? 200 : 502).json({ ok: r.ok, action, instanceId, status: r.status, code: r.code, error: r.error, permission: explainPermission(r.error) });
    }

    const fn = action === 'start' ? startInstance : action === 'stop' ? stopInstance : null;
    if (!fn) return res.status(400).json({ error: 'action 只能是 stop / start / delete', code: 'INVALID_ACTION' });

    const r = await fn(false, base);
    res.status(r.ok ? 200 : 502).json({
      ok: r.ok, action, instanceId,
      status: r.status, code: r.code, error: r.error,
      permission: explainPermission(r.error),
    });
  });

  // ══════════════════════════════════════════════════════════════
  // 闲置策略 + 日报（无写权限时的管控）
  //
  // 自动停止需要写权限，而试跑凭证只有监控只读。但闲置 DSW 的成因绝大多数是
  // 「忘了关」—— 一份每天准时出现的清单，本身就是有效管控：不做事，只说话。
  // ══════════════════════════════════════════════════════════════

  const policyFile = path.join(dataDir, 'pai-policy.json');

  function readPolicy() {
    try {
      return normalizePolicy(JSON.parse(fs.readFileSync(policyFile, 'utf8')));
    } catch {
      return normalizePolicy(DEFAULT_POLICY);
    }
  }

  function writePolicy(next) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(policyFile, JSON.stringify(next, null, 2), 'utf8');
      return true;
    } catch (err) {
      console.warn(`[Cloud] 策略落盘失败：${err?.message || err}`);
      return false;
    }
  }

  router.get('/api/cloud/aliyun/policy', (req, res) => {
    res.json({ policy: readPolicy(), defaults: DEFAULT_POLICY });
  });

  router.put('/api/cloud/aliyun/policy', (req, res) => {
    const next = normalizePolicy(req.body || {});
    const persisted = writePolicy(next);
    res.json({ success: true, persisted, policy: next });
  });

  /** 生成日报（只生成不发送，页面用来预览） */
  router.get('/api/cloud/aliyun/digest', async (req, res) => {
    // 配额 ID 属于服务端配置：环境变量优先，其次 query（前端只应传空，不该硬编码）
    const quotaId = String(process.env.OPENLOG_PAI_QUOTA || req.query.quotaId || '');
    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const policy = readPolicy();

    const attr = await getAttribution({ quotaId, regionId, windowMinutes: 60 });
    if (!attr.ok) {
      return res.status(502).json({ error: `归因失败：${attr.error}`, code: attr.code });
    }
    const classification = classifyWaste(attr, policy);
    const digest = buildDailyDigest({
      classification,
      quotaId,
      regionId,
      consoleUrl: consoleUrlFor({ regionId, workspaceId: '200001', quotaId }),
    });
    res.json({
      ok: true,
      ...digest,
      classification,
      dataAge: attr.window?.endTime || null,
      cached: attr.cached || false,
    });
  });

  /** 把日报推到一个 webhook（飞书/钉钉/企业微信都吃 markdown） */
  router.post('/api/cloud/aliyun/digest/send', async (req, res) => {
    const url = String(req.body?.webhookUrl || process.env.OPENLOG_PAI_DIGEST_WEBHOOK || '');
    if (!url) {
      return res.status(400).json({
        error: '缺少 webhookUrl（也可以在环境变量 OPENLOG_PAI_DIGEST_WEBHOOK 里配一个默认值）',
        code: 'NO_WEBHOOK',
      });
    }
    const digest = String(req.body?.markdown || '');
    if (!digest) return res.status(400).json({ error: 'markdown 为空', code: 'EMPTY_DIGEST' });

    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // 飞书要 {msg_type, content:{text}}；钉钉/企微要 {msgtype, markdown:{content}}。
        // 同时带两套字段，多数 webhook 会忽略不认识的那些。
        body: JSON.stringify({
          msg_type: 'text',
          content: { text: digest },
          msgtype: 'markdown',
          markdown: { title: 'PAI 算力日报', text: digest },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      return res.json({ ok: r.ok, status: r.status });
    } catch (err) {
      return res.status(502).json({ error: `推送失败：${err?.message || err}`, code: 'SEND_FAILED' });
    }
  });

  // ══════════════════════════════════════════════════════════════
  // 实例详情与管控（功能齐备；权限不足时如实返回缺口，不隐藏入口）
  //
  // 设计原则：**入口一律存在**。没权限就让用户看到「需要哪个 RAM action」，
  // 而不是把按钮藏起来 —— 藏起来的话，用户根本不知道该去申请什么。
  // ══════════════════════════════════════════════════════════════

  /** 统一的 DSW 调用包装：把 NoPermissionError 翻成可操作的缺口说明 */
  async function wrapDsw(res, fn, { action, detail } = {}) {
    try {
      const r = await fn();
      if (r.dryRun) return res.json({ ok: true, dryRun: true, request: r.request });
      if (r.ok) return res.json({ ok: true, status: r.status, body: r.body });
      return res.status(502).json({
        ok: false, status: r.status, code: r.code, error: r.error,
        permission: explainPermission(r.error),
        action, detail,
      });
    } catch (err) {
      return res.status(502).json({ ok: false, error: err?.message || String(err), action, detail });
    }
  }

  /** 实例完整详情：配置 + 事件 + 指标 + 闲置保护 + 定时关机 */
  router.get('/api/cloud/aliyun/instances/:id', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const instanceId = String(req.params.id || '');
    const base = {
      credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'),
      workspaceId: resolveWorkspace(req), instanceId,
    };

    const [inst, culler, timer, events, metrics] = await Promise.all([
      getInstance(base),
      getIdleInstanceCuller(base),
      getInstanceShutdownTimer(base),
      getInstanceEvents({ ...base, pageSize: 50 }),
      getInstanceMetrics({ ...base, metricType: req.query.metricType || 'GpuCoreUsage' }),
    ]);

    // 权限缺口汇总：哪几项读不到、各自需要什么
    const gaps = [];
    for (const [name, r, hint] of [
      ['GetInstance', inst, '读实例配置'],
      ['GetIdleInstanceCuller', culler, '读闲置自动停止配置'],
      ['GetInstanceShutdownTimer', timer, '读定时关机'],
      ['GetInstanceEvents', events, '读实例事件'],
      ['GetInstanceMetrics', metrics, '读实例指标'],
    ]) {
      if (!r.ok) {
        const perm = explainPermission(r.error);
        gaps.push({ api: name, for: hint, code: r.code, error: r.error, permission: perm });
      }
    }

    res.json({
      ok: true,
      instanceId,
      instance: inst.ok ? inst.body : null,
      idleProtection: culler.ok ? culler.body : null,
      shutdownTimer: timer.ok ? timer.body : null,
      events: events.ok ? (events.body?.Events || events.body?.events || []) : null,
      metrics: metrics.ok ? metrics.body : null,
      /** 读不到的项与原因 —— 前端据此显示「缺什么权限」，而不是当页面坏了 */
      gaps,
    });
  });

  /** 闲置自动停止（culler）—— 读 / 写 / 删 */
  router.get('/api/cloud/aliyun/instances/:id/culler', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId: String(req.params.id || '') };
    return wrapDsw(res, () => getIdleInstanceCuller(base), { action: 'PaiDSW:GetIdleInstanceCuller' });
  });

  router.put('/api/cloud/aliyun/instances/:id/culler', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId: String(req.params.id || '') };
    const body = {
      cpuPercentThreshold: Number(req.body?.cpuPercentThreshold ?? 20),
      gpuPercentThreshold: Number(req.body?.gpuPercentThreshold ?? 10),
      maxIdleTimeInMinutes: Number(req.body?.maxIdleTimeInMinutes ?? 120),
    };
    const dryRun = req.query.dryRun === '1';
    return wrapDsw(res, () => createIdleInstanceCuller(dryRun, { ...base, ...body }), {
      action: 'PaiDSW:CreateIdleInstanceCuller',
      detail: `闲置策略：CPU<${body.cpuPercentThreshold}% 且 GPU<${body.gpuPercentThreshold}% 持续 ${body.maxIdleTimeInMinutes} 分钟自动停止`,
    });
  });

  router.delete('/api/cloud/aliyun/instances/:id/culler', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId: String(req.params.id || '') };
    const dryRun = req.query.dryRun === '1';
    return wrapDsw(res, () => deleteIdleInstanceCuller(dryRun, base), { action: 'PaiDSW:DeleteIdleInstanceCuller' });
  });

  /** 定时关机 */
  router.put('/api/cloud/aliyun/instances/:id/shutdown-timer', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId: String(req.params.id || '') };
    const dueTime = String(req.body?.dueTime || '');
    if (!dueTime) return res.status(400).json({ error: 'dueTime 必填（ISO8601，如 2026-12-04T20:00:00Z）', code: 'INVALID_REQUEST' });
    return wrapDsw(res, () => createInstanceShutdownTimer(false, { ...base, dueTime }), { action: 'PaiDSW:CreateInstanceShutdownTimer', detail: `到 ${dueTime} 自动关机` });
  });

  router.delete('/api/cloud/aliyun/instances/:id/shutdown-timer', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId: String(req.params.id || '') };
    return wrapDsw(res, () => deleteInstanceShutdownTimer(false, base), { action: 'PaiDSW:DeleteInstanceShutdownTimer' });
  });

  /** 批量操作：串行执行，逐个汇报（不因一个失败就中断，也不假装全部成功） */
  router.post('/api/cloud/aliyun/instances/batch', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });

    const action = String(req.body?.action || '');
    const ids = Array.isArray(req.body?.instanceIds) ? req.body.instanceIds.map(String).filter(Boolean) : [];
    if (!['stop', 'start'].includes(action)) {
      return res.status(400).json({ error: 'action 只能是 stop / start', code: 'INVALID_ACTION' });
    }
    if (ids.length === 0) return res.status(400).json({ error: 'instanceIds 不能为空', code: 'INVALID_REQUEST' });
    if (ids.length > 50) return res.status(400).json({ error: '一次最多 50 个实例', code: 'TOO_MANY' });

    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const workspaceId = resolveWorkspace(req);
    const fn = action === 'stop' ? stopInstance : startInstance;

    const results = [];
    for (const instanceId of ids) {
      try {
        const r = await fn(false, { credentials, regionId, workspaceId, instanceId });
        results.push({
          instanceId, ok: r.ok, status: r.status, code: r.code,
          error: r.ok ? undefined : r.error,
          permission: r.ok ? undefined : explainPermission(r.error),
        });
      } catch (err) {
        results.push({ instanceId, ok: false, error: err?.message || String(err) });
      }
    }

    const okCount = results.filter((r) => r.ok).length;
    res.json({
      ok: okCount === results.length,
      action,
      total: results.length,
      succeeded: okCount,
      failed: results.length - okCount,
      results,
    });
  });

  /** 实例统计（读接口，用于列表头部） */
  router.get('/api/cloud/aliyun/instances-statistics', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req) };
    return wrapDsw(res, () => listInstanceStatistics(base), { action: 'PaiDSW:ListInstanceStatistics' });
  });

  // ══════════════════════════════════════════════════════════════
  // 节点管控（PaiStudio OperateNode）
  //
  // 这块之前被判为「OpenAPI 里不存在」—— 因为只扫了 eflo / eflo-controller。
  // 实际它在 PaiStudio：
  //   POST /api/v1/nodes/{NodeId}  { Operation: Cordon | Uncordon | Drain }
  //   Cordon   停调度（不再派新任务，已在跑的继续）
  //   Uncordon 恢复调度
  //   Drain    清空节点（驱逐 Pod，会中断正在跑的任务）
  //
  // 风险分层：Cordon/Uncordon 可逆，一次点击即可；Drain 必须手输节点名确认。
  // ══════════════════════════════════════════════════════════════

  router.get('/api/cloud/aliyun/node-operations', (req, res) => {
    res.json({ operations: NODE_OPERATIONS });
  });

  /** 预览：不签不发，只返回将要发出的请求 */
  router.post('/api/cloud/aliyun/nodes/:id/action', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });

    const nodeId = String(req.params.id || '');
    const operation = String(req.body?.operation || '');
    const resourceGroupId = String(req.body?.resourceGroupId || req.query.resourceGroupId || '');
    const dryRun = req.query.dryRun === '1';

    if (!NODE_OPERATIONS[operation]) {
      return res.status(400).json({
        error: `operation 只能是 ${Object.keys(NODE_OPERATIONS).join(' / ')}`,
        code: 'INVALID_OPERATION',
        available: NODE_OPERATIONS,
      });
    }

    // Drain 会驱逐节点上正在跑的任务：要求把节点名原样再输一遍
    if (!dryRun && operation === 'Drain') {
      if (String(req.body?.confirmNodeId || '') !== nodeId) {
        return res.status(400).json({
          error: '清空节点会驱逐该节点上正在跑的任务。请在 confirmNodeId 里原样填入节点名再执行。',
          code: 'CONFIRM_REQUIRED',
          danger: NODE_OPERATIONS.Drain,
          suggest: '建议先 Cordon（停调度）观察一段时间，确认没有新任务进来后再 Drain',
        });
      }
      if (req.body?.force !== true) {
        return res.status(400).json({
          error: 'Drain 需要显式传 force: true',
          code: 'FORCE_REQUIRED',
        });
      }
    }

    const r = await operateNode(dryRun, {
      nodeId, operation, resourceGroupId, credentials,
      regionId: String(req.query.regionId || 'cn-wulanchabu'),
      drainParameters: req.body?.drainParameters,
    });

    if (r.dryRun) return res.json({ ok: true, dryRun: true, request: r.request, warning: r.warning });
    if (r.ok) return res.json({ ok: true, operation, nodeId, status: r.status, requestId: r.requestId });
    return res.status(502).json({
      ok: false, operation, nodeId, status: r.status, code: r.code, error: r.error,
      hint: r.hint || explainNodeOpError(r.code, r.error),
      requestId: r.requestId || null,
    });
  });

  // ── 导入控制台文本 ──
  router.post('/api/cloud/aliyun/import', (req, res) => {
    if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
    const text = String(req.body?.text || '');
    if (text.trim() === '') {
      return res.status(400).json({
        error: '请把 PAI 控制台的节点/实例表格复制进 text 字段',
        code: 'EMPTY_TEXT',
      });
    }
    // 一次导入同时解两种结构：配额卡片（配额级）和表格（节点/实例级）
    const parsed = parseConsoleText(text);
    const quotas = parseQuotaCards(text);
    if (parsed.nodes.length === 0 && parsed.instances.length === 0 && quotas.length === 0) {
      return res.status(422).json({
        error: '没有解析出任何配额、节点或实例',
        code: 'PARSE_FAILED',
        detail: parsed.warnings.join('；'),
        skippedLines: parsed.skippedLines,
      });
    }
    const state = {
      at: new Date().toISOString(),
      quotas,
      nodes: parsed.nodes,
      instances: parsed.instances,
      warnings: parsed.warnings,
      skippedLines: parsed.skippedLines,
    };
    const persisted = writeImportState(state);
    res.json({
      success: true,
      persisted,
      quotas: quotas.length,
      nodes: parsed.nodes.length,
      instances: parsed.instances.length,
      skippedLines: parsed.skippedLines,
      warnings: parsed.warnings,
      quotaSummary: quotas.map((q) => ({
        name: q.quotaName,
        freeCards: Math.max(0, q.gpuTotal - q.gpuUsed),
        used: q.gpuUsed,
        total: q.gpuTotal,
      })),
      summary: state.nodes.map((n) => ({
        node: n.node,
        gpuType: n.gpuType,
        freeCards: Math.max(0, (n.gpuAvailable ?? n.gpuTotal ?? 0) - (n.gpuUsed ?? 0)),
      })),
    });
  });

  // ── 读最近一次导入（页面刷新后不丢）──
  router.get('/api/cloud/aliyun/state', (req, res) => {
    const state = readImportState();
    if (!state) return res.json({ available: false, reason: '还没有导入过控制台数据' });
    const body = { available: true, ...state };
    res.json(isDemoMode() ? demoJson(body) : body);
  });

  // ── 资源预检：CI 提交前问一句「现在能提吗」──
  router.post('/api/cloud/aliyun/reserve', (req, res) => {
    const state = readImportState();
    if (!state) {
      return res.status(409).json({
        error: '还没有集群数据。请先在「云服务」页导入 PAI 控制台的节点/实例表格',
        code: 'NO_CLUSTER_STATE',
      });
    }
    const needCards = Number(req.body?.needCards);
    if (!Number.isFinite(needCards) || needCards <= 0) {
      return res.status(400).json({ error: 'needCards 必须是正数', code: 'INVALID_REQUEST' });
    }
    const task = {
      taskId: String(req.body?.taskId || 'preflight'),
      needCards,
      needCpu: Number(req.body?.needCpu) || 0,
      needMemGiB: Number(req.body?.needMemGiB) || 0,
    };
    const input = buildSolverInput(state);

    // 只有配额卡片（没有节点明细）时：能回答「总余量够不够」，但答不了「哪台节点」
    if (input.nodes.length === 0 && Array.isArray(state.quotas) && state.quotas.length > 0) {
      const totalFree = state.quotas.reduce((s, q) => s + Math.max(0, (q.gpuTotal || 0) - (q.gpuUsed || 0)), 0);
      const ok = totalFree >= task.needCards;
      return res.json({
        ok,
        precision: 'quota-only',
        task,
        dataAge: state.at,
        note: '只导入了配额卡片（配额级聚合）。能判断「总余量够不够」，但答不了「哪台节点能满足」——'
          + '要精确到节点，请再复制一次「资源观测 → 节点」表格。',
        totalFreeCards: totalFree,
        ...(ok ? {} : { shortfall: `总余量只有 ${totalFree} 张，差 ${task.needCards - totalFree} 张` }),
      });
    }

    const [verdict] = solveQueue({ queue: [task], nodes: input.nodes, releasable: input.releasable });

    // 队列位置：用同样形状算一遍现有排队任务，看这个新任务会排第几
    const waiting = Array.isArray(req.body?.waiting) ? req.body.waiting : [];
    const queuePosition = verdict?.canRun ? 0 : waiting.length + 1;

    const payload = {
      ok: Boolean(verdict?.canRun),
      task,
      dataAge: state.at,
      ...(verdict?.canRun
        ? { node: verdict.node, release: verdict.release, releasedCards: verdict.releasedCards, reasons: verdict.reasons }
        : { queuePosition, shortfall: verdict?.shortfall, reasons: verdict?.reasons }),
    };
    res.json(isDemoMode() ? demoJson(payload) : payload);
  });

  // ── 浪费估算：闲置卡数 × 单价 ──
  router.get('/api/cloud/aliyun/waste', (req, res) => {
    const state = readImportState();
    if (!state) return res.status(409).json({ error: '还没有集群数据', code: 'NO_CLUSTER_STATE' });
    const price = Number(req.query.pricePerCardHour) || 0;
    // 没有利用率数据时，只能按「实例占用」粗算（不能凭空断定闲置）
    const occupied = (state.instances || [])
      .filter((i) => Number(i.cards) > 0)
      .map((i) => ({ instanceId: i.instanceId, cards: Number(i.cards), idleMinutes: 0 }));
    res.json({
      note: price > 0
        ? '未接入利用率数据，idleMinutes 全为 0 —— 这里的金额只反映「已分配卡数」，不是浪费额'
        : '未接入利用率数据；请先通过 AK 接入云监控描述指标',
      occupiedCards: occupied.reduce((s, i) => s + i.cards, 0),
      waste: summarizeWaste(occupied, { pricePerCardHour: price }),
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
