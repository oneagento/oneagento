import { EgressGuard } from '@oneagento/tools-core';

/** Python's texts (NET-506), so operators of both see the same thing. */
export const SELF_CONNECT_URL_MESSAGE = "That's this agent's own P2P URL — an agent can't connect to itself. Use the other agent's URL instead.";
export const SELF_CONNECT_ID_MESSAGE = "That address belongs to this agent itself (same agent_id) — an agent can't connect to itself. Use the other agent's URL instead.";
export const SELF_CONNECT_CODE_MESSAGE = "That's this agent's own connection code — send it to the other agent's operator instead of pasting it back in here.";

export class PeerUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PeerUrlError';
  }
}

const parse = (raw: string): URL | undefined => {
  const u = raw.trim();
  try {
    return new URL(u.includes('://') ? u : `https://${u}`);
  } catch {
    return undefined;
  }
};

/** Both point at the same host, whatever the scheme, case, port or path (NET-506). */
export function sameHost(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  const x = parse(a)?.hostname;
  return Boolean(x) && x === parse(b)?.hostname;
}

/** Same host and port (default 80 for http/ws, 443 otherwise): two local agents on two ports differ. */
export function sameEndpoint(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  const end = (u: URL | undefined) => (u ? `${u.hostname}:${u.port || (u.protocol === 'http:' || u.protocol === 'ws:' ? '80' : '443')}` : undefined);
  const x = end(parse(a));
  return Boolean(x) && x === end(parse(b));
}

/** A peer address without its trailing slashes. */
export const trimUrl = (url: string): string => url.trim().replace(/\/+$/, '');

/**
 * NET-505 with the D15 fix: a peer address must be https (http only for hosts in
 * `egress.allow_hosts`, for local testing), with a pure-ASCII host whose every address is
 * public. The answer carries the addresses to connect to, so the name is not resolved again.
 */
export async function checkPeerUrl(raw: string, allowHosts: readonly string[], resolve?: (host: string) => Promise<string[]>): Promise<{ url: URL; addresses?: string[] }> {
  let url: URL;
  try {
    url = new URL(trimUrl(raw));
  } catch {
    throw new PeerUrlError(`'${raw}' is not a valid URL.`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const local = allowHosts.map((h) => h.toLowerCase()).includes(host);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new PeerUrlError(`Peer URLs must use https, not '${url.protocol.replace(/:$/, '')}'.`);
  if (!host) throw new PeerUrlError('The URL has no host.');
  // The WHATWG parser turns look-alike punctuation into punycode; Python refused non-ASCII hosts.
  if (/[^\x21-\x7e]/.test(raw.trim().split('/')[2] ?? '')) throw new PeerUrlError('The host contains characters that are not plain ASCII (look-alike punctuation?). Type the address again.');
  try {
    return await new EgressGuard({ allowHosts: [...allowHosts], ...(resolve ? { resolve } : {}) }).target(url.toString());
  } catch (err) {
    throw new PeerUrlError(err instanceof Error ? err.message : String(err));
  }
}
