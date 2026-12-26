import { BlockList, isIP } from 'node:net';

/** An address without the IPv6 wrapper Node gives IPv4 peers on a dual-stack socket. */
export function plainAddress(address: string): string {
  const a = address.trim();
  return a.toLowerCase().startsWith('::ffff:') && isIP(a.slice(7)) === 4 ? a.slice(7) : a;
}

/** `10.0.0.0/8`, `fd00::/8` or a single address; undefined when it is neither. */
export function parseCidr(entry: string): { address: string; prefix: number; family: 'ipv4' | 'ipv6' } | undefined {
  const [raw, bits, ...rest] = entry.trim().split('/');
  if (rest.length || !raw) return undefined;
  const address = plainAddress(raw);
  const v = isIP(address);
  if (!v) return undefined;
  const max = v === 4 ? 32 : 128;
  const prefix = bits === undefined ? max : /^\d{1,3}$/.test(bits) ? Number(bits) : NaN;
  if (!(prefix >= 0 && prefix <= max)) return undefined;
  return { address, prefix, family: v === 4 ? 'ipv4' : 'ipv6' };
}

/** A matcher for a list of CIDR entries; entries that do not parse are skipped (the schema refuses them). */
export function addressList(entries: readonly string[]): (address: string) => boolean {
  const list = new BlockList();
  let any = false;
  for (const e of entries) {
    const c = parseCidr(e);
    if (!c) continue;
    list.addSubnet(c.address, c.prefix, c.family);
    any = true;
  }
  return (address) => {
    if (!any) return false;
    const a = plainAddress(address);
    const v = isIP(a);
    return v !== 0 && list.check(a, v === 4 ? 'ipv4' : 'ipv6');
  };
}
