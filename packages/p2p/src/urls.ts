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

/**
 * `address` leads to the agent at `of`: the same host and port (default 80 for http/ws, 443 otherwise), at its path or
 * below. Two local agents on two ports differ, and so do two agents behind one gateway, each under a path of its own.
 */
export function sameEndpoint(address: string | undefined | null, of: string | undefined | null): boolean {
  const x = address ? parse(address) : undefined;
  const y = of ? parse(of) : undefined;
  if (!x || !y) return false;
  const end = (u: URL) => `${u.hostname}:${u.port || (u.protocol === 'http:' || u.protocol === 'ws:' ? '80' : '443')}`;
  const path = (u: URL) => `${u.pathname.replace(/\/+$/, '')}/`;
  return end(x) === end(y) && path(x).startsWith(path(y));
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
