import type { IncomingMessage, Server } from 'node:http';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { hostName, httpContext, isLoopback, isLoopbackName, isSignInUnavailable } from '@oneagento/auth';
import type { AuthService } from '@oneagento/auth';
import { addressList, plainAddress } from '@oneagento/config';
import type { ConfigService } from '@oneagento/config';
import { hasScope, newId } from '@oneagento/contracts';
import type { Principal, Problem, Session } from '@oneagento/contracts';
import { METRICS, ServiceNotFoundError, describeError, registryKind } from '@oneagento/kernel';
import type { Diagnostics, FixHint, Logger, ManagedService, ServiceContainer } from '@oneagento/kernel';
import type { ConversationStore } from '@oneagento/store';
import { IdempotencyCache } from './idempotency.ts';

/** How long requests in flight may run on once the server is stopping. */
const DRAIN_MS = 2000;

/** An error that becomes an RFC 9457 `application/problem+json` response. */
export class HttpProblem extends Error {
  readonly status: number;
  readonly title: string;
  readonly code?: string;
  readonly errors?: Problem['errors'];
  /** Seconds until a retry can succeed; sent as `Retry-After` (429s). */
  readonly retryAfter?: number;
  constructor(status: number, title: string, detail?: string, extra: { code?: string; errors?: Problem['errors']; retryAfter?: number } = {}) {
    super(detail ?? title);
    this.name = 'HttpProblem';
    this.status = status;
    this.title = title;
    this.code = extra.code;
    this.errors = extra.errors;
    this.retryAfter = extra.retryAfter;
  }
  toJSON(): Problem {
    return { type: 'about:blank', title: this.title, status: this.status, ...(this.message !== this.title ? { detail: this.message } : {}), ...(this.code ? { code: this.code } : {}), ...(this.errors ? { errors: this.errors } : {}) };
  }
}

export const notFound = (what = 'Not found') => new HttpProblem(404, 'Not Found', what, { code: 'not_found' });

export interface RouteContext<B = unknown, Q = unknown> {
  /** The caller, on routes with a scope. */
  readonly principal: Principal;
  /**
   * For public routes that show more to known callers: who is calling, or undefined. Asked only here, because
   * a credential on a public route may be meant for the route alone, and looking it up may ask another system.
   */
  identify(): Promise<Principal | undefined>;
  body: B;
  query: Q;
  params: Record<string, string>;
  /** Set on routes declared with `session: true`: the session in the path, already checked for ownership. */
  session: Session;
  clientHost: string;
  /** The body exactly as received, on routes declared with `rawBody: true`. */
  rawBody?: Buffer;
  req: FastifyRequest;
  reply: FastifyReply;
  /** For routes that sign callers in themselves (A2A): who the caller turned out to be, for the access log. */
  signedInAs(principal: Principal): void;
}

/** Any signed-in caller, whatever their scopes. */
export const AUTHENTICATED = 'authenticated';

export interface RouteDef<B = unknown, Q = unknown> {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  /** The scope a caller needs. Exactly one of `scope` and `public` must be given. */
  scope?: string;
  /** Holders of this scope may call it too; the handler shows them only what is theirs. */
  orScope?: string;
  /** Why anyone may call this route without signing in. */
  public?: string;
  /** The path has `:sessionId`; the caller must own that session or hold `sessions:all`. */
  session?: boolean;
  body?: z.ZodType<B>;
  query?: z.ZodType<Q>;
  /** Keep the request's exact bytes as `rawBody` too (signature checks such as webhook HMAC). */
  rawBody?: boolean;
  /** Larger body allowed on this route (uploads). Default: `server.body_limit_kb`. */
  bodyLimitBytes?: number;
  /** Status for a successful answer. Default 200, or 204 when the handler returns nothing. */
  status?: number;
  summary?: string;
  /** Longer text for the API document. */
  description?: string;
  /** Shape of a successful JSON answer, for the API document; checked in tests (`server.validate_responses`). */
  response?: z.ZodType;
  /** A successful answer that is not JSON (`text/html`, `application/octet-stream`, …). */
  produces?: string;
  /** The request body is raw bytes of any type rather than JSON (uploads). */
  consumes?: string;
  /** Error statuses this route can answer besides the ones implied by its declaration (401/403/400/404). */
  errors?: number[];
  /** Left out of the API document (v1 compatibility routes and transport endpoints). Set by the router from the module name too. */
  hidden?: boolean;
  /** The route module that declared it (set by the router). */
  module?: string;
  /**
   * `public`: also served on the public listener (`server.public`) that a tunnel or proxy may
   * expose — peer protocols, OAuth callbacks, media links. Everything is on the operator listener.
   */
  surface?: 'public';
  /** The handler applies `Idempotency-Key` itself (message delivery dedupes in the engine); the router's replay cache stays out. */
  ownIdempotency?: boolean;
  handler(ctx: RouteContext<B, Q>): unknown;
}

/** Collects routes. Refuses one that says neither who may call it nor why it is public. */
export class Router {
  readonly routes: RouteDef[] = [];
  /** Name of the module whose routes are being added. */
  module?: string;

  add<B = unknown, Q = unknown>(def: RouteDef<B, Q>): void {
    if (Boolean(def.scope) === Boolean(def.public)) throw new Error(`route ${def.method} ${def.path} must declare exactly one of 'scope' and 'public'`);
    if (def.session && !def.path.includes(':sessionId')) throw new Error(`route ${def.method} ${def.path} is session-scoped but has no :sessionId`);
    if (this.routes.some((r) => r.method === def.method && r.path === def.path)) throw new Error(`route ${def.method} ${def.path} is defined twice`);
    this.routes.push({ ...(def as unknown as RouteDef), module: this.module });
  }
}

export type RouteModule = (router: Router, services: ServiceContainer) => void;

/** "Cannot tell who you are now" as an answer: 503, or 429 for an address that sent too many wrong credentials. */
export function signInProblem(err: unknown): unknown {
  if (!isSignInUnavailable(err)) return err;
  const { retryAfter, reason } = err;
  return reason === 'too_many'
    ? new HttpProblem(429, 'Too Many Requests', 'too many wrong credentials from this address; try again in a minute', { code: 'rate_limited', retryAfter })
    : new HttpProblem(503, 'Service Unavailable', 'your sign-in could not be checked just now; it may still be good, so keep it and try again in a moment', { code: 'sign_in_unavailable', retryAfter });
}

/** Extension point: any plugin can add HTTP routes. */
export const HTTP_ROUTES = registryKind<RouteModule>('http-routes');
/**
 * Public addresses this instance declares as its own (a webhook URL, a media link base): the
 * public listener accepts their host names without a server.allowed_hosts entry. Each entry
 * returns the current address, or '' when it has none.
 */
export const PUBLIC_ADDRESSES = registryKind<() => string>('public-addresses');

/** The host name of an https/http address, lower case; undefined when it is not one. */
export function hostOfUrl(url: string): string | undefined {
  if (!url.trim()) return undefined;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

export class PortInUseError extends Error {
  readonly port: number;
  constructor(port: number, host: string) {
    super(`port ${port} on ${host} is already in use`);
    this.name = 'PortInUseError';
    this.port = port;
  }
}

export interface HttpServerOptions {
  mode: 'desktop' | 'server';
  config: ConfigService;
  auth: AuthService;
  diagnostics: Diagnostics;
  services: ServiceContainer;
  logger: Logger;
  modules: () => { name: string; module: RouteModule }[];
  /** Check JSON answers against each route's `response` schema (tests and development). */
  validateResponses?: () => boolean;
  conversations: () => ConversationStore | undefined;
  /** How many following ports to try on a desktop when the port is taken. */
  shiftRange?: number;
  /** Host names of this instance's own public addresses (public listener only). */
  publicHosts?: () => string[];
  /** Security problems that keep this listener from starting; the returned error is thrown by `start`. */
  refuse?: () => Error | undefined;
  /** Attaches live connections (WebSocket) to the listening server; closed before the server stops. */
  attach?: (server: Server, http: HttpServer) => { close(): Promise<void> };
  /** `public`: the second listener (`server.public.*`), serving only routes marked `surface: 'public'`. */
  surface?: 'operator' | 'public';
}

/** How long a settings request waits for the database, which the settings in memory do not need. */
const SETTINGS_WAIT_MS = 2000;

/** Waits for `work`, but not longer than `ms`, and not for its failure (whoever does the work reports it). */
async function atMost(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work.catch(() => undefined), new Promise((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}

/** Answers that are data, not pages: nothing may run, load or frame them. Pages and media set their own. */
const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'no-referrer',
};

function zodErrors(error: z.ZodError): NonNullable<Problem['errors']> {
  return error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

/**
 * The operator HTTP listener.
 *
 * Port policy: a desktop moves to the next free port and says so; a server refuses to start
 * on a busy port, because whatever probes it expects the configured port.
 */
export class HttpServer implements ManagedService {
  readonly name: string;
  readonly critical: boolean;
  private app?: FastifyInstance;
  private attached?: { close(): Promise<void> };
  private readonly opts: HttpServerOptions;
  private readonly idempotency = new IdempotencyCache();
  boundPort?: number;
  routes: RouteDef[] = [];

  constructor(opts: HttpServerOptions) {
    this.opts = opts;
    this.name = opts.surface === 'public' ? 'http-public' : 'http';
    // The public listener is optional: if it cannot start, the operator API still works.
    this.critical = opts.surface !== 'public';
  }

  private get isPublic(): boolean {
    return this.opts.surface === 'public';
  }

  private proxies?: { key: string; trusted: (address: string) => boolean };

  /**
   * The caller's address. The socket's peer, unless that peer is one of `server.trusted_proxies`:
   * then X-Forwarded-For is read from the right, skipping trusted hops, and the first address a
   * trusted proxy vouches for is the client (spec 12 SEC-V10, spec 11 D15). Earlier entries are
   * whatever the client wrote and are never believed.
   */
  clientAddress(req: Pick<IncomingMessage, 'socket' | 'headers'>): string {
    const peer = plainAddress(req.socket.remoteAddress ?? '');
    const entries = this.opts.config.get<string[]>('server.trusted_proxies');
    if (!entries.length) return peer;
    const key = entries.join(',');
    if (this.proxies?.key !== key) this.proxies = { key, trusted: addressList(entries) };
    const { trusted } = this.proxies;
    if (!trusted(peer)) return peer;
    const header = req.headers['x-forwarded-for'];
    const hops = (Array.isArray(header) ? header.join(',') : (header ?? '')).split(',').map((h) => plainAddress(h)).filter(Boolean);
    let client = peer;
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = hops[i] as string;
      if (!isIP(hop)) break; // a hop that is not an address ends what can be believed
      client = hop;
      if (!trusted(hop)) break;
    }
    return client;
  }

  /**
   * The one Host/Origin guard for REST, MCP and WebSocket upgrades, run before sign-in:
   * a foreign Host is 421 (the request was not meant for this server),
   * a foreign Origin 403.
   */
  refusal(headers: IncomingMessage['headers']): HttpProblem | undefined {
    if (!this.hostAllowed(headers.host)) return new HttpProblem(421, 'Misdirected Request', 'this Host name is not accepted here; add it to server.allowed_hosts', { code: 'host_not_allowed' });
    if (!this.originAllowed(headers.origin, headers.host)) return new HttpProblem(403, 'Forbidden', 'this web origin is not allowed; add it to server.cors_allow_origins', { code: 'origin_not_allowed' });
    return undefined;
  }

  /**
   * Same-origin, the agent's own public address, or listed in `server.cors_allow_origins`. Requests without an Origin are not
   * from a browser page. The public address counts by itself because a gateway may call the agent by another Host name.
   */
  originAllowed(origin: string | undefined, host: string | undefined): boolean {
    if (!origin) return true;
    const allowed = this.opts.config.get<string[]>('server.cors_allow_origins');
    if (allowed.includes(origin) || allowed.includes('*')) return true;
    if (origin === URL.parse(this.opts.config.get<string>('server.public_url'))?.origin) return true;
    try {
      return new URL(origin).host.toLowerCase() === (host ?? '').toLowerCase();
    } catch {
      return false;
    }
  }

  /** Stops DNS rebinding: a page on another site that resolves its own name to this machine sends that name as Host. */
  hostAllowed(host: string | undefined): boolean {
    const extra = this.opts.config.get<string[]>('server.allowed_hosts').map((h) => h.toLowerCase());
    const name = hostName(host);
    if (isLoopbackName(host) || extra.includes(name) || extra.includes('*')) return true;
    // The public listener is what a tunnel exposes: the addresses the instance gives out as its own are its names.
    // Named by the operator as its own address, which no other website can have.
    if (name === hostOfUrl(this.opts.config.get<string>('server.public_url'))) return true;
    if (this.isPublic && this.opts.publicHosts?.().includes(name)) return true;
    // Bound beyond loopback with no list: the operator has not said which names are theirs, so any is accepted.
    return !isLoopback(this.bindHost()) && this.bindHost() !== 'localhost' && extra.length === 0;
  }

  private bindHost(): string {
    return String(this.opts.config.get(this.isPublic ? 'server.public.host' : 'server.host'));
  }

  build(): FastifyInstance {
    const { config, auth, logger } = this.opts;
    const app = Fastify({
      logger: false, bodyLimit: Number(config.get('server.body_limit_kb')) * 1024, forceCloseConnections: 'idle',
      // A caller's own id is kept when it is a sane token, so a request can be followed across systems.
      requestIdHeader: false,
      genReqId: (req) => {
        const given = req.headers['x-request-id'];
        return typeof given === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(given) ? given : newId('req');
      },
    });
    const principals = new WeakMap<FastifyRequest, Promise<Principal | undefined>>();
    const callerOf = (req: FastifyRequest) => {
      let p = principals.get(req);
      if (!p) principals.set(req, (p = auth.authenticate(httpContext(req.headers, this.clientAddress(req))).catch((err: unknown) => Promise.reject(signInProblem(err)))));
      return p;
    };

    const started = new WeakMap<FastifyRequest, number>();
    app.addHook('onRequest', async (req, reply) => {
      started.set(req, performance.now());
      reply.header('x-request-id', req.id);
      reply.headers(SECURITY_HEADERS);
      // Before any sign-in work: one address cannot keep the server busy.
      const perMinute = Number(config.get('server.requests_per_minute_per_address'));
      if (perMinute > 0 && !(await auth.limiter.allow(`http:${this.clientAddress(req)}`, perMinute, Date.now()))) {
        throw new HttpProblem(429, 'Too Many Requests', 'too many requests from this address; try again in a minute', { code: 'rate_limited', retryAfter: 60 });
      }
      const refused = this.refusal(req.headers);
      if (refused) throw refused;
      const origin = req.headers.origin;
      if (origin) {
        reply.header('access-control-allow-origin', origin).header('vary', 'Origin');
        if (req.method === 'OPTIONS') {
          return reply
            .header('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE')
            .header('access-control-allow-headers', req.headers['access-control-request-headers'] ?? 'authorization, content-type')
            .header('access-control-max-age', '600')
            .status(204)
            .send();
        }
      }
    });

    // Uploads arrive as raw bytes with their own content type; JSON keeps its parser.
    app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    app.setNotFoundHandler(() => {
      throw notFound('no such route');
    });
    app.addHook('onResponse', async (req, reply) => {
      const begun = started.get(req);
      const caller = await principals.get(req)?.catch(() => undefined);
      const line = {
        requestId: req.id, method: req.method, path: req.url.split('?')[0], status: reply.statusCode,
        ms: begun === undefined ? undefined : Math.round(performance.now() - begun), principal: caller?.id ?? null, address: this.clientAddress(req),
      };
      // The route's template, never the path: ids in it would make a new series each. A stream's length says nothing about speed.
      const labels = { method: req.method, route: req.routeOptions.url ?? 'none', status: reply.statusCode };
      const metrics = this.opts.services.tryGet(METRICS);
      metrics?.count('agento_http_requests_total', 'HTTP requests answered.', labels);
      if (begun !== undefined && !String(reply.getHeader('content-type') ?? '').startsWith('text/event-stream')) {
        metrics?.observe('agento_http_request_duration_seconds', 'From the request to the last byte of the answer.', (performance.now() - begun) / 1000, { method: req.method, route: labels.route });
      }
      // Servers keep an access log; a desktop only at debug level.
      if (this.opts.mode === 'server') logger.info('http request', line);
      else logger.debug('http request', line);
    });
    app.setErrorHandler((err: unknown, req, reply) => {
      let problem: HttpProblem;
      if (err instanceof HttpProblem) problem = err;
      else if (err instanceof ServiceNotFoundError) problem = new HttpProblem(503, 'Service Unavailable', 'this part of the system is not available; see /health', { code: 'unavailable' });
      else {
        const status = (err as { statusCode?: number }).statusCode;
        if (status && status >= 400 && status < 500) problem = new HttpProblem(status, status === 413 ? 'Payload Too Large' : 'Bad Request', describeError(err), { code: 'bad_request' });
        else {
          logger.error('request failed', { requestId: req.id, method: req.method, path: req.url.split('?')[0], error: describeError(err) });
          problem = new HttpProblem(500, 'Internal Server Error', undefined, { code: 'internal' });
        }
      }
      if (problem.status === 401) reply.header('www-authenticate', 'Bearer');
      if (problem.retryAfter !== undefined) reply.header('retry-after', String(Math.max(1, Math.ceil(problem.retryAfter))));
      return reply.status(problem.status).type('application/problem+json').send(JSON.stringify(problem.toJSON()));
    });

    const rawBodies = new WeakMap<FastifyRequest, Buffer>();
    const router = new Router();
    for (const { name, module } of this.opts.modules()) {
      router.module = name;
      module(router, this.opts.services);
    }
    router.module = undefined;
    this.routes = this.isPublic ? router.routes.filter((r) => r.surface === 'public') : router.routes;

    // A text file is a file too; elsewhere (webhooks) text stays text.
    const uploads = new Set(router.routes.filter((r) => r.consumes === 'application/octet-stream').map((r) => r.path));
    app.removeContentTypeParser('text/plain');
    app.addContentTypeParser('text/plain', { parseAs: 'buffer' }, (req, body, done) => done(null, uploads.has(req.routeOptions.url ?? '') ? body : body.toString()));
    for (const def of router.routes) {
      if (this.isPublic && def.surface !== 'public') continue;
      app.route({
        method: def.method,
        url: def.path,
        ...(def.bodyLimitBytes ? { bodyLimit: def.bodyLimitBytes } : {}),
        ...(def.rawBody
          ? {
              // Reads the body once, keeps the bytes, and hands the same bytes on to the parser.
              preParsing: async (req: FastifyRequest, _reply: FastifyReply, payload: NodeJS.ReadableStream) => {
                const limit = def.bodyLimitBytes ?? Number(config.get('server.body_limit_kb')) * 1024;
                const chunks: Buffer[] = [];
                let size = 0;
                for await (const chunk of payload as AsyncIterable<Buffer | string>) {
                  const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
                  size += b.length;
                  if (size > limit) throw new HttpProblem(413, 'Payload Too Large', `the body may be at most ${Math.round(limit / 1024)} KB`, { code: 'too_large' });
                  chunks.push(b);
                }
                const raw = Buffer.concat(chunks);
                rawBodies.set(req, raw);
                const stream = Readable.from([raw]) as Readable & { receivedEncodedLength?: number };
                stream.receivedEncodedLength = raw.length;
                return stream;
              },
            }
          : {}),
        handler: async (req, reply) => {
          const caller = def.scope ? await callerOf(req) : undefined;
          if (def.scope) {
            if (!caller) throw new HttpProblem(401, 'Unauthorized', 'missing or invalid credential; send the admin token (state/admin-token in the instance folder), an API key or a device token as `Authorization: Bearer …`', { code: 'unauthenticated' });
            // A session route also admits `sessions:all` holders; ownership is checked below either way.
            if (def.scope !== AUTHENTICATED && !hasScope(caller, def.scope) && !(def.orScope && hasScope(caller, def.orScope)) && !(def.session && hasScope(caller, 'sessions:all'))) throw new HttpProblem(403, 'Forbidden', `this credential does not allow '${def.scope}'`, { code: 'forbidden' });
          }
          const params = (req.params ?? {}) as Record<string, string>;
          let session: Session | undefined;
          if (def.session) {
            const store = this.opts.conversations();
            if (!store) throw new HttpProblem(503, 'Service Unavailable', 'conversations are not available', { code: 'unavailable' });
            const id = params.sessionId ?? '';
            session = caller && hasScope(caller, 'sessions:all') ? await store.getSession(id) : caller ? await store.getOwnedSession(id, caller.userId) : undefined;
            // Someone else's session looks the same as one that does not exist.
            if (!session) throw notFound('no such session');
          }
          const parse = <T>(schema: z.ZodType<T> | undefined, value: unknown, where: string): T => {
            if (!schema) return value as T;
            const r = schema.safeParse(value ?? {});
            if (!r.success) throw new HttpProblem(400, 'Bad Request', `invalid ${where}`, { code: 'invalid', errors: zodErrors(r.error) });
            return r.data;
          };
          const ctx: RouteContext = {
            get principal() {
              if (!caller) throw new HttpProblem(401, 'Unauthorized', 'sign in to use this', { code: 'unauthenticated' });
              return caller;
            },
            identify: () => callerOf(req),
            body: parse(def.body, req.body, 'request body'),
            query: parse(def.query, req.query, 'query'),
            params,
            session: session as Session,
            clientHost: this.clientAddress(req),
            ...(rawBodies.has(req) ? { rawBody: rawBodies.get(req) } : {}),
            req,
            reply,
            signedInAs: (p) => void principals.set(req, Promise.resolve(p)),
          };
          // A retried creating request gets the first answer again.
          const header = def.method === 'POST' && !def.ownIdempotency ? req.headers['idempotency-key'] : undefined;
          const idem = typeof header === 'string' && header ? { scope: `${caller?.id ?? req.socket.remoteAddress ?? ''}\n${def.method} ${req.url.split('?')[0]}`, key: header } : undefined;
          if (idem) {
            const replay = this.idempotency.begin(idem.scope, idem.key, req.body);
            if (replay) {
              reply.header('idempotent-replayed', 'true').status(replay.status);
              return replay.answer === undefined ? reply.send() : reply.type('application/json').send(replay.answer);
            }
          }
          try {
            // Several copies may share the settings: show and change them as they are now, and answer once a change is stored.
            const settings = typeof def.scope === 'string' && def.scope.startsWith('config:');
            if (settings) await atMost(SETTINGS_WAIT_MS, this.opts.config.sync());
            const result = await def.handler(ctx);
            if (settings && def.method !== 'GET') await atMost(SETTINGS_WAIT_MS, this.opts.config.saved());
            if (reply.sent) {
              if (idem) this.idempotency.abandon(idem.scope, idem.key);
              return reply;
            }
            if (result === undefined) {
              if (idem) this.idempotency.finish(idem.scope, idem.key, def.status ?? 204);
              return reply.status(def.status ?? 204).send();
            }
            if (def.response && this.opts.validateResponses?.()) {
              const checked = def.response.safeParse(result);
              if (!checked.success) {
                logger.error('answer does not match its declared shape', { method: def.method, path: def.path, errors: zodErrors(checked.error) });
                throw new HttpProblem(500, 'Internal Server Error', `the answer of ${def.method} ${def.path} does not match its declared shape: ${zodErrors(checked.error).map((e) => `${e.path || '(root)'}: ${e.message}`).join('; ')}`, { code: 'response_shape' });
              }
            }
            // A handler may have set its own status (202 for queued work, 503 for not ready).
            const status = def.status ?? reply.statusCode;
            const answer = JSON.stringify(result);
            if (idem) {
              if (status < 300) this.idempotency.finish(idem.scope, idem.key, status, answer);
              else this.idempotency.abandon(idem.scope, idem.key);
            }
            return reply.status(status).type('application/json').send(answer);
          } catch (err) {
            if (idem) this.idempotency.abandon(idem.scope, idem.key);
            throw err;
          }
        },
      });
    }
    return app;
  }

  async start(): Promise<void> {
    const { config, mode, diagnostics } = this.opts;
    const refused = this.opts.refuse?.();
    if (refused) throw refused;
    const host = this.bindHost();
    const port = Number(config.get(this.isPublic ? 'server.public.port' : 'server.port'));
    const attempts = mode === 'desktop' ? (this.opts.shiftRange ?? 20) : 0;
    for (let offset = 0; ; offset++) {
      const app = this.build();
      try {
        await app.listen({ host, port: port + offset });
        this.app = app;
        this.boundPort = port + offset;
        this.attached = this.opts.attach?.(app.server, this);
        if (offset > 0) {
          diagnostics.for('http:port').degraded(`port ${port} was busy; listening on ${this.boundPort} instead`, {
            fix: { kind: 'config', path: 'server.port', hint: `free port ${port} or set server.port to ${this.boundPort}` },
          });
        } else diagnostics.clear('http:port');
        return;
      } catch (err) {
        await app.close().catch(() => undefined);
        if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
        if (offset >= attempts || port + offset >= 65535) throw new PortInUseError(port + offset, host);
      }
    }
  }

  /**
   * Drains: live connections are told and closed, new connections refused,
   * idle keep-alive sockets dropped, and requests in flight may finish for up to DRAIN_MS
   * before whatever is left is cut, inside the shutdown budget.
   */
  async stop(): Promise<void> {
    const app = this.app;
    this.app = undefined;
    await this.attached?.close();
    this.attached = undefined;
    if (!app) return;
    const cut = setTimeout(() => app.server.closeAllConnections(), DRAIN_MS);
    try {
      await app.close();
    } finally {
      clearTimeout(cut);
    }
  }

  fixHint(err: unknown): FixHint | undefined {
    if (err instanceof PortInUseError) return { kind: 'config', path: 'server.port', hint: `port ${err.port} is in use; stop the other program or change server.port` };
    if (err instanceof Error && err.name === 'PostureError') return { kind: 'config', path: 'security.accept_risks', hint: 'fix the listed problems (run `agento security check`), or accept them by code in security.accept_risks' };
    return undefined;
  }
}
