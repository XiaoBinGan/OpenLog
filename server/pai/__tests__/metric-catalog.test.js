/**
 * 指标字典 + 新增接口（Last / Top / MetaList）的契约测试。
 *
 * 这份测试守的不是「实现细节」，而是三件容易被无声破坏的事：
 *   1. 88 个指标一个都不能丢 —— 字典是页面与文档的唯一来源，漏一条就是一个指标
 *      在 UI 上永远不出现，且没有任何报错。
 *   2. 分组必须自洽 —— 尺度分组之和 == 用途分组之和 == 88，且同一条不能落在两个
 *      用途组里（否则页面上会重复渲染同一张卡）。
 *   3. `describeMetricLast` 必须是**老 RPC 签名**（query 里带 Signature），不是 V3
 *      header 签名。混用会得到 `InvalidAction.NotFound`，看起来像接口不存在。
 *
 * 数据本身来自实拉（cn-wulanchabu，TotalCount=88），断言里的具体名字是刻意写死的：
 * 它们是 cms.js 与阿里云之间的约定，改了就是 breaking change，应该在这里红。
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  CMS_NAMESPACE,
  METRIC_CATALOG,
  METRIC_COUNT,
  METRIC_GROUPS,
  METRIC_USE_GROUPS,
  METRIC_NAMES,
  QUOTA_METRICS,
  NODE_METRICS,
  CARD_METRICS,
  HYPER_NODE_METRICS,
  IMPLICIT_DIMENSIONS,
  findMetric,
  dimensionsOf,
  requiredDimensionsOf,
  buildDimensions,
  metricsOfScope,
  metricsOfUse,
  isDeprecated,
} from '../metric-catalog.js';
import {
  describeMetricLast,
  describeMetricTop,
  describeMetricMetaList,
  clearMetricMetaCache,
  callCms,
  collectQuotaSnapshot,
} from '../cms.js';

const CRED = { accessKeyId: 'testid', accessKeySecret: 'testsecret' };
const REGION = 'cn-wulanchabu';

afterEach(() => { vi.restoreAllMocks(); });
beforeEach(() => { clearMetricMetaCache(); });

/** 抓 fetch 的 URL（已解码，方便断言中文/JSON） */
function captureUrls() {
  const urls = [];
  const inits = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    urls.push(String(url));
    inits.push(init);
    return new Response(JSON.stringify({ Datapoints: '[]' }), { status: 200 });
  });
  return { urls, inits };
}

const decoded = (u) => decodeURIComponent(String(u));

describe('metric-catalog —— 88 个指标的结构完整性', () => {
  it('总条数是 88，且名称唯一', () => {
    expect(METRIC_COUNT).toBe(88);
    expect(METRIC_CATALOG).toHaveLength(88);
    expect(new Set(METRIC_NAMES).size).toBe(88);
  });

  it('每条指标都有 name 与 desc（页面/文档直接引用这两个字段）', () => {
    for (const m of METRIC_CATALOG) {
      expect(typeof m.name, `name 必须是字符串：${m.name}`).toBe('string');
      expect(m.name.length, 'name 不能为空').toBeGreaterThan(0);
      expect(typeof m.desc, `desc 必须是字符串：${m.name}`).toBe('string');
      expect(m.desc.length, `desc 不能为空：${m.name}`).toBeGreaterThan(0);
    }
  });

  it('每条指标的 unit / dimensions / periods 都成形', () => {
    for (const m of METRIC_CATALOG) {
      expect(typeof m.unit, `unit 缺失：${m.name}`).toBe('string');
      expect(m.unit.length, `unit 为空：${m.name}`).toBeGreaterThan(0);
      expect(Array.isArray(m.dimensions), `dimensions 必须是数组：${m.name}`).toBe(true);
      expect(m.dimensions.length, `dimensions 为空：${m.name}`).toBeGreaterThan(0);
      // 云监控一定会注入 userId/regionId，字典里必须如实带上，否则拼 Dimensions 会漏
      expect(m.dimensions).toContain('quotaId');
      expect(m.periods.length, `periods 为空：${m.name}`).toBeGreaterThan(0);
      for (const p of m.periods) expect(p).toBeGreaterThanOrEqual(60);
    }
  });

  it('scope 与指标名前缀一致（HYPER_NODE_ 不能被误判成 NODE_）', () => {
    const prefixOf = (name) => (name.startsWith('HYPER_NODE_') ? 'hypernode'
      : name.startsWith('QUOTA_') ? 'quota'
        : name.startsWith('NODE_') ? 'node'
          : name.startsWith('CARD_') ? 'card' : 'other');
    for (const m of METRIC_CATALOG) {
      expect(m.scope, `${m.name} 的 scope 与名称前缀不一致`).toBe(prefixOf(m.name));
    }
  });

  it('分组：四个尺度组都非空，条数相加等于 88', () => {
    expect(METRIC_GROUPS.map((g) => g.group)).toEqual(['配额', '节点', '卡', '超节点']);
    for (const g of METRIC_GROUPS) {
      expect(g.count, `${g.group} 组是空的`).toBeGreaterThan(0);
      expect(g.items).toHaveLength(g.count);
      // 每个组里的指标都要能直接拿来用（有名字、有描述）
      for (const m of g.items) {
        expect(m.name).toBeTruthy();
        expect(m.desc).toBeTruthy();
        expect(m.scope).toBe(g.scope);
      }
    }
    expect(METRIC_GROUPS.reduce((s, g) => s + g.count, 0)).toBe(88);
    expect(METRIC_GROUPS.map((g) => `${g.scope}:${g.count}`)).toEqual([
      'quota:45', 'node:34', 'card:1', 'hypernode:8',
    ]);
  });

  it('分组里的对象与 METRIC_CATALOG 是同一份引用（不会出现两份数据）', () => {
    const first = METRIC_GROUPS[0].items[0];
    expect(first).toBe(findMetric(first.name));
  });

  it('用途分组：每组非空、互不重叠、并集为 88', () => {
    expect(METRIC_USE_GROUPS.length).toBeGreaterThan(0);
    const seen = new Map();
    for (const g of METRIC_USE_GROUPS) {
      expect(g.count, `${g.group} 组是空的`).toBeGreaterThan(0);
      for (const m of g.items) {
        expect(m.name).toBeTruthy();
        expect(m.desc).toBeTruthy();
        expect(m.use).toBe(g.use);
        expect(seen.has(m.name), `${m.name} 同时出现在「${seen.get(m.name)}」与「${g.group}」`).toBe(false);
        seen.set(m.name, g.group);
      }
    }
    expect(seen.size).toBe(88);
    for (const name of METRIC_NAMES) expect(seen.has(name), `${name} 没有归到任何用途组`).toBe(true);
  });

  it('含「废弃」字样的指标被标出来（能查、但新代码不该用）', () => {
    const deprecated = METRIC_CATALOG.filter((m) => m.deprecated);
    expect(deprecated.length).toBeGreaterThan(0);
    for (const m of deprecated) {
      // 实测「（废弃）」只出现在 displayName 上，desc 正文里没有 —— 两处都要认
      expect(`${m.desc} ${m.label}`).toContain('废弃');
      expect(isDeprecated(m.name)).toBe(true);
    }
    expect(isDeprecated('QUOTA_GPU_ACCELERATOR_REQUEST')).toBe(false);
    expect(isDeprecated('NOT_A_METRIC')).toBe(false);
  });
});

describe('metric-catalog —— 常量表与 cms.js 的约定', () => {
  const maps = [
    ['QUOTA_METRICS', QUOTA_METRICS, 'quota'],
    ['NODE_METRICS', NODE_METRICS, 'node'],
    ['CARD_METRICS', CARD_METRICS, 'card'],
    ['HYPER_NODE_METRICS', HYPER_NODE_METRICS, 'hypernode'],
  ];

  it('namespace 就是 acs_pai_quota', () => {
    expect(CMS_NAMESPACE).toBe('acs_pai_quota');
  });

  it('每个常量都指向真实存在的指标，且尺度与所在表一致', () => {
    for (const [label, map, scope] of maps) {
      const entries = Object.entries(map);
      expect(entries.length, `${label} 是空的`).toBeGreaterThan(0);
      for (const [key, name] of entries) {
        const m = findMetric(name);
        expect(m, `${label}.${key} 指向了不存在的指标 ${name}`).toBeDefined();
        expect(m.scope, `${label}.${key}=${name} 的尺度应为 ${scope}`).toBe(scope);
      }
    }
  });

  it('常量表合计覆盖全部 88 个指标（没有指标只能靠猜名字访问）', () => {
    const covered = new Set(maps.flatMap(([, map]) => Object.values(map)));
    expect(covered.size).toBe(88);
    const missing = METRIC_NAMES.filter((n) => !covered.has(n));
    expect(missing).toEqual([]);
  });

  it('cms.js 依赖的四个指标名字没被改动（改了就是 breaking change）', () => {
    expect(QUOTA_METRICS.GPU_ALLOCATED).toBe('QUOTA_GPU_ACCELERATOR_REQUEST');
    expect(QUOTA_METRICS.GPU_TOTAL).toBe('QUOTA_GPU_ACCELERATOR_TOTAL');
    // 注意官方把 DUTY 拼成了 DUTTY，别「顺手修正」
    expect(QUOTA_METRICS.GPU_UTIL).toBe('QUOTA_GPU_ACCELERATOR_DUTTY_UTIL');
    expect(NODE_METRICS.GPU_ALLOCATED).toBe('NODE_GPU_ACCELERATOR_REQUEST');
    expect(CARD_METRICS.GPU_UTIL).toBe('CARD_GPU_DUTY_CYCLE');
  });

  it('卡维度只有 1 个指标，维度里带 gpu（「哪张卡在空转」靠它）', () => {
    expect(Object.keys(CARD_METRICS)).toEqual(['GPU_UTIL']);
    expect(dimensionsOf(CARD_METRICS.GPU_UTIL)).toEqual(['userId', 'regionId', 'quotaId', 'nodeId', 'gpu']);
  });
});

describe('metric-catalog —— 维度工具', () => {
  it('IMPLICIT_DIMENSIONS 覆盖云监控自动注入的两个键', () => {
    expect(IMPLICIT_DIMENSIONS).toEqual(['userId', 'regionId']);
  });

  it('requiredDimensionsOf 去掉 userId/regionId，同时保留维度顺序', () => {
    expect(requiredDimensionsOf(CARD_METRICS.GPU_UTIL)).toEqual(['quotaId', 'nodeId', 'gpu']);
    expect(requiredDimensionsOf(QUOTA_METRICS.GPU_ALLOCATED)).toEqual(['quotaId']);
    // 超节点用的是 hypernodeName，不是 nodeId
    expect(requiredDimensionsOf(HYPER_NODE_METRICS.CPU_UTIL)).toEqual(['quotaId', 'hypernodeName']);
  });

  it('buildDimensions 只保留该指标支持的键（多传的静默丢掉，空值也丢掉）', () => {
    expect(buildDimensions(CARD_METRICS.GPU_UTIL, { quotaId: 'q1', nodeId: 'n1', gpu: 3 }))
      .toEqual({ quotaId: 'q1', nodeId: 'n1', gpu: '3' });
    // 配额维度传 nodeId 是无效的：云监控不报错、只回空数据 —— 本地就拦掉
    expect(buildDimensions(QUOTA_METRICS.GPU_ALLOCATED, { quotaId: 'q1', nodeId: 'n1' }))
      .toEqual({ quotaId: 'q1' });
    expect(buildDimensions(QUOTA_METRICS.GPU_ALLOCATED, { quotaId: 'q1', nodeId: '' }))
      .toEqual({ quotaId: 'q1' });
  });

  it('findMetric / metricsOfScope / metricsOfUse 行为一致', () => {
    expect(findMetric('CARD_GPU_DUTY_CYCLE').desc).toContain('GPU');
    expect(findMetric('NOPE')).toBeUndefined();
    expect(metricsOfScope('card')).toHaveLength(1);
    expect(metricsOfUse('watermark').length).toBeGreaterThan(0);
    expect(metricsOfScope('nope')).toEqual([]);
  });

  it('dimensionsOf 返回副本，改它不会污染字典', () => {
    const dims = dimensionsOf(QUOTA_METRICS.GPU_ALLOCATED);
    dims.push('bogus');
    expect(dimensionsOf(QUOTA_METRICS.GPU_ALLOCATED)).not.toContain('bogus');
  });
});

describe('describeMetricLast —— 老 RPC 签名（query 带 Action 与 Signature）', () => {
  it('URL 形态：Action / Version / Namespace / MetricName / Dimensions / Signature 全在 query 上', async () => {
    const { urls, inits } = captureUrls();
    await describeMetricLast({
      credentials: CRED, regionId: REGION,
      metricName: QUOTA_METRICS.GPU_ALLOCATED, dimensions: { quotaId: 'q1' },
    });

    const u = decoded(urls[0]);
    expect(u).toContain('metrics.cn-wulanchabu.aliyuncs.com');
    expect(u).toContain('Action=DescribeMetricLast');
    expect(u).toContain('Version=2019-01-01');
    expect(u).toContain('Namespace=acs_pai_quota');
    expect(u).toContain('MetricName=QUOTA_GPU_ACCELERATOR_REQUEST');
    expect(u).toContain('Dimensions={"quotaId":"q1"}');
    expect(u).toMatch(/Signature=[^&]+/);
    expect(u).toContain('SignatureMethod=HMAC-SHA1');

    // RPC 的判据：签名在 query 里，请求头里没有 V3 的 Authorization
    const headers = inits[0]?.headers || {};
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('authorization');
    expect(Object.keys(headers).map((k) => k.toLowerCase()).some((k) => k.startsWith('x-acs-'))).toBe(false);
  });

  it('不给时间窗口时只带 MetricName/Dimensions（Last 自己取最新，不需要扫窗口）', async () => {
    const { urls } = captureUrls();
    await describeMetricLast({
      credentials: CRED, regionId: REGION, metricName: NODE_METRICS.GPU_ALLOCATED, dimensions: { quotaId: 'q1' },
    });
    const u = decoded(urls[0]);
    expect(u).not.toContain('StartTime=');
    expect(u).not.toContain('EndTime=');
  });

  it('给 period / startTime / length 时如实带上', async () => {
    const { urls } = captureUrls();
    await describeMetricLast({
      credentials: CRED, regionId: REGION, metricName: CARD_METRICS.GPU_UTIL,
      dimensions: { quotaId: 'q1', nodeId: 'n1' },
      startTime: '2026-12-03 02:00:00', endTime: '2026-12-03 03:00:00', period: 300, length: 1,
    });
    const u = decoded(urls[0]);
    expect(u).toContain('StartTime=2026-12-03 02:00:00');
    expect(u).toContain('EndTime=2026-12-03 03:00:00');
    expect(u).toContain('Period=300');
    expect(u).toContain('Length=1');
  });

  it('解析 Datapoints 字符串，并把 value 转成数字', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      Datapoints: JSON.stringify([
        { timestamp: 1796257800000, Value: '91', quotaId: 'q1' },
      ]),
    }), { status: 200 }));

    const r = await describeMetricLast({
      credentials: CRED, regionId: REGION, metricName: QUOTA_METRICS.GPU_ALLOCATED, dimensions: { quotaId: 'q1' },
    });
    expect(r.ok).toBe(true);
    expect(r.points).toHaveLength(1);
    expect(r.points[0].value).toBe(91);
    expect(r.points[0].dims.quotaId).toBe('q1');
    expect(r.points[0].iso).toBe('2026-12-03T00:30:00.000Z');
  });

  it('Datapoints 是空串/坏 JSON 时给空数组而不是崩', async () => {
    for (const raw of ['', '[not json', null]) {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ Datapoints: raw }), { status: 200 }));
      const r = await describeMetricLast({
        credentials: CRED, regionId: REGION, metricName: NODE_METRICS.GPU_ALLOCATED, dimensions: {},
      });
      expect(r.ok).toBe(true);
      expect(r.points).toEqual([]);
      vi.restoreAllMocks();
    }
  });
});

describe('describeMetricTop', () => {
  it('URL 带 Orderby 与 Length，并按指定字段取值', async () => {
    const urls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      urls.push(decoded(url));
      return new Response(JSON.stringify({
        Datapoints: JSON.stringify([
          { timestamp: 1796257800000, nodeId: 'n1', Average: 12.5, Maximum: 99 },
        ]),
      }), { status: 200 });
    });

    const r = await describeMetricTop({
      credentials: CRED, regionId: REGION, metricName: NODE_METRICS.GPU_UTIL,
      dimensions: { quotaId: 'q1' }, orderby: 'Average', limit: 5,
    });
    expect(urls[0]).toContain('Action=DescribeMetricTop');
    expect(urls[0]).toContain('Orderby=Average');
    expect(urls[0]).toContain('Length=5');
    expect(urls[0]).toContain('Signature=');
    expect(r.ok).toBe(true);
    expect(r.points[0].value).toBe(12.5);
    expect(r.points[0].dims.nodeId).toBe('n1');
  });

  it('orderby 只接受官方枚举，写错直接抛（不把 400 送给调用方）', async () => {
    await expect(describeMetricTop({
      credentials: CRED, regionId: REGION, metricName: 'X', dimensions: {}, orderby: 'avg',
    })).rejects.toThrow(/orderby/);
  });

  it('HTTP 200 + Code:403 ExplicitDeny 判为失败（实测云监控这么返回）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      Code: 403, Message: 'ExplicitDeny', RequestId: 'r1',
    }), { status: 200 }));

    const r = await describeMetricTop({
      credentials: CRED, regionId: REGION, metricName: NODE_METRICS.GPU_UTIL, dimensions: { quotaId: 'q1' },
    });
    expect(r.ok).toBe(false);
    expect(r.error).toBe('ExplicitDeny');
    expect(r.code).toBe(403);
  });
});

describe('callCms —— HTTP 200 里的业务错误码不能当成功', () => {
  it('Code 为 200 时算成功（MetaList 就这么回）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      Code: 200, Success: true, TotalCount: 0, Resources: { Resource: [] },
    }), { status: 200 }));
    const r = await callCms({ action: 'DescribeMetricMetaList', params: {}, credentials: CRED, regionId: REGION });
    expect(r.ok).toBe(true);
  });

  it('Success:false 或非 200 的 Code 判失败', async () => {
    for (const body of [{ Code: 403, Message: 'ExplicitDeny' }, { Success: false, Message: 'nope' }]) {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
      const r = await callCms({ action: 'DescribeMetricTop', params: {}, credentials: CRED, regionId: REGION });
      expect(r.ok).toBe(false);
      expect(r.error).toBeTruthy();
      vi.restoreAllMocks();
    }
  });
});

describe('describeMetricMetaList —— 字典拉取 + 1 小时缓存', () => {
  const metaBody = (count, names) => JSON.stringify({
    Code: 200,
    TotalCount: count,
    Resources: {
      Resource: names.map((n) => ({
        MetricName: n,
        Description: `描述 ${n}`,
        Dimensions: 'userId,regionId,quotaId',
        Periods: '60,300',
        Unit: '%',
        Namespace: 'acs_pai_quota',
        Labels: JSON.stringify([
          { name: 'metricCategory', value: 'quota' },
          { name: 'displayName', value: JSON.stringify({ zh: `中文 ${n}`, en: n }) },
        ]),
      })),
    },
  });

  it('解析 Resources.Resource（不是裸数组），并转成与字典同构的条目', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      metaBody(1, ['QUOTA_GPU_ACCELERATOR_REQUEST']), { status: 200 },
    ));

    const r = await describeMetricMetaList({ credentials: CRED, regionId: REGION });
    expect(r.ok).toBe(true);
    expect(r.cached).toBe(false);
    expect(r.total).toBe(1);
    expect(r.metrics[0]).toMatchObject({
      name: 'QUOTA_GPU_ACCELERATOR_REQUEST',
      scope: 'quota',
      use: 'quota',
      unit: '%',
      desc: '描述 QUOTA_GPU_ACCELERATOR_REQUEST',
      label: '中文 QUOTA_GPU_ACCELERATOR_REQUEST',
      dimensions: ['userId', 'regionId', 'quotaId'],
      periods: [60, 300],
      deprecated: false,
    });
  });

  it('第二次调用命中缓存，不再发请求；force 能绕过', async () => {
    // Response 的 body 只能读一次，所以每次请求都要造一个新的
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      metaBody(1, ['CARD_GPU_DUTY_CYCLE']), { status: 200 },
    ));

    const first = await describeMetricMetaList({ credentials: CRED, regionId: REGION });
    const second = await describeMetricMetaList({ credentials: CRED, regionId: REGION });
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.metrics).toEqual(first.metrics);
    expect(spy).toHaveBeenCalledTimes(1);

    const forced = await describeMetricMetaList({ credentials: CRED, regionId: REGION, force: true });
    expect(forced.cached).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('缓存按 regionId 分开（换区域不能拿到别的区域的字典）', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      metaBody(1, ['QUOTA_CPU_REQUEST']), { status: 200 },
    ));
    await describeMetricMetaList({ credentials: CRED, regionId: 'cn-wulanchabu' });
    await describeMetricMetaList({ credentials: CRED, regionId: 'cn-hangzhou' });
    expect(spy).toHaveBeenCalledTimes(2);
    expect((await describeMetricMetaList({ credentials: CRED, regionId: 'cn-hangzhou' })).cached).toBe(true);
  });

  it('TotalCount 大于单页时会翻页拉全（88 条不能只拉第一页）', async () => {
    let page = 0;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      page += 1;
      const u = decodeURIComponent(String(url));
      expect(u).toContain(`PageNumber=${page}`);
      const names = page === 1 ? ['QUOTA_CPU_REQUEST'] : ['NODE_CPU_REQUEST'];
      return new Response(metaBody(2, names), { status: 200 });
    });

    const r = await describeMetricMetaList({ credentials: CRED, regionId: REGION, pageSize: 1 });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(r.metrics.map((m) => m.name)).toEqual(['QUOTA_CPU_REQUEST', 'NODE_CPU_REQUEST']);
  });

  it('接口失败时把错误带回来，不写缓存', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      Code: 'Forbidden.RAM', Message: 'no permission', RequestId: 'r1',
    }), { status: 403 }));
    const r = await describeMetricMetaList({ credentials: CRED, regionId: REGION });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('no permission');

    // 失败不该污染缓存：下一次仍然是真实请求
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      metaBody(1, ['CARD_GPU_DUTY_CYCLE']), { status: 200 },
    ));
    const again = await describeMetricMetaList({ credentials: CRED, regionId: REGION });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(again.metrics).toHaveLength(1);
  });
});
/**
 * 采集优化的验收：Last 优先、List 兜底，且返回结构只加不改。
 *
 * 这两条放在这个文件里，是因为 cms.test.js 是老契约（不许动），而「改成 Last 优先」
 * 恰好会改变发出的请求 —— 必须有一条测试盯着「有没有偷偷退回到拉整段窗口」，
 * 否则省下来的那 50% 请求时间会在某次重构里悄悄还回去。
 */
describe('collectQuotaSnapshot —— Last 优先，List 兜底', () => {
  const NODE_A = 'node-a';
  const now = new Date('2026-12-03T08:00:00Z');

  const snapArgs = () => ({
    quotaId: 'q1', regionId: REGION, credentials: CRED,
    startTime: new Date(now.getTime() - 3600e3), endTime: now,
    period: 300, concurrency: 2,
  });

  const pointsFor = (metric, url) => {
    if (metric === QUOTA_METRICS.GPU_ALLOCATED) return [{ timestamp: 1796257800000, Value: 91, quotaId: 'q1' }];
    if (metric === QUOTA_METRICS.GPU_TOTAL) return [{ timestamp: 1796257800000, Value: 96, quotaId: 'q1' }];
    if (metric === QUOTA_METRICS.GPU_UTIL) return [{ timestamp: 1796257800000, Value: 71.8, quotaId: 'q1' }];
    if (metric === NODE_METRICS.GPU_ALLOCATED) {
      return [{ timestamp: 1796257800000, Value: 16, nodeId: NODE_A }];
    }
    if (metric === CARD_METRICS.GPU_UTIL) {
      return url.includes(NODE_A)
        ? [{ timestamp: 1796257800000, Value: 0, gpu: '0' }, { timestamp: 1796257800000, Value: 88, gpu: '1' }]
        : [];
    }
    return [];
  };

  const mockRouter = ({ lastFails = false } = {}) => {
    const seen = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = decodeURIComponent(String(url));
      seen.push(u);
      const isLast = u.includes('Action=DescribeMetricLast');
      if (isLast && lastFails) {
        return new Response(JSON.stringify({ Code: 'Throttling.User', Message: 'flow control', RequestId: 'r1' }), { status: 400 });
      }
      const metric = /\bMetricName=([A-Z0-9_]+)/.exec(u)?.[1] || '';
      return new Response(JSON.stringify({ Datapoints: JSON.stringify(pointsFor(metric, u)) }), { status: 200 });
    });
    return seen;
  };

  it('正常情况下全部走 DescribeMetricLast，不再拉整段窗口', async () => {
    const seen = mockRouter();
    const snap = await collectQuotaSnapshot(snapArgs());

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((u) => u.includes('Action=DescribeMetricList'))).toEqual([]);
    expect(seen.every((u) => u.includes('Action=DescribeMetricLast'))).toBe(true);

    expect(snap.source).toBe('last');
    expect(snap.timings.every((t) => t.mode === 'last' && t.ok)).toBe(true);
    expect(snap.allocatedCards).toBe(91);
    expect(snap.totalCards).toBe(96);
    expect(snap.utilizationPercent).toBe(71.8);
  });

  it('Last 失败时回落 DescribeMetricList，结果照旧算出来且 errors 只报一次', async () => {
    const seen = mockRouter({ lastFails: true });
    const snap = await collectQuotaSnapshot(snapArgs());

    expect(seen.some((u) => u.includes('Action=DescribeMetricLast'))).toBe(true);
    expect(seen.some((u) => u.includes('Action=DescribeMetricList'))).toBe(true);
    expect(snap.source).toBe('list');
    expect(snap.allocatedCards).toBe(91);
    expect(snap.utilizationPercent).toBe(71.8);
    expect(snap.summary.nodeCount).toBe(1);
    expect(snap.errors).toEqual([]);
  });

  it('prefer=list 可强制对账（Last 与 List 的口径比对时用）', async () => {
    const seen = mockRouter();
    const snap = await collectQuotaSnapshot({ ...snapArgs(), prefer: 'list' });
    expect(seen.every((u) => u.includes('Action=DescribeMetricList'))).toBe(true);
    expect(snap.source).toBe('list');
  });

  it('返回结构只加不改：老字段齐全，新增字段不覆盖旧名', async () => {
    mockRouter();
    const snap = await collectQuotaSnapshot(snapArgs());

    for (const key of ['quotaId', 'regionId', 'window', 'allocatedCards', 'totalCards',
      'utilizationPercent', 'nodes', 'cards', 'summary', 'errors']) {
      expect(snap, `老字段 ${key} 丢了`).toHaveProperty(key);
    }
    for (const key of ['nodeCount', 'allocatedCardsSum', 'sampledCards', 'zeroUtilCards', 'zeroUtilRatio']) {
      expect(snap.summary, `summary.${key} 丢了`).toHaveProperty(key);
    }
    expect(snap.source).toBe('last');
    expect(snap.sampledAt).toBe('2026-12-03T00:30:00.000Z');
    expect(Array.isArray(snap.timings)).toBe(true);
    expect(snap.timings[0]).toMatchObject({ metric: expect.any(String), mode: 'last', ms: expect.any(Number), ok: true });
  });
});
