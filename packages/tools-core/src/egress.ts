import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage, RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { hostListed } from '@oneagento/config';
import type { ConfigService } from '@oneagento/config';

export class EgressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EgressError';
  }
}

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 96], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8], ['64:ff9b:1::', 48], ['2001::', 32]] as const) blocked.addSubnet(net, bits, 'ipv6');

/** The IPv4 address inside a NAT64 (64:ff9b::/96) or 6to4 (2002::/16) one: that is where the packets end up. */
function embeddedV4(address: string): string | undefined {
  // The URL parser writes every spelling of an address one way, in hex groups.
  const [head = '', tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = [...left, ...Array.from({ length: 8 - left.length - right.length }, () => '0'), ...right].map((g) => Number.parseInt(g, 16));
  const v4 = (hi = 0, lo = 0) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) return v4(groups[6], groups[7]);
  if (groups[0] === 0x2002) return v4(groups[1], groups[2]);
  return undefined;
}

/** Whether an address is on the public internet. `::ffff:1.2.3.4` is judged as 1.2.3.4 by the block list itself. */
function isPublic(address: string): boolean {
  if (isIP(address) !== 6) return !blocked.check(address, 'ipv4');
  const plain = address.replace(/%.*$/, '');
  const inner = embeddedV4(plain);
  return !blocked.check(plain, 'ipv6') && (inner === undefined || !blocked.check(inner, 'ipv4'));
}

/**
 * `egress.allow_hosts`, split into names (a host or an address, matched as written) and
 * network ranges (`10.0.0.0/8`, matched against the addresses a host resolves to).
 */
function allowed(entries: readonly string[]): { names: Set<string>; ranges: BlockList } {
  const names = new Set<string>();
  const ranges = new BlockList();
  for (const entry of entries.map((e) => e.trim().toLowerCase())) {
    const [, net = '', bits = ''] = /^([^/]+)\/(\d{1,3})$/.exec(entry) ?? [];
    const family = isIP(net);
    if (family && Number(bits) <= (family === 4 ? 32 : 128)) ranges.addSubnet(net, Number(bits), family === 4 ? 'ipv4' : 'ipv6');
    else names.add(entry);
  }
  return { names, ranges };
}

/** Whether a redirect stays with whom the request was meant for: the same origin, or the same host moving to https. */
const sameSite = (from: URL, to: URL) => from.origin === to.origin || (from.hostname === to.hostname && from.protocol === 'http:' && to.protocol === 'https:' && !from.port && !to.port);
/** Headers that say nothing about who is asking. */
const HARMLESS_HEADERS = ['accept', 'accept-language', 'user-agent'];

/** A request to `url` that connects only to `addresses`, never resolving the name again. */
export type PinnedFetch = (url: URL, init: RequestInit, addresses: string[]) => Promise<Response>;

/**
 * Like fetch, but the connection goes to one of `addresses` (already checked); the URL's
 * hostname is still used for the Host header and for TLS (SNI and certificate checks).
 */
export const pinnedFetch: PinnedFetch = (url, init, addresses) =>
  new Promise<Response>((resolve, reject) => {
    const pinned: LookupFunction = (_host, options, cb) => {
      const all = addresses.map((address) => ({ address, family: isIP(address) }));
      if ((options as { all?: boolean }).all) (cb as unknown as (e: null, a: typeof all) => void)(null, all);
      else cb(null, all[0]?.address ?? '', all[0]?.family ?? 4);
    };
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const options: RequestOptions = { method: init.method ?? 'GET', headers, lookup: pinned, ...(init.signal ? { signal: init.signal } : {}) };
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, options, (res: IncomingMessage) => {
      const out = new Headers();
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) out.append(res.rawHeaders[i] as string, res.rawHeaders[i + 1] as string);
      const status = res.statusCode ?? 502;
      const empty = status === 204 || status === 304 || options.method === 'HEAD';
      if (empty) res.resume();
      resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream), { status, statusText: res.statusMessage ?? '', headers: out }));
    });
    req.on('error', reject);
    if (typeof init.body === 'string') req.write(init.body);
    req.end();
  });

export interface EgressOptions {
  /** Hostnames that may resolve to private addresses (e.g. an internal service the agent should reach), and address ranges such as `10.0.0.0/8`. */
  allowHosts?: string[];
  /** Sites a tool may contact without asking a person (`egress.auto_approve`). Read on every call. */
  autoApprove?: () => readonly string[];
  resolve?: (host: string) => Promise<string[]>;
  /** Replaces the network entirely (tests); requests are then not pinned. */
  fetch?: typeof fetch;
  /** How a checked request is sent (tests). Default: `pinnedFetch`. */
  pinned?: PinnedFetch;
  maxRedirects?: number;
}

/**
 * Guards every request to a URL the model supplied, so the agent cannot be steered into
 * reading cloud metadata, localhost services or the internal network. Each redirect hop is
 * checked again, and the connection goes to the addresses that were checked: a DNS answer
 * that changes between the check and the request (DNS rebinding) cannot redirect it.
 */
export class EgressGuard {
  private readonly allow: ReturnType<typeof allowed>;
  private readonly resolve: (host: string) => Promise<string[]>;
  private readonly autoApprove: () => readonly string[];
  private readonly doFetch?: typeof fetch;
  private readonly pinned: PinnedFetch;
  private readonly maxRedirects: number;

  constructor(opts: EgressOptions = {}) {
    this.allow = allowed(opts.allowHosts ?? []);
    this.resolve = opts.resolve ?? (async (host) => (await lookup(host, { all: true })).map((a) => a.address));
    this.autoApprove = opts.autoApprove ?? (() => []);
    this.doFetch = opts.fetch;
    this.pinned = opts.pinned ?? pinnedFetch;
    this.maxRedirects = opts.maxRedirects ?? 5;
  }

  async check(raw: string): Promise<URL> {
    return (await this.vet(raw)).url;
  }

  /**
   * The URL and the addresses a connection may use, for callers that connect themselves (a
   * WebSocket): connect only to those, never resolving the name again. No addresses = an
   * allowed host, resolved normally.
   */
  async target(raw: string): Promise<{ url: URL; addresses?: string[] }> {
    return this.vet(raw);
  }

  /**
   * Whether a person must say yes before a tool opens an address the model wrote: an address can
   * carry data to whoever runs the site. Not for a listed site, and no question about a request
   * this guard refuses anyway. A tool that asks this way passes `ctx.approved` on to `fetch`.
   */
  asks(raw: string): boolean {
    return !this.refuses(raw) && !this.listed(raw);
  }

  /** Whether the operator listed the site of `raw` in `egress.auto_approve`. */
  listed(raw: string): boolean {
    const url = URL.parse(raw);
    return url !== null && hostListed(this.autoApprove(), url);
  }

  /** True when a request to `raw` is certain to be refused, as far as that shows without asking DNS. */
  private refuses(raw: string): boolean {
    const url = URL.parse(raw);
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return true;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return !this.allow.names.has(host.toLowerCase()) && isIP(host) !== 0 && !this.reachable(host);
  }

  private reachable(address: string): boolean {
    return isPublic(address) || this.allow.ranges.check(address.replace(/%.*$/, ''), isIP(address) === 6 ? 'ipv6' : 'ipv4');
  }

  /** The URL, and the addresses it may connect to (none for allowed hosts: resolved normally). */
  private async vet(raw: string): Promise<{ url: URL; addresses?: string[] }> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new EgressError(`'${raw}' is not a valid URL`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new EgressError(`only http and https URLs are allowed, not '${url.protocol}'`);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!host) throw new EgressError('the URL has no host');
    if (this.allow.names.has(host.toLowerCase())) return { url };
    let addresses: string[];
    if (isIP(host)) addresses = [host];
    else {
      try {
        addresses = await this.resolve(host);
      } catch {
        throw new EgressError(`could not resolve host '${host}'`);
      }
      if (addresses.length === 0) throw new EgressError(`could not resolve host '${host}'`);
    }
    const bad = addresses.find((a) => !this.reachable(a));
    if (bad) throw new EgressError(`'${host}' resolves to a non-public address (${bad}) — refused. Add it to egress.allow_hosts to allow it.`);
    return { url, addresses };
  }

  private send(target: { url: URL; addresses?: string[] }, init: RequestInit): Promise<Response> {
    if (this.doFetch) return this.doFetch(target.url, init);
    return target.addresses ? this.pinned(target.url, init, target.addresses) : fetch(target.url, init);
  }

  /**
   * A fetch that follows redirects by hand, checking every hop. A redirect to another site gets
   * none of the caller's headers (they may hold keys), and data is never sent on to one. When
   * nobody approved the call (`approved: false`), it only follows redirects to listed sites.
   */
  async fetch(raw: string, given: RequestInit = {}, opts: { approved?: boolean } = {}): Promise<Response> {
    let init = given;
    let target = await this.vet(raw);
    for (let hop = 0; ; hop++) {
      const response = await this.send(target, { ...init, redirect: 'manual' });
      const location = response.headers.get('location');
      if (response.status < 300 || response.status >= 400 || !location) return response;
      if (hop >= this.maxRedirects) throw new EgressError(`too many redirects (more than ${this.maxRedirects})`);
      await response.body?.cancel();
      const to = new URL(location, target.url);
      if (opts.approved === false && !this.listed(to.toString())) throw new EgressError(`'${target.url.host}' redirects to '${to.host}', which was not approved. Call the tool with that address to ask for it.`);
      const next = await this.vet(to.toString());
      // 303: look at the answer over there, with a plain GET.
      if (response.status === 303 && init.method !== 'HEAD') init = { ...init, method: 'GET', body: null };
      if (!sameSite(target.url, next.url)) {
        if (init.body !== undefined && init.body !== null) throw new EgressError(`'${target.url.host}' redirects to another site ('${next.url.host}'), and data is not sent on to one`);
        const kept = new Headers(init.headers);
        for (const name of [...kept.keys()]) if (!HARMLESS_HEADERS.includes(name)) kept.delete(name);
        init = { ...init, headers: kept };
      }
      target = next;
    }
  }
}

/** The guard for tools, with the operator's `egress` settings. */
export function egressGuard(config: ConfigService, opts: Pick<EgressOptions, 'maxRedirects'> = {}): EgressGuard {
  return new EgressGuard({ ...opts, allowHosts: config.get<string[] | undefined>('egress.allow_hosts') ?? [], autoApprove: () => config.get<string[] | undefined>('egress.auto_approve') ?? [] });
}
