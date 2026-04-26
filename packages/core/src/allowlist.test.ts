import { describe, expect, it } from 'vitest';
import { Allowlist, ipInCidr, parseCidr } from './allowlist.js';

describe('parseCidr', () => {
  it('parses IPv4 with explicit prefix', () => {
    const c = parseCidr('10.60.0.0/16');
    expect(c.family).toBe(4);
    expect(c.raw).toBe('10.60.0.0/16');
  });

  it('defaults IPv4 prefix to /32', () => {
    const c = parseCidr('10.60.7.2');
    expect(c.mask).toBe(0xffffffffn);
  });

  it('parses IPv6 CIDR', () => {
    const c = parseCidr('fd00::/8');
    expect(c.family).toBe(6);
  });

  it('rejects prefix > 32 for IPv4', () => {
    expect(() => parseCidr('10.0.0.0/33')).toThrow(/invalid CIDR prefix/);
  });

  it('rejects prefix > 128 for IPv6', () => {
    expect(() => parseCidr('fd00::/200')).toThrow(/invalid CIDR prefix/);
  });

  it('rejects malformed IPv4', () => {
    expect(() => parseCidr('999.999.0.0/24')).toThrow(/invalid IPv4/);
  });
});

describe('ipInCidr', () => {
  it('does not cross families', () => {
    const v4 = parseCidr('10.0.0.0/8');
    expect(ipInCidr('fd00::1', v4)).toBe(false);
    const v6 = parseCidr('fd00::/8');
    expect(ipInCidr('10.0.0.1', v6)).toBe(false);
  });

  it('matches at /32 boundary exactly', () => {
    const c = parseCidr('10.60.7.2/32');
    expect(ipInCidr('10.60.7.2', c)).toBe(true);
    expect(ipInCidr('10.60.7.3', c)).toBe(false);
  });

  it('accepts IPv6 inside /8', () => {
    const c = parseCidr('fd00::/8');
    expect(ipInCidr('fd00::1', c)).toBe(true);
    expect(ipInCidr('fe00::1', c)).toBe(false);
  });
});

describe('Allowlist.assert', () => {
  it('throws with the context in the message', () => {
    const al = new Allowlist(['10.60.0.0/16']);
    expect(() => al.assert('192.168.1.1', 'replay')).toThrow(/replay.*192\.168\.1\.1/);
  });

  it('refuses everything when empty', () => {
    const al = new Allowlist([]);
    expect(al.isEmpty()).toBe(true);
    expect(() => al.assert('10.60.7.2', 'any')).toThrow(/allowlist violation/);
  });

  it('accepts if any of multiple ranges matches', () => {
    const al = new Allowlist(['10.60.0.0/16', '172.16.0.0/12']);
    expect(al.contains('172.16.5.5')).toBe(true);
    expect(al.contains('10.60.7.2')).toBe(true);
    expect(al.contains('8.8.8.8')).toBe(false);
  });
});
