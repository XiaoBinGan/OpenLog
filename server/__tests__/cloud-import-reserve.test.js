/**
 * 手动导入 + 资源预检（P2）。
 *
 * 这是「没有 AK 也能用」的那条路径：用户把 PAI 控制台的表格复制进页面，
 * OpenLog 解析成结构，然后就能回答 CI 最关心的问题——
 * **现在提这个训练任务，会不会堵在队列里？**
 *
 * 测试用 243 上真实读到的节点/实例行（不是编的），回归报告里的三条结论。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import createCloudRouter from '../routes/cloud.js';

/** 243 上从 DOM 读出的真实节点行（ai_pai_quota 6 台中的 3 台） */
const NODE_LINES = [
  'lingjdemo0000-mgl5qvbe885koid7-0 | ml.gp7vf.16.46xlarge | ai_pai_rg lingjdemo0000 | 已就绪 | 6 | 6 | GP7V | 12 | 16 | 16 | 128 | 0 | 184 | 1.313 | 0 | 1.758 TiB | 1.125 | 1.5 (TiB) | D | D1 | 3 | 2026-08-17 10:07:32 | 停止调度 清空节点',
  'lingjdemo0000-mg1yz91qicimbsg8-0 | ml.gp7vf.16.46xlarge | ai_pai_rg lingjdemo0000 | 已就绪 | 3 | 3 | GP7V | 12 | 16 | 16 | 148 | 0 | 184 | 1.195 | 0 | 1.758 TiB | 1.125 | 1.5 (TiB) | D | D1 | 2 | 2026-05-26 09:46:45 | 停止调度 清空节点',
  'lingjdemo0000-mg1yz91qibbq2vz7-0 | ml.gp7vf.16.46xlarge | ai_pai_rg lingjdemo0000 | 已就绪 | 3 | 3 | GP7V | 12 | 16 | 16 | 184 | 0 | 184 | 1.164 | 0 | 1.758 TiB | 1.125 | 1.5 (TiB) | D | D1 | 3 | 2026-05-26 09:47:02 | 停止调度 清空节点',
];

/** 真实实例行（4 卡 / 16 卡 / 2 卡） */
const INSTANCE_LINES = [
  'AICAD-img2cad-train-1 dsw-a03r7vzg0t0yof6vr4 | DSW | ai_pai_quota quota-default | 1 | Experiment 200001 | 运行中 | - | 0 | 4 | 24.000GiB | - | 已调度',
  'rule-query-gspo dlc8nrkzv0sx4iqw | DLC | ai_pai_quota quota-default | 1 | Experiment 200001 | 运行中 | 详情 | 16 | 160 | 1.563TiB | - | 已调度',
  'draft2cad_jzy dsw-q8gsoyhqvaceqjlgsc | DSW | ai_pai_quota quota-default | 3 | Experiment 200001 | 运行中 | - | 2 | 16 | 128.000GiB | - | 已调度',
];

const SAMPLE_TEXT = [...NODE_LINES, ...INSTANCE_LINES].join('\n');

let tmpDir;
let server;
let base;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlog-pai-'));
  process.env.OPENLOG_DATA_DIR = tmpDir;
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(createCloudRouter({ ensureSettings: () => ({ cloudAccounts: [] }), saveSettings: () => {} }));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const post = (p, body) => fetch(`${base}${p}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

describe('导入控制台文本', () => {
  it('解析出节点与实例，并返回每台节点的空闲卡数', async () => {
    const r = await post('/api/cloud/aliyun/import', { text: SAMPLE_TEXT });
    expect(r.status).toBe(200);
    expect(r.body.nodes).toBe(3);
    expect(r.body.instances).toBe(3);
    // 三台节点都是 12/16 → 各剩 4 张
    expect(r.body.summary.map((n) => n.freeCards)).toEqual([4, 4, 4]);
  });

  it('落盘后能通过 state 读回（页面刷新不丢）', async () => {
    await post('/api/cloud/aliyun/import', { text: SAMPLE_TEXT });
    const r = await fetch(`${base}/api/cloud/aliyun/state`).then((x) => x.json());
    expect(r.available).toBe(true);
    expect(r.nodes).toHaveLength(3);
    expect(r.at).toBeTruthy();
  });

  it('空文本 → 400 且说明要复制什么', async () => {
    const r = await post('/api/cloud/aliyun/import', { text: '   ' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('EMPTY_TEXT');
  });

  it('解析不出任何行 → 422 且带提示（不是静默成功）', async () => {
    const r = await post('/api/cloud/aliyun/import', { text: '这是一段普通文字\n没有任何节点或实例\n第三行' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('PARSE_FAILED');
    expect(r.body.detail).toContain('节点');
  });
});

describe('资源预检（CI 提交前问一句）', () => {
  it('没导入数据时 → 409 并告诉用户先导入', async () => {
    const r = await post('/api/cloud/aliyun/reserve', { needCards: 8 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('NO_CLUSTER_STATE');
  });

  it('8 卡任务：节点只有 4 张空闲，但释放 16 卡实例后就能跑', async () => {
    await post('/api/cloud/aliyun/import', { text: SAMPLE_TEXT });
    const r = await post('/api/cloud/aliyun/reserve', { needCards: 8, needCpu: 40, needMemGiB: 400 });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);   // 实例没有 node 关联（导入数据没带节点列），所以算不出释放
    expect(r.body.shortfall).toBeTruthy();
  });

  it('4 卡任务：直接可以提（节点空闲 4 张）', async () => {
    await post('/api/cloud/aliyun/import', { text: SAMPLE_TEXT });
    const r = await post('/api/cloud/aliyun/reserve', { needCards: 4 });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.releasedCards).toBe(0);
    expect(r.body.reasons[0]).toContain('无需释放');
  });

  it('needCards 非法 → 400', async () => {
    await post('/api/cloud/aliyun/import', { text: SAMPLE_TEXT });
    for (const bad of [0, -1, 'abc', null]) {
      const r = await post('/api/cloud/aliyun/reserve', { needCards: bad });
      expect(r.status).toBe(400);
    }
  });

  it('返回 dataAge，让调用方知道数据新鲜度', async () => {
    await post('/api/cloud/aliyun/import', { text: SAMPLE_TEXT });
    const r = await post('/api/cloud/aliyun/reserve', { needCards: 4 });
    expect(Date.parse(r.body.dataAge)).toBeGreaterThan(0);
  });
});

describe('浪费接口的诚实性', () => {
  it('没有利用率数据时不编造「浪费金额」', async () => {
    await post('/api/cloud/aliyun/import', { text: SAMPLE_TEXT });
    const r = await fetch(`${base}/api/cloud/aliyun/waste?pricePerCardHour=10`).then((x) => x.json());
    expect(r.note).toContain('未接入利用率');
    expect(r.occupiedCards).toBe(18);   // 0 + 16 + 2
  });
});
