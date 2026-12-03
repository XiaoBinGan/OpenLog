/**
 * PAI Studio 配额 / 节点 / 工作负载客户端契约测试。
 *
 * 这块最容易错的地方不是解析，而是**协议**：PAI Studio 是 V3 签名 + ROA
 * （Action 放 `x-acs-action` 头、资源走真实路径），而不是 `?Action=...` 的 RPC 风格。
 * 签错风格会得到 `InvalidAction.NotFound`（看起来像接口不存在），所以这里把
 * 「URL 形状 + 必带 header + 路径段编码」当成契约来测，而不是只测返回值。
 *
 * 真实接口的字段形态取自 2026-12-03 的实测响应（见 quota.js 顶部「实测记录」），
 * 这里只保留结构、不依赖真实值。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  listQuotaWorkloads,
  getQuota,
  listQuotas,
  getQuotaActiveUserUsages,
  listNodes,
  listNodePods,
  getNodeMetrics,
  getResourceGroupTotal,
  callPaiStudio,
  normalizeWorkload,
  summarizeWorkloads,
  encodePathSegment,
  explainErrorCode,
  MAX_WORKLOAD_PAGE_SIZE,
} from '../quota.js';

const CRED = { accessKeyId: 'testid', accessKeySecret: 'testsecret' };
const REGION = 'cn-wulanchabu';
const QUOTA = 'quota-default';

afterEach(() => { vi.restoreAllMocks(); });

/** 200 + JSON */
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

/** 抓最后一次 fetch 的 (url, init) */
function lastCall(spy) {
  const [url, init] = spy.mock.calls.at(-1);
  return { url: new URL(url), init };
}

/** 一条真实形状的工作负载（字段名取自实测响应） */
const workload = (over = {}) => ({
  Code: '',
  CodeType: '',
  GmtDequeuedTime: '2026-11-12T06:01:50Z',
  GmtEnqueuedTime: '2026-11-12T06:01:50Z',
  GmtPositionModifiedTime: null,
  IsScheduled: true,
  Name: 'dsw-1164677',
  Phase: 'Running',
  Position: 0,
  Priority: 3,
  QueueStrategy: '',
  QuotaId: QUOTA,
  Reason: '',
  Resource: { CPU: '16', GPU: '2', Memory: '131072Mi' },
  ScheduledResource: { CPU: '16', GPU: '2', Memory: '131072Mi' },
  Status: 'Dequeued',
  TenantId: 'tenant-1',
  UseOversoldResource: false,
  UserId: 'ROLE_300212458691849396',
  UserName: 'AliyunReservedSSO-sso-developer(Role)',
  WorkloadCreatedTime: '2026-11-09T06:59:54Z',
  WorkloadId: 'dsw-q8gsoyhqvaceqjlgsc',
  WorkloadName: 'draft2cad_jzy',
  WorkloadStatus: 'Running',
  WorkloadType: 'dsw',
  WorkspaceId: '200001',
  WorkspaceName: '',
  ...over,
});

describe('ListQuotaWorkloads —— V3 + ROA 协议契约', () => {
  it('请求真实路径 /api/v1/quotas/{QuotaId}/workloads，Action 走 x-acs-action 头', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonRes({ RequestId: 'rid-1', TotalCount: 17, Workloads: [workload()] }));

    const r = await listQuotaWorkloads({
      credentials: CRED, regionId: REGION, quotaId: QUOTA,
    });

    expect(spy).toHaveBeenCalledTimes(1);
    const { url, init } = lastCall(spy);

    // ROA：路径就是接口本身，不是 ?Action=ListQuotaWorkloads
    expect(url.host).toBe('pai.cn-wulanchabu.aliyuncs.com');
    expect(url.pathname).toBe(`/api/v1/quotas/${QUOTA}/workloads`);
    expect(url.searchParams.get('Action')).toBeNull();

    // V3：Action / Version / 签名头
    const headers = init.headers;
    expect(headers['x-acs-action']).toBe('ListQuotaWorkloads');
    expect(headers['x-acs-version']).toBe('2022-01-12');
    expect(headers['x-acs-content-sha256']).toHaveLength(64);
    expect(headers.authorization).toMatch(/^ACS3-HMAC-SHA256 Credential=testid,SignedHeaders=.+,Signature=[0-9a-f]{64}$/);
    expect(headers.authorization).toContain('x-acs-action');
    expect(init.method).toBe('GET');

    // 默认 PageSize 必须是 100：服务端默认只回 10 条，不传就会静默漏数据
    expect(url.searchParams.get('PageSize')).toBe('100');
    expect(url.searchParams.get('PageNumber')).toBe('1');
    expect(MAX_WORKLOAD_PAGE_SIZE).toBe(100);
    expect(r.ok).toBe(true);
    expect(r.total).toBe(17);
  });

  it('QuotaId 做 percentEncode（空格与斜杠都要编码）', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonRes({ RequestId: 'r', TotalCount: 0, Workloads: [] }));

    await listQuotaWorkloads({
      credentials: CRED, regionId: REGION, quotaId: 'quota x/1',
    });

    const { url } = lastCall(spy);
    expect(url.pathname).toBe('/api/v1/quotas/quota%20x%2F1/workloads');
    expect(url.href).not.toContain('quota x');
    expect(encodePathSegment('a b/c')).toBe('a%20b%2Fc');
  });

  it('PageSize 夹紧到 100、PageNumber 至少 1（避免可预见的 InvalidPageSize）', async () => {
    // 每次调用都返回新的 Response（Response body 只能读一次）
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockImplementation(async () => jsonRes({ RequestId: 'r', TotalCount: 0, Workloads: [] }));

    await listQuotaWorkloads({ credentials: CRED, regionId: REGION, quotaId: QUOTA, pageSize: 500, pageNumber: 0 });
    expect(lastCall(spy).url.searchParams.get('PageSize')).toBe('100');
    expect(lastCall(spy).url.searchParams.get('PageNumber')).toBe('1');

    await listQuotaWorkloads({ credentials: CRED, regionId: REGION, quotaId: QUOTA, pageSize: 20, pageNumber: 3 });
    expect(lastCall(spy).url.searchParams.get('PageSize')).toBe('20');
    expect(lastCall(spy).url.searchParams.get('PageNumber')).toBe('3');
  });

  it('WorkloadType 大写化后再发（服务端大小写不敏感，但统一口径）', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonRes({ RequestId: 'r', TotalCount: 0, Workloads: [] }));

    await listQuotaWorkloads({ credentials: CRED, regionId: REGION, quotaId: QUOTA, workloadType: 'dlc' });
    expect(lastCall(spy).url.searchParams.get('WorkloadType')).toBe('DLC');
  });

  it('归一化：卡数是数字、类型小写、三级状态不混用', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonRes({
      RequestId: 'rid-2',
      TotalCount: 2,
      Workloads: [
        workload(),
        workload({
          WorkloadId: 'dlc1a86pe3otpeq6',
          WorkloadName: 'ppu-train',
          WorkloadType: 'dlc',
          Resource: { CPU: '64', GPU: '16', Memory: '1048576Mi' },
          ScheduledResource: { CPU: '64', GPU: '16', Memory: '1048576Mi' },
        }),
      ],
    }));

    const r = await listQuotaWorkloads({ credentials: CRED, regionId: REGION, quotaId: QUOTA });

    expect(r.workloads).toHaveLength(2);
    const [dsw, dlc] = r.workloads;
    expect(dsw).toMatchObject({
      id: 'dsw-q8gsoyhqvaceqjlgsc',
      name: 'draft2cad_jzy',
      type: 'dsw',
      phase: 'Running',
      status: 'Running', // WorkloadStatus
      queueStatus: 'Dequeued', // Status
      gpuCards: 2,
      scheduledGpuCards: 2,
      cpuCores: 16,
      memoryMi: 131072,
      workspaceId: '200001',
      createdAt: '2026-11-09T06:59:54Z',
      scheduled: true,
    });
    expect(dlc.type).toBe('dlc');
    expect(dlc.gpuCards).toBe(16);

    expect(r.summary).toEqual({
      count: 2,
      gpuCards: 18,
      cpuCores: 80,
      scheduledGpuCards: 18,
      byType: {
        dsw: { count: 1, gpuCards: 2, cpuCores: 16 },
        dlc: { count: 1, gpuCards: 16, cpuCores: 64 },
      },
    });
  });

  it('404 EntityNotFound 时把 code / RequestId / 提示一起带回，且 workloads 退化为空数组', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonRes({
      Code: 'EntityNotFound',
      Message: 'Failed to get :not-exist, You are not authorized to use this , or this  not existed',
      RequestId: '01A23B06-8E67-546B-9A3D-672130DDFBE7',
    }, 404));

    const r = await listQuotaWorkloads({ credentials: CRED, regionId: REGION, quotaId: 'not-exist' });

    expect(r.ok).toBe(false);
    expect(r.status).toBe(404);
    expect(r.code).toBe('EntityNotFound');
    expect(r.requestId).toBe('01A23B06-8E67-546B-9A3D-672130DDFBE7');
    expect(r.hint).toContain('无权访问');
    expect(r.workloads).toEqual([]);
    expect(r.summary.count).toBe(0);
  });
});

describe('callPaiStudio —— 统一错误处理', () => {
  it('Status 传错值 → 400 InvalidParameter，提示指向 oneof 校验', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonRes({
      Code: 'InvalidParameter',
      Message: "Invalid parameters, err: Key: 'GetQueueInfosRequest.GetQueueInfosBaseRequest.Status' Error:Field validation for 'Status' failed on the 'oneof' tag",
      RequestId: 'rid-oneof',
    }, 400));

    const r = await listQuotaWorkloads({ credentials: CRED, regionId: REGION, quotaId: QUOTA, status: 'Running' });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('InvalidParameter');
    expect(r.hint).toContain('Status');
    expect(r.hint).toContain('Dequeued');
  });

  it('5xx 回 HTML 网关页时保留 raw 片段并给出 5xx 提示', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      '<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN"><html><head><title>500 Internal Server Error</title></head></html>',
      { status: 500, headers: { 'content-type': 'text/html' } },
    ));

    const r = await callPaiStudio({
      action: 'GetResourceGroupTotal',
      pathname: '/api/v1/resources/data/total',
      credentials: CRED,
      regionId: REGION,
    });

    expect(r.ok).toBe(false);
    expect(r.status).toBe(500);
    expect(r.code).toBeNull();
    expect(r.body.raw).toContain('500 Internal Server Error');
    expect(r.error).toBe('HTTP 500');
    expect(r.hint).toContain('5xx');
    expect(r.requestId).toBeNull();
  });

  it('网络异常 → status 0，带中文原因而不是抛出去', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));

    const r = await listQuotas({ credentials: CRED, regionId: REGION });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(0);
    expect(r.error).toContain('网络错误');
    expect(r.hint).toBeTruthy();
    expect(r.quotas).toEqual([]);
  });

  it('读响应头里的 x-acs-request-id 兜底（body 没有 RequestId 时）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ Quotas: [], TotalCount: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-acs-request-id': 'header-rid' },
    }));

    const r = await listQuotas({ credentials: CRED, regionId: REGION });
    expect(r.requestId).toBe('header-rid');
  });

  it('缺凭证 / 缺 regionId 直接抛（属于调用方编程错误，不是接口故障）', async () => {
    await expect(callPaiStudio({ action: 'ListQuotas', pathname: '/api/v1/quotas/', credentials: {}, regionId: REGION }))
      .rejects.toThrow('缺少 AccessKeyId');
    await expect(callPaiStudio({ action: 'ListQuotas', pathname: '/api/v1/quotas/', credentials: CRED }))
      .rejects.toThrow('缺少 regionId');
  });
});

describe('ListNodes —— 节点清单', () => {
  const node = {
    NodeName: 'lingjdemo0000-mgr6w8wbycmc5iyn-0',
    NodeType: 'ml.gp7vf.16.46xlarge',
    GPUType: 'GP7V',
    GPU: '16',
    AllocatableGPU: '16',
    RequestGPU: '0',
    RequestCPU: '0',
    CPU: '184',
    Memory: '1800Gi',
    GPUMemory: '96G',
    NodeStatus: 'Ready',
    HealthRate: 10000,
    ResourceGroupId: 'lingjdemo0000',
    ResourceGroupName: 'ai_pai_rg',
    ResourceType: 'Lingjun',
    PaymentType: 'PREPAY',
    GmtExpiredTime: '2026-12-14T16:00:00Z',
    PodNum: 0,
    WorkloadNum: 0,
    BoundQuotas: [{ QuotaId: QUOTA, QuotaName: 'ai_pai_quota' }],
  };

  it('必带 QuotaId 或 ResourceGroupIds，Path 固定 /api/v1/nodes', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonRes({ RequestId: 'rid-n', TotalCount: 1, Nodes: [node] }));

    const r = await listNodes({ credentials: CRED, regionId: REGION, quotaId: QUOTA });

    const { url, init } = lastCall(spy);
    expect(url.pathname).toBe('/api/v1/nodes');
    expect(url.searchParams.get('QuotaId')).toBe(QUOTA);
    expect(url.searchParams.get('PageSize')).toBe('100');
    expect(init.headers['x-acs-action']).toBe('ListNodes');

    expect(r.total).toBe(1);
    expect(r.nodes[0]).toMatchObject({
      nodeId: 'lingjdemo0000-mgr6w8wbycmc5iyn-0',
      nodeType: 'ml.gp7vf.16.46xlarge',
      gpuType: 'GP7V',
      totalGpu: 16,
      allocatableGpu: 16,
      // 实测恒为 0（未回填）—— 节点已分配量要从工作负载聚合
      allocatedGpu: 0,
      status: 'Ready',
      quotaIds: [QUOTA],
      podNum: 0,
      paymentType: 'PREPAY',
      expiredAt: '2026-12-14T16:00:00Z',
    });
  });

  it('resourceGroupIds 走数组 → 逗号拼接', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonRes({ RequestId: 'rid-n', TotalCount: 0, Nodes: [] }));

    await listNodes({ credentials: CRED, regionId: REGION, resourceGroupIds: ['rg1', 'rg2'] });
    expect(lastCall(spy).url.searchParams.get('ResourceGroupIds')).toBe('rg1,rg2');
  });

  it('两个都缺 → 本地直接抛（服务端会给 required_without 的 400）', async () => {
    await expect(listNodes({ credentials: CRED, regionId: REGION })).rejects.toThrow('二者必填其一');
  });
});

describe('配额相关读接口', () => {
  it('GetQuota：路径 /api/v1/quotas/{id}，归一化水位字段', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonRes({
      QuotaId: QUOTA,
      QuotaName: 'ai_pai_quota',
      ResourceType: 'Lingjun',
      GPUType: 'GP7V',
      Status: 'Ready',
      ResourceGroupIds: ['lingjdemo0000'],
      Workspaces: [{ WorkspaceId: '200001' }],
      QuotaConfig: { WorkloadTypes: ['DLC', 'DSW', 'EAS', 'TENSORBOARD'] },
      QuotaDetails: {
        AllocatableQuota: { CPU: '1104', GPU: '96' },
        UsedQuota: { CPU: '680', GPU: '88' },
        RequestedQuota: { CPU: '680', GPU: '88' },
        NodeStatistics: null,
      },
    }));

    const r = await getQuota({ credentials: CRED, regionId: REGION, quotaId: QUOTA });

    expect(lastCall(spy).url.pathname).toBe(`/api/v1/quotas/${QUOTA}`);
    expect(lastCall(spy).init.headers['x-acs-action']).toBe('GetQuota');
    expect(r.quota).toMatchObject({
      quotaId: QUOTA,
      name: 'ai_pai_quota',
      resourceType: 'Lingjun',
      gpuType: 'GP7V',
      allocatableGpu: 96,
      usedGpu: 88,
      requestedGpu: 88,
      resourceGroupIds: ['lingjdemo0000'],
      workspaceIds: ['200001'],
      workloadTypes: ['DLC', 'DSW', 'EAS', 'TENSORBOARD'],
    });
  });

  it('ListQuotas：路径保留结尾斜杠（/api/v1/quotas/），否则路由匹配不上', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonRes({
      RequestId: 'rid-q',
      TotalCount: 4,
      Quotas: [
        { QuotaId: 'q1', QuotaName: 'Inference-L20', ResourceType: 'ECS', QuotaDetails: { AllocatableQuota: { GPU: '8' } } },
        { QuotaId: 'q2', QuotaName: 'Experiment', ResourceType: 'Lingjun' },
      ],
    }));

    const r = await listQuotas({ credentials: CRED, regionId: REGION });

    const { url } = lastCall(spy);
    expect(url.pathname).toBe('/api/v1/quotas/');
    expect(url.searchParams.get('PageSize')).toBe('100');
    expect(r.total).toBe(4);
    expect(r.quotas.map((q) => q.quotaId)).toEqual(['q1', 'q2']);
    expect(r.quotas[0].allocatableGpu).toBe(8);
  });

  it('ListQuotaActiveUserUsages：只算 QuotaUserUsages，忽略同内容的 QuotaUsers 别名', async () => {
    const usage = {
      UserId: 'user-1',
      Username: '测试用户',
      WorkloadCount: 4,
      Resources: { Submitted: { CPU: '228', GPU: '26' }, Used: { CPU: '228', GPU: '26' } },
    };
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonRes({
      RequestId: 'rid-u',
      TotalCount: 1,
      QuotaUserUsages: [usage],
      QuotaUsers: [usage, usage],
    }));

    const r = await getQuotaActiveUserUsages({ credentials: CRED, regionId: REGION, quotaId: QUOTA });

    expect(lastCall(spy).url.pathname).toBe(`/api/v1/quotas/${QUOTA}/activeuserusages`);
    expect(r.users).toHaveLength(1);
    expect(r.users[0]).toMatchObject({
      userId: 'user-1',
      username: '测试用户',
      workloadCount: 4,
      gpuUsed: 26,
      gpuSubmitted: 26,
    });
  });
});

describe('ListNodePods / GetNodeMetrics / GetResourceGroupTotal', () => {
  it('ListNodePods：NodeId 用 NodeName 且必须带 ResourceGroupId', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonRes({
      RequestId: 'rid-p',
      NodePodInfos: [{
        PodName: 'dlc1a86pe3otpeq6-master-0',
        PodNamespace: 't-tenant-1',
        PodIP: '10.11.86.73',
        Phase: 'Running',
        GPUIndexes: [8, 9, 10, 11],
        ResourceSpec: { CPU: '16', GPU: '4', GPUMemory: '384.00Gi', Memory: '128Gi' },
        WorkloadId: 'dlc1a86pe3otpeq6',
        WorkloadName: 'editor-geometry-revision-b1-training-drafts-4ppu',
        WorkloadType: 'dlc',
        QuotaId: QUOTA,
        WorkspaceId: '200001',
      }],
    }));

    const r = await listNodePods({
      credentials: CRED, regionId: REGION,
      nodeId: 'lingjdemo0000-mgr6w8wbycmc5iyn-0',
      resourceGroupId: 'lingjdemo0000',
    });

    const { url, init } = lastCall(spy);
    expect(url.pathname).toBe('/api/v1/nodes/lingjdemo0000-mgr6w8wbycmc5iyn-0/Pods');
    expect(url.searchParams.get('ResourceGroupId')).toBe('lingjdemo0000');
    expect(init.headers['x-acs-action']).toBe('ListNodePods');
    expect(r.pods[0]).toMatchObject({
      podName: 'dlc1a86pe3otpeq6-master-0',
      gpuIndexes: [8, 9, 10, 11],
      gpuCards: 4,
      workloadType: 'dlc',
    });
  });

  it('ListNodePods 缺 ResourceGroupId → 本地抛（服务端是 400 MissingResourceGroupId）', async () => {
    await expect(listNodePods({ credentials: CRED, regionId: REGION, nodeId: 'n1' }))
      .rejects.toThrow('缺少 resourceGroupId');
  });

  it('GetNodeMetrics：MetricType 是路径参数；404 时提示改用 CMS（该接口已弃用）', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonRes({
      Code: 'InvalidApi.NotFound',
      Message: 'Specified api is not found, please check your url and method.',
      RequestId: '01A23B06-3657-5166-BA82-9B85FA65CD23',
    }, 404));

    const r = await getNodeMetrics({
      credentials: CRED, regionId: REGION,
      resourceGroupId: 'lingjdemo0000', metricType: 'CpuUsageRate',
      startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-01T01:00:00Z', timeStep: '5m',
    });

    const { url } = lastCall(spy);
    expect(url.pathname).toBe('/api/v1/resources/lingjdemo0000/nodemetrics/CpuUsageRate');
    expect(url.searchParams.get('TimeStep')).toBe('5m');
    expect(url.searchParams.get('GPUType')).toBeNull();

    expect(r.ok).toBe(false);
    expect(r.code).toBe('InvalidApi.NotFound');
    expect(r.hint).toContain('CMS');
    expect(r.metrics).toEqual([]);
  });

  it('GetResourceGroupTotal：路径 /api/v1/resources/data/total，ResourceGroupID 走查询参数', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonRes({
      totalCPU: 720, totalMemory: 6912, totalGPU: 96,
      totalGPUInfos: [{ count: 6, type: 'GP7V' }],
    }));

    const r = await getResourceGroupTotal({
      credentials: CRED, regionId: REGION, resourceGroupId: 'lingjdemo0000',
    });

    const { url } = lastCall(spy);
    expect(url.pathname).toBe('/api/v1/resources/data/total');
    expect(url.searchParams.get('ResourceGroupID')).toBe('lingjdemo0000');
    expect(r.total).toEqual({ cpu: 720, memory: 6912, gpu: 96, gpuInfos: [{ count: 6, type: 'GP7V' }] });
  });

  it('GetResourceGroupTotal 实测 500：不抛错，返回 total=null 与替代口径提示', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>500 Internal Server Error</html>', {
      status: 500,
      headers: { 'content-type': 'text/html' },
    }));

    const r = await getResourceGroupTotal({ credentials: CRED, regionId: REGION, resourceGroupId: 'rg1' });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(500);
    expect(r.total).toBeNull();
    expect(r.hint).toContain('ListNodes');
  });
});

describe('纯函数', () => {
  it('normalizeWorkload 对空对象不崩', () => {
    expect(normalizeWorkload()).toMatchObject({
      id: null, type: null, gpuCards: null, priority: null, scheduled: false,
    });
  });

  it('summarizeWorkloads([]) 给出零值骨架', () => {
    expect(summarizeWorkloads()).toEqual({
      count: 0, gpuCards: 0, cpuCores: 0, scheduledGpuCards: 0, byType: {},
    });
  });

  it('explainErrorCode 覆盖实测撞到的码，未知码返回 null', () => {
    expect(explainErrorCode('EntityNotFound')).toContain('无权访问');
    expect(explainErrorCode('InvalidPageSize')).toContain('100');
    expect(explainErrorCode('SomethingNew')).toBeNull();
  });
});
