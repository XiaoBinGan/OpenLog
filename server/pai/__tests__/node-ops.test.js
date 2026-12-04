/**
 * 节点操作（PaiStudio OperateNode）。
 *
 * 这道测的第一价值是**记录一个被漏掉的能力**：曾经结论是「节点管控在 OpenAPI 里
 * 不存在」—— 因为只扫了 eflo / eflo-controller。它其实在 PaiStudio：
 *   POST /api/v1/nodes/{NodeId}  { Operation: Cordon | Uncordon | Drain }
 * 实测三个值都通过 oneof 校验（假节点返回 EntityNotFound，不是 InvalidParameter）。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { operateNode, NODE_OPERATIONS, explainNodeOpError, toNodeOption } from '../node-ops.js';

const CRED = { accessKeyId: 'testid', accessKeySecret: 'testsecret' };
const NODE = 'lingjdemo0000-mgr6w8wbycmc5iyn-0';
const RG = 'lingjdemo0000';

afterEach(() => { vi.restoreAllMocks(); });

describe('NODE_OPERATIONS', () => {
  it('三个操作齐全，风险标注正确', () => {
    expect(Object.keys(NODE_OPERATIONS)).toEqual(['Cordon', 'Uncordon', 'Drain']);
    expect(NODE_OPERATIONS.Cordon.danger).toBe(false);
    expect(NODE_OPERATIONS.Uncordon.danger).toBe(false);
    expect(NODE_OPERATIONS.Drain.danger).toBe(true);
    expect(NODE_OPERATIONS.Drain.reversible).toBe(false);
  });
});

describe('operateNode · dryRun', () => {
  it('不签不发，返回将要发出的请求', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    for (const op of ['Cordon', 'Uncordon', 'Drain']) {
      const r = await operateNode(true, { nodeId: NODE, operation: op, resourceGroupId: RG, credentials: CRED, regionId: 'cn-wulanchabu' });
      expect(r.dryRun).toBe(true);
      expect(r.request.method).toBe('POST');
      expect(r.request.url).toContain(`/api/v1/nodes/${NODE}`);
      expect(r.request.body.Operation).toBe(op);
    }
    expect(spy).not.toHaveBeenCalled();   // 干跑绝不打网络
  });

  it('Drain 的 warning 说明会中断任务', async () => {
    const r = await operateNode(true, { nodeId: NODE, operation: 'Drain', resourceGroupId: RG, credentials: CRED });
    expect(r.warning).toContain('中断');
  });
});

describe('operateNode · 参数校验', () => {
  it('缺 nodeId 直接拒绝', async () => {
    const r = await operateNode(false, { operation: 'Cordon', credentials: CRED });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('InvalidArgument');
  });

  it('非法 operation 拒绝，并列出合法值', async () => {
    const r = await operateNode(false, { nodeId: NODE, operation: 'Delete', credentials: CRED });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Cordon');
  });

  it('缺凭证时不发请求', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const r = await operateNode(false, { nodeId: NODE, operation: 'Cordon', credentials: {} });
    expect(r.code).toBe('NO_CREDENTIALS');
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('operateNode · 真实请求形态（mock）', () => {
  it('走 V3 签名 + ROA 路径，body 带 Operation', async () => {
    let captured = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured = { url: String(url), headers: init.headers, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ RequestId: 'r1' }), { status: 200 });
    });
    const r = await operateNode(false, { nodeId: NODE, operation: 'Cordon', resourceGroupId: RG, credentials: CRED });
    expect(r.ok).toBe(true);
    expect(captured.url).toContain('pai.cn-wulanchabu.aliyuncs.com/api/v1/nodes/');
    expect(captured.headers.authorization).toMatch(/^ACS3-HMAC-SHA256 Credential=testid/);
    expect(captured.headers['x-acs-action']).toBe('OperateNode');
    expect(captured.body.Operation).toBe('Cordon');
    expect(captured.body.ResourceGroupId).toBe(RG);
  });

  it('EntityNotFound 翻成「节点不存在或未授权」', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      Code: 'EntityNotFound', Message: 'Failed to get Node', RequestId: 'r2',
    }), { status: 404 }));
    const r = await operateNode(false, { nodeId: NODE, operation: 'Cordon', resourceGroupId: RG, credentials: CRED });
    expect(r.ok).toBe(false);
    expect(r.hint).toContain('节点不存在');
  });

  it('InvalidParameter 提示 Operation 的合法值（这正是接口存在的证据）', async () => {
    expect(explainNodeOpError('InvalidParameter')).toContain('Cordon');
  });
});

describe('toNodeOption', () => {
  it('从 ListNodes 的节点对象里取可操作所需字段', () => {
    const o = toNodeOption({ NodeName: NODE, NodeType: 'ml.gp7vf.16.46xlarge', GPU: 16, NodeStatus: 'Ready', ResourceGroupId: RG });
    expect(o).toEqual({ nodeId: NODE, nodeType: 'ml.gp7vf.16.46xlarge', gpu: 16, status: 'Ready', resourceGroupId: RG });
  });
});
