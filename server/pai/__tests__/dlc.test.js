/**
 * PAI-DLC 客户端（V3 签名 + ROA 路径）。
 *
 * 这里重点测两件容易悄悄坏掉的事：
 *   ① **协议契约** —— 必须是 V3 header 签名（`ACS3-HMAC-SHA256`）+ 真实 ROA 路径，
 *      退化成 RPC 会得到 `InvalidAction.NotFound`，看起来像「接口不存在」，实际是签名风格错。
 *      同时锁住参数的 PascalCase：实测 `pageSize` 会被服务端静默忽略（返回 200 但走默认值），
 *      参数名写错不会报错 —— 只能靠测试防回归。
 *   ② **环境变量必须被剥掉** —— GetJob 会回显任务容器的全部环境变量（wandb key、
 *      数据路径、凭证注入下发的云凭证）。这类泄露不会让任何测试变红，只会让日志变危险，
 *      所以这里直接断言序列化后的响应里不含那些值。
 *
 * 全部用例 mock `globalThis.fetch`，不依赖真实凭证、不发出真实请求。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  listJobs, getJob, stopJob, getJobMetrics, getJobEvents, getPodEvents, listEcsSpecs,
  callDlc, sanitizeJob, stripEnvFields, isEnvField, explainErrorCode, dlcHost,
  DLC_VERSION, METRIC_TYPES,
} from '../dlc.js';

const CRED = { accessKeyId: 'testid', accessKeySecret: 'testsecret' };
const REGION = 'cn-wulanchabu';

/** 把一次 fetch 的入参记下来，返回固定响应 */
function mockFetch(body, { status = 200 } = {}) {
  const calls = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  });
  return calls;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('协议契约：V3 签名 + ROA 路径', () => {
  it('ListJobs 打到 /api/v1/jobs，header 带 x-acs-action 与 ACS3 授权头', async () => {
    const calls = mockFetch({ Jobs: [], TotalCount: 0, RequestId: 'rid-1' });

    await listJobs({ credentials: CRED, regionId: REGION });

    expect(calls).toHaveLength(1);
    const { url, method, headers } = calls[0];
    expect(method).toBe('GET');
    expect(url).toContain('https://pai-dlc.cn-wulanchabu.aliyuncs.com/api/v1/jobs');
    // ROA：路径在 /api/v1/ 下，不是 RPC 的 /?Action=
    expect(url).not.toContain('Action=ListJobs');

    // V3 header 签名
    expect(headers['x-acs-action']).toBe('ListJobs');
    expect(headers['x-acs-version']).toBe(DLC_VERSION);
    expect(headers.authorization).toMatch(/^ACS3-HMAC-SHA256 Credential=testid,SignedHeaders=.+,Signature=[0-9a-f]{64}$/);
    // 授权头里签名覆盖到的 header 必须真的带上了，否则服务端 removeHeader 会 SignatureDoesNotMatch
    const signed = headers.authorization.match(/SignedHeaders=([^,]+)/)[1].split(';');
    for (const name of ['host', 'x-acs-action', 'x-acs-version', 'x-acs-date', 'x-acs-content-sha256']) {
      expect(signed).toContain(name);
      expect(headers[name]).toBeTruthy();
    }
    // 空体 GET 的 content-sha256 必须是空串哈希（常量）
    expect(headers['x-acs-content-sha256']).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('查询参数是 PascalCase（小写会被服务端静默忽略，实测过）', async () => {
    const calls = mockFetch({ Jobs: [], TotalCount: 0 });
    await listJobs({ credentials: CRED, regionId: REGION, pageSize: 50, pageNumber: 2, status: 'Running,Queued' });
    const url = calls[0].url;
    expect(url).toContain('PageSize=50');
    expect(url).toContain('PageNumber=2');
    expect(url).toContain('Status=Running%2CQueued');
    expect(url).not.toContain('pageSize=');
    expect(url).not.toContain('pageNumber=');
  });

  it('没给 workspaceId 时用 FromAllWorkspaces；给了就用 WorkspaceId', async () => {
    let calls = mockFetch({ Jobs: [], TotalCount: 0 });
    await listJobs({ credentials: CRED, regionId: REGION });
    expect(calls[0].url).toContain('FromAllWorkspaces=true');

    vi.restoreAllMocks();
    calls = mockFetch({ Jobs: [], TotalCount: 0 });
    await listJobs({ credentials: CRED, regionId: REGION, workspaceId: '200001' });
    expect(calls[0].url).toContain('WorkspaceId=200001');
    expect(calls[0].url).not.toContain('FromAllWorkspaces');
  });

  it('regionId 进 host（regional 产品，不能写死）', async () => {
    const calls = mockFetch({ Jobs: [], TotalCount: 0 });
    await listJobs({ credentials: CRED, regionId: 'cn-hangzhou' });
    expect(calls[0].url.startsWith('https://pai-dlc.cn-hangzhou.aliyuncs.com/')).toBe(true);
    expect(dlcHost('cn-hangzhou')).toBe('pai-dlc.cn-hangzhou.aliyuncs.com');
  });

  it('STS 凭证带上 x-acs-security-token', async () => {
    const calls = mockFetch({ Jobs: [], TotalCount: 0 });
    await listJobs({ credentials: { ...CRED, securityToken: 'sts-token' }, regionId: REGION });
    expect(calls[0].headers['x-acs-security-token']).toBe('sts-token');
  });

  it('StopJob 是 POST /api/v1/jobs/{id}/stop，且不带请求体', async () => {
    const calls = mockFetch({ RequestId: 'rid' });
    await stopJob({ credentials: CRED, regionId: REGION, jobId: 'dlc18lqgp7lboyro' });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toContain('/api/v1/jobs/dlc18lqgp7lboyro/stop');
    expect(calls[0].body).toBeUndefined();
    expect(calls[0].headers['x-acs-action']).toBe('StopJob');
  });

  it('JobId 里的特殊字符被编码后再拼进路径', async () => {
    const calls = mockFetch({ RequestId: 'r' });
    await getJob({ credentials: CRED, regionId: REGION, jobId: 'a/b?c=d' });
    expect(calls[0].url).toContain('/api/v1/jobs/a%2Fb%3Fc%3Dd');
  });
});

describe('getJob —— 必须剥掉环境变量', () => {
  const RAW_JOB = {
    JobId: 'dlc18lqgp7lboyro',
    DisplayName: 'tf-mnist',
    Status: 'Running',
    RequestGPU: 8,
    Envs: {
      WANDB_API_KEY: 'wandb-secret-value',
      DATA_PATH: 'oss://private-bucket/train',
    },
    CustomEnvs: [{ Key: 'HF_TOKEN', Value: 'hf-secret-value', Visible: 'private' }],
    RoleSystemEnvs: { Worker: { OMP_NUM_THREADS: '4' } },
    // 嵌套层也不能漏：JobSpecs 里同样挂着 Envs
    JobSpecs: [{ Type: 'Worker', PodCount: 2, Envs: { AWS_ACCESS_KEY_ID: 'LTAI-nested-secret' } }],
    Pods: [{ PodId: 'dlc18lqgp7lboyro-worker-0', Status: 'Running' }],
  };

  it('Envs / CustomEnvs / RoleSystemEnvs（含嵌套）全部剥掉，并记下剥了哪些字段', async () => {
    mockFetch(RAW_JOB);
    const r = await getJob({ credentials: CRED, regionId: REGION, jobId: 'dlc18lqgp7lboyro' });

    expect(r.ok).toBe(true);
    expect(r.body.JobId).toBe('dlc18lqgp7lboyro');
    expect(r.body.Status).toBe('Running');
    expect(r.body.Pods[0].PodId).toBe('dlc18lqgp7lboyro-worker-0');

    expect(r.body.Envs).toBeUndefined();
    expect(r.body.CustomEnvs).toBeUndefined();
    expect(r.body.RoleSystemEnvs).toBeUndefined();
    expect(r.body.JobSpecs[0].Envs).toBeUndefined();
    // 非环境变量字段照常保留
    expect(r.body.JobSpecs[0].PodCount).toBe(2);

    // 最硬的一条：序列化之后整包都不该出现那些值
    const serialized = JSON.stringify(r);
    for (const secret of [
      'wandb-secret-value', 'oss://private-bucket/train', 'hf-secret-value',
      'LTAI-nested-secret', 'OMP_NUM_THREADS',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    expect(r.body.__sanitized.removedEnvFields.sort()).toEqual(['CustomEnvs', 'Envs', 'RoleSystemEnvs']);
  });

  it('只剥不删：返回的是新对象，不修改入参/mock 返回的原始结构', async () => {
    const raw = { JobId: 'j1', Envs: { SECRET: 's' } };
    const clean = sanitizeJob(raw);
    expect(clean.Envs).toBeUndefined();
    expect(raw.Envs).toEqual({ SECRET: 's' });

    const deep = { A: [{ Envs: { X: '1' }, Keep: 1 }] };
    const out = stripEnvFields(deep);
    expect(out.A[0].Envs).toBeUndefined();
    expect(out.A[0].Keep).toBe(1);
    expect(deep.A[0].Envs).toEqual({ X: '1' });
  });

  it('字段名判定覆盖 SDK 里的各种拼写', () => {
    for (const k of ['Envs', 'envs', 'CustomEnvs', 'RoleSystemEnvs', 'SystemEnvs',
      'Environments', 'EnvironmentVariables', 'CustomEnvironmentVariables']) {
      expect(isEnvField(k)).toBe(true);
    }
    for (const k of ['JobId', 'Status', 'DataSources', 'UserVpc', 'Pods', 'JobSpecs']) {
      expect(isEnvField(k)).toBe(false);
    }
  });

  it('listJobs 的列表项里如果带 Envs，也同样剥掉', async () => {
    mockFetch({
      Jobs: [{ JobId: 'j1', Envs: { TOKEN: 'list-secret' }, SystemEnvs: { A: 'b' } }],
      TotalCount: 1,
    });
    const r = await listJobs({ credentials: CRED, regionId: REGION, workspaceId: '200001' });
    expect(r.ok).toBe(true);
    expect(r.totalCount).toBe(1);
    expect(r.jobs[0].JobId).toBe('j1');
    expect(JSON.stringify(r)).not.toContain('list-secret');
  });
});

describe('统一错误处理：{ok, status, body, code, error, hint}', () => {
  it('403 OperationForbidden（实测的真实形状）带 code / error / hint / requestId', async () => {
    mockFetch({
      Code: 'OperationForbidden',
      Message: "You don't have the permission to PaiDLC:ListJobs dlcjob/* from Workspace(200001)",
      RequestId: '01A23B06-0020-507B-BDA6-5075740C8262',
    }, { status: 403 });

    const r = await listJobs({ credentials: CRED, regionId: REGION, workspaceId: '200001' });

    expect(r.ok).toBe(false);
    expect(r.status).toBe(403);
    expect(r.code).toBe('OperationForbidden');
    expect(r.error).toContain("permission to PaiDLC:ListJobs");
    expect(r.hint).toContain('workspaceId');
    expect(r.requestId).toBe('01A23B06-0020-507B-BDA6-5075740C8262');
    expect(r.jobs).toEqual([]);
    expect(r.totalCount).toBeNull();
  });

  it('400 MissingMetricType（GetJobMetrics 少参数时的真实码）', async () => {
    mockFetch({ Code: 'MissingMetricType', Message: 'MetricType is mandatory for this action.', RequestId: 'r2' }, { status: 400 });
    const r = await getJobMetrics({ credentials: CRED, regionId: REGION, jobId: 'j1' });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('MissingMetricType');
    expect(r.hint).toContain('MetricType');
  });

  it('网络错误 → status 0，不抛异常', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    const r = await listJobs({ credentials: CRED, regionId: REGION });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(0);
    expect(r.body).toBeNull();
    expect(r.error).toContain('fetch failed');
  });

  it('超时 → 明确说超时（不是笼统的网络错误）', async () => {
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(err);
    const r = await callDlc({ action: 'ListJobs', regionId: REGION, pathname: '/api/v1/jobs', credentials: CRED, timeoutMs: 1234 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('超时');
    expect(r.error).toContain('1234');
  });

  it('非 JSON 响应体不会崩（body.raw 保留前 500 字符）', async () => {
    mockFetch('<html>502 Bad Gateway</html>', { status: 502 });
    const r = await listJobs({ credentials: CRED, regionId: REGION });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(502);
    expect(r.body.raw).toContain('502');
  });

  it('未知错误码不硬编提示', () => {
    expect(explainErrorCode('SomeBrandNewCode')).toBeNull();
    expect(explainErrorCode('Throttling')).toMatch(/频繁|限流/);
    expect(explainErrorCode(null)).toBeNull();
  });

  it('缺凭证 / 缺 regionId / 缺 jobId 直接抛错（不允许发出未签名请求）', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(listJobs({ credentials: {}, regionId: REGION })).rejects.toThrow(/AccessKeyId/);
    await expect(listJobs({ credentials: CRED })).rejects.toThrow(/regionId/);
    await expect(getJob({ credentials: CRED, regionId: REGION })).rejects.toThrow(/jobId/);
    await expect(getPodEvents({ credentials: CRED, regionId: REGION, jobId: 'j1' })).rejects.toThrow(/podId/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('其余接口的路径与参数', () => {
  it('GetJobMetrics 默认带 MetricType=GpuCoreUsage', async () => {
    const calls = mockFetch({ JobId: 'j1', PodMetrics: [], TimeStep: '5m', RequestId: 'r' });
    const r = await getJobMetrics({
      credentials: CRED, regionId: REGION, jobId: 'j1',
      startTime: '2026-12-03T00:00:00Z', endTime: '2026-12-03T01:00:00Z', timeStep: '5m',
    });
    expect(calls[0].url).toContain('/api/v1/jobs/j1/metrics');
    expect(calls[0].url).toContain('MetricType=GpuCoreUsage');
    expect(calls[0].url).toContain('TimeStep=5m');
    expect(calls[0].headers['x-acs-action']).toBe('GetJobMetrics');
    expect(r.ok).toBe(true);
    expect(METRIC_TYPES).toContain('GpuCoreUsage');
  });

  it('GetJobEvents 路径与 MaxEventsNum', async () => {
    const calls = mockFetch({ Events: [], JobId: 'j1', RequestId: 'r' });
    const r = await getJobEvents({ credentials: CRED, regionId: REGION, jobId: 'j1', maxEventsNum: 5 });
    expect(calls[0].url).toContain('/api/v1/jobs/j1/events');
    expect(calls[0].url).toContain('MaxEventsNum=5');
    expect(r.body.Events).toEqual([]);
  });

  it('GetPodEvents 路径带 pods/{PodId}', async () => {
    const calls = mockFetch({ Events: [], RequestId: 'r' });
    await getPodEvents({ credentials: CRED, regionId: REGION, jobId: 'j1', podId: 'j1-worker-0' });
    expect(calls[0].url).toContain('/api/v1/jobs/j1/pods/j1-worker-0/events');
    expect(calls[0].headers['x-acs-action']).toBe('GetPodEvents');
  });

  it('ListEcsSpecs 不需要 WorkspaceId，返回 EcsSpecs 数组', async () => {
    const calls = mockFetch({
      EcsSpecs: [{ InstanceType: 'ecs.gn7i-c8g1.2xlarge', Gpu: 1, GpuType: 'A10', IsAvailable: true }],
      TotalCount: 1,
      RequestId: 'r',
    });
    const r = await listEcsSpecs({ credentials: CRED, regionId: REGION, pageSize: 5 });
    expect(calls[0].url).toContain('/api/v1/ecsspecs');
    expect(calls[0].url).toContain('PageSize=5');
    expect(calls[0].url).not.toContain('WorkspaceId');
    expect(r.ok).toBe(true);
    expect(r.ecsSpecs).toHaveLength(1);
    expect(r.ecsSpecs[0].GpuType).toBe('A10');
    expect(r.totalCount).toBe(1);
  });

  it('ListJobs 返回 0 条且没给 workspaceId 时给出「0 条不代表没有任务」的提示', async () => {
    mockFetch({ Jobs: [], TotalCount: 0, RequestId: 'r' });
    const r = await listJobs({ credentials: CRED, regionId: REGION });
    expect(r.ok).toBe(true);
    expect(r.totalCount).toBe(0);
    expect(r.hint).toContain('0 条');
    expect(r.hint).toContain('workspaceId');
  });

  it('ListJobs 有数据时 hint 为 null（不打扰正常路径）', async () => {
    mockFetch({ Jobs: [{ JobId: 'j1' }], TotalCount: 1, RequestId: 'r' });
    const r = await listJobs({ credentials: CRED, regionId: REGION, workspaceId: '200001' });
    expect(r.hint).toBeNull();
    expect(r.jobs).toHaveLength(1);
  });
});
