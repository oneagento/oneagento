import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};
/** Kinds that are already compressed. */
const PACKED = new Set(['.png', '.ico', '.woff2']);
const pack = promisify(gzip);

/** The mark in index.html that tells the page which server it talks to; empty in a page hosted elsewhere. */
const SERVER_MARK = '<meta name="agento-server" content="" />';

/**
 * Only what the page needs: its own scripts, styles and fonts, and its own server. Text a model wrote
 * is shown in this page, so nothing in it may load from, or report to, another address.
 * Inline style attributes are how the page's components set sizes and colours.
 */
export const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

export interface PageFile {
  type: string;
  /** Its name holds a checksum of its content, so a browser may keep it for good. */
  lasting: boolean;
  body: Buffer;
  /** The body as gzip, or undefined when that does not make it smaller. */
  packed(): Promise<Buffer | undefined>;
}

/**
 * Reads the built pages into memory. Requests are looked up by name in this list and never become
 * a path on the disk. Returns undefined when there is no index.html (the pages were not built).
 */
export function readPages(folder: string): Map<string, PageFile> | undefined {
  if (!existsSync(join(folder, 'index.html'))) return undefined;
  const files = new Map<string, PageFile>();
  const walk = (inside: string) => {
    for (const e of readdirSync(join(folder, inside), { withFileTypes: true })) {
      const name = inside ? `${inside}/${e.name}` : e.name;
      if (e.isDirectory()) walk(name);
      else if (e.isFile()) {
        let body = readFileSync(join(folder, name));
        if (name === 'index.html') body = Buffer.from(body.toString('utf8').replace(SERVER_MARK, SERVER_MARK.replace('content=""', 'content="self"')));
        const ext = extname(name);
        let gz: Promise<Buffer | undefined> | undefined;
        files.set(name, {
          type: TYPES[ext] ?? 'application/octet-stream',
          lasting: name.startsWith('assets/'),
          body,
          packed: () => (gz ??= PACKED.has(ext) ? Promise.resolve(undefined) : pack(body).then((b) => (b.length < body.length ? b : undefined))),
        });
      }
    }
  };
  walk('');
  return files;
}
