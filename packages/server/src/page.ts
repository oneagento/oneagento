import { createHash } from 'node:crypto';
import type { FastifyReply } from 'fastify';

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const CLOSE_SCRIPT = 'setTimeout(function(){window.close()},1500)';
const CLOSE_SCRIPT_HASH = `'sha256-${createHash('sha256').update(CLOSE_SCRIPT).digest('base64')}'`;

/** A small page for a browser that is signing in somewhere. Everything shown is escaped and nothing else may run. */
export function browserPage(reply: FastifyReply, status: number, title: string, message: string, close = false): FastifyReply {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title>`
    + '<style>body{font:15px system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#222}h1{font-size:1.2rem}</style></head>'
    + `<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${close ? `<script>${CLOSE_SCRIPT}</script>` : ''}</body></html>`;
  return reply
    .status(status)
    .header('content-security-policy', `default-src 'none'; style-src 'unsafe-inline'; script-src ${CLOSE_SCRIPT_HASH}; frame-ancestors 'none'; base-uri 'none'`)
    .header('referrer-policy', 'no-referrer')
    .type('text/html; charset=utf-8')
    .send(html);
}
