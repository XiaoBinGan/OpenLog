/**
 * POST /api/remote/servers 入参校验（P2-5）
 *
 * 243 实测：`POST {}` → 200，落盘一条 name 为空、port=22 的记录；
 * `port=65536` 也 200。列表里多出看不见的空白行，点连接只会得到一个
 * 与「录入错误」毫无关系的 ssh2 报错。
 *
 * 这里只挂 createRemoteRouter，并把 ../remote.js 整体 mock：
 * 断言的重点是「非法入参根本不会走到 addServer」，以及出错时给的是字段级中文原因。
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import http from 'http';

vi.mock('../remote.js', () => ({
  getServers: vi.fn(() => []),
  getServersWithEncryptedPasswords: vi.fn(() => []),
  addServer: vi.fn((config) => ({
    id: 'srv-new',
    ...config,
    status: 'disconnected',
    // 真实 addServer 返回的是内存对象，带明文口令/私钥 —— 用来验证响应脱敏
    password: config.password,
    privateKey: config.privateKey,
  })),
  updateServer: vi.fn((id, updates) => ({ id, name: 'n', host: 'h', port: 22, username: 'root', ...updates })),
  deleteServer: vi.fn(() => true),
  testConnection: vi.fn(async () => ({ success: true })),
  getRemoteSystemStats: vi.fn(async () => ({})),
  execRemoteCommand: vi.fn(async () => ({ stdout: '', stderr: '', code: 0 })),
  listRemoteFiles: vi.fn(async () => []),
  readRemoteFile: vi.fn(async () => ''),
  readRemoteFileRaw: vi.fn(async () => ({ content: '' })),
  writeRemoteFile: vi.fn(async () => ({ ok: true })),
  searchRemoteLogs: vi.fn(async () => ({ results: [] })),
}));

import * as remoteModule from '../remote.js';
import createRemoteRouter, { validateServerPayload, SERVER_PORT_MIN, SERVER_PORT_MAX } from '../routes/remote.js';

const statsScheduler = {
  ensure: vi.fn(async () => {}),
  snapshot: vi.fn(() => ({ servers: [], meta: { total: 0 } })),
  isFresh: vi.fn(() => false),
  get: vi.fn(() => null),
};

const app = express();
app.use(express.json());
app.use(createRemoteRouter({
  ensureSettings: () => ({}),
  stripThinking: (s) => s,
  statsScheduler,
}));

let server;
let base;

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((r) => server.close(r)));

beforeEach(() => {
  vi.clearAllMocks();
});

async function post(pathname, body) {
  const res = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function put(pathname, body) {
  const res = await fetch(`${base}${pathname}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const VALID = { name: '双卡T4', host: '192.0.2.11', port: 22, username: 'root', password: 'pw' };

describe('POST /api/remote/servers —— 非法入参 400（不再静默创建）', () => {
  it('{} → 400 name 不能为空，且没有调用 addServer', async () => {
    const r = await post('/api/remote/servers', {});
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('name 不能为空');
    expect(r.body.errors.map(e => e.field)).toEqual(['name', 'host', 'username']);
    expect(remoteModule.addServer).not.toHaveBeenCalled();
  });

  it('只有 name → 400 host 不能为空', async () => {
    const r = await post('/api/remote/servers', { name: 'x' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('host 不能为空');
    expect(r.body.errors[0].field).toBe('host');
    expect(remoteModule.addServer).not.toHaveBeenCalled();
  });

  it('name/host 只有空白字符也算空', async () => {
    const r = await post('/api/remote/servers', { name: '   ', host: '\t\n', username: 'root' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('name 不能为空');
  });

  it('host 含空白（粘贴了 "10.0.0.1 22"）→ 400', async () => {
    const r = await post('/api/remote/servers', { ...VALID, host: '10.0.0.1 22' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('host 不能包含空白字符');
  });

  it('port=65536 / port=0 / port=-1 → 400', async () => {
    for (const port of [65536, 0, -1]) {
      const r = await post('/api/remote/servers', { ...VALID, port });
      expect(r.status, `port=${port}`).toBe(400);
      expect(r.body.error).toBe(`port 必须是 ${SERVER_PORT_MIN}-${SERVER_PORT_MAX} 之间的整数`);
      expect(r.body.errors[0].field).toBe('port');
    }
    expect(remoteModule.addServer).not.toHaveBeenCalled();
  });

  it("port='abc' / 小数 / 布尔值 → 400（不会 parseInt 成 22 悄悄通过）", async () => {
    for (const port of ['abc', 22.5, true, {}]) {
      const r = await post('/api/remote/servers', { ...VALID, port });
      expect(r.status, `port=${JSON.stringify(port)}`).toBe(400);
      expect(r.body.error).toContain('port 必须是');
    }
    expect(remoteModule.addServer).not.toHaveBeenCalled();
  });

  it('缺 username → 400 username 不能为空（项目没有「空用户名=当前用户」的兜底）', async () => {
    const { username: _drop, ...withoutUser } = VALID;
    const r = await post('/api/remote/servers', withoutUser);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('username 不能为空');
    expect(remoteModule.addServer).not.toHaveBeenCalled();
  });

  it('一次报多个字段：errors 里有全部的字段级原因', async () => {
    const r = await post('/api/remote/servers', { port: 70000 });
    expect(r.status).toBe(400);
    expect(r.body.errors.map(e => e.field).sort()).toEqual(['host', 'name', 'port', 'username']);
  });
});

describe('POST /api/remote/servers —— 合法入参 200', () => {
  it('完整合法入参 → 200，字段被 trim 后交给 addServer', async () => {
    const r = await post('/api/remote/servers', {
      name: '  双卡T4  ', host: ' 192.0.2.11 ', port: 2222, username: ' root ', password: 'pw',
    });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(remoteModule.addServer).toHaveBeenCalledTimes(1);
    expect(remoteModule.addServer.mock.calls[0][0]).toMatchObject({
      name: '双卡T4', host: '192.0.2.11', port: 2222, username: 'root',
    });
  });

  it("port 缺省（或空字符串）按 22 处理，port='22' 字符串也接受", async () => {
    const r1 = await post('/api/remote/servers', { ...VALID, port: undefined });
    expect(r1.status).toBe(200);
    expect(remoteModule.addServer.mock.calls[0][0].port).toBe(22);

    vi.clearAllMocks();
    const r2 = await post('/api/remote/servers', { ...VALID, port: '2200' });
    expect(r2.status).toBe(200);
    expect(remoteModule.addServer.mock.calls[0][0].port).toBe(2200);
  });

  it('端口边界 1 与 65535 都合法', async () => {
    for (const port of [SERVER_PORT_MIN, SERVER_PORT_MAX]) {
      const r = await post('/api/remote/servers', { ...VALID, port });
      expect(r.status, `port=${port}`).toBe(200);
    }
  });

  it('响应里不出现明文口令/私钥（脱敏保留，只回 hasPassword 之类的布尔）', async () => {
    const r = await post('/api/remote/servers', {
      ...VALID, password: 'super-secret-pw', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----',
    });
    expect(r.status).toBe(200);
    const text = JSON.stringify(r.body);
    expect(text).not.toContain('super-secret-pw');
    expect(text).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(r.body.server.hasPassword).toBe(true);
    expect(r.body.server.hasPrivateKey).toBe(true);
    expect(r.body.server.id).toBe('srv-new');
  });
});

describe('PUT /api/remote/servers/:id —— 部分更新', () => {
  it('只改密码不会被 name 校验挡住', async () => {
    const r = await put('/api/remote/servers/srv-1', { password: 'new-pw' });
    expect(r.status).toBe(200);
    expect(remoteModule.updateServer).toHaveBeenCalledTimes(1);
  });

  it('带非法 port 仍然 400', async () => {
    const r = await put('/api/remote/servers/srv-1', { port: 99999 });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('port 必须是');
    expect(remoteModule.updateServer).not.toHaveBeenCalled();
  });

  it('把 name 改成空白 → 400', async () => {
    const r = await put('/api/remote/servers/srv-1', { name: '  ' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('name 不能为空');
  });
});

describe('validateServerPayload —— 纯函数行为', () => {
  it('非对象 body（null / 数组 / 字符串）当成空对象：报 name/host/username', () => {
    for (const body of [null, undefined, [], 'x', 42]) {
      const v = validateServerPayload(body);
      expect(v.ok).toBe(false);
      expect(v.errors.map(e => e.field).sort()).toEqual(['host', 'name', 'username']);
    }
  });

  it('合法入参返回值是规范化后的对象（不改动口令首尾空白）', () => {
    const v = validateServerPayload({ name: 'n', host: 'h', username: 'u', password: ' pw ' });
    expect(v.ok).toBe(true);
    expect(v.value).toMatchObject({ name: 'n', host: 'h', port: 22, username: 'u' });
    expect(v.value.password).toBe(' pw ');
  });

  it('password 不是字符串 → 字段级报错（避免把对象存进配置）', () => {
    const v = validateServerPayload({ name: 'n', host: 'h', username: 'u', password: { a: 1 } });
    expect(v.ok).toBe(false);
    expect(v.errors[0].field).toBe('password');
  });
});
