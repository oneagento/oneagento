import { isIP } from 'node:net';

export function isLoopback(host: string | undefined): boolean {
  if (!host) return false;
  const h = host.startsWith('::ffff:') ? host.slice(7) : host;
  if (isIP(h) === 4) return h.startsWith('127.');
  return h === '::1';
}

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** The name in a Host header, lower case and without the port. */
export function hostName(header: string | undefined): string {
  if (!header) return '';
  const h = header.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0] ?? '';
}

/** A Host header that names this computer itself, which no website can have as its own name. */
export function isLoopbackName(header: string | undefined): boolean {
  return LOOPBACK_NAMES.has(hostName(header));
}
