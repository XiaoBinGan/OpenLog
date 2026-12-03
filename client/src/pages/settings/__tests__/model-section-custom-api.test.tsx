// @vitest-environment jsdom
/**
 * 「自定义 API」（中转站）必须能填 Key —— 源码级回归。
 *
 * 这道断言守的是一个真实故障：`isLocal` 把 `custom` 也算成本地引擎，
 * 于是 API Key 那一整块被 `{!isLocal && ...}` 隐藏 —— 用户选完「自定义 API」
 * 只能填 Base URL，填不了 Key，表现就是「无法配置中转站」。
 *
 * 用源码断言而不是 DOM 渲染，理由：
 *   这个 bug 的本质是「一个集合包含了不该包含的元素」，源码层面一眼可验；
 *   而渲染断言需要 mock 掉 ModelSection 依赖的一堆子组件（连接测试、模型列表、
 *   本地提示），测起来脆且慢，覆盖的仍然是同一件事。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC = fs.readFileSync(
  path.join(process.cwd(), 'client/src/pages/settings/ModelSection.tsx'),
  'utf8',
);

describe('模型配置 · 自定义 API（中转站）', () => {
  it('isLocal 不包含 custom —— 中转站需要 Key，不能算本地引擎', () => {
    const m = SRC.match(/const isLocal = \[([^\]]+)\]\.includes\(provider\)/);
    expect(m, '找不到 isLocal 定义').toBeTruthy();
    expect(m[1]).not.toContain("'custom'");
    // 本地引擎仍然要在里面（它们确实不需要 Key）
    for (const local of ['ollama', 'lmstudio', 'vllm', 'sglang']) {
      expect(m[1], `${local} 应该算本地引擎`).toContain(`'${local}'`);
    }
  });

  it('API Key 区块对 custom 也渲染', () => {
    // 条件必须是「非本地 或 自定义」，不能只是 !isLocal
    expect(SRC).toMatch(/\{\(!isLocal \|\| isCustomApi\) && \(/);
  });

  it('custom 有独立的标识变量（避免以后又被塞回 isLocal）', () => {
    expect(SRC).toMatch(/const isCustomApi = provider === 'custom'/);
  });

  it('API Key 的 placeholder 为 custom 写了分支（说明本来就是想显示的）', () => {
    expect(SRC).toContain("provider === 'custom' ? 'Your API Key'");
  });

  it('模型名输入框对 custom 可用（中转站没有预设模型列表，必须手填）', () => {
    expect(SRC).toMatch(/\['ollama', 'vllm', 'sglang', 'lmstudio', 'custom'\]\.includes\(provider\)/);
  });
});
