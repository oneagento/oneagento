import { WebSocketServer } from 'ws';
import type { WebSocket as WsSocket } from 'ws';
import { INTENTS } from '../src/gateway.ts';

export interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
  file?: { filename: string; size: number; type: string };
}

/**
 * A stand-in for Discord: a real WebSocket gateway on a local port (hello, heartbeat acks,
 * identify, resume with replay, reconnect requests, close codes) and the REST API as a `fetch`
 * function that records every call and fails the ways Discord does.
 */
export class FakeDiscord {
  readonly token: string;
  readonly botId = '900000000000000001';
  readonly appId = '900000000000000002';
  calls: Call[] = [];
  identifies = 0;
  resumes = 0;
  /** Close the next identify with this code (4004 bad token, 4014 intent off…). */
  refuseIdentify?: number;
  /** Leave heartbeats unanswered (a zombie connection). */
  silent = false;
  heartbeatMs = 50;
  files = new Map<string, Uint8Array>();
  /** Set to make the next calls to a path pattern fail: [status, message, retry_after?]. */
  failures = new Map<string, [number, string, number?][]>();
  private server?: WebSocketServer;
  private sockets = new Set<WsSocket>();
  private seq = 0;
  private sessionId = '';
  /** Every dispatch sent, for replay on resume. */
  private log: { s: number; t: string; d: unknown }[] = [];
  private nextId = 1000;

  constructor(token = 'OTAwMDAwMDAwMDAwMDAwMDAx.fake.discord-token-value') {
    this.token = token;
  }

  async listen(): Promise<void> {
    this.server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => this.server?.once('listening', () => r()));
    this.server.on('connection', (ws) => this.accept(ws));
  }

  get gatewayUrl(): string {
    const address = this.server?.address();
    return typeof address === 'object' && address ? `ws://127.0.0.1:${address.port}` : '';
  }

  get connected(): number {
    return [...this.sockets].filter((s) => s.readyState === 1).length;
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.terminate();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private accept(ws: WsSocket): void {
    this.sockets.add(ws);
    ws.on('close', () => this.sockets.delete(ws));
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: this.heartbeatMs } }));
    ws.on('message', (raw) => {
      const f = JSON.parse(String(raw)) as { op: number; d: Record<string, unknown> };
      if (f.op === 1) {
        if (!this.silent) ws.send(JSON.stringify({ op: 11 }));
      } else if (f.op === 2) {
        this.identifies++;
        if (f.d.token !== this.token) return ws.close(4004, 'Authentication failed.');
        if (this.refuseIdentify) return ws.close(this.refuseIdentify, 'refused');
        if (f.d.intents !== INTENTS) return ws.close(4013, 'Invalid intent(s).');
        this.sessionId = `sess-${this.identifies}`;
        this.dispatchTo(ws, 'READY', { session_id: this.sessionId, resume_gateway_url: this.gatewayUrl, user: { id: this.botId, username: 'agento-test', bot: true }, application: { id: this.appId } });
      } else if (f.op === 6) {
        this.resumes++;
        if (f.d.session_id !== this.sessionId || f.d.token !== this.token) return void ws.send(JSON.stringify({ op: 9, d: false }));
        const after = Number(f.d.seq);
        for (const e of this.log.filter((x) => x.s > after)) ws.send(JSON.stringify({ op: 0, s: e.s, t: e.t, d: e.d }));
        this.dispatchTo(ws, 'RESUMED', {});
      }
    });
  }

  private dispatchTo(ws: WsSocket, t: string, d: unknown): void {
    const s = ++this.seq;
    this.log.push({ s, t, d });
    ws.send(JSON.stringify({ op: 0, s, t, d }));
  }

  /** An event to every open connection (or only stored, if none is open: a resume replays it). */
  dispatch(t: string, d: unknown): void {
    const open = [...this.sockets].filter((s) => s.readyState === 1);
    if (!open.length) {
      this.log.push({ s: ++this.seq, t, d });
      return;
    }
    for (const ws of open) this.dispatchTo(ws, t, d);
  }

  /** Drops every connection without a close frame (network loss). */
  cut(): void {
    for (const s of this.sockets) s.terminate();
  }

  /** Closes every connection with a close code (4004 token revoked, 4009 session timed out…). */
  closeWith(code: number): void {
    for (const s of this.sockets) s.close(code, 'closed by the fake');
  }

  /** Asks the client to reconnect (op 7). */
  requestReconnect(): void {
    for (const s of this.sockets) s.send(JSON.stringify({ op: 7, d: null }));
  }

  /** A message from a person; `guild` undefined = a direct message. */
  message(content: string, opts: { author?: string; channel?: string; guild?: string; bot?: boolean; type?: number; attachments?: { filename: string; data: Uint8Array; type?: string }[] } = {}): string {
    const id = String(this.nextId++);
    const author = opts.author ?? '100';
    const attachments = (opts.attachments ?? []).map((a, i) => {
      const url = `https://cdn.discord.test/attachments/${id}/${i}/${a.filename}`;
      this.files.set(url, a.data);
      return { id: `${id}${i}`, filename: a.filename, size: a.data.byteLength, url, ...(a.type ? { content_type: a.type } : {}) };
    });
    this.dispatch('MESSAGE_CREATE', {
      id, channel_id: opts.channel ?? `dm-${author}`, ...(opts.guild ? { guild_id: opts.guild } : {}), type: opts.type ?? 0, content,
      author: { id: author, username: `user${author}`, global_name: `User ${author}`, ...(opts.bot ? { bot: true } : {}) }, attachments,
    });
    return id;
  }

  /** The bot's stored `/` menu (GET/PUT /applications/{id}/commands). */
  menu: Record<string, unknown>[] = [];

  /** A slash command chosen from Discord's menu. */
  command(name: string, opts: { user?: string; channel?: string; guild?: string; arg?: { name: string; value: string } } = {}): string {
    const id = String(this.nextId++);
    const user = { id: opts.user ?? '100', username: `user${opts.user ?? '100'}` };
    this.dispatch('INTERACTION_CREATE', {
      id, application_id: this.appId, token: `itoken-${id}`, type: 2, channel_id: opts.channel ?? `dm-${user.id}`,
      ...(opts.guild ? { guild_id: opts.guild, member: { user } } : { user }),
      data: { id: `cmd-${name}`, name, type: 1, ...(opts.arg ? { options: [{ name: opts.arg.name, type: 3, value: opts.arg.value }] } : {}) },
    });
    return id;
  }

  /** Calls to the interaction webhook of one interaction (its reply). */
  replies(interactionId: string): Call[] {
    return this.calls.filter((c) => c.path.startsWith(`/webhooks/${this.appId}/itoken-${interactionId}`));
  }

  /** A button press on a message the bot sent. */
  press(customId: string, messageId: string, opts: { user?: string; channel?: string; guild?: string } = {}): string {
    const id = String(this.nextId++);
    const user = { id: opts.user ?? '100', username: `user${opts.user ?? '100'}` };
    this.dispatch('INTERACTION_CREATE', {
      id, application_id: this.appId, token: `itoken-${id}`, type: 3, channel_id: opts.channel ?? `dm-${user.id}`,
      ...(opts.guild ? { guild_id: opts.guild, member: { user } } : { user }), message: { id: messageId }, data: { custom_id: customId, component_type: 2 },
    });
    return id;
  }

  posted(channel?: string): Call[] {
    return this.calls.filter((c) => c.method === 'POST' && /^\/channels\/[^/]+\/messages$/.test(c.path) && (!channel || c.path === `/channels/${channel}/messages`));
  }

  texts(channel?: string): string[] {
    return this.posted(channel).map((c) => String(c.body.content ?? ''));
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'cdn.discord.test') {
      const data = this.files.get(url.toString());
      return data ? new Response(data as Uint8Array<ArrayBuffer>) : new Response('not found', { status: 404 });
    }
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const path = url.pathname.replace(/^\/api\/v10/, '');
    const method = init?.method ?? 'GET';
    const auth = new Headers(init?.headers).get('authorization');
    if (auth !== `Bot ${this.token}`) return json({ message: '401: Unauthorized', code: 0 }, 401);
    let body: Record<string, unknown> = {};
    let file: Call['file'];
    if (init?.body instanceof FormData) {
      body = JSON.parse(String(init.body.get('payload_json') ?? '{}')) as Record<string, unknown>;
      const f = init.body.get('files[0]');
      if (f instanceof Blob) file = { filename: (f as File).name, size: f.size, type: f.type };
    } else if (typeof init?.body === 'string') {
      body = JSON.parse(init.body) as Record<string, unknown>;
    }
    this.calls.push({ method, path, body, ...(file ? { file } : {}) });
    for (const [pattern, queue] of this.failures) {
      if (!new RegExp(pattern).test(`${method} ${path}`) || !queue.length) continue;
      const [status, message, retryAfter] = queue.shift() ?? [500, 'error'];
      return json({ message, code: status === 404 ? 10003 : 0, ...(retryAfter !== undefined ? { retry_after: retryAfter } : {}) }, status);
    }
    if (method === 'GET' && path === '/gateway/bot') return json({ url: this.gatewayUrl, shards: 1 });
    if (/\/typing$|\/callback$/.test(path)) return new Response(null, { status: 204 });
    if (method === 'POST' && /^\/channels\/[^/]+\/messages$/.test(path)) return json({ id: String(this.nextId++) });
    if (method === 'PATCH' && /^\/channels\/[^/]+\/messages\/[^/]+$/.test(path)) return json({ id: path.split('/').at(-1) });
    if (method === 'POST' && path.startsWith('/webhooks/')) return json({ id: String(this.nextId++) });
    if (method === 'PATCH' && /^\/webhooks\/[^/]+\/[^/]+\/messages\/@original$/.test(path)) return json({ id: String(this.nextId++) });
    if (method === 'DELETE' && /^\/webhooks\/[^/]+\/[^/]+\/messages\/@original$/.test(path)) return new Response(null, { status: 204 });
    if (path === `/applications/${this.appId}/commands`) {
      if (method === 'PUT') this.menu = (body as unknown as Record<string, unknown>[]).map((c, n) => ({ id: `cmd${n}`, application_id: this.appId, version: '1', default_member_permissions: null, ...c }));
      return json(this.menu);
    }
    return json({ message: 'Unknown route' }, 404);
  };
}

export const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};
