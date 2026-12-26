import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { EgressGuard } from './egress.ts';
import type { Jail } from './jail.ts';

/**
 * File and URL input for the media plugins (image, audio, video): one copy of the helpers the
 * Python tools each carried (spec 07 D22). URLs go through the egress guard; paths through the
 * workspace jail, the same one the file tools use (D2).
 */

export const IMAGE_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.tiff': 'image/tiff', '.tif': 'image/tiff', '.svg': 'image/svg+xml',
};

export const AUDIO_TYPES: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.aiff': 'audio/aiff', '.aif': 'audio/aiff', '.wma': 'audio/x-ms-wma', '.webm': 'audio/webm', '.opus': 'audio/opus',
};

export const isUrl = (s: string) => /^https?:\/\//i.test(s.trim());

export interface MediaBytes {
  data: Uint8Array;
  mime: string;
  fileName: string;
  /** The URL or absolute path it came from. */
  source: string;
}

export interface FetchOptions {
  egress: EgressGuard;
  maxBytes: number;
  timeoutMs: number;
  /** Name used when the URL path has none (`image`, `audio`). */
  fallbackName: string;
  /** Whether a person approved the call (`ctx.approved`). Without that, redirects to sites that are not listed are not followed. */
  approved: boolean;
}

/** For a tool that takes a path or a link: whether it must ask before it opens `input`. */
export const linkAsks = (input: string, egress: EgressGuard): boolean => isUrl(input) && egress.asks(input.trim());

/** TCAT-060: a capped, egress-checked download. Errors read as the Python tools' did. */
export async function downloadMedia(url: string, opts: FetchOptions): Promise<{ data: Uint8Array; contentType: string; fileName: string }> {
  let response: Response;
  try {
    response = await opts.egress.fetch(url, { headers: { 'user-agent': 'agento' }, signal: AbortSignal.timeout(opts.timeoutMs) }, { approved: opts.approved });
  } catch (err) {
    if (err instanceof Error && err.name === 'EgressError') throw err;
    const reason = err instanceof Error ? (err.name === 'TimeoutError' ? `timed out after ${opts.timeoutMs / 1000} s` : (err.cause instanceof Error ? err.cause.message : err.message)) : String(err);
    throw new Error(`Cannot reach ${url}: ${reason}`, { cause: err });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status} fetching ${url}: ${response.statusText || 'error'}`);
  }
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > opts.maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`${url} is ${declared} bytes, over the ${opts.maxBytes}-byte limit.`);
  }
  // Read at most one byte past the cap, so a server that lies about its size is still caught.
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > opts.maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`${url} is over the ${opts.maxBytes}-byte limit.`);
    }
  }
  const data = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    data.set(c, at);
    at += c.byteLength;
  }
  const last = decodeURIComponent(new URL(response.url || url).pathname.split('/').filter(Boolean).pop() ?? '');
  return { data, contentType: (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '', fileName: last || opts.fallbackName };
}

/** TCAT-061: the type from the extension, then from the server's Content-Type. */
export function mimeFor(fileName: string, contentType: string, types: Readonly<Record<string, string>>, family: 'image' | 'audio'): string | undefined {
  const byExt = types[extname(fileName).toLowerCase()];
  if (byExt) return byExt;
  if (contentType.startsWith(`${family}/`)) return contentType;
  return undefined;
}

export interface MediaInputOptions extends FetchOptions {
  /** Needed for paths; without one only URLs are read. */
  jail?: Jail;
  cwd?: string;
  types: Readonly<Record<string, string>>;
  family: 'image' | 'audio';
}

/** A file from a URL or a workspace path, checked for type and size. */
export async function readMediaInput(input: string, opts: MediaInputOptions): Promise<MediaBytes> {
  const what = opts.family;
  if (isUrl(input)) {
    const got = await downloadMedia(input.trim(), opts);
    const mime = mimeFor(got.fileName, got.contentType, opts.types, opts.family);
    if (!mime) throw new Error(`Cannot determine ${what} format from URL. Content-Type: '${got.contentType}'`);
    return { data: got.data, mime, fileName: got.fileName, source: input.trim() };
  }
  if (!opts.jail) throw new Error(`'${input}' is not an http(s) URL.`);
  const file = opts.jail.resolve(input, { cwd: opts.cwd, label: what === 'image' ? 'image' : 'audio file' });
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`No such file: '${input}'`);
  const ext = extname(file).toLowerCase();
  const mime = opts.types[ext];
  if (!mime) throw new Error(`Unsupported format '${ext || '(none)'}'. Supported: [${Object.keys(opts.types).join(', ')}]`);
  const size = statSync(file).size;
  if (size > opts.maxBytes) throw new Error(`'${basename(file)}' is ${size} bytes, over the ${opts.maxBytes}-byte limit.`);
  return { data: new Uint8Array(await readFile(file)), mime, fileName: basename(file), source: file };
}
