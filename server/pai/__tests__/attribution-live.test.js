/**
 * 归因的实时采集层。
 *
 * 这层的价值不在算法（算法在 attribution.js，纯函数已单独测过），
 * 而在**把三个上游拼对**：ListNodes 拿节点、ListNodePods 拿卡号映射、
 * CARD_GPU_DUTY_CYCLE 拿利用率、ListQuotaWorkloads 拿人名。
 * 任何一环取错字段，归因就退化成「有 N 张卡在空转」这种无法行动的结论。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../quota.js', () => ({
  listNodes: vi.fn(),
  listNodePods: vi.fn(),
  listQuotaWorkloads: vi.fn(),
  getQuota: vi.fn(),
}));
vi.mock('../cms.js', () => ({
  queryMetric: vi.fn(),
  latestByDim: (points, key) => {
    const m = new Map();
    for (const p of points) {
      const k = String(p.dims?.[key] ?? '');
      if (!k) continue;
      const prev = m.get(k);
      if (!prev || p.ts >= prev.ts) m.set(k, p);
    }
    return m;
  },
}));

const N1 = 'node-1';
const N2 = 'node-2';

describe('getAttribution', () => {
  let quota;
  let cms;
  let live;

  beforeEach(async () => {
    vi.resetModules();
    process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = 'testid';
    process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'testsecret';
    quota = await import('../quota.js');
    cms = await import('../cms.js');
    live = await import('../attribution-live.js');
    live.clearAttributionCache();
  });

  afterEach(() => {
    delete process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
    delete process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
    vi.clearAllMocks();
  });

  const wireHappyPath = () => {
    quota.listNodes.mockResolvedValue({ ok: true, body: { Nodes: [{ NodeName: N1 }, { NodeName: N2 }] } });
    quota.getQuota.mockResolvedValue({ ok: true, body: { ResourceGroupIds: ['rg-1'] } });
    quota.listNodePods.mockImplementation(async ({ nodeId }) => ({
      ok: true,
      body: {
        NodePodInfos: nodeId === N1
          ? [{ WorkloadId: 'dsw-wangxiao', GPUIndexes: [0, 1], PodName: 'p0' }]
          : [{ WorkloadId: 'dlc-big', GPUIndexes: [0], PodName: 'p1' }],
      },
    }));
    cms.queryMetric.mockImplementation(async ({ dimensions }) => ({
      ok: true,
      points: dimensions.nodeId === N1
        ? [
          { ts: 1, value: 0, dims: { gpu: '0' } },
          { ts: 1, value: 0, dims: { gpu: '1' } },
        ]
        : [{ ts: 1, value: 90, dims: { gpu: '0' } }],
    }));
    quota.listQuotaWorkloads.mockResolvedValue({
      ok: true,
      workloads: [
        { id: 'dsw-wangxiao', name: 'AICAD_inference_wxfrom014', type: 'dsw', user: '王骁' },
        { id: 'dlc-big', name: 'dlc10fqdqj2sq55c', type: 'dlc', user: '奚兆阳' },
      ],
    });
  };

  it('三源拼起来：0% 卡落到具体人和工作负载', async () => {
    wireHappyPath();
    const r = await live.getAttribution({ quotaId: 'q1', regionId: 'cn-wulanchabu' });
    expect(r.ok).toBe(true);
    expect(r.summary.totalCards).toBe(3);
    expect(r.summary.idleCards).toBe(2);
    expect(r.summary.attributedCards).toBe(3);
    const wang = r.byUser.find((u) => u.userName === '王骁');
    expect(wang.idleCards).toBe(2);
  });

  it('ResourceGroupId 从 GetQuota 取（节点上取不到时不能就此失败）', async () => {
    wireHappyPath();
    await live.getAttribution({ quotaId: 'q1', regionId: 'r' });
    expect(quota.getQuota).toHaveBeenCalled();
    const call = quota.listNodePods.mock.calls[0][0];
    expect(call.resourceGroupId).toBe('rg-1');
  });

  it('显式传入 resourceGroupId 时不再调 GetQuota（少一次上游请求）', async () => {
    wireHappyPath();
    await live.getAttribution({ quotaId: 'q1', regionId: 'r', resourceGroupId: 'rg-explicit' });
    expect(quota.getQuota).not.toHaveBeenCalled();
    expect(quota.listNodePods.mock.calls[0][0].resourceGroupId).toBe('rg-explicit');
  });

  it('60 秒内命中缓存，不重复打上游', async () => {
    wireHappyPath();
    const a = await live.getAttribution({ quotaId: 'q1', regionId: 'r' });
    const b = await live.getAttribution({ quotaId: 'q1', regionId: 'r' });
    expect(a.cached).toBe(false);
    expect(b.cached).toBe(true);
    expect(quota.listNodes).toHaveBeenCalledTimes(1);
  });

  it('force 跳过缓存', async () => {
    wireHappyPath();
    await live.getAttribution({ quotaId: 'q1', regionId: 'r' });
    const b = await live.getAttribution({ quotaId: 'q1', regionId: 'r', force: true });
    expect(b.cached).toBe(false);
    expect(quota.listNodes).toHaveBeenCalledTimes(2);
  });

  it('一张卡都没采到时不写缓存（否则失败会粘住一分钟）', async () => {
    wireHappyPath();
    cms.queryMetric.mockResolvedValue({ ok: false, error: 'boom', code: 'Throttling' });
    const r = await live.getAttribution({ quotaId: 'q1', regionId: 'r' });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('NO_CARDS');
    expect(r.errors.join(' ')).toContain('Throttling');
  });

  it('没有凭证时明确报 NO_CREDENTIALS', async () => {
    delete process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
    const r = await live.getAttribution({ quotaId: 'q1', regionId: 'r' });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('NO_CREDENTIALS');
  });

  it('拿不到 ResourceGroupId 时给出明确原因，而不是抛栈', async () => {
    wireHappyPath();
    quota.getQuota.mockResolvedValue({ ok: true, body: {} });
    quota.listNodes.mockResolvedValue({ ok: true, body: { Nodes: [{ NodeName: N1 }] } });
    const r = await live.getAttribution({ quotaId: 'q1', regionId: 'r' });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('NO_RESOURCE_GROUP');
  });

  it('单个节点 ListNodePods 失败时记进 errors，不中断整体归因', async () => {
    wireHappyPath();
    quota.listNodePods.mockImplementation(async ({ nodeId }) => (nodeId === N2
      ? { ok: false, error: 'forbidden', code: 'Forbidden.RAM' }
      : { ok: true, body: { NodePodInfos: [{ WorkloadId: 'dsw-wangxiao', GPUIndexes: [0, 1] }] } }));
    const r = await live.getAttribution({ quotaId: 'q1', regionId: 'r' });
    expect(r.ok).toBe(true);
    expect(r.errors.join(' ')).toContain('ListNodePods');
    expect(r.nodesSample ?? r.nodeCount).toBeGreaterThan(0);
  });
});
