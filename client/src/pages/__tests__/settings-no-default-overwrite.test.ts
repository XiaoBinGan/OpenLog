/**
 * 设置页不能用默认值覆盖真实配置。
 *
 * 事故：用户配好中转站 `https://relay.example.com/v1`，但 Settings.tsx 的初始 state
 * 硬编码了 Ollama 的 `http://localhost:11434/v1` + `qwen3.5:9b`。一旦
 * `/api/settings` 请求失败或还没返回（服务重启、网络抖动），页面显示的就是 Ollama；
 * 此时点保存，Ollama 被写进 DB —— 中转站配置丢失。
 *
 * 用户的原话是「为什么默认总是跑到 ollama，我的中转站又没了」。
 *
 * 三条约束：
 *   1. 初始 state 不预置具体地址/模型（留空）
 *   2. 拿到真实配置前，保存按钮禁用
 *   3. 匹配不到预设时回落到 `custom`，不能回落 ollama
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC = fs.readFileSync(
  path.join(process.cwd(), 'client/src/pages/Settings.tsx'),
  'utf8',
);

describe('设置页 · 默认值不得覆盖真实配置', () => {
  it('初始 state 不再硬编码 Ollama 地址与模型', () => {
    // 取 useState 初始化块
    const start = SRC.indexOf('const [settings, setSettings] = useState<SettingsType>({');
    const block = SRC.slice(start, start + 600);
    expect(block, '初始 baseUrl 应留空，不要预置 http://localhost:11434/v1').not.toMatch(/openaiBaseUrl:\s*'http/);
    expect(block, '初始 model 应留空，不要预置 qwen3.5:9b').not.toMatch(/model:\s*'qwen/);
  });

  it('有 settingsLoaded 门禁，未加载完不许保存', () => {
    expect(SRC).toContain('settingsLoaded');
    expect(SRC).toMatch(/if \(!settingsLoaded\)/);
    expect(SRC).toMatch(/配置还在加载中|配置未加载成功/);
  });

  it('保存按钮在未加载完时被禁用', () => {
    expect(SRC).toMatch(/disabled=\{saving \|\| !settingsLoaded\}/);
  });

  it('加载失败时记录错误（而不是静默用默认值）', () => {
    expect(SRC).toContain('setLoadError');
    expect(SRC).toMatch(/配置加载失败/);
  });

  it('匹配不到预设时回落到 custom，而不是 ollama', () => {
    expect(SRC).toMatch(/setProvider\(matched\?\.id \|\| 'custom'\)/);
  });
});
