import { isIP } from 'node:net';

/**
 * Whether a URL's host is on a list such as `egress.auto_approve`: a name or an address as written,
 * or `*.example.com` for everything below example.com (not example.com itself).
 */
export function hostListed(entries: readonly string[], url: URL): boolean {
  return entries.some((entry) => {
    const raw = entry.trim().toLowerCase();
    const below = raw.startsWith('*.');
    const name = below ? raw.slice(2) : raw;
    if (!name) return false;
    // The URL parser writes names (other scripts) and addresses the way they appear in `url`.
    const parsed = URL.parse(`http://${isIP(name) === 6 ? `[${name}]` : name}`);
    if (!parsed) return false;
    return below ? url.hostname.endsWith(`.${parsed.hostname}`) : url.hostname === parsed.hostname;
  });
}
