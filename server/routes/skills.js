/**
 * routes/skills.js — 技能、机器列表与告警配置
 *
 * 从 server/index.js 抽出。只依赖 db 层与 uuid，不引用 index.js 的内部状态。
 */
import express from 'express';
import { errorMessage } from '../errors.js';
import { v4 as uuidv4 } from 'uuid';
import {
  listSkills, createSkill, getSkill, updateSkill, deleteSkill,
  listMachines, listAlertConfigs, getAlertConfig, upsertAlertConfig,
} from '../db/index.js';
import { isDemoMode, DEMO_DISABLED, demoJson } from '../demo/mode.js';
import { demoMachines, demoAlertConfigs } from '../demo/fixtures-assistant.js';

const router = express.Router();

// ─── 统一 5xx 错误体 ──────────────────────────────────────────
// 契约：{ error: <中文业务描述>, code: 'SKILLS_<WHAT>', detail?: '<摘要>' }
//   · error   —— 中文业务描述，可直接展示给用户
//   · code    —— 稳定机器码，前端据此分支，不再匹配中文文案
//   · detail  —— errorMessage(err) 摘要：压平换行、剔掉 stack、≤200 字
// 状态码与成功响应形状一律不动。
const SKILLS_DETAIL_MAX = 200;

/** errorMessage(err) → 单行、无 stack、≤200 字的摘要；无内容时返回 undefined。 */
function errorDetail(err) {
  const flat = String(errorMessage(err) ?? '')
    .split('\n')
    .filter((line) => !/^\s*at\s/.test(line) && !line.includes('node:internal'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return undefined;
  return flat.length > SKILLS_DETAIL_MAX ? `${flat.slice(0, SKILLS_DETAIL_MAX - 1)}…` : flat;
}

/** 统一的 5xx 应答。detail 为空时整个字段省略。 */
function fail(res, status, error, code, err) {
  const body = { error, code };
  const detail = errorDetail(err);
  if (detail) body.detail = detail;
  return res.status(status).json(body);
}

// 获取所有技能
router.get('/api/skills', async (req, res) => {
  try {
    const skills = await listSkills();
    res.json({ skills });
  } catch (err) {
    fail(res, 500, '读取技能列表失败', 'SKILLS_READ_FAILED', err);
  }
});

// 创建技能
router.post('/api/skills', async (req, res) => {
  const { name, command, description, content, category, is_default } = req.body;
  if (!name || !command) return res.status(400).json({ error: 'name and command required' });

  try {
    const skill = { id: uuidv4(), name, command, description, content, category, is_default };
    await createSkill(skill);
    res.json({ success: true, skill });
  } catch (err) {
    fail(res, 500, '创建技能失败', 'SKILLS_CREATE_FAILED', err);
  }
});

// 更新技能
router.put('/api/skills/:id', async (req, res) => {
  const { name, command, description, content, category } = req.body;
  if (!name || !command) return res.status(400).json({ error: 'name and command required' });

  try {
    const existing = await getSkill(req.params.id);
    if (!existing) return res.status(404).json({ error: '技能不存在' });
    if (existing.is_default) return res.status(403).json({ error: '内置技能不允许修改' });

    await updateSkill(req.params.id, { name, command, description, content, category });
    res.json({ success: true });
  } catch (err) {
    fail(res, 500, '保存技能失败', 'SKILLS_UPDATE_FAILED', err);
  }
});

// 删除技能
router.delete('/api/skills/:id', async (req, res) => {
  try {
    const existing = await getSkill(req.params.id);
    if (!existing) return res.status(404).json({ error: '技能不存在' });
    if (existing.is_default) return res.status(403).json({ error: '内置技能不允许删除' });

    await deleteSkill(req.params.id);
    res.json({ success: true });
  } catch (err) {
    fail(res, 500, '删除技能失败', 'SKILLS_DELETE_FAILED', err);
  }
});

// 获取所有机器列表
router.get('/api/machines', async (req, res) => {
  // 演示模式：machines 表在演示实例里是空的（没连过任何真机），读它就是空面板。
  // 演示机器 id 与 /api/remote/servers 一致，告警面板才能按 machine_id 对上号。
  if (isDemoMode()) return res.json(demoJson({ machines: demoMachines() }));
  try {
    const machines = await listMachines();
    res.json({ machines });
  } catch (err) {
    fail(res, 500, '读取机器列表失败', 'SKILLS_MACHINES_FAILED', err);
  }
});

// 获取所有告警配置
router.get('/api/alerts', async (req, res) => {
  // 演示模式：三台机器各一条规则（含一条停用、一条带 webhook）。
  if (isDemoMode()) return res.json(demoJson({ configs: demoAlertConfigs() }));
  try {
    const configs = await listAlertConfigs();
    res.json({ configs });
  } catch (err) {
    fail(res, 500, '读取告警配置失败', 'SKILLS_ALERTS_READ_FAILED', err);
  }
});

// 保存/更新告警配置
router.put('/api/alerts', async (req, res) => {
  // 演示模式：写库一律禁用（改了也不会生效，反而让用户以为规则已保存）
  if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
  const { machine_id, enabled, patterns, severity_filter, cooldown_minutes, webhook_url } = req.body;
  if (!machine_id) return res.status(400).json({ error: 'machine_id is required' });

  try {
    const existing = await getAlertConfig(machine_id);
    const config = {
      id: existing?.id || uuidv4(),
      machine_id,
      enabled: enabled !== undefined ? enabled : true,
      patterns: patterns || '',
      severity_filter: severity_filter || 'ERROR',
      cooldown_minutes: cooldown_minutes !== undefined ? cooldown_minutes : 5,
      webhook_url: webhook_url || '',
    };
    await upsertAlertConfig(config);
    res.json({ success: true, config });
  } catch (err) {
    fail(res, 500, '保存告警配置失败', 'SKILLS_ALERTS_SAVE_FAILED', err);
  }
});

export default router;
