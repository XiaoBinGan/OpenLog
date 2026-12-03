/**
 * 闲置分级 + 日报。
 *
 * 这两块是「无写权限时的管控」的核心：不做事，只说话。
 * 判据必须准确 —— 误报一次，群里就再也没人看这份日报了。
 */
import { describe, it, expect } from 'vitest';
import { DEFAULT_POLICY, normalizePolicy, levelOf, classifyWaste } from '../policy.js';
import { buildDailyDigest, beijingTime, consoleUrlFor } from '../digest.js';

const wl = (over = {}) => ({
  workloadId: 'dsw-x', workloadName: 'AICAD_inference_wxfrom014', userName: '王骁',
  workloadType: 'dsw', idleCards: 4, sampledCards: 4, avgUtilization: 0, ...over,
});

describe('normalizePolicy', () => {
  it('默认值：2h 提示 / 12h 需确认 / 72h 建议停', () => {
    expect(DEFAULT_POLICY).toMatchObject({ warnHours: 2, alertHours: 12, criticalHours: 72, onlyDsw: true });
  });

  it('三级必须严格递增（传进来乱的也要纠正）', () => {
    const p = normalizePolicy({ warnHours: 20, alertHours: 5, criticalHours: 1 });
    expect(p.warnHours).toBe(20);
    expect(p.alertHours).toBeGreaterThanOrEqual(p.warnHours);
    expect(p.criticalHours).toBeGreaterThanOrEqual(p.alertHours);
  });

  it('非法值回落到默认', () => {
    const p = normalizePolicy({ warnHours: 'abc', alertHours: -5 });
    expect(p.warnHours).toBe(DEFAULT_POLICY.warnHours);
    expect(p.alertHours).toBe(DEFAULT_POLICY.alertHours);
  });
});

describe('levelOf', () => {
  it('利用率 0% → 折算成 24h → alert（单靠快照判不出 72h 的 critical）', () => {
    // 归因层只看到「此刻 0%」，不知道持续多久，所以最远只能推到 24h。
    // 24h 落在 alert 区间（12~72）——这是诚实结论，不是算错。
    expect(levelOf(wl({ avgUtilization: 0 }), DEFAULT_POLICY)).toBe('alert');
  });

  it('真给了 72h 以上的 idleMinutes 才判 critical', () => {
    expect(levelOf(wl({ avgUtilization: 0, idleMinutes: 4320 }), DEFAULT_POLICY)).toBe('critical');
  });

  it('明确给了 idleMinutes 时按它算，不用利用率反推', () => {
    expect(levelOf(wl({ idleMinutes: 180, avgUtilization: 0 }), DEFAULT_POLICY)).toBe('warn');     // 3h
    expect(levelOf(wl({ idleMinutes: 900, avgUtilization: 0 }), DEFAULT_POLICY)).toBe('alert');    // 15h
    expect(levelOf(wl({ idleMinutes: 5000, avgUtilization: 0 }), DEFAULT_POLICY)).toBe('critical'); // 83h
  });

  it('闲置卡数低于 minIdleCards → ok（小实例不刷屏）', () => {
    const p = normalizePolicy({ minIdleCards: 2 });
    expect(levelOf(wl({ idleCards: 1 }), p)).toBe('ok');
    expect(levelOf(wl({ idleCards: 2 }), p)).toBe('alert');   // 0% → 24h → alert
  });
});

describe('classifyWaste', () => {
  it('DLC 不计入（训练任务的低利用率不是浪费）', () => {
    const r = classifyWaste({
      byWorkload: [
        wl(),
        wl({ workloadId: 'dlc-a', workloadType: 'dlc', idleCards: 2, sampledCards: 16, avgUtilization: 51.3 }),
      ],
    });
    expect(r.items).toHaveLength(1);
    expect(r.items[0].workloadType).toBe('dsw');
  });

  it('onlyDsw=false 时 DLC 也计入', () => {
    const r = classifyWaste({ byWorkload: [wl({ workloadType: 'dlc' })] }, { onlyDsw: false });
    expect(r.items).toHaveLength(1);
  });

  it('按严重程度排序，同级别按闲置卡数降序', () => {
    const r = classifyWaste({
      byWorkload: [
        wl({ workloadId: 'a', idleCards: 1, avgUtilization: 10, idleMinutes: 180 }),   // warn 1 卡
        wl({ workloadId: 'b', idleCards: 8, avgUtilization: 0 }),                       // critical 8 卡
        wl({ workloadId: 'c', idleCards: 2, avgUtilization: 0 }),                       // critical 2 卡
      ],
    });
    expect(r.items.map((i) => i.workloadId)).toEqual(['b', 'c', 'a']);
    expect(r.level).toBe('alert');   // 0% 只到 24h
  });

  it('按人聚合，人的级别取最严重的那个', () => {
    const r = classifyWaste({
      byWorkload: [
        wl({ workloadId: 'a', userName: '王骁', idleCards: 4 }),
        wl({ workloadId: 'b', userName: '王骁', idleCards: 1, idleMinutes: 180, avgUtilization: 10 }),
        wl({ workloadId: 'c', userName: '奚兆阳', idleCards: 2, idleMinutes: 500, avgUtilization: 0 }),
      ],
    });
    const wang = r.affectedUsers.find((u) => u.userName === '王骁');
    expect(wang.idleCards).toBe(5);
    expect(wang.level).toBe('alert');   // 4 卡 0% → 24h alert；1 卡 3h → warn
  });

  it('enabled=false 直接返回空结果', () => {
    const r = classifyWaste({ byWorkload: [wl()] }, { enabled: false });
    expect(r.enabled).toBe(false);
    expect(r.items).toEqual([]);
    expect(r.level).toBe('ok');
  });

  it('空输入不炸', () => {
    expect(classifyWaste({}).level).toBe('ok');
    expect(classifyWaste(null).items).toEqual([]);
  });
});

describe('buildDailyDigest', () => {
  const classification = classifyWaste({ byWorkload: [wl()] });

  it('标题带日期与等级图标', () => {
    const d = buildDailyDigest({ classification, now: new Date('2026-12-03T01:00:00Z'), quotaId: 'q1' });
    expect(d.title).toContain('2026-12-03');
    expect(d.title).toContain('🟠');   // 0% → 24h → alert
  });

  it('给了三天以上的 idleMinutes 时标题是 🔴 critical', () => {
    const c = classifyWaste({ byWorkload: [wl({ idleMinutes: 5000 })] });
    const d = buildDailyDigest({ classification: c, quotaId: 'q1' });
    expect(d.level).toBe('critical');
    expect(d.title).toContain('🔴');
  });

  it('没有问题时给一句「正常」，不硬凑表格', () => {
    const d = buildDailyDigest({ classification: classifyWaste({ byWorkload: [] }), quotaId: 'q1' });
    expect(d.hasIssue).toBe(false);
    expect(d.markdown).toContain('没有达到阈值');
    expect(d.markdown).not.toContain('| 责任人 |');
  });

  it('有问题时含按人汇总与明细两张表', () => {
    const d = buildDailyDigest({ classification, quotaId: 'q1', consoleUrl: 'https://pai.console.aliyun.com/x' });
    expect(d.markdown).toContain('| 责任人 | 闲置卡 | 级别 |');
    expect(d.markdown).toContain('| 实例 | 类型 | 闲置/采样 | 利用率 | 责任人 | 建议 |');
    expect(d.markdown).toContain('AICAD_inference_wxfrom014');
    expect(d.markdown).toContain('到 PAI 控制台处理');
  });

  it('写明判定口径与「DLC 不计入」，避免读者误解', () => {
    const d = buildDailyDigest({ classification, quotaId: 'q1' });
    expect(d.markdown).toContain('≥ 2h 提示');
    expect(d.markdown).toContain('训练任务（DLC）不计入');
  });

  it('超长 SSO 角色名被截断，不撑破表格', () => {
    const long = 'AliyunReservedSSO-sso-developer-very-long-role-name(Role)';
    const c = classifyWaste({ byWorkload: [wl({ userName: long })] });
    const d = buildDailyDigest({ classification: c, quotaId: 'q1' });
    const line = d.markdown.split('\n').find((l) => l.includes('…'));
    expect(line).toBeTruthy();
    expect(line.length).toBeLessThan(200);
  });

  it('空 classification 也能生成（服务刚起来时）', () => {
    const d = buildDailyDigest({});
    expect(d.markdown).toContain('PAI 算力日报');
  });
});

describe('beijingTime / consoleUrlFor', () => {
  it('北京时间 = UTC+8', () => {
    expect(beijingTime(new Date('2026-12-03T01:00:00Z'))).toBe('2026-12-03 09:00');
    expect(beijingTime(new Date('2026-12-03T16:30:00Z'))).toBe('2026-12-04 00:30');
  });

  it('控制台直链带 region/workspace/quota', () => {
    const u = consoleUrlFor({ regionId: 'cn-wulanchabu', workspaceId: '200001', quotaId: 'q1' });
    expect(u).toContain('regionId=cn-wulanchabu');
    expect(u).toContain('workspaceId=200001');
    expect(u).toContain('quotaId=q1');
  });
});
