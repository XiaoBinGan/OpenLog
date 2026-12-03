/**
 * 云监控采集器（namespace acs_pai_quota）。
 *
 * 这块的难点不在解析，而在**协议差异**：PAI OpenAPI 用 V3 签名 + ROA 路径，
 * 云监控用老 RPC 签名 + query 参数。同一个账号下两种产品两种协议，
 * 混用会得到一个很误导的错误 —— `InvalidAction.NotFound`（看起来像接口不存在）。
 * 所以这里把「签名风格选择」也当成契约的一部分来测。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { latestByDim, queryMetric, collectQuotaSnapshot, callCms } from '../cms.js';

const CRED = { accessKeyId: 'testid', accessKeySecret: 'testsecret' };

afterEach(() => { vi.restoreAllMocks(); });

describe('latestByDim', () => {
  it('按维度取最新时间戳的点', () => {
    const pts = [
      { ts: 100, value: 1, dims: { gpu: '0' } },
      { ts: 300, value: 3, dims: { gpu: '0' } },
      { ts: 200, value: 2, dims: { gpu: '1' } },
    ];
    const m = latestByDim(pts, 'gpu');
    expect(m.get('0').value).toBe(3);
    expect(m.get('1').value).toBe(2);
  });

  it('维度缺失的点被跳过（不塞进空 key）', () => {
    const m = latestByDim([{ ts: 1, value: 9, dims: {} }], 'gpu');
    expect(m.size).toBe(0);
  });
});

describe('queryMetric —— 解析阿里云返回的 Datapoints 字符串', () => {
  it('Datapoints 是 JSON 字符串时能解析，并按时间升序', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      Datapoints: JSON.stringify([
        { timestamp: 1796239800000, Value: 91, quotaId: 'q1', nodeId: 'n1', gpu: '3' },
        { timestamp: 1796239500000, Value: 90, quotaId: 'q1', nodeId: 'n1', gpu: '3' },
      ]),
    }), { status: 200 }));

    const r = await queryMetric({
      credentials: CRED, regionId: 'cn-wulanchabu',
      metricName: 'NODE_GPU_ACCELERATOR_REQUEST', dimensions: { quotaId: 'q1' },
      startTime: '2026-12-03 02:30:00', endTime: '2026-12-03 03:30:00',
    });
    expect(r.ok).toBe(true);
    expect(r.points).toHaveLength(2);
    expect(r.points[0].ts).toBe(1796239500000);
    expect(r.points[1].value).toBe(91);
    expect(r.points[1].dims.gpu).toBe('3');
  });

  it('Datapoints 为空字符串时返回空数组（不是崩）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ Datapoints: '' }), { status: 200 }));
    const r = await queryMetric({
      credentials: CRED, regionId: 'cn-wulanchabu', metricName: 'X',
      dimensions: {}, startTime: 'a', endTime: 'b',
    });
    expect(r.ok).toBe(true);
    expect(r.points).toEqual([]);
  });

  it('接口报错时把 Code 与 Message 一起带回来（便于汇总权限缺口）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      Code: 'Throttling.User', Message: 'Request was denied due to user flow control', RequestId: 'req-1',
    }), { status: 400 }));
    const r = await queryMetric({
      credentials: CRED, regionId: 'cn-wulanchabu', metricName: 'X',
      dimensions: {}, startTime: 'a', endTime: 'b',
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('Throttling.User');
    expect(r.error).toContain('flow control');
  });
});

describe('callCms —— 协议是 RPC（query 里带 Signature），不是 V3 header 签名', () => {
  it('请求 URL 带 Action 与 Signature 参数', async () => {
    const calls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ ok: 1 }), { status: 200 });
    });
    await callCms({ action: 'DescribeMetricList', params: { Namespace: 'acs_pai_quota' }, credentials: CRED, regionId: 'cn-wulanchabu' });
    const u = calls[0];
    expect(u).toContain('Action=DescribeMetricList');
    expect(u).toContain('Signature=');
    expect(u).toContain('metrics.cn-wulanchabu.aliyuncs.com');
    expect(u).toContain('Namespace=acs_pai_quota');
  });

  it('缺凭证直接抛错（不允许静默发出未签名请求）', async () => {
    await expect(callCms({ action: 'X', params: {}, credentials: {}, regionId: 'r' })).rejects.toThrow(/AccessKeyId/);
  });
});

describe('collectQuotaSnapshot —— 三路并发 + 逐节点拉单卡', () => {
  const mockByMetric = (metric, points) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (decodeURIComponent(u).includes(`MetricName=${metric}`)) {
        return new Response(JSON.stringify({ Datapoints: JSON.stringify(points) }), { status: 200 });
      }
      // 其他指标返回空（模拟未开通/无数据）
      return new Response(JSON.stringify({ Datapoints: '[]' }), { status: 200 });
    });
  };

  it('聚合成「已分配 / 利用率 / 每节点 / 每卡 0% 数」', async () => {
    // 用一张表同时喂三个指标：先按 MetricName 分流
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = decodeURIComponent(String(url));
      const nodeA = 'lingjdemo0000-mgl5qvbe885koid7-0';
      if (u.includes('MetricName=QUOTA_GPU_ACCELERATOR_REQUEST')) {
        return new Response(JSON.stringify({ Datapoints: JSON.stringify([{ timestamp: 1000, Value: 20, quotaId: 'q1' }]) }), { status: 200 });
      }
      if (u.includes('MetricName=QUOTA_GPU_ACCELERATOR_DUTTY_UTIL')) {
        return new Response(JSON.stringify({ Datapoints: JSON.stringify([{ timestamp: 1000, Value: 55.5, quotaId: 'q1' }]) }), { status: 200 });
      }
      if (u.includes('MetricName=NODE_GPU_ACCELERATOR_REQUEST')) {
        return new Response(JSON.stringify({ Datapoints: JSON.stringify([
          { timestamp: 1000, Value: 12, nodeId: nodeA },
          { timestamp: 1000, Value: 8, nodeId: 'node-b' },
        ]) }), { status: 200 });
      }
      if (u.includes('MetricName=CARD_GPU_DUTY_CYCLE')) {
        // 节点 A 的 4 张卡：3 张 0%、1 张 80%；节点 B 的 2 张卡都在算
        const isA = u.includes(nodeA);
        const pts = isA
          ? [{ timestamp: 1000, Value: 0, gpu: '0' }, { timestamp: 1000, Value: 0, gpu: '1' },
             { timestamp: 1000, Value: 0, gpu: '2' }, { timestamp: 1000, Value: 80, gpu: '3' }]
          : [{ timestamp: 1000, Value: 60, gpu: '0' }, { timestamp: 1000, Value: 70, gpu: '1' }];
        return new Response(JSON.stringify({ Datapoints: JSON.stringify(pts) }), { status: 200 });
      }
      return new Response(JSON.stringify({ Datapoints: '[]' }), { status: 200 });
    });

    const snap = await collectQuotaSnapshot({
      quotaId: 'q1', regionId: 'cn-wulanchabu', credentials: CRED,
      startTime: new Date('2026-12-03T02:30:00Z'), endTime: new Date('2026-12-03T03:30:00Z'),
      period: 300, concurrency: 2,
    });

    expect(snap.allocatedCards).toBe(20);
    expect(snap.utilizationPercent).toBe(55.5);
    expect(snap.summary.nodeCount).toBe(2);
    expect(snap.summary.allocatedCardsSum).toBe(20);
    expect(snap.summary.sampledCards).toBe(6);
    expect(snap.summary.zeroUtilCards).toBe(3);        // 节点 A 的 0/1/2
    expect(snap.summary.zeroUtilRatio).toBe(50);        // 3/6
    expect(snap.errors).toEqual([]);
  });

  it('某个指标失败时记进 errors，但不影响其它指标的结果', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = decodeURIComponent(String(url));
      if (u.includes('MetricName=QUOTA_GPU_ACCELERATOR_DUTTY_UTIL')) {
        return new Response(JSON.stringify({ Code: 'Forbidden.RAM', Message: 'no permission', RequestId: 'r1' }), { status: 403 });
      }
      if (u.includes('MetricName=QUOTA_GPU_ACCELERATOR_REQUEST')) {
        return new Response(JSON.stringify({ Datapoints: JSON.stringify([{ timestamp: 1000, Value: 5, quotaId: 'q1' }]) }), { status: 200 });
      }
      return new Response(JSON.stringify({ Datapoints: '[]' }), { status: 200 });
    });

    const snap = await collectQuotaSnapshot({
      quotaId: 'q1', regionId: 'cn-wulanchabu', credentials: CRED,
      startTime: '2026-12-03 02:30:00', endTime: '2026-12-03 03:30:00',
    });
    expect(snap.allocatedCards).toBe(5);
    expect(snap.utilizationPercent).toBeNull();
    expect(snap.errors.join(' ')).toContain('配额利用率');
    expect(snap.errors.join(' ')).toContain('Forbidden.RAM');
  });
});
