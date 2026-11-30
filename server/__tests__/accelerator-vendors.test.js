/**
 * 全厂商加速卡识别（国产卡不再被静默忽略）。
 *
 * 背景：generic 兜底原来只认 `^[a-z0-9][a-z0-9.-]*\.com/gpu$`，而国产卡的资源名
 * 大多**不叫 gpu**（摩尔线程 vgpu、寒武纪 mlu、海光 dcu、燧原 gcu、昆仑芯 xpu）。
 * 后果不是「读不到显存」，是「发现不了这张卡」—— 用户只会以为不支持。
 *
 * 这些测试只依赖 k8s 的字符串字段（标准 JSON），**不需要真机**。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  detectFromNode,
  readCapacity,
  readAllocation,
  isAcceleratorResourceKey,
  setExtraResourceKeys,
  resetExtraResourceKeys,
  probeCommandFor,
  BUILTIN_RESOURCE_KEYS,
  capabilities,
} from '../infra/accelerator/generic.js';

const nodeWith = (res, count = '4', labels = {}) => ({
  status: { allocatable: { [res]: String(count) }, capacity: { [res]: String(count) } },
  metadata: { labels },
});
const podWith = (res, count = '1') => ({
  spec: { nodeName: 'node1', containers: [{ resources: { limits: { [res]: String(count) } } }] },
});

beforeEach(() => resetExtraResourceKeys());

describe('内置白名单覆盖', () => {
  it('覆盖国际 3 家 + 国产 10 类以上', () => {
    expect(BUILTIN_RESOURCE_KEYS.length).toBeGreaterThanOrEqual(15);
    for (const must of ['nvidia.com/gpu', 'amd.com/gpu', 'huawei.com/Ascend910']) {
      expect(BUILTIN_RESOURCE_KEYS).toContain(must);
    }
  });

  it('国产厂商一个不漏（这些正是原来被漏掉的）', () => {
    const cn = [
      'metax-tech.com/gpu',    // 沐曦
      'iluvatar.com/gpu',      // 天数智芯
      'mthreads.com/vgpu',     // 摩尔线程
      'cambricon.com/mlu',     // 寒武纪
      'hygon.com/dcu',         // 海光
      'enflame.com/gcu',       // 燧原
      'baidu.com/xpu',         // 昆仑芯
      'birentech.com/gpu',     // 壁仞
    ];
    for (const key of cn) {
      expect(isAcceleratorResourceKey(key), key).toBe(true);
      const node = nodeWith(key);
      expect(detectFromNode(node), key).toBe(true);
      expect(readCapacity(node).slots, key).toBe(4);
    }
  });

  it('大小写不敏感（huawei.com/Ascend910 官方就带大写）', () => {
    expect(isAcceleratorResourceKey('huawei.com/Ascend910')).toBe(true);
    expect(isAcceleratorResourceKey('HUAWEI.COM/ASCEND910')).toBe(true);
    expect(detectFromNode(nodeWith('HUAWEI.COM/ASCEND910'))).toBe(true);
  });

  it('不认识的不误判（普通资源 / 拼写相近的假键）', () => {
    for (const key of ['cpu', 'memory', 'nvidia.com/mig-1g.5gb', 'acme.com/tpu', 'example.com/gpu']) {
      expect(isAcceleratorResourceKey(key), key).toBe(false);
    }
    expect(detectFromNode(nodeWith('nvidia.com/mig-1g.5gb'))).toBe(false);
  });
});

describe('运行时追加（设置项 acceleratorExtraResourceKeys）', () => {
  it('追加后能识别，清空后失效', () => {
    expect(isAcceleratorResourceKey('acme.com/npu')).toBe(false);
    setExtraResourceKeys(['acme.com/npu', '  ', null, 'foo.com/xpu']);
    expect(isAcceleratorResourceKey('acme.com/npu')).toBe(true);
    expect(isAcceleratorResourceKey('foo.com/xpu')).toBe(true);
    expect(isAcceleratorResourceKey('bar.com/xpu')).toBe(false);
    resetExtraResourceKeys();
    expect(isAcceleratorResourceKey('acme.com/npu')).toBe(false);
  });

  it('重复调用是幂等的（覆盖而非累加）', () => {
    setExtraResourceKeys(['a.com/x']);
    setExtraResourceKeys(['b.com/y']);
    expect(isAcceleratorResourceKey('a.com/x')).toBe(false);
    expect(isAcceleratorResourceKey('b.com/y')).toBe(true);
  });

  it('非数组 / 全非法项不抛异常', () => {
    expect(() => setExtraResourceKeys(null)).not.toThrow();
    expect(() => setExtraResourceKeys('acme.com/x')).not.toThrow();
    expect(isAcceleratorResourceKey('acme.com/x')).toBe(false);
  });
});

describe('标签识别（未知厂商的 .present 标签）', () => {
  it('各家 .present=true 都能认出', () => {
    for (const label of [
      'nvidia.com/gpu.present',
      'metax-tech.com/gpu.present',
      'cambricon.com/mlu.present',
      'hygon.com/dcu.present',
      'acme.com/xpu.present',
    ]) {
      expect(detectFromNode({ metadata: { labels: { [label]: 'true' } } }), label).toBe(true);
    }
  });

  it('present=false 不算（只是声明，没装卡）', () => {
    expect(detectFromNode({ metadata: { labels: { 'acme.com/xpu.present': 'false' } } })).toBe(false);
  });

  it('普通业务标签不误判（不含加速卡关键字）', () => {
    expect(detectFromNode({ metadata: { labels: { 'app.kubernetes.io/present': 'true' } } })).toBe(false);
  });
});

describe('分配与渲染', () => {
  it('Pod 声明国产卡也能读出占用', () => {
    const alloc = readAllocation(podWith('cambricon.com/mlu', '2'));
    expect(alloc.source).toBe('resource');
    expect(alloc.devices).toHaveLength(2);
    expect(alloc.totalCores).toBe(200);
    expect(alloc.nodeName).toBe('node1');
  });

  it('兜底适配器仍只支持整卡（不允许显存/算力配额）', () => {
    expect(capabilities.canShare).toBe(false);
    expect(capabilities.canLimitCores).toBe(false);
  });
});

describe('探测命令映射', () => {
  it('每家对应自己的工具', () => {
    const table = {
      'nvidia.com/gpu': 'nvidia-smi',
      'amd.com/gpu': 'rocm-smi',
      'huawei.com/Ascend910': 'npu-smi',
      'metax-tech.com/gpu': 'mx-smi',
      'iluvatar.com/gpu': 'ixsmi',
      'mthreads.com/vgpu': 'mthreads-gmi',
      'cambricon.com/mlu': 'cnmon',
      'hygon.com/dcu': 'hy-smi',
      'enflame.com/gcu': 'brsmi',
      'baidu.com/xpu': 'xpu-smi',
    };
    for (const [key, cmd] of Object.entries(table)) {
      expect(probeCommandFor(key), key).toBe(cmd);
    }
  });

  it('自定义键不瞎猜（返回空串，调用方跳过实测）', () => {
    setExtraResourceKeys(['acme.com/npu']);
    expect(probeCommandFor('acme.com/npu')).toBe('');
    expect(probeCommandFor('unknown.com/gpu')).toBe('');
    expect(probeCommandFor(null)).toBe('');
  });
});
