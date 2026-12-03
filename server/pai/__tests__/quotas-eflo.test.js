/**
 * 配额中心（quotas）+ 灵骏（eflo / eflo-controller）客户端契约测试。
 *
 * 这里测的重点不是解析，而是**探测结论别被后来的改动悄悄推翻**：
 *   1. 两个产品都是 RPC + POST form（header 里没有 Authorization: ACS3-...），
 *      改回 V3 签名会立刻在这里红；
 *   2. 权限失败要归一化成 `Forbidden.RAM`，而不是抛异常或者吞掉；
 *   3. 灵骏没有停/启调度、清空节点这三种接口 —— 必须返回 `not_supported`，
 *      绝不能返回空数组让上层误判成"集群是空的"。
 *
 * 这些数值都来自实机探测（见两个源文件顶部的探测日志），mock 只负责固定形状。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  callQuotas, normalizeQuota, normalizeQuotasError, listProducts, listProductQuotas,
  collectProductQuotas, summarizeQuotas, getQuotaUtilizationOverview, listQuotaUtilizationReport,
  QUOTA_UTILIZATION_SUPPORT, QUOTAS_HOST, QUOTAS_VERSION, FORBIDDEN,
} from '../quotas.js';
import {
  callEflo, normalizeEfloError, normalizeNode, listClusters, listClusterNodes,
  collectClusterNodes, describeNode, listVpds, stopScheduling, startScheduling, clearNode,
  describeNodeInventory, NOT_SUPPORTED, DEFAULT_REGION,
} from '../eflo.js';

const CRED = { accessKeyId: 'testid', accessKeySecret: 'testsecret' };

/** 抓 fetch 的调用，返回结构化记录 */
function mockFetch(handler) {
  const calls = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init = {}) => {
    const rec = {
      url: String(url),
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body ? String(init.body) : '',
      form: new URLSearchParams(init.body ? String(init.body) : ''),
    };
    calls.push(rec);
    const out = await handler(rec, calls.length);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out.body ?? {}), { status: out.status ?? 200 });
  });
  return calls;
}

const json = (body, status = 200) => ({ body, status });

afterEach(() => { vi.restoreAllMocks(); });

// ─────────────────────────────────────────────────────────────────────────────
// 配额中心：协议契约
// ─────────────────────────────────────────────────────────────────────────────
describe('quotas.callQuotas —— 协议是 RPC（form body 里带 Action + Signature）', () => {
  it('POST 到全局域名，参数进表单体，带 Action / Version / Signature', async () => {
    const calls = mockFetch(() => json({ RequestId: 'r1', ProductInfo: [], TotalCount: 0 }));

    const r = await callQuotas({ action: 'ListProducts', credentials: CRED });
    expect(r.ok).toBe(true);

    const c = calls[0];
    expect(c.url).toBe(`https://${QUOTAS_HOST}/`);            // 不带 region 子域
    expect(c.url).not.toContain('/?');                          // 参数不在 query 上
    expect(c.method).toBe('POST');
    expect(c.headers['content-type']).toBe('application/x-www-form-urlencoded');

    expect(c.form.get('Action')).toBe('ListProducts');
    expect(c.form.get('Version')).toBe(QUOTAS_VERSION);
    expect(c.form.get('Format')).toBe('JSON');
    expect(c.form.get('SignatureMethod')).toBe('HMAC-SHA1');
    expect(c.form.get('AccessKeyId')).toBe('testid');
    expect(c.form.get('Signature')).toBeTruthy();
    // RPC 的判据：签名在参数里，不在 header
    expect(c.headers.authorization).toBeUndefined();
    expect(c.headers['x-acs-action']).toBeUndefined();
  });

  it('签名字段稳定：同一批参数里 Signature 只出现一次', async () => {
    const calls = mockFetch(() => json({}));
    await callQuotas({ action: 'ListProducts', credentials: CRED });
    const sigs = [...calls[0].form.keys()].filter((k) => k === 'Signature');
    expect(sigs).toHaveLength(1);
  });

  it('缺凭证直接抛错（不允许静默发出未签名请求）', async () => {
    await expect(callQuotas({ action: 'ListProducts', credentials: {} })).rejects.toThrow(/AccessKeyId/);
  });

  it('空串参数不上送（阿里云会因为空 MaxResults 报 PARAMETER.ILLEGALL）', async () => {
    const calls = mockFetch(() => json({}));
    await callQuotas({ action: 'ListProducts', params: { NextToken: '', MaxResults: undefined }, credentials: CRED });
    expect(calls[0].form.has('NextToken')).toBe(false);
    expect(calls[0].form.has('MaxResults')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 配额中心：归一化
// ─────────────────────────────────────────────────────────────────────────────
describe('quotas 归一化', () => {
  it('normalizeQuota 算使用率，TotalQuota=0 时不给假 0%', () => {
    const q = normalizeQuota({
      QuotaActionCode: 'q_ecs_share', QuotaName: '镜像共享', ProductCode: 'ecs',
      TotalQuota: 20, TotalUsage: 5, QuotaCategory: 'CommonQuota',
    });
    expect(q.totalQuota).toBe(20);
    expect(q.totalUsage).toBe(5);
    expect(q.usagePercent).toBe(25);

    const zero = normalizeQuota({ QuotaActionCode: 'x', TotalQuota: 0, TotalUsage: 0 });
    expect(zero.usagePercent).toBeNull();  // 不能算成 0%，那是假的
  });

  it('流控配额没有 TotalUsage 时 usagePercent 为 null（PAI 的配额就是这种）', () => {
    const q = normalizeQuota({
      QuotaActionCode: 'f_5xsz8r', QuotaName: 'CreateWorkspace', QuotaCategory: 'FlowControl',
      TotalQuota: 20, UsageMetric: { MetricNamespace: 'acs_quotas_flowcontrol' },
    });
    expect(q.quotaCategory).toBe('FlowControl');
    expect(q.totalUsage).toBeNull();
    expect(q.usagePercent).toBeNull();
    expect(q.usageMetric.MetricNamespace).toBe('acs_quotas_flowcontrol');
  });

  it('summarizeQuotas 给出条数 / 可度量条数 / 最高使用率', () => {
    const s = summarizeQuotas([
      normalizeQuota({ QuotaActionCode: 'a', TotalQuota: 100, TotalUsage: 30, QuotaCategory: 'CommonQuota' }),
      normalizeQuota({ QuotaActionCode: 'b', TotalQuota: 100, TotalUsage: 90, QuotaCategory: 'CommonQuota' }),
      normalizeQuota({ QuotaActionCode: 'c', QuotaCategory: 'FlowControl' }),
    ]);
    expect(s.count).toBe(3);
    expect(s.measurable).toBe(2);
    expect(s.topUsage).toEqual({ quotaActionCode: 'b', usagePercent: 90 });
    expect(s.byCategory).toEqual({ CommonQuota: 2, FlowControl: 1 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 配额中心：翻页
// ─────────────────────────────────────────────────────────────────────────────
describe('quotas 翻页', () => {
  it('listProducts 跟 NextToken 翻完两页', async () => {
    const calls = mockFetch((_c, n) => (n === 1
      ? json({ TotalCount: 3, NextToken: '53', ProductInfo: [{ ProductCode: 'learn', ProductName: '人工智能平台 PAI' }] })
      : json({ TotalCount: 3, NextToken: '', ProductInfo: [{ ProductCode: 'bccluster', ProductName: '智能计算灵骏' }] })));

    const r = await listProducts({ credentials: CRED });
    expect(r.ok).toBe(true);
    expect(r.pages).toBe(2);
    expect(r.totalCount).toBe(3);
    expect(r.products.map((p) => p.productCode)).toEqual(['learn', 'bccluster']);
    expect(calls[1].form.get('NextToken')).toBe('53');
  });

  it('翻页中途失败时保留已拿到的部分（不整段丢弃）', async () => {
    mockFetch((_c, n) => (n === 1
      ? json({ NextToken: 'p2', ProductInfo: [{ ProductCode: 'ecs' }] })
      : json({ Code: 'Throttling.User', Message: 'flow control', RequestId: 'r9' }, 400)));

    const r = await listProducts({ credentials: CRED });
    expect(r.ok).toBe(false);
    expect(r.products.map((p) => p.productCode)).toEqual(['ecs']);
    expect(r.code).toBe('Throttling.User');
  });
});

describe('quotas.listProductQuotas', () => {
  it('PAI 必须带 QuotaCategory=FlowControl（否则服务端 400 PARAMETER.ILLEGALL）', async () => {
    const calls = mockFetch(() => json({ TotalCount: 7047, Quotas: [] }));

    await listProductQuotas({ credentials: CRED, productCode: 'learn', quotaCategory: 'FlowControl' });
    expect(calls[0].form.get('ProductCode')).toBe('learn');
    expect(calls[0].form.get('QuotaCategory')).toBe('FlowControl');

    await listProductQuotas({ credentials: CRED, productCode: 'learn' });
    expect(calls[1].form.has('QuotaCategory')).toBe(false);  // 缺省 = 服务端默认
  });

  it('缺 productCode 时本地拦住，不发请求', async () => {
    const calls = mockFetch(() => json({}));
    const r = await listProductQuotas({ credentials: CRED });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('MissingProductCode');
    expect(calls).toHaveLength(0);
  });

  it('collectProductQuotas 聚合两页 + 汇总', async () => {
    mockFetch((_c, n) => (n === 1
      ? json({ TotalCount: 2, NextToken: 'eyJwYWdlIjoyfQ==', Quotas: [{ QuotaActionCode: 'a', TotalQuota: 10, TotalUsage: 2, QuotaCategory: 'CommonQuota' }] })
      : json({ TotalCount: 2, Quotas: [{ QuotaActionCode: 'b', TotalQuota: 10, TotalUsage: 7, QuotaCategory: 'CommonQuota' }] })));

    const r = await collectProductQuotas({ credentials: CRED, productCode: 'bccluster' });
    expect(r.ok).toBe(true);
    expect(r.quotas.map((q) => q.quotaActionCode)).toEqual(['a', 'b']);
    expect(r.summary.count).toBe(2);
    expect(r.summary.topUsage.quotaActionCode).toBe('b');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 配额中心：错误处理
// ─────────────────────────────────────────────────────────────────────────────
describe('quotas 错误处理', () => {
  it('403 返回 {ok:false, code:Forbidden.RAM}，不抛错', async () => {
    mockFetch(() => json({
      Code: 'RAM.PERMISSION.DENIED',
      Message: 'You do not have access.',
      RequestId: '01A2-REQ',
      AccessDeniedDetail: {
        NoPermissionType: 'ExplicitDeny',
        AuthAction: 'quotas:ListQuotaUtilizationReport',
        PolicyType: 'AccountLevelIdentityBasedPolicy',
      },
    }, 400));

    const r = await listQuotaUtilizationReport({ credentials: CRED });
    expect(r.ok).toBe(false);
    expect(r.code).toBe(FORBIDDEN);
    expect(r.code).toBe('Forbidden.RAM');
    expect(r.vendorCode).toBe('RAM.PERMISSION.DENIED');
    expect(r.requestId).toBe('01A2-REQ');
    expect(r.denied).toEqual({
      type: 'ExplicitDeny',
      action: 'quotas:ListQuotaUtilizationReport',
      policyType: 'AccountLevelIdentityBasedPolicy',
    });
    expect(r.reports).toEqual([]);
  });

  it('404 的 InvalidAction.NotFound 不冒充权限错误（那是接口不存在）', () => {
    const r = normalizeQuotasError(404, { Code: 'InvalidAction.NotFound', Message: 'Specified api is not found' });
    expect(r.code).toBe('InvalidAction.NotFound');
    expect(r.denied).toBeUndefined();
  });

  it('网络异常归一化成 network_error，不抛出', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    const r = await callQuotas({ action: 'ListProducts', credentials: CRED });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('network_error');
    expect(r.error).toContain('fetch failed');
  });

  it('非 JSON 响应（网关 502 页）不炸 JSON.parse', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>502</html>', { status: 502 }));
    const r = await callQuotas({ action: 'ListProducts', credentials: CRED });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('HTTP_502');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 配额中心：使用率概览 —— 存在的接口 + 明确的拒绝 + 降级方案
// ─────────────────────────────────────────────────────────────────────────────
describe('quotas 使用率三件套', () => {
  it('能力声明为不可用，并给出 cms 降级指标', () => {
    expect(QUOTA_UTILIZATION_SUPPORT.supported).toBe(false);
    expect(QUOTA_UTILIZATION_SUPPORT.denyType).toBe('ExplicitDeny');
    expect(QUOTA_UTILIZATION_SUPPORT.fallback.metrics)
      .toContain('QUOTA_GPU_ACCELERATOR_REQUEST');
  });

  it('真调用并把 ExplicitDeny 带回，同时挂上 fallback', async () => {
    const calls = mockFetch(() => json({
      Code: 'RAM.PERMISSION.DENIED', Message: 'You do not have access.', RequestId: 'req-ov',
      AccessDeniedDetail: { NoPermissionType: 'ExplicitDeny', AuthAction: 'quotas:GetQuotaUtilizationOverview' },
    }, 400));

    const r = await getQuotaUtilizationOverview({ credentials: CRED });
    expect(calls[0].form.get('Action')).toBe('GetQuotaUtilizationOverview');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('Forbidden.RAM');
    expect(r.denied.action).toBe('quotas:GetQuotaUtilizationOverview');
    expect(r.fallback.namespace).toBe('acs_pai_quota');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 灵骏：协议契约
// ─────────────────────────────────────────────────────────────────────────────
describe('eflo.callEflo —— RPC + POST，且 host 按产品/地域切', () => {
  it('eflo-controller 走 eflo-controller.<region>.aliyuncs.com，必须是 POST', async () => {
    const calls = mockFetch(() => json({ RequestId: 'r1', Clusters: [] }));

    const r = await listClusters({ credentials: CRED, regionId: 'cn-wulanchabu' });
    expect(r.ok).toBe(true);

    const c = calls[0];
    // 实测：这个域名 GET 直接 403 UnsupportedHTTPMethod —— 只能是 POST
    expect(c.method).toBe('POST');
    expect(c.url).toBe('https://eflo-controller.cn-wulanchabu.aliyuncs.com/');
    expect(c.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(c.form.get('Action')).toBe('ListClusters');
    expect(c.form.get('Version')).toBe('2022-12-15');
    expect(c.form.get('RegionId')).toBe('cn-wulanchabu');
    expect(c.form.get('Signature')).toBeTruthy();
    expect(c.headers.authorization).toBeUndefined();
  });

  it('eflo 产品走 eflo.<region>，版本是 2022-05-30', async () => {
    const calls = mockFetch(() => json({ Vpds: [] }));
    await listVpds({ credentials: CRED, regionId: 'cn-wulanchabu' });
    expect(calls[0].url).toBe('https://eflo.cn-wulanchabu.aliyuncs.com/');
    expect(calls[0].form.get('Version')).toBe('2022-05-30');
    expect(calls[0].form.get('Action')).toBe('ListVpds');
  });

  it('灵骏端点按地域分立：不给 regionId 直接报错（不猜默认值发请求）', async () => {
    const calls = mockFetch(() => json({}));
    await expect(callEflo({ action: 'ListClusters', credentials: CRED, regionId: '' }))
      .rejects.toThrow(/regionId/);
    expect(calls).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 灵骏：节点清单（存在的那一个）
// ─────────────────────────────────────────────────────────────────────────────
describe('eflo 节点清单 ListClusterNodes', () => {
  it('请求形态：ClusterId 进表单，带分页参数', async () => {
    const calls = mockFetch(() => json({ Nodes: [], NextToken: '' }));
    await listClusterNodes({ credentials: CRED, clusterId: 'c-abc123', maxResults: 50 });

    expect(calls[0].form.get('Action')).toBe('ListClusterNodes');
    expect(calls[0].form.get('ClusterId')).toBe('c-abc123');
    expect(calls[0].form.get('MaxResults')).toBe('50');
  });

  it('没有 clusterId 就本地拦住（别让服务端回 MissingClusterId）', async () => {
    const calls = mockFetch(() => json({}));
    const r = await listClusterNodes({ credentials: CRED });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('MissingClusterId');
    expect(r.nodes).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('节点字段按探测到的 schema 归一化（NodeId/Hostname/OperatingState…）', async () => {
    mockFetch(() => json({
      Nodes: [{
        NodeId: 'e01-tw-xks220huzmc', Hostname: 'lingjun-node-01', Sn: 'SN123',
        MachineType: 'efg2.C8x4-A100', OperatingState: 'using', ZoneId: 'cn-wulanchabu-c',
        NodeGroupId: 'ng-1', NodeGroupName: 'gpu-a100', NodeType: 'Node', VpcId: 'vpc-1',
        VSwitchId: 'vsw-1', CreateTime: '2026-01-01T00:00:00Z',
      }],
    }));

    const r = await listClusterNodes({ credentials: CRED, clusterId: 'c-1' });
    expect(r.ok).toBe(true);
    expect(r.nodes[0]).toMatchObject({
      nodeId: 'e01-tw-xks220huzmc',
      hostname: 'lingjun-node-01',
      operatingState: 'using',
      machineType: 'efg2.C8x4-A100',
      nodeGroupId: 'ng-1',
    });
  });

  it('假 clusterId 的 404 RESOURCE_NOT_FOUND 原样回来（这是"id 不对"，不是权限问题）', async () => {
    mockFetch(() => json({
      Code: 'RESOURCE_NOT_FOUND',
      Message: 'node instance [e01-tw-xks220huzmc] resource does not exist.',
      RequestId: 'r-nf',
    }, 404));

    const r = await listClusterNodes({ credentials: CRED, clusterId: 'c-not-exist' });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('RESOURCE_NOT_FOUND');
    expect(r.code).not.toBe('Forbidden.RAM');
  });

  it('collectClusterNodes 翻页并按 OperatingState 汇总', async () => {
    mockFetch((_c, n) => (n === 1
      ? json({ NextToken: 'n2', Nodes: [{ NodeId: 'n1', OperatingState: 'using' }] })
      : json({ Nodes: [{ NodeId: 'n2', OperatingState: 'using' }, { NodeId: 'n3', OperatingState: 'unused' }] })));

    const r = await collectClusterNodes({ credentials: CRED, clusterId: 'c-1' });
    expect(r.ok).toBe(true);
    expect(r.nodes).toHaveLength(3);
    expect(r.summary).toEqual({ count: 3, byState: { using: 2, unused: 1 } });
  });

  it('listClusters 空列表就是空列表（不能编造节点）', async () => {
    mockFetch(() => json({ RequestId: 'r1', NextToken: '', Clusters: [] }));
    const r = await listClusters({ credentials: CRED });
    expect(r.ok).toBe(true);
    expect(r.clusters).toEqual([]);
    expect(r.totalCount).toBe(0);
  });

  it('describeNode 缺 nodeId 时不发请求', async () => {
    const calls = mockFetch(() => json({}));
    const r = await describeNode({ credentials: CRED });
    expect(r.code).toBe('MissingNodeId');
    expect(r.node).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('normalizeNode 对空对象不炸', () => {
    expect(normalizeNode()).toMatchObject({ nodeId: undefined });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 灵骏：能力缺失必须是 not_supported，不是空数组
// ─────────────────────────────────────────────────────────────────────────────
describe('eflo 停/启调度与清空节点 —— 公开 OpenAPI 里没有这些动作', () => {
  it('stopScheduling 返回 not_supported，并说明搜过哪些名字', async () => {
    const calls = mockFetch(() => json({}));
    const r = await stopScheduling();
    expect(r.ok).toBe(false);
    expect(r.code).toBe(NOT_SUPPORTED);
    expect(r.code).toBe('not_supported');
    expect(r.feature).toBe('stopScheduling');
    expect(r.searched).toContain('StopScheduling');
    expect(r.products).toContain('eflo@2022-05-30');
    expect(r.products).toContain('eflo-controller@2022-12-15');
    expect(r.alternative).toContain('NODE_GPU_ACCELERATOR_REQUEST');
    expect(calls).toHaveLength(0);      // 不去发一个注定 404 的请求
  });

  it('startScheduling / clearNode 同样明确拒绝，而不是 {ok:true, nodes:[]}', async () => {
    const a = await startScheduling();
    const b = await clearNode();
    for (const r of [a, b]) {
      expect(r.ok).toBe(false);
      expect(r.code).toBe('not_supported');
      expect(r).not.toHaveProperty('nodes');   // 关键：不能长得像"空结果"
    }
    expect(b.closest).toContain('ReimageNodes');
  });

  it('describeNodeInventory 说明节点只能从 ListClusterNodes + cms NODE_* 拿', () => {
    const d = describeNodeInventory();
    expect(d.hasNodeApi).toBe(true);
    expect(d.via).toBe('eflo-controller:ListClusterNodes');
    expect(d.requiresClusterId).toBe(true);
    expect(d.schedulingControl).toBe(false);
    expect(d.fallback).toContain('cms:acs_pai_quota');
    expect(d.sources.map((s) => s.name)).toContain('cms:acs_pai_quota');
    const cmsSource = d.sources.find((s) => s.name === 'cms:acs_pai_quota');
    expect(cmsSource.metrics).toContain('NODE_GPU_ACCELERATOR_REQUEST');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 灵骏：错误归一化
// ─────────────────────────────────────────────────────────────────────────────
describe('eflo 错误处理', () => {
  it('403 + code 1018 归一化成 Forbidden.RAM，并从 message 抽出被拒的 action', async () => {
    mockFetch(() => json({
      Code: '1018',
      Message: "You don't have the permission of this operation, action=eflo:ListVpds, arn=acs:eflo:cn-wulanchabu:1:vpd/*",
      RequestId: 'r-1018',
    }, 403));

    const r = await listVpds({ credentials: CRED });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('Forbidden.RAM');
    expect(r.vendorCode).toBe('1018');
    expect(r.denied).toEqual({ action: 'eflo:ListVpds', type: 'ExplicitDeny' });
    expect(r.vpds).toEqual([]);
    expect(r.requestId).toBe('r-1018');
  });

  it('InvalidAccount.PermissionDenied（非 wulanchabu 地域）也归成 Forbidden.RAM', async () => {
    mockFetch(() => json({
      Code: 'InvalidAccount.PermissionDenied',
      Message: 'Insufficient permissions for this account 1400000000000000.',
      RequestId: 'r-acct',
    }, 403));

    const r = await listClusters({ credentials: CRED, regionId: 'cn-beijing' });
    expect(r.code).toBe('Forbidden.RAM');
    expect(r.vendorCode).toBe('InvalidAccount.PermissionDenied');
  });

  it('MissingClusterId 这类参数错误不动，保持原码', () => {
    const r = normalizeEfloError(400, { Code: 'MissingClusterId', Message: 'ClusterId is mandatory for this action.' });
    expect(r.code).toBe('MissingClusterId');
    expect(r.denied).toBeUndefined();
  });

  it('网络异常归一化成 network_error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    const r = await callEflo({ action: 'ListClusters', credentials: CRED, regionId: DEFAULT_REGION });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('network_error');
  });
});
