/**
 * 切换模型提供商时，不能冲掉用户手填的中转站地址。
 *
 * 真实踩过的坑：用户配好 `https://relay.example.com/v1`（不在预设列表里），
 * 之后点了「Ollama」按钮 —— 老代码无条件 `openaiBaseUrl: p.baseUrl`，
 * 于是地址变成 `http://localhost:11434/v1`、模型变成 `qwen3.5:9b`，
 * 再一保存，中转站配置就真丢了。
 *
 * 规则应该是：**只在用户还没定制地址时**（空 或 仍是某个预设值）才跟着切换。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC = fs.readFileSync(
  path.join(process.cwd(), 'client/src/pages/Settings.tsx'),
  'utf8',
);

describe('切换 provider 的 baseUrl 覆盖规则', () => {
  it('不再是无条件覆盖（必须有 shouldAdoptPreset 这类判断）', () => {
    const seg = SRC.slice(SRC.indexOf('const handleProviderChange'), SRC.indexOf('const handleProviderChange') + 1600);
    expect(seg).not.toMatch(/openaiBaseUrl:\s*p\.baseUrl,/);
    expect(seg).toMatch(/shouldAdoptPreset/);
  });

  it('判断条件包含「当前为空」与「当前等于某个预设」两种', () => {
    const seg = SRC.slice(SRC.indexOf('const handleProviderChange'), SRC.indexOf('const handleProviderChange') + 1600);
    expect(seg).toMatch(/!prev\.openaiBaseUrl/);
    expect(seg).toMatch(/isPreset/);
    expect(seg).toMatch(/providers\.some\(/);
  });

  it('模型名也遵守同一规则（自定义地址下不覆盖用户填的模型）', () => {
    const seg = SRC.slice(SRC.indexOf('const handleProviderChange'), SRC.indexOf('const handleProviderChange') + 1600);
    expect(seg).toMatch(/shouldAdoptPreset\s*\?\s*\(p\.models\[0\]/);
  });
});
