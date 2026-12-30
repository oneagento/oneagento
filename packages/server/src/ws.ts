import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { httpContext, isSignInUnavailable } from '@oneagento/auth';
import type { AuthContext, AuthService } from '@oneagento/auth';
import { ContentPartInput, hasScope, newId } from '@oneagento/contracts';
import type { EngineEvent, Principal, Problem } from '@oneagento/contracts';
import { APPROVALS, ENGINE, EVENT_BUS, HUB, PAGE_SECRETS } from '@oneagento/engine';
import { describeError, registryKind } from '@oneagento/kernel';
import type { Logger, ServiceContainer } from '@oneagento/kernel';
import { CONVERSATIONS } from '@oneagento/store';
import { HttpProblem, notFound, signInProblem } from './http.ts';
import type { HttpServer } from './http.ts';
import { translate } from './routes/sessions.ts';
import type { LiveConnections } from './live.ts';
import { PRESENCE } from './presence.ts';

export const WS_PATH = '/api/v2/ws';
export const WS_PROTOCOL = 'agento.v2';

/** Close codes in the application range. */
export const WS_CLOSE = { unauthorized: 4401, tooSlow: 4408, goingAway: 1001, tryAgainLater: 1013 } as const;
/** Said when nobody can tell now whether the credential is good. Not 4401: the client should keep it. */
export const SIGN_IN_UNAVAILABLE = 'sign-in could not be checked; try again';

const id = z.union([z.string().max(100), z.number()]).optional();
/** What would be headers over HTTP: tokens for tools (`mcp.clients[].auth.from`). A browser cannot set headers on a WebSocket. */
const headers = z.record(z.string().max(100), z.string().max(8192)).optional().describe('Tokens for tools, by the header name they have over HTTP (mcp.clients[].auth.from). Not stored.');

/** What a client may send. `id` is echoed on the `ack` or `error` that answers the frame. */
export const ClientFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auth'), id, token: z.string().min(1) }),
  z.object({ type: z.literal('subscribe'), id, sessionId: z.string().min(1), since: z.number().int().min(0).optional() }),
  z.object({ type: z.literal('unsubscribe'), id, sessionId: z.string().min(1) }),
  z.object({
    type: z.literal('message'), id, sessionId: z.string().optional(), agent: z.string().optional(),
    text: z.string().min(1).optional(), content: z.array(ContentPartInput).min(1).optional(), idempotencyKey: z.string().max(200).optional(), headers,
  }),
  z.object({ type: z.literal('approve'), id, approvalId: z.string().min(1), decision: z.enum(['approve_once', 'approve_session', 'deny']), headers }),
  z.object({ type: z.literal('cancel'), id, sessionId: z.string().min(1) }),
  /** Receive your own alerts (`notification.created`) on this connection, whichever conversation they come from. */
  z.object({ type: z.literal('alerts'), id, on: z.boolean().default(true) }),
  z.object({ type: z.literal('ping'), id }),
  /** Opt in to flow control: at most `window` event frames may be unacknowledged; more wait on the server. */
  z.object({ type: z.literal('flow'), id, window: z.number().int().min(1).max(10_000) }),
  /** With flow control: every event frame up to number `upTo` (the `n` on event frames) was handled. */
  z.object({ type: z.literal('ack'), upTo: z.number().int().min(0) }),
]);
export type ClientFrame = z.infer<typeof ClientFrame>;

export type ServerFrame =
  | { type: 'ready'; protocol: string; connectionId: string; principal: { id: string; kind: string; userId: string; role: string; scopes: string[] } }
  | { type: 'snapshot'; id?: string | number; sessionId: string; session: unknown; lastSeq: number; truncated: boolean }
  | { type: 'event'; event: EngineEvent; n?: number }
  | { type: 'ack'; id?: string | number; [key: string]: unknown }
  | { type: 'error'; id?: string | number; problem: Problem }
  | { type: 'pong'; id?: string | number }
  | { type: 'server_shutdown'; reason: string };

export interface WsOptions {
  http: HttpServer;
  auth: AuthService;
  services: ServiceContainer;
  logger: Logger;
  /** How long a connection may stay open without signing in. Default 10 s. */
  authTimeoutMs?: number;
  /** A client this far behind is dropped rather than buffered without bound. Default 8 MB. */
  maxBufferedBytes?: number;
  /** With flow control: how many unacknowledged event frames are held before the client is dropped. Default 10000. */
  maxHeldFrames?: number;
  /** Closes connections whose credential is revoked. */
  live?: LiveConnections;
}

interface Subscription {
  lastSeq: number;
  /** While stored events are being replayed, live ones wait here so order is kept. */
  holding?: EngineEvent[];
}

class Connection {
  readonly id = newId('con');
  private principal?: Principal;
  private readonly subs = new Map<string, Subscription>();
  private sending = 0;
  private early: EngineEvent[] = [];
  private readonly unsubscribeBus: () => void;
  private authTimer?: NodeJS.Timeout;
  private queue: Promise<void> = Promise.resolve();
  private forget?: () => void;
  /** Opted in with an `alerts` frame. */
  private alerts = false;
  private readonly watching = new Map<string, () => void>();

  private readonly ws: WebSocket;
  private readonly req: IncomingMessage;
  private readonly opts: WsOptions;

  constructor(ws: WebSocket, req: IncomingMessage, opts: WsOptions, principal: Principal | undefined, context: AuthContext) {
    this.ws = ws;
    this.req = req;
    this.opts = opts;
    // Remote too: a client may watch a conversation another replica is running.
    this.unsubscribeBus = opts.services.get(EVENT_BUS).subscribeAll((e) => this.onEvent(e), { remote: true });
    if (principal) this.signedIn(principal, context);
    else {
      this.authTimer = setTimeout(() => ws.close(WS_CLOSE.unauthorized, 'sign-in timed out'), opts.authTimeoutMs ?? 10_000);
      this.authTimer.unref();
    }
    // Frames are handled one at a time so answers come back in the order they were asked.
    ws.on('message', (data, isBinary) => {
      this.queue = this.queue.then(() => this.onFrame(isBinary ? undefined : String(data)));
    });
    ws.on('close', () => this.dispose());
    ws.on('error', () => this.dispose());
  }

  private dispose(): void {
    clearTimeout(this.authTimer);
    this.forget?.();
    this.forget = undefined;
    for (const leave of this.watching.values()) leave();
    this.watching.clear();
    this.unsubscribeBus();
    this.subs.clear();
  }

  /** Flow control (opt-in): frames numbered, at most `window` unacknowledged, the rest held here. */
  private flow?: { window: number; sent: number; acked: number; held: ServerFrame[] };

  private send(frame: ServerFrame): void {
    if (this.ws.readyState !== this.ws.OPEN) return;
    if (this.flow && frame.type === 'event') {
      const f = this.flow;
      if (f.sent - f.acked >= f.window || f.held.length) {
        // A client that never acknowledges cannot make the server hold everything.
        if (f.held.length >= (this.opts.maxHeldFrames ?? 10_000)) {
          this.ws.close(WS_CLOSE.tooSlow, 'client stopped acknowledging events');
          return;
        }
        f.held.push(frame);
        return;
      }
      return this.transmit(this.number(frame));
    }
    this.transmit(frame);
  }

  private number(frame: ServerFrame): ServerFrame {
    const f = this.flow as NonNullable<typeof this.flow>;
    f.sent++;
    return { ...frame, n: f.sent } as ServerFrame;
  }

  private transmit(frame: ServerFrame): void {
    if (this.ws.readyState !== this.ws.OPEN) return;
    if (this.ws.bufferedAmount > (this.opts.maxBufferedBytes ?? 8 * 1024 * 1024)) {
      this.ws.close(WS_CLOSE.tooSlow, 'client is not reading fast enough');
      return;
    }
    this.ws.send(JSON.stringify(frame));
  }

  /** Announces this connection as following a conversation (presence). */
  private watch(sessionId: string): void {
    if (this.watching.has(sessionId)) return;
    const presence = this.opts.services.tryGet(PRESENCE);
    if (presence) this.watching.set(sessionId, presence.attach(sessionId, this.id, 'ws'));
  }

  private signedIn(principal: Principal, context: AuthContext): void {
    clearTimeout(this.authTimer);
    this.principal = principal;
    this.forget = this.opts.live?.add({ context, principalId: principal.id, close: (reason) => this.ws.close(WS_CLOSE.unauthorized, reason.slice(0, 120)) });
    this.send({ type: 'ready', protocol: WS_PROTOCOL, connectionId: this.id, principal: { id: principal.id, kind: principal.kind, userId: principal.userId, role: principal.role, scopes: principal.scopes } });
  }

  private onEvent(e: EngineEvent): void {
    if (e.type === 'notification.created') {
      // Alerts are for a person, not for whoever may read the conversation.
      if (this.alerts && e.payload.userId === this.principal?.userId) this.send({ type: 'event', event: e });
      return;
    }
    const sub = this.subs.get(e.sessionId);
    if (!sub) {
      // A message is on its way in: its new session is not known yet, so keep what happens meanwhile.
      if (this.sending > 0 && this.early.length < 2000) this.early.push(e);
      return;
    }
    if (sub.holding) sub.holding.push(e);
    else this.deliver(sub, e);
  }

  private deliver(sub: Subscription, e: EngineEvent): void {
    // Stored events carry a sequence number; one already sent (by replay) is not sent again.
    if (e.seq > 0) {
      if (e.seq <= sub.lastSeq) return;
      sub.lastSeq = e.seq;
    }
    this.send({ type: 'event', event: e });
  }

  private async onFrame(text: string | undefined): Promise<void> {
    let frameId: string | number | undefined;
    try {
      let raw: unknown;
      try {
        raw = JSON.parse(text ?? '');
      } catch {
        throw new HttpProblem(400, 'Bad Request', 'frames must be JSON text', { code: 'invalid' });
      }
      const candidate = (raw as { id?: unknown } | null)?.id;
      if (typeof candidate === 'string' || typeof candidate === 'number') frameId = candidate;
      const parsed = ClientFrame.safeParse(raw);
      if (!parsed.success) {
        throw new HttpProblem(400, 'Bad Request', 'unrecognised frame', { code: 'invalid', errors: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
      }
      await this.handle(parsed.data);
    } catch (err) {
      const problem = err instanceof HttpProblem ? err : new HttpProblem(500, 'Internal Server Error', undefined, { code: 'internal' });
      if (!(err instanceof HttpProblem)) this.opts.logger.error('websocket frame failed', { error: describeError(err) });
      this.send({ type: 'error', ...(frameId !== undefined ? { id: frameId } : {}), problem: problem.toJSON() });
      if (problem.status === 401) this.ws.close(WS_CLOSE.unauthorized, 'unauthorized');
      else if (!this.principal && (problem.status === 503 || problem.status === 429)) this.ws.close(WS_CLOSE.tryAgainLater, SIGN_IN_UNAVAILABLE);
    }
  }

  private async handle(frame: ClientFrame): Promise<void> {
    const { services } = this.opts;
    if (frame.type === 'ping') return this.send({ type: 'pong', ...(frame.id !== undefined ? { id: frame.id } : {}) });
    if (frame.type === 'flow') {
      this.flow = { window: frame.window, sent: this.flow?.sent ?? 0, acked: this.flow?.acked ?? 0, held: this.flow?.held ?? [] };
      return this.send({ type: 'ack', ...(frame.id !== undefined ? { id: frame.id } : {}), window: frame.window });
    }
    if (frame.type === 'ack') {
      const f = this.flow;
      if (!f) return;
      f.acked = Math.max(f.acked, Math.min(frame.upTo, f.sent));
      // Release what was held, as far as the window now allows.
      while (f.held.length && f.sent - f.acked < f.window) this.transmit(this.number(f.held.shift() as ServerFrame));
      return;
    }
    if (frame.type === 'auth') {
      if (this.principal) throw new HttpProblem(409, 'Conflict', 'this connection is already signed in', { code: 'already_signed_in' });
      const context = httpContext({ ...this.req.headers, authorization: `Bearer ${frame.token}` }, this.opts.http.clientAddress(this.req), 'ws');
      const principal = await this.opts.auth.authenticate(context).catch((err: unknown) => Promise.reject(signInProblem(err)));
      if (!principal) throw new HttpProblem(401, 'Unauthorized', 'that credential was not accepted', { code: 'unauthenticated' });
      return this.signedIn(principal, context);
    }
    const principal = this.principal;
    if (!principal) throw new HttpProblem(401, 'Unauthorized', 'sign in first: send {"type":"auth","token":"…"}', { code: 'unauthenticated' });
    const ack = (extra: Record<string, unknown> = {}) => this.send({ type: 'ack', ...(frame.id !== undefined ? { id: frame.id } : {}), ...extra });
    const need = (scope: string) => {
      if (!hasScope(principal, scope)) throw new HttpProblem(403, 'Forbidden', `this credential does not allow '${scope}'`, { code: 'forbidden' });
    };
    const owned = async (sessionId: string) => {
      const store = services.get(CONVERSATIONS);
      const session = hasScope(principal, 'sessions:all') ? await store.getSession(sessionId) : await store.getOwnedSession(sessionId, principal.userId);
      if (!session) throw notFound('no such session');
      return session;
    };

    switch (frame.type) {
      case 'subscribe': {
        if (!hasScope(principal, 'sessions:all')) need('sessions:own');
        const session = await owned(frame.sessionId);
        const store = services.get(CONVERSATIONS);
        const sub: Subscription = { lastSeq: 0, holding: [] };
        this.subs.set(session.id, sub);
        this.watch(session.id);
        // Without `since` the client wants only what happens from now on.
        const since = frame.since ?? (await store.eventsSince(session.id, Number.MAX_SAFE_INTEGER, 1)).lastSeq;
        let truncated = false;
        const replay: EngineEvent[] = [];
        for (let cursor = since; ;) {
          const page = await store.eventsSince(session.id, cursor, 1000);
          if (cursor === since) truncated = page.truncated;
          replay.push(...page.events);
          const last = page.events.at(-1);
          if (!last || page.events.length < 1000) break;
          cursor = last.seq;
        }
        sub.lastSeq = since;
        this.send({ type: 'snapshot', ...(frame.id !== undefined ? { id: frame.id } : {}), sessionId: session.id, session: { ...session, busy: services.get(HUB).isBusy(session.id) }, lastSeq: replay.at(-1)?.seq ?? since, truncated });
        for (const e of replay) this.deliver(sub, e);
        const held = sub.holding ?? [];
        sub.holding = undefined;
        for (const e of held) this.deliver(sub, e);
        return;
      }
      case 'unsubscribe':
        this.subs.delete(frame.sessionId);
        this.watching.get(frame.sessionId)?.();
        this.watching.delete(frame.sessionId);
        return ack();
      case 'alerts':
        need('notifications:read');
        this.alerts = frame.on;
        return ack({ on: frame.on });
      case 'message': {
        need('chat:send');
        if (Boolean(frame.text) === Boolean(frame.content)) throw new HttpProblem(400, 'Bad Request', 'give exactly one of text and content', { code: 'invalid' });
        this.sending++;
        try {
          const receipt = await translate(() =>
            services.get(ENGINE).send({
              surface: 'web', connectionId: this.id, principal,
              target: { ...(frame.sessionId ? { sessionId: frame.sessionId } : {}), ...(frame.agent ? { agent: frame.agent } : {}) },
              content: frame.content ?? [{ type: 'text', text: frame.text }],
              idempotencyKey: frame.idempotencyKey,
            }, { secrets: services.get(PAGE_SECRETS).pick(frame.headers ?? {}) }),
          );
          ack({ ...receipt });
          // Whoever sends to a conversation follows it.
          let sub = this.subs.get(receipt.sessionId);
          if (!sub) {
            this.subs.set(receipt.sessionId, (sub = { lastSeq: 0 }));
            this.watch(receipt.sessionId);
            for (const e of this.early) if (e.sessionId === receipt.sessionId) this.deliver(sub, e);
          }
        } finally {
          if (--this.sending === 0) this.early = [];
        }
        return;
      }
      case 'approve':
        await translate(() => services.get(APPROVALS).resolve(frame.approvalId, frame.decision, principal, undefined, services.get(PAGE_SECRETS).pick(frame.headers ?? {})));
        return ack({ approvalId: frame.approvalId, decision: frame.decision });
      case 'cancel': {
        need('chat:send');
        const session = await owned(frame.sessionId);
        return ack({ cancelled: await services.get(HUB).requestCancel(session.id) });
      }
    }
  }
}

export function refuse(socket: Duplex, status: number, title: string): void {
  socket.end(`HTTP/1.1 ${status} ${title}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * The live channel for web and terminal clients: `GET /api/v2/ws`, subprotocol `agento.v2`.
 * A client signs in with a header, a credential subprotocol (`agento.admin.<token>`), or a
 * first `auth` frame — never a query string, which ends up in logs.
 */
/** Another WebSocket endpoint sharing the server's upgrade handling (the v1 compatibility socket). */
export interface UpgradeHandler {
  match(path: string): boolean;
  handle(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  close(): Promise<void>;
}

/**
 * Extension point: a plugin's WebSocket endpoint (the P2P peer socket). `create` runs once per
 * listener; `surface: 'public'` also puts it on the public listener (`server.public`).
 */
export interface UpgradeRoute {
  surface?: 'public';
  create(ctx: { http: HttpServer; services: ServiceContainer; logger: Logger }): UpgradeHandler;
}
export const WS_UPGRADES = registryKind<UpgradeRoute>('ws-upgrades');

/** The public listener's upgrades: only the handlers given, everything else 404. */
export function attachUpgrades(server: Server, handlers: UpgradeHandler[]): { close(): Promise<void> } {
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    const h = handlers.find((x) => x.match(path));
    if (!h) return refuse(socket, 404, 'Not Found');
    h.handle(req, socket, head);
  };
  server.on('upgrade', onUpgrade);
  return {
    close: async () => {
      server.off('upgrade', onUpgrade);
      await Promise.all(handlers.map((h) => h.close()));
    },
  };
}

export function attachWebSocket(server: Server, opts: WsOptions & { extra?: UpgradeHandler[] }): { close(): Promise<void>; connections(): number } {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    // Only the protocol name is echoed, never an offered credential.
    handleProtocols: (offered) => (offered.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    const other = opts.extra?.find((h) => h.match(path));
    if (other) return other.handle(req, socket, head);
    if (path !== WS_PATH) return refuse(socket, 404, 'Not Found');
    const refused = opts.http.refusal(req.headers);
    if (refused) return refuse(socket, refused.status, refused.title);
    if (!opts.services.has(EVENT_BUS) || !opts.services.has(CONVERSATIONS)) return refuse(socket, 503, 'Service Unavailable');
    const context = httpContext(req.headers, opts.http.clientAddress(req), 'ws');
    opts.auth
      .authenticate(context)
      .catch((err: unknown) => (isSignInUnavailable(err) ? 'unavailable' as const : undefined))
      .then((principal) => {
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (principal === 'unavailable') ws.close(WS_CLOSE.tryAgainLater, SIGN_IN_UNAVAILABLE);
          else new Connection(ws, req, opts, principal, context);
        });
      })
      .catch(() => socket.destroy());
  };
  server.on('upgrade', onUpgrade);
  return {
    connections: () => wss.clients.size,
    close: () => {
      server.off('upgrade', onUpgrade);
      void Promise.all((opts.extra ?? []).map((h) => h.close()));
      for (const ws of wss.clients) {
        // Said in a frame before the close, so a client can tell a shutdown from a dropped line and reconnect later.
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'server_shutdown', reason: 'server is stopping' } satisfies ServerFrame));
        ws.close(WS_CLOSE.goingAway, 'server is stopping');
      }
      return new Promise((resolve) => {
        const force = setTimeout(() => {
          for (const ws of wss.clients) ws.terminate();
        }, 1000);
        wss.close(() => {
          clearTimeout(force);
          resolve();
        });
      });
    },
  };
}
