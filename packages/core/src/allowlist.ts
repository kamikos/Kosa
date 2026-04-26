export interface Cidr {
  readonly raw: string;
  readonly base: bigint;
  readonly mask: bigint;
  readonly family: 4 | 6;
}

export function parseCidr(input: string): Cidr {
  const [addr, prefixStr] = input.split('/');
  if (!addr) throw new Error(`invalid CIDR: ${input}`);
  if (addr.includes(':')) {
    const prefix = prefixStr === undefined ? 128 : Number(prefixStr);
    if (!Number.isFinite(prefix) || prefix < 0 || prefix > 128) {
      throw new Error(`invalid CIDR prefix: ${input}`);
    }
    const base = ipv6ToBigInt(addr);
    const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix);
    return { raw: input, base: base & mask, mask, family: 6 };
  }
  const prefix = prefixStr === undefined ? 32 : Number(prefixStr);
  if (!Number.isFinite(prefix) || prefix < 0 || prefix > 32) {
    throw new Error(`invalid CIDR prefix: ${input}`);
  }
  const base = ipv4ToBigInt(addr);
  const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(32 - prefix);
  return { raw: input, base: base & mask, mask, family: 4 };
}

export function ipInCidr(ip: string, cidr: Cidr): boolean {
  if (ip.includes(':') !== (cidr.family === 6)) return false;
  const n = cidr.family === 6 ? ipv6ToBigInt(ip) : ipv4ToBigInt(ip);
  return (n & cidr.mask) === cidr.base;
}

export class Allowlist {
  private readonly cidrs: Cidr[];

  constructor(ranges: string[]) {
    this.cidrs = ranges.map(parseCidr);
  }

  contains(ip: string): boolean {
    return this.cidrs.some((c) => ipInCidr(ip, c));
  }

  assert(ip: string, context = 'target'): void {
    if (!this.contains(ip)) {
      throw new Error(`allowlist violation: ${context} ${ip} not in any configured range`);
    }
  }

  isEmpty(): boolean {
    return this.cidrs.length === 0;
  }
}

function ipv4ToBigInt(addr: string): bigint {
  const parts = addr.split('.');
  if (parts.length !== 4) throw new Error(`invalid IPv4: ${addr}`);
  let out = 0n;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error(`invalid IPv4: ${addr}`);
    out = (out << 8n) | BigInt(n);
  }
  return out;
}

function ipv6ToBigInt(addr: string): bigint {
  const parts = addr.split('::');
  if (parts.length > 2) throw new Error(`invalid IPv6: ${addr}`);
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts[1] ? parts[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0) throw new Error(`invalid IPv6: ${addr}`);
  const groups = [...head, ...Array(missing).fill('0'), ...tail];
  let out = 0n;
  for (const g of groups) {
    const n = parseInt(g || '0', 16);
    if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error(`invalid IPv6: ${addr}`);
    out = (out << 16n) | BigInt(n);
  }
  return out;
}
