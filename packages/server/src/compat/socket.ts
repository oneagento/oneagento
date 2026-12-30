import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { httpContext, isSignInUnavailable } from '@oneagento/auth';
import type { AuthService } from '@oneagento/auth';
import { hasScope, newId } from '@oneagento/contracts';
import type { EngineEvent, Principal, Session } from '@oneagento/contracts';
import { ENGINE, EVENT_BUS, IngressError } from '@oneagento/engine';
import { describeError } from '@oneagento/kernel';
import type { Logger, ServiceContainer } from '@oneagento/kernel';
import { CONVERSATIONS, PENDING_CALLS } from '@oneagento/store';
import type { HttpServer } from '../http.ts';
import { shown } from '../routes/sessions.ts';
import type { LiveConnections } from '../live.ts';
import { PRESENCE } from '../presence.ts';
import { MEDIA_LINKS } from '../media.ts';
import { refuse } from '../ws.ts';
import type { UpgradeHandler } from '../ws.ts';
import { WEB_SURFACE, modelOf, toolNames } from './state.ts';
import type { CompatState } from './state.ts';
import { STATE, toV1 } from './translate.ts';

export const V1_PROTOCOL = 'agento.v1';
const PATH = /^\/engine\/ws\/([^/]+)$/;

interface Deps {
  http: HttpServer;
  auth: AuthService;
  services: ServiceContainer;
  logger: Logger;
  state: CompatState;
  live?: LiveConnections;
}

/**
 * One tab of the existing web app. The tab names itself with a channel id; the conversation
 * it shows is either resumed (`?resume=<session id>`) or created on its first message.
 */
class V1Connection {
  readonly id = newId('con');
  private session?: Session;
  /** Chosen up front so the app can show it before anything is stored. */
  private sessionId = newId('ses');
  private stopEvents?: () => void;
  private leave?: () => void;
  /** Whether a person can see the tab now; one that cannot be seen does not keep reminders from being alerts. */
  private watching = true;
  private ready = false;
  private queue: Promise<void> = Promise.resolve();
  private sending: Promise<void> = Promise.resolve();
  private readonly ws: WebSocket;
  private readonly principal: Principal;
  private readonly channelId: string;
  private readonly deps: Deps;

  constructor(ws: WebSocket, principal: Principal, channelId: string, deps: Deps) {
    this.ws = ws;
    this.principal = principal;
    this.channelId = channelId;
    this.deps = deps;
    ws.on('message', (data, binary) => {
      this.queue = this.queue.then(() => this.onFrame(binary ? '' : String(data))).catch((err: unknown) => this.error(describeError(err)));
    });
    ws.on('close', () => this.dispose());
    ws.on('error', () => this.dispose());
  }

  private send(frame: unknown): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(frame));
  }

  private error(content: string): void {
    this.send({ type: 'error', content, payload: { content } });
  }

  private dispose(): void {
    this.stopEvents?.();
    this.stopEvents = undefined;
    this.ready = false;
    this.leave?.();
    this.deps.state.detach(this.sessionId, this.id);
  }

  private store() {
    return this.deps.services.get(CONVERSATIONS);
  }

  /** `since`: replay stored events after that sequence number to this socket (API-055). */
  async open(resume: string | undefined, since = 0): Promise<void> {
    const owned = async (id: string) => {
      const s = hasScope(this.principal, 'sessions:all') ? await this.store().getSession(id) : await this.store().getOwnedSession(id, this.principal.userId);
      return s && s.state !== 'closed' ? s : undefined;
    };
    let session: Session | undefined;
    if (resume) {
      session = await owned(resume);
      if (!session) this.send({ type: 'session_not_found', session_id: resume, channel_id: this.channelId });
    }
    session ??= await this.store().boundSession(WEB_SURFACE, this.principal.userId, this.channelId).then((s) => (s && s.state !== 'closed' ? s : undefined));
    if (session) {
      this.session = session;
      this.sessionId = session.id;
      await this.store().bindSession(WEB_SURFACE, this.principal.userId, this.channelId, session.id);
    }
    // Live events wait behind a replay (if any), and those it already sent are skipped: no gap, no repeat.
    let release: () => void = () => undefined;
    const replayed = new Promise<void>((r) => {
      release = r;
    });
    let lastReplayed = 0;
    this.queue = this.queue.then(() => replayed);
    // Subscribe before announcing the session so nothing that happens in between is missed.
    this.stopEvents = this.deps.services.get(EVENT_BUS).subscribe(this.sessionId, (e) => {
      // Approval frames look up the call's arguments, so frames go out through one queue to keep their order.
      this.queue = this.queue.then(() => (e.seq > 0 && e.seq <= lastReplayed ? undefined : this.forward(e))).catch(() => undefined);
    }, { audience: false });
    const count = session ? await this.store().messageCount(session.id) : 0;
    this.send({
      type: 'session_ready', session_id: this.sessionId, channel_id: this.channelId, message_count: count,
      model_id: modelOf(this.deps.services, session), state: STATE[session?.state ?? 'idle'] ?? 'idle', tools: toolNames(this.deps.services, this.principal, session?.agent),
      payload: { session_id: this.sessionId, tool_warnings: [] },
    });
    try {
      if (session && since > 0) {
        // Stored events only (live-only ones such as tokens are never replayed), oldest first, at most 1000.
        const { events } = await this.store().eventsSince(session.id, since, 1000);
        for (const e of events) {
          await this.forward(e);
          lastReplayed = e.seq;
        }
      }
    } finally {
      release();
    }
    this.deps.state.attach(this.sessionId, this.id, { channelId: this.channelId, send: (f) => this.send(f) });
    this.ready = true;
    this.watch(this.watching);
  }

  private watch(on: boolean): void {
    this.watching = on;
    if (!this.ready || on === Boolean(this.leave)) return;
    if (on) this.leave = this.deps.services.tryGet(PRESENCE)?.attach(this.sessionId, this.channelId, WEB_SURFACE);
    else {
      this.leave?.();
      this.leave = undefined;
    }
  }

  private async forward(e: EngineEvent): Promise<void> {
    let approvalArgs: unknown;
    if (e.type === 'approval.requested') {
      const call = await this.deps.services.tryGet(PENDING_CALLS)?.byRef(e.payload.approvalId);
      // A question about somebody's own account is for them alone.
      if (call?.account && call.principal.userId !== this.principal.userId) return;
      approvalArgs = shown(this.deps.services, call?.args);
    }
    const links = this.deps.services.tryGet(MEDIA_LINKS);
    const frame = toV1(e, { userId: this.principal.userId, channelId: this.channelId, approvalArgs, ...(links ? { mediaUrl: (id: string) => links.url(id) } : {}) });
    if (frame) this.send(frame);
  }

  private async onFrame(text: string): Promise<void> {
    let body: { message?: unknown; watching?: unknown };
    try {
      body = JSON.parse(text) as { message?: unknown; watching?: unknown };
    } catch {
      return this.error('Invalid JSON');
    }
    if (typeof body.watching === 'boolean') this.watch(body.watching);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) return;
    // In a line of its own: a check of this message (message_hooks) must not hold up what is shown meanwhile.
    this.sending = this.sending.then(() => this.message(message)).catch((err: unknown) => this.error(describeError(err)));
  }

  private async message(message: string): Promise<void> {
    try {
      const target = this.session ? { sessionId: this.session.id } : {};
      await this.deps.services.get(ENGINE).send({ surface: WEB_SURFACE, connectionId: this.id, principal: this.principal, target, content: [{ type: 'text', text: message }] }, {
        start: {
          id: this.sessionId,
          created: async (session) => {
            this.session = session;
            await this.store().bindSession(WEB_SURFACE, this.principal.userId, this.channelId, session.id);
          },
        },
      });
    } catch (err) {
      if (err instanceof IngressError && err.code === 'rate_limited') return this.error('Too many messages — slow down.');
      if (err instanceof IngressError) return this.error(err.message);
      throw err;
    }
  }
}

/** `GET /engine/ws/{channel_id}` as the existing web app speaks it (subprotocol `agento.v1`). */
export function v1Socket(deps: Deps): UpgradeHandler {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, handleProtocols: (offered) => (offered.has(V1_PROTOCOL) ? V1_PROTOCOL : false) });
  return {
    match: (path) => PATH.test(path),
    handle(req: IncomingMessage, socket: Duplex, head: Buffer) {
      const url = new URL(req.url ?? '/', 'http://local');
      const channelId = decodeURIComponent(PATH.exec(url.pathname)?.[1] ?? '');
      const refused = deps.http.refusal(req.headers);
      if (refused) return refuse(socket, refused.status, refused.title);
      if (!deps.services.has(CONVERSATIONS) || !deps.services.has(EVENT_BUS)) return refuse(socket, 503, 'Service Unavailable');
      const context = httpContext(req.headers, deps.http.clientAddress(req), 'ws');
      deps.auth
        .authenticate(context)
        .catch((err: unknown) => (isSignInUnavailable(err) ? 'unavailable' as const : undefined))
        .then((principal) => {
          wss.handleUpgrade(req, socket, head, (ws) => {
            if (principal === 'unavailable') return ws.close(1013, 'sign-in could not be checked; try again');
            // v1 clients expect the socket to open and then close with a reason.
            if (!principal || !hasScope(principal, 'chat:send')) return ws.close(4401, 'Unauthorized');
            if (!channelId || channelId.length > 200) return ws.close(4400, 'bad channel id');
            const conn = new V1Connection(ws, principal, channelId, deps);
            const forget = deps.live?.add({ context, principalId: principal.id, needs: 'chat:send', close: (reason) => ws.close(4401, reason.slice(0, 120)) });
            ws.on('close', () => forget?.());
            const since = Number.parseInt(url.searchParams.get('since') ?? '0', 10);
            conn.open(url.searchParams.get('resume') ?? undefined, Number.isFinite(since) && since > 0 ? since : 0).catch((err: unknown) => {
              deps.logger.error('v1 socket failed to open', { error: describeError(err) });
              ws.close(1011, 'internal error');
            });
          });
        })
        .catch(() => socket.destroy());
    },
    close: () =>
      new Promise((resolve) => {
        for (const ws of wss.clients) {
          // As the v2 socket and SSE do: a frame first, so the web app can tell a shutdown from a dropped line.
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'server_shutdown', reason: 'server is stopping', content: 'server is stopping' }));
          ws.close(1001, 'server is stopping');
        }
        wss.close(() => resolve());
      }),
  };
}
