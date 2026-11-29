/**
 * 错误契约回归：server/routes/docker.js + server/routes/skills.js 的 5xx
 *
 * 契约（与 error-contract.test.js 同一套）：
 *   5xx → { error: <中文业务描述>, code: '<PREFIX>_<WHAT>', detail?: '<摘要>' }
 *     · code   —— 稳定机器码 /^[A-Z][A-Z0-9_]+$/，前端据此分支
 *     · detail —— errorMessage(err) 摘要，≤200 字，压平换行且不含 stack
 *     · 状态码必须保持原样，成功响应形状必须不变
 *
 * 做法：不连真实 Docker / 不用真实数据库 —— express 挂真实路由，
 * docker 操作层与 db 层用 vi.mock 注入可控的失败，从 HTTP 这一侧验证响应体。
 * 只读 `routes/*.js` 里的实现，不触碰其它 server/**。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import http from 'node:http';

// ── 可控的故障注入面 ─────────────────────────────────────────
const M = vi.hoisted(() => {
  const f = () => vi.fn();
  return {
    docker: {
      pingDocker: f(),
      listContainers: f(),
      getDocker: f(),
      getContainerLogs: f(),
      traceContainerLinks: f(),
      healthCheck: f(),
      patrolContainerLogs: f(),
      resetPatrolCheckpoints: f(),
      inspectContainer: f(),
      execInContainer: f(),
      startContainer: f(),
      stopContainer: f(),
      restartContainer: f(),
      pauseContainer: f(),
      unpauseContainer: f(),
      removeContainer: f(),
    },
    db: {
      listSkills: f(),
      createSkill: f(),
      getSkill: f(),
      updateSkill: f(),
      deleteSkill: f(),
      listMachines: f(),
      listAlertConfigs: f(),
      getAlertConfig: f(),
      upsertAlertConfig: f(),
    },
  };
});

vi.mock('../docker.js', async (importOriginal) => ({ ...(await importOriginal()), ...M.docker }));
vi.mock('../db/index.js', async (importOriginal) => ({ ...(await importOriginal()), ...M.db }));

import createDockerRouter from '../routes/docker.js';
import skillsRouter from '../routes/skills.js';

// ── 注入给 docker 路由的模块级状态 ───────────────────────────
const SOURCE = { id: 's1', name: '本地', host: '127.0.0.1', port: 2375, enabled: true };

let settingsState;
function ensureSettings() {
  if (settingsState.throwError) throw settingsState.throwError;
  return {
    dockerSources: settingsState.sources,
    openaiApiKey: '',
    openaiBaseUrl: '',
    model: '',
  };
}

const app = express();
app.use(express.json());
app.use(createDockerRouter({
  ensureSettings,
  broadcast: () => {},
  addAnalysisRecord: () => {},
  buildHostExecMap: () => new Map(),
  stripThinking: (text) => text,
  getLastPatrolResults: () => [],
  setLastPatrolResults: () => {},
}));
app.use(skillsRouter);

// ── 断言工具 ────────────────────────────────────────────────
const CODE_RE = /^[A-Z][A-Z0-9_]+$/;
const CJK_RE = /\p{Script=Han}/u;

/** 错误文案/摘要里绝不该出现的东西 */
function expectNoStack(body) {
  const flat = JSON.stringify(body);
  expect(flat).not.toContain('node:internal');
  expect(flat).not.toMatch(/(^|\s)at\s+\S+\s+\(/);
  expect(flat).not.toContain('.js:');
  expect(flat).not.toContain('    at ');
}

/** 5xx 统一契约断言 */
function expectErrorContract(res, body, code) {
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect(res.headers.get('content-type')).toContain('application/json');
  // error：中文业务描述
  expect(typeof body.error).toBe('string');
  expect(body.error.trim().length).toBeGreaterThan(0);
  expect(body.error).toMatch(CJK_RE);
  // code：稳定机器码
  expect(body.code).toBe(code);
  expect(body.code).toMatch(CODE_RE);
  // detail：可选，出现时必须是 ≤200 字的一句话摘要
  if (body.detail !== undefined) {
    expect(typeof body.detail).toBe('string');
    expect(body.detail.length).toBeLessThanOrEqual(200);
    expect(body.detail).not.toContain('\n');
    expect(body.detail.trim()).toBe(body.detail); // 压平后不带首尾空白
  }
  expectNoStack(body);
  expect(body).not.toHaveProperty('stack');
}

/** 造一个带 stack 的异常，验证 detail 不会把堆栈漏出去 */
function boom(message, extra = {}) {
  const err = new Error(message);
  err.stack = `Error: ${message}\n    at Object.<anonymous> (/app/node_modules/x/y.js:12:34)\n    at node:internal/process/task_queues:95:5`;
  return Object.assign(err, extra);
}

let server;
let base;

beforeAll(async () => {
  // 路由内部对失败路径有 console.error/warn，测试输出保持干净
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  vi.restoreAllMocks();
});

beforeEach(() => {
  for (const fn of [...Object.values(M.docker), ...Object.values(M.db)]) fn.mockReset();
  settingsState = { sources: [SOURCE], throwError: null };
});

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { __raw: text }; }
  return { res, body: json };
}

// ═══════════════════════════════════════════════════════════
// docker.js —— 13 处 5xx + 容器操作的 5xx 分支
// ═══════════════════════════════════════════════════════════
describe('docker.js 5xx 错误契约', () => {
  it('容器列表失败 → 500 + DOCKER_LIST_FAILED（detail 截断且无 stack）', async () => {
    settingsState.throwError = boom(`拉取 dockerSources 失败：${'超长说明'.repeat(80)}`);
    const { res, body } = await call('GET', '/api/docker/containers?refresh=1');
    expectErrorContract(res, body, 'DOCKER_LIST_FAILED');
    expect(body.error).toBe('获取容器列表失败');
    expect(body.detail.length).toBeLessThanOrEqual(200);
    expect(body.detail).toContain('拉取 dockerSources 失败');
    expect(settingsState.throwError.stack).toBeTruthy(); // 源异常确实带堆栈，只是没被透出
  });

  it('容器详情 inspect 失败 → 500 + DOCKER_INSPECT_FAILED', async () => {
    M.docker.getDocker.mockImplementation(() => { throw boom('connect ECONNREFUSED 127.0.0.1:2375'); });
    const { res, body } = await call('GET', '/api/docker/containers/s1/abc123');
    expectErrorContract(res, body, 'DOCKER_INSPECT_FAILED');
    expect(body.error).toBe('获取容器详情失败');
    expect(body.detail).toContain('ECONNREFUSED');
  });

  it('读取容器日志失败 → 500 + DOCKER_LOGS_FAILED', async () => {
    M.docker.getContainerLogs.mockRejectedValue(boom('日志驱动不支持读取'));
    const { res, body } = await call('GET', '/api/docker/containers/s1/abc123/logs');
    expectErrorContract(res, body, 'DOCKER_LOGS_FAILED');
    expect(body.error).toBe('读取容器日志失败');
  });

  it('批量日志入参缺 containers → 500 + DOCKER_BATCH_LOGS_FAILED（状态码不变）', async () => {
    const { res, body } = await call('POST', '/api/docker/logs/batch', {});
    expectErrorContract(res, body, 'DOCKER_BATCH_LOGS_FAILED');
    expect(body.error).toBe('批量读取容器日志失败');
  });

  it('链路追踪失败 → 500 + DOCKER_TRACE_FAILED', async () => {
    M.docker.traceContainerLinks.mockRejectedValue(boom('inspect peers failed'));
    const { res, body } = await call('GET', '/api/docker/trace/s1/abc123');
    expectErrorContract(res, body, 'DOCKER_TRACE_FAILED');
    expect(body.error).toBe('容器链路追踪失败');
  });

  it('健康检查失败 → 500 + DOCKER_HEALTH_CHECK_FAILED', async () => {
    settingsState.throwError = boom('settings.json 解析失败');
    const { res, body } = await call('GET', '/api/docker/health-check');
    expectErrorContract(res, body, 'DOCKER_HEALTH_CHECK_FAILED');
    expect(body.error).toBe('容器健康检查失败');
  });

  it('立即巡检失败 → 500 + DOCKER_PATROL_FAILED', async () => {
    settingsState.throwError = boom('SSH 连接超时');
    const { res, body } = await call('POST', '/api/docker/patrol/now');
    expectErrorContract(res, body, 'DOCKER_PATROL_FAILED');
    expect(body.error).toBe('容器日志巡检失败');
  });

  it('容器启停/重启失败（通用 :op 路由）→ 500 + DOCKER_OPERATION_FAILED', async () => {
    M.docker.restartContainer.mockRejectedValue(boom('container is restarting'));
    const { res, body } = await call('POST', '/api/docker/s1/abc123/restart');
    expectErrorContract(res, body, 'DOCKER_OPERATION_FAILED');
    expect(body.error).toBe('容器操作失败');
  });

  it('删除容器失败 → 500 + DOCKER_REMOVE_FAILED（按操作细分）', async () => {
    M.docker.removeContainer.mockRejectedValue(boom('container is running'));
    const { res, body } = await call('DELETE', '/api/docker/s1/abc123');
    expectErrorContract(res, body, 'DOCKER_REMOVE_FAILED');
    expect(body.error).toBe('删除容器失败');
  });

  it('dockerode 给的 404 不当成 5xx：状态码与形状保持原样', async () => {
    M.docker.removeContainer.mockRejectedValue(boom('No such container: abc123', { statusCode: 404 }));
    const { res, body } = await call('DELETE', '/api/docker/s1/abc123');
    expect(res.status).toBe(404);
    expect(body).toEqual({ error: 'No such container: abc123' });
    expect(body).not.toHaveProperty('code');
  });

  it('Docker 源不存在仍是 404 业务结论（不被错误契约改写）', async () => {
    const { res, body } = await call('GET', '/api/docker/containers/nope/nope');
    expect(res.status).toBe(404);
    expect(body.error).toBe('Docker 源不存在: nope');
    expect(body).not.toHaveProperty('code');
  });

  it('成功路径形状未变：GET /api/docker/containers', async () => {
    M.docker.listContainers.mockResolvedValue([]);
    const { res, body } = await call('GET', '/api/docker/containers?refresh=1');
    expect(res.status).toBe(200);
    // 快照式断言：字段名/层级一个都不能多、不能少
    expect(body).toEqual({
      sources: [
        { sourceId: 's1', sourceName: '本地', host: '127.0.0.1', serverId: '', containers: [] },
      ],
    });
    expect(body).not.toHaveProperty('code');
    expect(body).not.toHaveProperty('detail');
  });
});

// ═══════════════════════════════════════════════════════════
// skills.js —— 7 处 5xx
// ═══════════════════════════════════════════════════════════
describe('skills.js 5xx 错误契约', () => {
  it('读取技能列表失败 → 500 + SKILLS_READ_FAILED', async () => {
    M.db.listSkills.mockRejectedValue(boom('SQLITE_BUSY: database is locked'));
    const { res, body } = await call('GET', '/api/skills');
    expectErrorContract(res, body, 'SKILLS_READ_FAILED');
    expect(body.error).toBe('读取技能列表失败');
    expect(body.detail).toContain('SQLITE_BUSY');
  });

  it('创建技能失败 → 500 + SKILLS_CREATE_FAILED', async () => {
    M.db.createSkill.mockRejectedValue(boom('NOT NULL constraint failed: skills.name'));
    const { res, body } = await call('POST', '/api/skills', { name: '排查', command: 'docker ps' });
    expectErrorContract(res, body, 'SKILLS_CREATE_FAILED');
    expect(body.error).toBe('创建技能失败');
  });

  it('保存技能失败 → 500 + SKILLS_UPDATE_FAILED', async () => {
    M.db.getSkill.mockRejectedValue(boom('db closed'));
    const { res, body } = await call('PUT', '/api/skills/skill-1', { name: '排查', command: 'docker ps' });
    expectErrorContract(res, body, 'SKILLS_UPDATE_FAILED');
    expect(body.error).toBe('保存技能失败');
  });

  it('删除技能失败 → 500 + SKILLS_DELETE_FAILED', async () => {
    M.db.getSkill.mockRejectedValue(boom('db closed'));
    const { res, body } = await call('DELETE', '/api/skills/skill-1');
    expectErrorContract(res, body, 'SKILLS_DELETE_FAILED');
    expect(body.error).toBe('删除技能失败');
  });

  it('读取机器列表失败 → 500 + SKILLS_MACHINES_FAILED', async () => {
    M.db.listMachines.mockRejectedValue(boom('connection reset'));
    const { res, body } = await call('GET', '/api/machines');
    expectErrorContract(res, body, 'SKILLS_MACHINES_FAILED');
    expect(body.error).toBe('读取机器列表失败');
  });

  it('读取告警配置失败 → 500 + SKILLS_ALERTS_READ_FAILED', async () => {
    M.db.listAlertConfigs.mockRejectedValue(boom('table alert_configs is locked'));
    const { res, body } = await call('GET', '/api/alerts');
    expectErrorContract(res, body, 'SKILLS_ALERTS_READ_FAILED');
    expect(body.error).toBe('读取告警配置失败');
  });

  it('保存告警配置失败 → 500 + SKILLS_ALERTS_SAVE_FAILED', async () => {
    M.db.getAlertConfig.mockRejectedValue(boom('disk I/O error'));
    const { res, body } = await call('PUT', '/api/alerts', { machine_id: 'm1' });
    expectErrorContract(res, body, 'SKILLS_ALERTS_SAVE_FAILED');
    expect(body.error).toBe('保存告警配置失败');
  });

  it('成功路径形状未变：GET /api/skills 与 POST /api/skills', async () => {
    M.db.listSkills.mockResolvedValue([{ id: 'builtin-1', name: '排障', is_default: 1 }]);
    const list = await call('GET', '/api/skills');
    expect(list.res.status).toBe(200);
    expect(list.body).toEqual({ skills: [{ id: 'builtin-1', name: '排障', is_default: 1 }] });

    M.db.createSkill.mockResolvedValue(undefined);
    const created = await call('POST', '/api/skills', { name: '新技能', command: 'docker ps' });
    expect(created.res.status).toBe(200);
    expect(created.body).toEqual({
      success: true,
      skill: {
        id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
        name: '新技能',
        command: 'docker ps',
      },
    });
    expect(created.body).not.toHaveProperty('code');
  });

  it('参数校验的 400 未被错误契约污染', async () => {
    const { res, body } = await call('POST', '/api/skills', { name: '缺 command' });
    expect(res.status).toBe(400);
    expect(body).toEqual({ error: 'name and command required' });
  });
});

// ═══════════════════════════════════════════════════════════
// 静态锁定：两个文件里不许再有裸的 5xx 应答
// ═══════════════════════════════════════════════════════════
describe('源码级锁定：5xx 一律带 code', () => {
  it('docker.js / skills.js 不再出现裸的 res.status(500).json({ error: ... })', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    for (const rel of ['server/routes/docker.js', 'server/routes/skills.js']) {
      const src = readFileSync(path.join(root, rel), 'utf8');
      expect(src, `${rel} 仍有裸 5xx`).not.toMatch(/res\.status\(5\d\d\)\.json\(\{\s*error:\s*errorMessage\(err\)\s*\}\)/);
      expect(src, `${rel} 缺统一 helper`).toContain('const detail = errorDetail(err);');
    }
    const dockerSrc = readFileSync(path.join(root, 'server/routes/docker.js'), 'utf8');
    const skillsSrc = readFileSync(path.join(root, 'server/routes/skills.js'), 'utf8');
    // prefix 正确
    for (const m of dockerSrc.match(/'DOCKER_[A-Z0-9_]+'/g) || []) expect(m).toMatch(/^'DOCKER_[A-Z0-9_]+'$/);
    for (const m of skillsSrc.match(/'SKILLS_[A-Z0-9_]+'/g) || []) expect(m).toMatch(/^'SKILLS_[A-Z0-9_]+'$/);
    expect((dockerSrc.match(/fail\(res, 5\d\d, /g) || []).length).toBeGreaterThanOrEqual(13);
    expect((skillsSrc.match(/fail\(res, 5\d\d, /g) || []).length).toBe(7);
  });
});
