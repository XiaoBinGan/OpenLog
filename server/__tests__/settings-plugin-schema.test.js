/**
 * 插件设置 schema（扩展点 2/4）—— 第三方插件加设置项而不改 server/routes/settings.js。
 *
 * 测试重点是「零影响」：
 *   1. 没注册插件时 getSettingsSchema() 返回 SETTINGS_SCHEMA **本体**（引用相等）；
 *   2. 插件抢不到开源键名，也声明不了未知类型（注册期就报错，不是等用户保存时 500）；
 *   3. 注册后能用同一套校验器校验，也能被 PUT 接受。
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  SETTINGS_SCHEMA,
  SETTINGS_KEYS,
  getSettingsSchema,
  getSettingsKeys,
  registerSettingsSchema,
  validateSettingsPatch,
  __resetPluginSettingsSchemaForTests,
  PLUGIN_SETTINGS_PREFIX,
} from '../routes/settings.js';

afterEach(() => __resetPluginSettingsSchemaForTests());

describe('未注册插件时的等价性', () => {
  it('getSettingsSchema() 就是 SETTINGS_SCHEMA 本体（引用相等，零拷贝）', () => {
    expect(getSettingsSchema()).toBe(SETTINGS_SCHEMA);
  });

  it('getSettingsKeys() 与 SETTINGS_KEYS 内容一致', () => {
    expect(getSettingsKeys()).toEqual(SETTINGS_KEYS);
  });

  it('未知键仍然 400 UNKNOWN_SETTING_KEY（插件没把它变成合法键）', () => {
    const r = validateSettingsPatch({ 'plugin.auditRetentionDays': 30 });
    expect(r.ok).toBe(false);
    expect(r.body.code).toBe('UNKNOWN_SETTING_KEY');
  });
});

describe('插件 schema 注册', () => {
  const RULE = { type: 'number', label: '审计保留天数', min: 1, max: 3650, integer: true };

  it('注册后进入 schema 与键白名单（基础键一条不少）', () => {
    registerSettingsSchema({ 'plugin.auditRetentionDays': RULE });
    expect(getSettingsKeys()).toContain('plugin.auditRetentionDays');
    for (const key of SETTINGS_KEYS) expect(getSettingsKeys()).toContain(key);
    expect(getSettingsKeys()).toHaveLength(SETTINGS_KEYS.length + 1);
  });

  it('注册后能被同一套校验器接受，非法值仍被拒', () => {
    registerSettingsSchema({ 'plugin.auditRetentionDays': RULE });
    const ok = validateSettingsPatch({ 'plugin.auditRetentionDays': 30 });
    expect(ok.ok).toBe(true);
    expect(ok.value['plugin.auditRetentionDays']).toBe(30);

    const bad = validateSettingsPatch({ 'plugin.auditRetentionDays': 99999 });
    expect(bad.ok).toBe(false);
    expect(bad.body.code).toBe('INVALID_SETTING_VALUE');
  });

  it('抢开源键名直接抛错（否则能换掉 logPersistenceLevels 的校验规则）', () => {
    expect(() => registerSettingsSchema({ logPersistenceLevels: { type: 'string' } })).toThrow(/plugin\./);
    expect(() => registerSettingsSchema({ 'plugin.unknownType': { type: 'nope' } })).toThrow(/未知类型/);
    // 失败后 schema 未被污染
    expect(getSettingsSchema()).toBe(SETTINGS_SCHEMA);
  });

  it('以 plugin. 前缀但重名（多次注册同键）后注册覆盖前一次是允许的（幂等更新）', () => {
    registerSettingsSchema({ 'plugin.auditRetentionDays': RULE });
    registerSettingsSchema({ 'plugin.auditRetentionDays': { ...RULE, max: 9999 } });
    expect(getSettingsKeys().filter((k) => k === 'plugin.auditRetentionDays')).toHaveLength(1);
  });

  it('空/非法参数是空操作', () => {
    registerSettingsSchema(null);
    registerSettingsSchema({});
    registerSettingsSchema(undefined);
    expect(getSettingsSchema()).toBe(SETTINGS_SCHEMA);
  });

  it('前缀常量确实带点（与前端 GET 返回的键同名同形）', () => {
    expect(PLUGIN_SETTINGS_PREFIX).toBe('plugin.');
  });
});
