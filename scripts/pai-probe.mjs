#!/usr/bin/env node
/**
 * PAI-DSW 连通性探测 —— 拿到 AK 后第一件事跑这个。
 *
 * 为什么单独一个脚本而不是直接写进 OpenLog：
 *   签名/区域/版本/权限四类错误都返回 HTTP 400，且 code 不同但报错很像。
 *   先在一个只打印结果的脚本里跑通，能立刻定位是哪一类错；
 *   跑通之后同一份签名逻辑（server/pai/sign.js）搬进服务，零风险。
 *
 * 用法：
 *   export ALIBABA_CLOUD_ACCESS_KEY_ID=xxx
 *   export ALIBABA_CLOUD_ACCESS_KEY_SECRET=yyy
 *   # STS 临时凭证才需要下面这个：
 *   # export ALIBABA_CLOUD_SECURITY_TOKEN=zzz
 *   node scripts/pai-probe.mjs --region cn-wulanchabu
 *
 * 退出码：0 全部通过；1 有失败项。
 */
import { listInstances, getIdleInstanceCuller, callPaiDsw } from '../server/pai/client.js';

const args = process.argv.slice(2);
const regionFlag = args.indexOf('--region');
const regionId = regionFlag >= 0 ? args[regionFlag + 1] : process.env.ALIBABA_CLOUD_REGION_ID || 'cn-wulanchabu';

const credentials = {
  accessKeyId: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID || '',
  accessKeySecret: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET || '',
  securityToken: process.env.ALIBABA_CLOUD_SECURITY_TOKEN || undefined,
};

const ok = (m) => console.log(`  ✅ ${m}`);
const bad = (m) => console.log(`  ❌ ${m}`);
const info = (m) => console.log(`     ${m}`);

console.log('\n▶ PAI-DSW 连通性探测');
info(`region: ${regionId}`);
info(`AccessKeyId: ${credentials.accessKeyId ? credentials.accessKeyId.slice(0, 8) + '…' : '（未设置）'}`);
info(`SecurityToken: ${credentials.securityToken ? '已设置（STS）' : '未设置（长期 AK）'}`);

let failed = 0;

// ── ① 凭证是否齐全 ──
if (!credentials.accessKeyId || !credentials.accessKeySecret) {
  bad('缺少 ALIBABA_CLOUD_ACCESS_KEY_ID / _SECRET');
  info('export 后重跑；或用 STS：额外设 ALIBABA_CLOUD_SECURITY_TOKEN');
  process.exit(1);
}
ok('凭证已设置');

// ── ② ListInstances（验证签名 + 版本 + 区域 + 权限）──
console.log('\n▶ ListInstances');
const list = await listInstances({ credentials, regionId, pageSize: 5 });
if (!list.ok) {
  failed += 1;
  bad(`失败：HTTP ${list.status} ${list.code || ''}`);
  info(list.error || '无错误信息');
  if (list.hint) info(list.hint);
  info('排查顺序：① AK/SK 是否抄错 ② 区域是否 cn-wulanchabu ③ RAM 是否有 pai-dsw:ListInstances');
  process.exit(1);
}
const instances = list.body?.Instances || list.body?.instances || [];
const total = list.body?.TotalCount ?? list.body?.totalCount ?? instances.length;
ok(`成功：共 ${total} 个实例`);
if (instances.length === 0) {
  info('该区域没有 DSW 实例（或分页参数不对）');
} else {
  console.log('\n     实例清单（前 5 个）：');
  for (const it of instances.slice(0, 5)) {
    const id = it.InstanceId || it.instanceId;
    const status = it.Status || it.status;
    const gpu = it.GpuType || it.gpuType;
    console.log(`       ${id}  ${status}  ${gpu || '-'}`);
  }
}

// ── ③ GetIdleInstanceCuller（验证闲置保护是否已配置）──
const first = instances[0];
if (first) {
  const instanceId = first.InstanceId || first.instanceId;
  console.log(`\n▶ GetIdleInstanceCuller（${instanceId}）`);
  const culler = await getIdleInstanceCuller({ credentials, regionId, instanceId });
  if (!culler.ok) {
    failed += 1;
    bad(`失败：HTTP ${culler.status} ${culler.code || ''}`);
    info(culler.error || '');
    if (culler.hint) info(culler.hint);
  } else {
    const b = culler.body || {};
    const configured = Number(b.MaxIdleTimeInMinutes ?? b.maxIdleTimeInMinutes) > 0;
    if (configured) {
      ok('已配置闲置自动停止');
      info(`CPU < ${b.CpuPercentThreshold ?? b.cpuPercentThreshold}% 且 GPU < ${b.GpuPercentThreshold ?? b.gpuPercentThreshold}% 持续 ${b.MaxIdleTimeInMinutes ?? b.maxIdleTimeInMinutes} 分钟 → 自动停止`);
      info(`当前已闲置 ${b.IdleTimeInMinutes ?? b.idleTimeInMinutes ?? 0} 分钟`);
    } else {
      bad('未配置（这个实例闲置多久都不会被停）—— 这正是资源浪费的根因');
    }
  }
}

// ── ④ 概览接口（可选，失败不算错）──
console.log('\n▶ 附加：实例统计');
const stat = await callPaiDsw({ action: 'ListInstanceStatistics', credentials, regionId });
if (stat.ok) ok(`成功：${JSON.stringify(stat.body).slice(0, 200)}`);
else info(`跳过（${stat.code || stat.status}）—— 该接口可能未开通，不影响主流程`);

console.log(`\n${failed === 0 ? '✅ 探测完成，全部通过' : `❌ 探测完成，${failed} 项失败`}`);
process.exit(failed === 0 ? 0 : 1);
