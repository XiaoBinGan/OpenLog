/**
 * 钩子（扩展点 4/4）—— 商业版挂审计 / 指标，不改热路径代码。
 *
 * 这是四个扩展点里唯一挂在**热路径**上的（saveLog 每条日志都走），
 * 所以测试的重心是失败隔离：插件抛错 / 返回 Promise / 名字写错，都不能影响主流程。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  HOOK_NAMES,
  registerHook,
  emitHook,
  getRegisteredHooks,
  __resetHooksForTests,
} from '../plugins.js';

beforeEach(() => __resetHooksForTests());
afterEach(() => __resetHooksForTests());

describe('钩子注册与触发', () => {
  it('钩子名是固定枚举（拼错会抛，不会静默不触发）', () => {
    expect(HOOK_NAMES).toEqual(['logIngested', 'alertRaised']);
    expect(() => registerHook('logIngest', () => {})).toThrow(/未知钩子/);
  });

  it('非函数抛错', () => {
    expect(() => registerHook('logIngested', null)).toThrow(/必须是函数/);
  });

  it('注册后能收到调用参数，按注册顺序触发', () => {
    const order = [];
    registerHook('logIngested', (log) => order.push('a:' + log.message));
    registerHook('logIngested', (log) => order.push('b:' + log.message));
    emitHook('logIngested', { message: 'x' }, { id: 'src' });
    expect(order).toEqual(['a:x', 'b:x']);
  });

  it('没注册任何钩子时 emitHook 是空操作（热路径零开销）', () => {
    expect(getRegisteredHooks()).toEqual([]);
    expect(() => emitHook('logIngested', { message: 'x' })).not.toThrow();
  });

  it('getRegisteredHooks 只列出真的注册了的', () => {
    registerHook('alertRaised', () => {});
    expect(getRegisteredHooks()).toEqual(['alertRaised']);
  });
});

describe('失败隔离（热路径的关键）', () => {
  it('一个钩子抛错，后面的钩子仍执行，且 emitHook 不抛', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seen = [];
    registerHook('logIngested', () => { throw new Error('插件崩了'); });
    registerHook('logIngested', (log) => seen.push(log.message));

    expect(() => emitHook('logIngested', { message: 'y' })).not.toThrow();
    expect(seen).toEqual(['y']);                    // 后面的钩子照跑
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('已隔离'));
    warn.mockRestore();
  });

  it('钩子返回 Promise 时不阻塞调用方，且不会变成未处理 rejection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const after = [];
    registerHook('logIngested', async () => { await new Promise((r) => setTimeout(r, 10)); });
    registerHook('logIngested', () => after.push('sync-ran'));

    emitHook('logIngested', { message: 'z' });
    expect(after).toEqual(['sync-ran']);            // 同步部分已经跑完，没等 Promise
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('必须是同步的'));
    await new Promise((r) => setTimeout(r, 30));    // 让异步钩子自己收尾
    warn.mockRestore();
  });

  it('异步钩子 reject 也只 warn，不冒泡', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    registerHook('alertRaised', async () => { throw new Error('async boom'); });
    emitHook('alertRaised', [], {});
    await new Promise((r) => setTimeout(r, 20));
    expect(warn.mock.calls.some((c) => String(c[0]).includes('异步失败'))).toBe(true);
    warn.mockRestore();
  });
});

describe('与主流程的契约', () => {
  it('emitHook 恒返回 undefined（钩子是通知，不是拦截）', () => {
    registerHook('logIngested', () => 'ignored-return');
    expect(emitHook('logIngested', {})).toBeUndefined();
  });

  it('钩子拿到的参数就是原始对象（不做拷贝，只读约定）', () => {
    let received = null;
    registerHook('logIngested', (log, source) => { received = { log, source }; });
    const log = { message: 'm', level: 'ERROR' };
    const source = { id: 'default' };
    emitHook('logIngested', log, source);
    expect(received.log).toBe(log);
    expect(received.source).toBe(source);
  });
});
