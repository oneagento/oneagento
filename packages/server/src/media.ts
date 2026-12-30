import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { CONFIG, SECRETS, meta, publicAddress } from '@oneagento/config';
import type { SchemaRegistry } from '@oneagento/config';
import { hasScope } from '@oneagento/contracts';
import { DIAGNOSTICS, token } from '@oneagento/kernel';
import type { ServiceContainer } from '@oneagento/kernel';
import { MEDIA, MediaQuotaError, MediaStore } from '@oneagento/store';
import type { MediaItem } from '@oneagento/store';
import { HttpProblem, notFound } from './http.ts';
import { MediaView } from './schemas.ts';
import type { HttpServer, RouteModule } from './http.ts';

export const MEDIA_LINK_SECRET = 'AGENTO_MEDIA_LINK_SECRET';

export function registerMediaSchema(registry: SchemaRegistry): void {
  registry.section(
    'media',
    z
      .object({
        max_upload_mb: z.number().positive().max(100).default(20).meta(meta({ description: 'Largest file someone may upload.' })),
        upload_types: z.array(z.string()).default(['image/*', 'audio/*', 'video/*', 'application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/json'])
          .meta(meta({ security: true, description: 'MIME types callers may upload; `type/*` matches a family.' })),
        link_ttl_seconds: z.number().int().min(60).max(7 * 86_400).default(3600).meta(meta({ description: 'How long a media link works.' })),
        retention_days: z.number().int().min(0).default(0).meta(meta({ description: 'Files older than this are deleted (checked every six hours). 0 = keep them until their conversation is deleted.' })),
        quota_mb_per_user: z.number().min(0).default(0).meta(meta({ description: 'What all the files one user has uploaded, been sent or sent to a bot may take, in MB; an upload past it is refused. 0 = no limit.' })),
        public_base_url: z.string().default('').meta(meta({ description: 'Address put in media links when it is not server.public_url. Empty = that one, else this server.' })),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator' })),
    'server',
  );
}

/** Types a browser shows in place. Anything else (HTML, SVG, scripts) is sent as a download so it cannot run on the API's origin. */
const INLINE = /^(image\/(png|jpeg|gif|webp)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|application\/pdf|text\/plain)$/;

export function typeAllowed(mime: string, allowed: readonly string[]): boolean {
  return allowed.some((a) => a === mime || (a.endsWith('/*') && mime.startsWith(a.slice(0, -1))));
}

/** Signs and checks `/media/{id}?token=<expiry>.<hmac>` links; the signature covers id and expiry, not the host. */
export class MediaLinks {
  private readonly services: ServiceContainer;
  private readonly http: () => HttpServer | undefined;
  /** Signs links while no secret can be stored; gone at the next start. */
  private temporary?: string;

  constructor(services: ServiceContainer, http: () => HttpServer | undefined) {
    this.services = services;
    this.http = http;
  }

  private secret(): string {
    const stored = this.services.get(SECRETS).ensure(MEDIA_LINK_SECRET);
    if (stored) return stored;
    if (!this.temporary) {
      this.temporary = randomBytes(32).toString('hex');
      this.services.tryGet(DIAGNOSTICS)?.for('media-links').degraded('links to files stop working when this process stops: the key that signs them could not be stored', {
        fix: { kind: 'env', path: MEDIA_LINK_SECRET, hint: `make the instance folder writable, or set ${MEDIA_LINK_SECRET} to a long random value (the same one on every replica)` },
      });
    }
    return this.temporary;
  }

  private sign(id: string, expiry: number): string {
    return createHmac('sha256', this.secret()).update(`${id}:${expiry}`).digest('hex');
  }

  token(id: string, now = Date.now()): string {
    const expiry = Math.floor(now / 1000) + this.services.get(CONFIG).get<number>('media.link_ttl_seconds');
    return `${expiry}.${this.sign(id, expiry)}`;
  }

  verify(id: string, token: string | undefined, now = Date.now()): boolean {
    const [exp, sig] = (token ?? '').split('.');
    if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) * 1000 < now) return false;
    const expected = Buffer.from(this.sign(id, Number(exp)), 'hex');
    const given = Buffer.from(sig, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** An absolute link: `media.public_base_url`, else `server.public_url`, else this server's own address. */
  url(id: string): string {
    const configured = this.services.get(CONFIG).get<string>('media.public_base_url').replace(/\/+$/, '') || publicAddress(this.services.get(CONFIG));
    let base = configured;
    if (!base) {
      const host = String(this.services.get(CONFIG).get('server.host'));
      const port = this.http()?.boundPort ?? Number(this.services.get(CONFIG).get('server.port'));
      const h = ['0.0.0.0', '::', ''].includes(host) ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
      base = `http://${h}:${port}`;
    }
    return `${base}/media/${encodeURIComponent(id)}?token=${this.token(id)}`;
  }
}

export const MEDIA_LINKS = token<MediaLinks>('media-links');

export const mediaView = (links: MediaLinks, m: MediaItem) => ({ ...MediaStore.part(m), sessionId: m.sessionId ?? null, turnId: m.turnId ?? null, direction: m.direction, createdAt: m.createdAt, url: links.url(m.id) });

export const mediaRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'GET', path: '/media/:id', public: 'signed, short-lived link (the token in the query is the credential)', surface: 'public', summary: 'The bytes of a stored file', produces: 'application/octet-stream',
    description: 'Images, audio, video, PDF and plain text are served inline; anything else as a download.', errors: [404],
    query: z.object({ token: z.string().optional() }),
    handler: async ({ params, query, reply }) => {
      const id = params.id ?? '';
      const media = services.get(MEDIA);
      const item = services.get(MEDIA_LINKS).verify(id, query.token) ? await media.get(id) : undefined;
      // A bad link and an unknown file look the same.
      if (!item) throw new HttpProblem(403, 'Forbidden', 'Invalid or expired media link.', { code: 'bad_link' });
      const bytes = await media.bytes(id);
      if (!bytes) throw notFound('the file is no longer stored');
      const inline = INLINE.test(item.mime);
      void reply
        .header('content-type', inline ? item.mime : 'application/octet-stream')
        .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename="${item.filename.replace(/[^\x20-\x7e]/g, '_')}"`)
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('cache-control', 'private, max-age=300');
      return reply.send(Buffer.from(bytes));
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/sessions/:sessionId/media', scope: 'chat:send', session: true, status: 201, bodyLimitBytes: 100 * 1024 * 1024,
    query: z.object({ filename: z.string().min(1).max(200), mime: z.string().max(120).optional() }),
    summary: 'Upload a file to attach to a message (raw bytes in the body)', consumes: 'application/octet-stream', errors: [413, 415], response: MediaView,
    description: 'Send the file as the request body with its own content type (anything except JSON). Attach it by sending a `media` content part with the returned `mediaId`.',
    handler: async ({ principal, session, query, req }) => {
      const config = services.get(CONFIG);
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) throw new HttpProblem(400, 'Bad Request', 'send the file as the request body (any content type except JSON)', { code: 'invalid' });
      if (body.length > config.get<number>('media.max_upload_mb') * 1024 * 1024) throw new HttpProblem(413, 'Payload Too Large', `files may be at most ${config.get<number>('media.max_upload_mb')} MB (media.max_upload_mb)`, { code: 'too_large' });
      const mime = (query.mime || String(req.headers['content-type'] ?? '')).split(';')[0]?.trim() || 'application/octet-stream';
      const guessed = mime === 'application/octet-stream' ? (await import('@oneagento/store')).guessMime(query.filename) : mime;
      if (!typeAllowed(guessed, config.get<string[]>('media.upload_types'))) throw new HttpProblem(415, 'Unsupported Media Type', `files of type ${guessed} are not accepted (media.upload_types)`, { code: 'type_not_allowed' });
      const owner = hasScope(principal, 'sessions:all') ? session.ownerUserId : principal.userId;
      let item: MediaItem;
      try {
        item = await services.get(MEDIA).put({ data: body, filename: query.filename, mime: guessed, ownerUserId: owner, sessionId: session.id, direction: 'inbound' });
      } catch (err) {
        if (err instanceof MediaQuotaError) throw new HttpProblem(413, 'Payload Too Large', err.message, { code: 'quota_exceeded' });
        throw err;
      }
      return mediaView(services.get(MEDIA_LINKS), item);
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/sessions/:sessionId/media', scope: 'sessions:own', session: true, summary: "The conversation's files, with fresh links", response: z.object({ media: z.array(MediaView) }),
    handler: async ({ session }) => ({ media: (await services.get(MEDIA).forSession(session.id, session.ownerUserId)).map((m) => mediaView(services.get(MEDIA_LINKS), m)) }),
  });
};
