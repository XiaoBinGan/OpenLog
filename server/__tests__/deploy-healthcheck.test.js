/**
 * P3-7：容器 HEALTHCHECK 的回归保护（纯源码扫描 + 纯函数求值，不需要 docker）。
 *
 * 243 生产实测：`docker inspect openlog` → `Health=none`，只有 `restart=unless-stopped`。
 * restart 只管「进程退出后拉起」，管不了「进程还在但不回 HTTP」这种半死状态。
 *
 * 这里锁三件事：
 *   1. 三个部署入口（deploy.sh / install.sh / compose）都带上了同一组 --health-*；
 *   2. 判据是「状态码 < 500」而不是 200 —— 开了 OPENLOG_TOKEN 时 /api/health 回 401
 *      也说明进程在正常响应，判成 unhealthy 会让所有开鉴权的实例被误重启；
 *   3. 健康检查脚本本身是**合法 JS**（拼错的 -e 脚本会让容器永远 unhealthy，
 *      而那是最难排查的一种「看起来加了健康检查」）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const DEPLOY_SH = read('deploy/deploy.sh');
const INSTALL_SH = read('deploy/install.sh');
const MANUAL = read('deploy/MANUAL.md');
const COMPOSE_OFFLINE = read('deploy/docker-compose.offline.yml');
const LOAD_IMAGE = read('deploy/scripts/load-image.sh');

/**
 * 从 `node -e "<program>"` 里取出 JS 程序本体。
 *
 * 源文件里长这样（shell 双引号 + 转义）：
 *   CONTAINER_HEALTH_CMD="node -e \"fetch('http://…')…\""
 * 所以按「到第一个 \" 为止」做非贪婪截断；程序内部不可能出现 \" （脚本只用单引号）。
 */
function extractHealthProgram(text) {
  const m = text.match(/node -e \\?"([\s\S]*?)\\?"/);
  if (!m) throw new Error('没找到 node -e 健康检查脚本');
  return m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

/** 用假的 fetch / process 跑一遍健康检查脚本，返回 process.exit 收到的退出码 */
async function runHealthProgram(program, fetchImpl, env = { PORT: '3011' }) {
  const exits = [];
  const fakeProcess = { env, exit: (code) => { exits.push(code); } };
  // 就是把脚本当纯函数跑一遍：不接触真实网络、不起容器
  const fn = new Function('fetch', 'process', program);
  fn(fetchImpl, fakeProcess);
  // 脚本是 fetch(...).then(...)，让微任务跑完
  for (let i = 0; i < 5; i++) await Promise.resolve();
  return exits;
}

describe('健康检查脚本本身', () => {
  it('是合法 JS，且打的是 /api/health（不是首页）', () => {
    const program = extractHealthProgram(INSTALL_SH);
    expect(() => new Function('fetch', 'process', program)).not.toThrow();
    expect(program).toContain('/api/health');
    expect(program).toContain('127.0.0.1');
    expect(program).toContain('process.env.PORT');
  });

  it('200 健康（退出码 0）', async () => {
    const exits = await runHealthProgram(extractHealthProgram(INSTALL_SH), async () => ({ status: 200 }));
    expect(exits).toEqual([0]);
  });

  it('401 也算健康 —— 鉴权正常，进程在响应', async () => {
    const exits = await runHealthProgram(extractHealthProgram(INSTALL_SH), async () => ({ status: 401 }));
    expect(exits).toEqual([0]);
  });

  it('503 / 500 判不健康（退出码 1）', async () => {
    for (const status of [500, 503]) {
      const exits = await runHealthProgram(extractHealthProgram(INSTALL_SH), async () => ({ status }));
      expect(exits).toEqual([1]);
    }
  });

  it('连不上（fetch reject）判不健康', async () => {
    const exits = await runHealthProgram(extractHealthProgram(INSTALL_SH), async () => { throw new Error('ECONNREFUSED'); });
    expect(exits).toEqual([1]);
  });

  it('端口取 container 内的 PORT（默认 3011，与 Dockerfile 一致）', async () => {
    const urls = [];
    const fetchImpl = async (url) => { urls.push(url); return { status: 200 }; };
    await runHealthProgram(extractHealthProgram(INSTALL_SH), fetchImpl, { PORT: '8080' });
    expect(urls[0]).toBe('http://127.0.0.1:8080/api/health');

    urls.length = 0;
    await runHealthProgram(extractHealthProgram(INSTALL_SH), fetchImpl, {});
    expect(urls[0]).toBe('http://127.0.0.1:3011/api/health');
  });
});

describe('三个部署入口都带上了同一组 --health-*', () => {
  const FLAGS = [
    '--health-cmd',
    '--health-interval=30s',
    '--health-timeout=5s',
    '--health-retries=3',
    '--health-start-period=40s',
  ];

  it('deploy.sh：主部署 + 回滚两处 docker run 都带上（回滚不该把健康检查弄丢）', () => {
    for (const flag of FLAGS) expect(DEPLOY_SH).toContain(flag);
    // 两处 run "docker run ..." 都要插值这组参数
    expect(DEPLOY_SH.match(/\$\{CONTAINER_HEALTH_FLAGS\[@\]\}/g)).toHaveLength(2);
  });

  it('install.sh：start_container 与 dry-run 的 show_start 用同一组参数', () => {
    for (const flag of FLAGS) expect(INSTALL_SH).toContain(flag);
    expect(INSTALL_SH).toContain('"${CONTAINER_HEALTH_FLAGS[@]}"');
    expect(INSTALL_SH).toContain('printf \'%q \' "${CONTAINER_HEALTH_FLAGS[@]}"');
  });

  it('docker-compose.offline.yml：healthcheck 与 docker run 口径一致', () => {
    expect(COMPOSE_OFFLINE).toContain('healthcheck:');
    expect(COMPOSE_OFFLINE).toContain('status<500?0:1');
    expect(COMPOSE_OFFLINE).toMatch(/interval:\s*30s/);
    expect(COMPOSE_OFFLINE).toMatch(/timeout:\s*5s/);
    expect(COMPOSE_OFFLINE).toMatch(/retries:\s*3/);
    expect(COMPOSE_OFFLINE).toMatch(/start_period:\s*40s/);
  });

  it('MANUAL.md 的 docker run 示例与脚本一致（三处示例都带 --health-cmd）', () => {
    const runs = MANUAL.match(/docker run -d --name openlog --network host --restart unless-stopped/g) ?? [];
    const healthCmds = MANUAL.match(/--health-cmd/g) ?? [];
    expect(runs.length).toBeGreaterThanOrEqual(3);
    expect(healthCmds.length).toBe(runs.length);
  });

  it('load-image.sh 的「起容器示例」也带健康检查（否则恢复出来的实例还是 Health=none）', () => {
    expect(LOAD_IMAGE).toContain('--health-cmd');
    expect(LOAD_IMAGE).toContain('--health-start-period=40s');
  });

  it('判据写明 < 500 而不是 200（写死 200 会让 401 的实例永远 unhealthy）', () => {
    for (const src of [DEPLOY_SH, INSTALL_SH, COMPOSE_OFFLINE]) {
      expect(src).toContain('status<500');
      expect(src).not.toMatch(/r\.ok\s*\?\s*0/);
    }
  });
});
