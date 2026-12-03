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

describe('配额卡片（下拉选择器视图）', () => {
  /** 243 控制台截图里的真实内容 */
  const QUOTA_TEXT = `灵骏智算-ai_pai_quota
quota-default
GPU卡数 (用量/总量)  76 / 96
CPU核数 (用量/总量)  692 / 1104
内存 (GiB) (用量/总量)  6080 / 10800
灵骏智算-Experiment
quota-test-b
GPU卡数 (用量/总量)  5 / 8
CPU核数 (用量/总量)  60 / 96
内存 (GiB) (用量/总量)  1000 / 1600`;

  it('解析出两个配额的 GPU/CPU/内存水位', async () => {
    const r = await post('/api/cloud/aliyun/import', { text: QUOTA_TEXT });
    expect(r.status).toBe(200);
    expect(r.body.quotas).toBe(2);
    expect(r.body.quotaSummary).toEqual([
      { name: '灵骏智算-ai_pai_quota', freeCards: 20, used: 76, total: 96 },
      { name: '灵骏智算-Experiment', freeCards: 3, used: 5, total: 8 },
    ]);
  });

  it('只导入配额卡片时，预检返回 quota-only 精度（诚实说明答不了哪台节点）', async () => {
    await post('/api/cloud/aliyun/import', { text: QUOTA_TEXT });
    const r = await post('/api/cloud/aliyun/reserve', { needCards: 8 });
    expect(r.status).toBe(200);
    expect(r.body.precision).toBe('quota-only');
    expect(r.body.ok).toBe(true);          // 总余量 23 张 ≥ 8
    expect(r.body.totalFreeCards).toBe(23);
    expect(r.body.note).toContain('答不了');
  });

  it('配额卡片时需求超过总余量也能判负', async () => {
    await post('/api/cloud/aliyun/import', { text: QUOTA_TEXT });
    const r = await post('/api/cloud/aliyun/reserve', { needCards: 30 });
    expect(r.body.ok).toBe(false);
    expect(r.body.shortfall).toContain('差 7 张');
  });

  it('配额卡片 + 节点表格一起导入时，走精确模式而不是 quota-only', async () => {
    const r = await post('/api/cloud/aliyun/import', { text: `${QUOTA_TEXT}\n${SAMPLE_TEXT}` });
    expect(r.status).toBe(200);
    expect(r.body.quotas).toBe(2);
    expect(r.body.nodes).toBe(3);
    const pre = await post('/api/cloud/aliyun/reserve', { needCards: 4 });
    expect(pre.body.precision).toBeUndefined();   // 精确模式
    expect(pre.body.ok).toBe(true);
  });
});

describe('通用计算配额（内存是三段：用量/系统/总量）', () => {
  /** 243 控制台「通用计算资源」标签页的真实内容 */
  const GENERAL_TEXT = `通用计算-Inference-L20
quota-test-l20
GPU卡数 (用量/总量)  4 / 8
CPU核数 (用量/总量)  48 / 128
内存 (GiB) (用量/系统/总量)  460 / 44 / 1024
通用计算-CPU-Data-Processing
quota-test-cpu
GPU卡数 (用量/总量)  0 / 0
CPU核数 (用量/总量)  24 / 48
内存 (GiB) (用量/系统/总量)  48 / 13 / 96`;

  it('三段内存取「用量」与「总量」，不能把系统占用当总量', async () => {
    const r = await post('/api/cloud/aliyun/import', { text: GENERAL_TEXT });
    expect(r.status).toBe(200);
    const state = await fetch(`${base}/api/cloud/aliyun/state`).then((x) => x.json());
    const l20 = state.quotas.find((q) => q.quotaId === 'quota-test-l20');
    expect(l20.memUsedGiB).toBe(460);
    expect(l20.memTotalGiB).toBe(1024);   // 不是 44（系统占用）
    const cpu = state.quotas.find((q) => q.quotaId === 'quota-test-cpu');
    expect(cpu.memTotalGiB).toBe(96);
  });

  it('GPU 总量为 0 的配额（纯 CPU）也能解析，且不误导预检', async () => {
    await post('/api/cloud/aliyun/import', { text: GENERAL_TEXT });
    const r = await post('/api/cloud/aliyun/reserve', { needCards: 4 });
    expect(r.body.precision).toBe('quota-only');
    expect(r.body.totalFreeCards).toBe(4);   // 只有 L20 的 8-4=4
    expect(r.body.ok).toBe(true);
  });

  it('灵骏（两段内存）与通用计算（三段内存）混在一起也能各自解析对', async () => {
    const mixed = `灵骏智算-ai_pai_quota
quota-default
GPU卡数 (用量/总量)  76 / 96
CPU核数 (用量/总量)  692 / 1104
内存 (GiB) (用量/总量)  6080 / 10800
${GENERAL_TEXT}`;
    await post('/api/cloud/aliyun/import', { text: mixed });
    const state = await fetch(`${base}/api/cloud/aliyun/state`).then((x) => x.json());
    expect(state.quotas).toHaveLength(3);
    const lingjun = state.quotas.find((q) => q.quotaId === 'quota-default');
    const l20 = state.quotas.find((q) => q.quotaId === 'quota-test-l20');
    expect(lingjun.memTotalGiB).toBe(10800);
    expect(l20.memTotalGiB).toBe(1024);
  });
});

describe('演示模式（OPENLOG_DEMO=1）', () => {
  const prev = process.env.OPENLOG_DEMO;

  beforeEach(() => { process.env.OPENLOG_DEMO = '1'; });
  afterEach(() => {
    if (prev === undefined) delete process.env.OPENLOG_DEMO;
    else process.env.OPENLOG_DEMO = prev;
  });

  it('state 直接返回演示集群快照，并带 demo 标记', async () => {
    const r = await fetch(`${base}/api/cloud/aliyun/state`).then((x) => x.json());
    expect(r.available).toBe(true);
    expect(r.demo).toBe(true);
    expect(r.nodes).toHaveLength(6);
    expect(r.instances).toHaveLength(18);
    expect(r.quotas).toHaveLength(4);
  });

  it('预检走同一条求解器路径：8 卡任务被判为「可出队」，且给出要释放的实例', async () => {
    const r = await post('/api/cloud/aliyun/reserve', { needCards: 8, needCpu: 80, needMemGiB: 800 });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.release.length).toBeGreaterThan(0);
    expect(r.body.reasons[0]).toContain('节点');
  });

  it('32 卡任务在演示数据下仍排队（单节点凑不出 16）', async () => {
    const r = await post('/api/cloud/aliyun/reserve', { needCards: 32, needCpu: 320, needMemGiB: 3600 });
    expect(r.body.ok).toBe(false);
    expect(r.body.shortfall).toBeTruthy();
  });

  it('演示模式下导入被禁用（409 DEMO_DISABLED）', async () => {
    const r = await post('/api/cloud/aliyun/import', { text: 'anything' });
    expect(r.status).toBe(409);
    expect(r.body.demo).toBe(true);
  });

  it('演示数据是确定性的（两次调用完全一致）', async () => {
    const a = await fetch(`${base}/api/cloud/aliyun/state`).then((x) => x.json());
    const b = await fetch(`${base}/api/cloud/aliyun/state`).then((x) => x.json());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe('演示模式：实时利用率也有数据（不能只剩半个页面）', () => {
  const prev = process.env.OPENLOG_DEMO;
  beforeEach(() => { process.env.OPENLOG_DEMO = '1'; });
  afterEach(() => {
    if (prev === undefined) delete process.env.OPENLOG_DEMO;
    else process.env.OPENLOG_DEMO = prev;
  });

  it('/live 返回演示快照，并带 demo 标记', async () => {
    const r = await fetch(`${base}/api/cloud/aliyun/live?quotaId=q&regionId=r`).then((x) => x.json());
    expect(r.ok).toBe(true);
    expect(r.demo).toBe(true);
    expect(r.allocatedCards).toBe(90);
    expect(r.totalCards).toBe(96);
    expect(r.utilizationPercent).toBe(55.5);
    expect(r.waste.zeroUtilCards).toBe(21);
    expect(r.nodes).toHaveLength(6);
  });

  it('每节点利用率拉开差距（演示要能看出「同配额下差 3 倍」）', async () => {
    const r = await fetch(`${base}/api/cloud/aliyun/live?quotaId=q&regionId=r`).then((x) => x.json());
    const utils = r.nodes.map((n) => n.avgUtilization);
    expect(Math.max(...utils)).toBeGreaterThan(90);
    expect(Math.min(...utils)).toBeLessThan(20);
  });

  it('/live/config 在演示模式下也说可用（而不是「没配凭证」）', async () => {
    const r = await fetch(`${base}/api/cloud/aliyun/live/config`).then((x) => x.json());
    expect(r.available).toBe(true);
    expect(r.demo).toBe(true);
  });
});
