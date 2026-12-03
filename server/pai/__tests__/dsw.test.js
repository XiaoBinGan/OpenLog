/**
 * PAI-DSW 客户端契约测试。
 *
 * 这块要防的不是「代码写错」，而是**协议写错**：DSW 全系列是 V3 签名 + ROA 路径，
 * 一旦路径或 header 写偏，服务端返回的是 `InvalidAction.NotFound` 或
 * `SignatureDoesNotMatch` —— 两个都完全不指向真正原因。所以这里把
 * URL 形态、InstanceId 编码、`x-acs-action` 头、WorkspaceId 必带
 * 都当成契约来断言；写操作另外断言「dryRun 绝不发请求」。
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  listInstances,
  getInstance,
  getInstanceEvents,
  getInstanceMetrics,
  getMetrics,
  getIdleInstanceCuller,
  getInstanceShutdownTimer,
  listInstanceStatistics,
  createIdleInstanceCuller,
  deleteIdleInstanceCuller,
  stopInstance,
  startInstance,
  deleteInstance,
  createInstanceShutdownTimer,
  deleteInstanceShutdownTimer,
  instancePath,
  encodeQuery,
  explainDswError,
  dswRequest,
  DSW_VERSION,
  DEFAULT_WORKSPACE_ID,
  METRIC_TYPES,
} from '../dsw.js';

const CRED = { accessKeyId: 'testid', accessKeySecret: 'testsecret' };
const R = 'cn-wulanchabu';
const HOST = `pai-dsw.${R}.aliyuncs.com`;

/** 一个能同时被当 Response 与 spy 结果用的极小替身 */
function jsonResponse(bodyObj, status = 200) {
  return new Response(JSON.stringify(bodyObj), { status, headers: { 'content-type': 'application/json' } });
}

let fetchSpy;

beforeEach(() => {
  // 用 mockImplementation 而不是 mockResolvedValue：Response 的 body 是一次性的，
  // 复用同一个实例会让第二次调用报 "Body is unusable"。
  fetchSpy = vi.spyOn(globalThis, 'fetch')
    .mockImplementation(() => Promise.resolve(jsonResponse({ RequestId: 'req-1', Instances: [], TotalCount: 0 })));
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** 取最后一次 fetch 的调用参数 */
function lastCall() {
  const [url, init] = fetchSpy.mock.calls.at(-1);
  return { url, init, headers: init.headers };
}

/** 从 URL 里取 pathname */
const pathOf = (url) => new URL(url).pathname;

describe('协议契约：ROA 路径 + V3 header', () => {
  it('listInstances 打 GET /api/v2/instances，并且必带 WorkspaceId', async () => {
    const r = await listInstances({ credentials: CRED, regionId: R });
    expect(r.ok).toBe(true);
    expect(r.status).toBe(200);
    expect(r.body.TotalCount).toBe(0);

    const { url, init, headers } = lastCall();
    const u = new URL(url);
    expect(u.host).toBe(HOST);
    expect(u.pathname).toBe('/api/v2/instances');
    expect(u.searchParams.get('WorkspaceId')).toBe(DEFAULT_WORKSPACE_ID);
    expect(u.searchParams.get('PageSize')).toBe('100');
    expect(init.method).toBe('GET');
    // V3 的判据就是这三个头（缺一个就 SignatureDoesNotMatch / NotFound）
    expect(headers['x-acs-action']).toBe('ListInstances');
    expect(headers['x-acs-version']).toBe(DSW_VERSION);
    expect(headers.authorization).toContain('ACS3-HMAC-SHA256 Credential=testid');
    // 签名必须在 header，不能出现在 query（那是老 RPC 风格）
    expect(u.searchParams.get('Signature')).toBeNull();
  });

  it('getInstance 的 InstanceId 出现在路径里，且做过 percentEncode', async () => {
    await getInstance({ credentials: CRED, regionId: R, instanceId: 'dsw-abc1' });
    const { url, headers } = lastCall();
    expect(pathOf(url)).toBe('/api/v2/instances/dsw-abc1');
    expect(headers['x-acs-action']).toBe('GetInstance');
  });

  it('InstanceId 含 / 空格 + ? # 时全部编码，路径层级不被改掉', async () => {
    const nasty = 'dsw-a/b c+d?e#f';
    expect(instancePath(nasty)).toBe('/api/v2/instances/dsw-a%2Fb%20c%2Bd%3Fe%23f');

    await getInstance({ credentials: CRED, regionId: R, instanceId: nasty });
    const { url, headers } = lastCall();
    // 关键：URL 解析后 pathname 仍是单级段（没有变成多级路径）
    expect(pathOf(url)).toBe('/api/v2/instances/dsw-a%2Fb%20c%2Bd%3Fe%23f');
    // ['', 'api', 'v2', 'instances', <编码后的 id>] —— id 没有被 / 拆成两段
    expect(pathOf(url).split('/')).toHaveLength(5);
    // 签名用的 CanonicalURI 与实际请求路径一致，因此签名不会因为编码而错位
    expect(headers.authorization).toMatch(/^ACS3-HMAC-SHA256 Credential=/);
  });

  it('getInstanceMetrics 走的是单数路径 /api/v2/instance/{id}/metrics，且带 MetricType', async () => {
    await getInstanceMetrics({ credentials: CRED, regionId: R, instanceId: 'dsw-abc1', metricType: 'GpuCoreUsage' });
    const { url, headers } = lastCall();
    expect(pathOf(url)).toBe('/api/v2/instance/dsw-abc1/metrics');
    expect(new URL(url).searchParams.get('MetricType')).toBe('GpuCoreUsage');
    expect(headers['x-acs-action']).toBe('GetInstanceMetrics');
  });

  it('getMetrics 走 /api/v2/instance/{id}/cms/metrics，且自动补 Namespace', async () => {
    await getMetrics({ credentials: CRED, regionId: R, instanceId: 'dsw-abc1', metricName: 'gpu_util' });
    const { url } = lastCall();
    const u = new URL(url);
    expect(u.pathname).toBe('/api/v2/instance/dsw-abc1/cms/metrics');
    expect(u.searchParams.get('Namespace')).toBe('acs_pai_dsw');
    expect(u.searchParams.get('MetricName')).toBe('gpu_util');
  });

  it('getInstanceEvents / getInstanceShutdownTimer / getIdleInstanceCuller 的路径各自正确', async () => {
    await getInstanceEvents({ credentials: CRED, regionId: R, instanceId: 'dsw-abc1' });
    expect(pathOf(lastCall().url)).toBe('/api/v2/instances/dsw-abc1/events');

    await getInstanceShutdownTimer({ credentials: CRED, regionId: R, instanceId: 'dsw-abc1' });
    expect(pathOf(lastCall().url)).toBe('/api/v2/instances/dsw-abc1/shutdowntimer');

    await getIdleInstanceCuller({ credentials: CRED, regionId: R, instanceId: 'dsw-abc1' });
    expect(pathOf(lastCall().url)).toBe('/api/v2/instances/dsw-abc1/idleinstanceculler');
    expect(lastCall().headers['x-acs-action']).toBe('GetIdleInstanceCuller');
  });

  it('listInstanceStatistics 用复数的 WorkspaceIds（实测：只带 WorkspaceId 会 400）', async () => {
    await listInstanceStatistics({ credentials: CRED, regionId: R, workspaceId: '200001' });
    const u = new URL(lastCall().url);
    expect(u.pathname).toBe('/api/v2/instancestatistics');
    expect(u.searchParams.get('WorkspaceIds')).toBe('200001');
    // 公共的 WorkspaceId 也照样带着（严格要求 1 的兜底）
    expect(u.searchParams.get('WorkspaceId')).toBe('200001');
  });
});

describe('dryRun：只预览，不调用 fetch', () => {
  it('stopInstance(true) 返回 PUT + url + body，且 fetch 一次都没被调', async () => {
    const r = await stopInstance(true, { credentials: CRED, regionId: R, instanceId: 'dsw-abc1' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.ok).toBe(true);
    expect(r.dryRun).toBe(true);
    expect(r.status).toBe(0);
    expect(r.body).toBeNull();
    expect(r.request.method).toBe('PUT');
    expect(r.request.url).toBe(`https://${HOST}/api/v2/instances/dsw-abc1/stop?WorkspaceId=${DEFAULT_WORKSPACE_ID}`);
    expect(r.request.body).toBeNull();
    // 预览里不能出现签名/AK
    expect(JSON.stringify(r.request)).not.toContain('testsecret');
    expect(r.request.headers).toBeUndefined();
  });

  it('deleteInstance(true) 只预览 DELETE（不可恢复：函数自己不替调用方确认）', async () => {
    const r = await deleteInstance(true, { regionId: R, instanceId: 'dsw-abc1' });
    // 注意这里**没有给凭证**：dryRun 不需要凭证，也就不会因为缺 AK 而失效
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.request.method).toBe('DELETE');
    expect(new URL(r.request.url).pathname).toBe('/api/v2/instances/dsw-abc1');
  });

  it('createIdleInstanceCuller(true) 的 body 是服务端接受的 PascalCase 三字段', async () => {
    const r = await createIdleInstanceCuller(true, {
      credentials: CRED, regionId: R, instanceId: 'dsw-abc1',
      cpuPercentThreshold: 20, gpuPercentThreshold: 10, maxIdleTimeInMinutes: 120,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.request.method).toBe('POST');
    expect(JSON.parse(r.request.body)).toEqual({
      CpuPercentThreshold: 20, GpuPercentThreshold: 10, MaxIdleTimeInMinutes: 120,
    });
  });

  it('createInstanceShutdownTimer(true) 把 dueTime 规范成 ISO8601 UTC', async () => {
    const r = await createInstanceShutdownTimer(true, { regionId: R, instanceId: 'dsw-abc1', dueTime: '2026-12-04T02:00:00Z' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.parse(r.request.body)).toEqual({ DueTime: '2026-12-04T02:00:00.000Z' });
  });

  it('dryRun 预览的 url 与真实发出的 url 完全一致（除签名外签名在 header）', async () => {
    const dry = await startInstance(true, { credentials: CRED, regionId: R, instanceId: 'dsw-abc1' });
    await startInstance(false, { credentials: CRED, regionId: R, instanceId: 'dsw-abc1' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(lastCall().url).toBe(dry.request.url);
  });

  it('参数校验发生在 dryRun 之前：阈值非法时干跑也报错，且不发请求', async () => {
    const r = await createIdleInstanceCuller(true, {
      regionId: R, instanceId: 'dsw-abc1',
      cpuPercentThreshold: 120, gpuPercentThreshold: -1, maxIdleTimeInMinutes: 0,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.ok).toBe(false);
    expect(r.code).toBe('InvalidArgument');
    expect(r.error).toContain('cpuPercentThreshold');
    expect(r.request).toBeUndefined();
  });

  it('所有写函数的 dryRun 都是第一个参数（逐个点一遍，防签名退化）', async () => {
    const writers = [
      [deleteIdleInstanceCuller, 'DELETE', 'idleinstanceculler'],
      [stopInstance, 'PUT', 'stop'],
      [startInstance, 'PUT', 'start'],
      [deleteInstance, 'DELETE', ''],
      [deleteInstanceShutdownTimer, 'DELETE', 'shutdowntimer'],
    ];
    for (const [fn, method, suffix] of writers) {
      const r = await fn(true, { regionId: R, instanceId: 'dsw-abc1' });
      expect(r.dryRun, fn.name).toBe(true);
      expect(r.request.method, fn.name).toBe(method);
      expect(new URL(r.request.url).pathname, fn.name)
        .toBe(`/api/v2/instances/dsw-abc1${suffix ? `/${suffix}` : ''}`);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('写函数也支持 fn(opts) 的便利写法，此时 dryRun 默认 false（会真的发）', async () => {
    const r = await stopInstance({ credentials: CRED, regionId: R, instanceId: 'dsw-abc1' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(lastCall().init.method).toBe('PUT');
    expect(r.dryRun).toBeUndefined();
  });
});

describe('错误映射：把阿里云的码翻译成能动手的提示', () => {
  it('400 GetWorkspaceError 提示缺 WorkspaceId（这条报错文案本身不提 WorkspaceId）', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({
      RequestId: 'req-2',
      Code: 'GetWorkspaceError',
      Message: 'Error when get workspace: DefaultWorkspace',
    }, 400));
    const r = await listInstances({ credentials: CRED, regionId: R });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(400);
    expect(r.code).toBe('GetWorkspaceError');
    expect(r.error).toContain('workspace');
    expect(r.hint).toContain('WorkspaceId');
    expect(r.requestId).toBe('req-2');
  });

  it('400 InstanceNotExistError 原样带回 Message，并给出 hint', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({
      Code: 'InstanceNotExistError', Message: 'Instance not exist, instanceID: dsw-x',
    }, 400));
    const r = await getIdleInstanceCuller({ credentials: CRED, regionId: R, instanceId: 'dsw-x' });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('InstanceNotExistError');
    expect(r.error).toBe('Instance not exist, instanceID: dsw-x');
    expect(r.hint).toBeTruthy();
  });

  it('非 JSON 响应（网关 HTML 错误页）不崩，保留 raw 片段', async () => {
    fetchSpy.mockResolvedValue(new Response('<html>502 Bad Gateway</html>', { status: 502 }));
    const r = await listInstances({ credentials: CRED, regionId: R });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(502);
    expect(r.body.raw).toContain('Bad Gateway');
  });

  it('缺凭证时不发请求，也不把 AK 打出去', async () => {
    const r = await listInstances({ regionId: R });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.ok).toBe(false);
    expect(r.code).toBe('MissingCredentials');
  });

  it('getInstanceMetrics 缺 metricType 时本地拦下（服务端是 MissingMetricType）', async () => {
    const r = await getInstanceMetrics({ credentials: CRED, regionId: R, instanceId: 'dsw-x' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.code).toBe('MissingMetricType');
    expect(r.hint).toContain('CpuCoreUsage');
  });

  it('explainDswError 对未知码返回 null（不臆造提示）', () => {
    expect(explainDswError('SomeBrandNewCode')).toBeNull();
    expect(explainDswError('InstanceNotExistError')).toBeTruthy();
    // 实测允许值集合要真在提示里，否则排障时还得去翻文档
    expect(explainDswError('MissingMetricType')).toContain(METRIC_TYPES[0]);
  });
});

describe('encodeQuery / dswRequest 的底层行为', () => {
  it('encodeQuery 按编码后的 key 排序，丢掉空值', () => {
    expect(encodeQuery({ b: '2', a: '1', c: undefined, d: '', e: null })).toBe('a=1&b=2');
    expect(encodeQuery({ 'x y': 'a b' })).toBe('x%20y=a%20b');
  });

  it('dswRequest 透传 DELETE/无 body，并保留 action 头', async () => {
    await dswRequest({ action: 'DeleteInstance', method: 'DELETE', path: '/api/v2/instances/dsw-abc1', credentials: CRED, regionId: R });
    const { init, headers } = lastCall();
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
    expect(headers['x-acs-action']).toBe('DeleteInstance');
  });
});
