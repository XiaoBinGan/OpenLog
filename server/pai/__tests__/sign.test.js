/**
 * 阿里云 RPC 签名（HMAC-SHA1）—— 用**官方文档的测试向量**验证。
 *
 * 为什么这条测试最重要：签名错了会返回 `InvalidSignature`，而同一个错误码
 * 也可能是"AK 抄错 / 区域不对 / STS 漏传 token"引起的 —— 报错不指向原因。
 * 在本地把签名对准官方向量，线上就只剩网络和权限两类问题。
 */
import { describe, it, expect } from 'vitest';
import { percentEncode, signRpcRequest, commonParams } from '../sign.js';

describe('percentEncode（RFC3986）', () => {
  it('空格编码成 %20（不是 +）', () => {
    expect(percentEncode('a b')).toBe('a%20b');
  });

  it('encodeURIComponent 不编码的 5 个字符必须编码', () => {
    expect(percentEncode("!*'()")).toBe('%21%2A%27%28%29');
  });

  it('斜杠编码成 %2F、加号编码成 %2Bb', () => {
    expect(percentEncode('a/b')).toBe('a%2Fb');
    expect(percentEncode('a+b')).toBe('a%2Bb');
  });

  it('中文按 UTF-8 编码', () => {
    expect(percentEncode('乌')).toBe('%E4%B9%8C');
  });
});

describe('signRpcRequest —— 对齐阿里云官方测试向量', () => {
  /**
   * 来源：阿里云 RPC 签名文档的标准示例
   * AccessKeySecret=testsecret，期望 Signature=OLeaidS1JvxuMvnyHOwuJ+uX5qY=
   */
  const OFFICIAL = {
    params: {
      Action: 'DescribeRegions',
      Format: 'XML',
      Version: '2014-05-26',
      AccessKeyId: 'testid',
      SignatureMethod: 'HMAC-SHA1',
      Timestamp: '2016-02-23T12:46:24Z',
      SignatureVersion: '1.0',
      SignatureNonce: '3ee8c1b8-83d3-44af-a94f-4e0ad82fd6cf',
    },
    secret: 'testsecret',
    expected: 'OLeaidS1JvxuMvnyHOwuJ+uX5qY=',
  };

  it('与官方文档给出的签名逐字节一致', () => {
    const qs = signRpcRequest(OFFICIAL.params, { accessKeySecret: OFFICIAL.secret });
    expect(new URLSearchParams(qs).get('Signature')).toBe(OFFICIAL.expected);
  });

  it('参数顺序不影响结果（内部按 key 排序）', () => {
    const shuffled = Object.fromEntries(Object.entries(OFFICIAL.params).reverse());
    const a = signRpcRequest(OFFICIAL.params, { accessKeySecret: OFFICIAL.secret });
    const b = signRpcRequest(shuffled, { accessKeySecret: OFFICIAL.secret });
    expect(new URLSearchParams(b).get('Signature')).toBe(new URLSearchParams(a).get('Signature'));
  });

  it('secret 变了签名就变（防止把 secret 写死成空串的 bug）', () => {
    const a = signRpcRequest(OFFICIAL.params, { accessKeySecret: 'a' });
    const b = signRpcRequest(OFFICIAL.params, { accessKeySecret: 'b' });
    expect(new URLSearchParams(a).get('Signature')).not.toBe(new URLSearchParams(b).get('Signature'));
  });

  it('缺 accessKeySecret 直接抛错（不允许静默签出一个错签名）', () => {
    expect(() => signRpcRequest(OFFICIAL.params, {})).toThrow(/accessKeySecret/);
  });

  it('undefined / null 参数被跳过（阿里云对空值报 InvalidParameter）', () => {
    const withNulls = { ...OFFICIAL.params, Empty: undefined, Nothing: null };
    const a = signRpcRequest(OFFICIAL.params, { accessKeySecret: OFFICIAL.secret });
    const b = signRpcRequest(withNulls, { accessKeySecret: OFFICIAL.secret });
    expect(new URLSearchParams(b).get('Signature')).toBe(new URLSearchParams(a).get('Signature'));
  });
});

describe('commonParams', () => {
  it('带齐协议要求的公共参数', () => {
    const p = commonParams({
      action: 'ListInstances',
      version: '2022-01-01',
      accessKeyId: 'ak',
      regionId: 'cn-wulanchabu',
    });
    expect(p).toMatchObject({
      Action: 'ListInstances',
      Version: '2022-01-01',
      Format: 'JSON',
      AccessKeyId: 'ak',
      SignatureMethod: 'HMAC-SHA1',
      SignatureVersion: '1.0',
      RegionId: 'cn-wulanchabu',
    });
    expect(p.SignatureNonce).toMatch(/^[0-9a-f]{32}$/);
    expect(p.Timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it('STS 时带上 SecurityToken（漏了会 InvalidSignature）', () => {
    const p = commonParams({ action: 'X', version: 'V', accessKeyId: 'ak', securityToken: 'st' });
    expect(p.SecurityToken).toBe('st');
  });

  it('每次生成的 Nonce 不同', () => {
    const a = commonParams({ action: 'X', version: 'V', accessKeyId: 'ak' });
    const b = commonParams({ action: 'X', version: 'V', accessKeyId: 'ak' });
    expect(a.SignatureNonce).not.toBe(b.SignatureNonce);
  });
});
