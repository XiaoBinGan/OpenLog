/**
 * 云服务路由（阿里云 PAI）。
 *
 * 这个路由碰的是**云厂商长期凭证**，比其它路由敏感，所以测试重心是：
 *   1. 读接口永不返回明文 secret
 *   2. 写接口默认关闭（OPENLOG_CLOUD_WRITE 不为 1 时 403）
 *   3. 出站只读（代码层面无 Stop/Delete —— 用源码断言兜住）
 */
import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import createCloudRouter from '../routes/cloud.js';

const ACCOUNT = {
  id: 'acc-1',
  provider: 'aliyun',
  name: '乌兰察布训练',
  regionId: 'cn-wulanchabu',
  accessKeyId: 'LTAI5tABCDEFGHIJK',
  accessKeySecret: 'SUPER_SECRET_VALUE_DO_NOT_LEAK',
  enabled: true,
};

let store;
function makeApp() {
  store = { cloudAccounts: [{ ...ACCOUNT }] };
  const app = express();
  app.use(express.json());
  app.use(createCloudRouter({
    ensureSettings: () => store,
    saveSettings: (next) => { store = next; },
  }));
  return app;
}

async function start() {
  const app = makeApp();
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

beforeEach(() => { delete process.env.OPENLOG_CLOUD_WRITE; });

describe('账号读接口', () => {
  it('返回账号列表，但 AccessKeyId 打码、secret 完全不出现在响应里', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/accounts`);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain(ACCOUNT.accessKeySecret);
    expect(text).not.toContain('SUPER_SECRET');
    const body = JSON.parse(text);
    expect(body.accounts).toHaveLength(1);
    expect(body.accounts[0].accessKeyId).toBe('LTAI5t***');
    expect(body.accounts[0]).not.toHaveProperty('accessKeySecret');
    await h.close();
  });

  it('短路开关状态（writeEnabled）随环境变量变化', async () => {
    const h = await start();
    let body = await (await fetch(`${h.base}/api/cloud/accounts`)).json();
    expect(body.writeEnabled).toBe(false);
    process.env.OPENLOG_CLOUD_WRITE = '1';
    body = await (await fetch(`${h.base}/api/cloud/accounts`)).json();
    expect(body.writeEnabled).toBe(true);
    await h.close();
  });
});

describe('写接口默认关闭', () => {
  it('未开 OPENLOG_CLOUD_WRITE 时新增账号 → 403', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/accounts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ regionId: 'cn-wulanchabu', accessKeyId: 'a', accessKeySecret: 'b' }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('CLOUD_WRITE_DISABLED');
    await h.close();
  });

  it('删除账号同样被拦', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/accounts/acc-1`, { method: 'DELETE' });
    expect(res.status).toBe(403);
    await h.close();
  });

  it('开启后可以新增，且响应仍是打码的', async () => {
    process.env.OPENLOG_CLOUD_WRITE = '1';
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/accounts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'acc-2', regionId: 'cn-wulanchabu', accessKeyId: 'LTAI5tZZZZZZZZ', accessKeySecret: 's3cret', name: '新账号' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.account.accessKeyId).toBe('LTAI5t***');
    expect(JSON.stringify(body)).not.toContain('s3cret');
    await h.close();
  });

  it('缺 regionId / AK / SK 时 400', async () => {
    process.env.OPENLOG_CLOUD_WRITE = '1';
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/accounts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ regionId: 'cn-wulanchabu' }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('INVALID_CLOUD_ACCOUNT');
    await h.close();
  });
});

describe('配额接口的诚实状态', () => {
  it('采集器未接入时返回 available:false + 原因，而不是 404', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/quota?account=acc-1`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.available).toBe(false);
    expect(body.reason).toContain('acs_pai_quota');
    expect(JSON.stringify(body)).not.toContain(ACCOUNT.accessKeySecret);
    await h.close();
  });

  it('账号不存在 → 404', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/quota?account=nope`);
    expect(res.status).toBe(404);
    await h.close();
  });
});

describe('出站只读（源码级断言）', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server/routes/cloud.js'), 'utf8');

  it('路由文件里不出现任何写操作 Action', () => {
    for (const forbidden of ['StopInstance', 'DeleteInstance', 'CreateInstance', 'StartInstance', 'CreateIdleInstanceCuller']) {
      expect(src, `${forbidden} 不该出现在云服务路由里`).not.toContain(forbidden);
    }
  });

  it('调用的都是 List*/Get* 只读接口', () => {
    expect(src).toContain('listInstances');
    expect(src).toContain('getIdleInstanceCuller');
  });
});
