import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { DcUser, DiscordApi } from './api.ts';

/** GUILDS, GUILD_MESSAGES, DIRECT_MESSAGES, MESSAGE_CONTENT (privileged: switched on in the developer portal). */
export const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

export interface ReadyInfo {
  user: DcUser;
  applicationId: string;
}

export interface GatewayOptions {
  api: DiscordApi;
  logger: Logger;
  intents?: number;
  /** Events in the order they arrived; one that throws is logged and the next goes on. */
  onDispatch(type: string, data: unknown): Promise<void>;
  /** Discord refused the token or the intents: reconnecting cannot help. */
  onFatal(message: string): void;
  /** First wait before reconnecting; doubles on each failure, up to 30 s. */
  backoffMs?: () => number;
  /** How long `start` waits for READY. */
  readyTimeoutMs?: number;
}

interface Frame {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

/** Close codes after which reconnecting is pointless (bad token, bad intents, bad version). */
const FATAL: Record<number, string> = {
  4004: 'Discord refused the bot token (authentication failed); check channels.discord.bot_token',
  4010: 'Discord refused the connection (invalid shard)',
  4011: 'Discord refused the connection (sharding required: the bot is in too many servers for one connection)',
  4012: 'Discord refused the connection (invalid API version)',
  4013: 'Discord refused the connection (invalid intents)',
  4014: 'Discord refused the Message Content intent: turn on "Message Content Intent" for this bot in the Discord developer portal (Bot page)',
};
/** Close codes after which the session cannot be resumed: identify again. */
const FRESH = new Set([4007, 4009]);

/**
 * The Discord gateway over the runtime's WebSocket (ADR 0016): hello, heartbeat (a missed
 * acknowledgement counts as a dead connection), identify, resume after a drop, reconnect with
 * backoff. Events are handed on in order; sending goes through the REST client.
 */
export class DiscordGateway {
  private readonly o: GatewayOptions;
  private ws: WebSocket | undefined;
  private url = '';
  private resumeUrl = '';
  private sessionId = '';
  private seq: number | null = null;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private firstBeat: ReturnType<typeof setTimeout> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private acked = true;
  private failures = 0;
  private stopping = false;
  private queue = Promise.resolve();
  private ready?: { resolve: (r: ReadyInfo) => void; reject: (e: Error) => void };
  private closed?: () => void;
  /** Connections this side closed and already replaced: their close event means nothing. */
  private readonly retired = new WeakSet<WebSocket>();

  constructor(options: GatewayOptions) {
    this.o = options;
  }

  async start(): Promise<ReadyInfo> {
    this.stopping = false;
    const info = await this.o.api.call<{ url: string }>('GET', '/gateway/bot');
    this.url = info.url;
    const ready = new Promise<ReadyInfo>((resolve, reject) => (this.ready = { resolve, reject }));
    const timeout = setTimeout(() => this.ready?.reject(new Error('Discord did not finish connecting in time')), this.o.readyTimeoutMs ?? 30_000);
    this.connect(false);
    try {
      return await ready;
    } catch (err) {
      await this.stop();
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.reconnectTimer);
    this.stopBeating();
    const ws = this.ws;
    this.ws = undefined;
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      const closed = new Promise<void>((r) => (this.closed = r));
      ws.close(1000);
      await Promise.race([closed, new Promise((r) => setTimeout(r, 2000))]);
    }
    await this.queue;
  }

  private connect(resume: boolean): void {
    const base = resume && this.resumeUrl ? this.resumeUrl : this.url;
    const ws = new WebSocket(`${base.replace(/\/+$/, '')}/?v=10&encoding=json`);
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      let frame: Frame;
      try {
        frame = JSON.parse(String(ev.data)) as Frame;
      } catch {
        return;
      }
      this.onFrame(ws, frame);
    });
    ws.addEventListener('close', (ev) => {
      if (!this.retired.has(ws)) this.onClose(ws, ev.code, ev.reason);
    });
    ws.addEventListener('error', () => undefined); // the close event follows and decides
  }

  private send(ws: WebSocket, frame: Frame): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
  }

  private onFrame(ws: WebSocket, f: Frame): void {
    if (typeof f.s === 'number') this.seq = f.s;
    switch (f.op) {
      case 10: {
        const interval = (f.d as { heartbeat_interval: number }).heartbeat_interval;
        this.beat(ws, interval);
        if (this.sessionId && this.seq !== null) {
          this.send(ws, { op: 6, d: { token: this.o.api.gatewayToken, session_id: this.sessionId, seq: this.seq } });
        } else {
          this.send(ws, { op: 2, d: { token: this.o.api.gatewayToken, intents: this.o.intents ?? INTENTS, properties: { os: process.platform, browser: 'agento', device: 'agento' } } });
        }
        return;
      }
      case 11:
        this.acked = true;
        return;
      case 1:
        this.send(ws, { op: 1, d: this.seq });
        return;
      case 7: // Discord asks for a reconnect: resume on a new connection.
        this.drop(ws, 4000, true);
        return;
      case 9: { // Invalid session: resume if Discord says it can be, else start afresh after a short wait.
        if (f.d !== true) {
          this.sessionId = '';
          this.seq = null;
        }
        this.drop(ws, 4000, true, 1000 + Math.random() * 4000);
        return;
      }
      case 0:
        this.dispatch(f.t ?? '', f.d);
        return;
    }
  }

  private dispatch(type: string, data: unknown): void {
    if (type === 'READY') {
      const d = data as { session_id: string; resume_gateway_url?: string; user: DcUser; application: { id: string } };
      this.sessionId = d.session_id;
      this.resumeUrl = d.resume_gateway_url ?? '';
      this.failures = 0;
      this.ready?.resolve({ user: d.user, applicationId: d.application.id });
      this.ready = undefined;
    } else if (type === 'RESUMED') {
      this.failures = 0;
      this.o.logger.info('discord connection resumed');
    }
    this.queue = this.queue.then(() => this.o.onDispatch(type, data)).catch((err: unknown) => {
      this.o.logger.warn('a Discord event could not be handled', { event: type, error: describeError(err) });
    });
  }

  private beat(ws: WebSocket, interval: number): void {
    this.stopBeating();
    this.acked = true;
    const tick = () => {
      // No acknowledgement since the last beat: the connection is dead even if it looks open.
      if (!this.acked) return this.drop(ws, 4000, true);
      this.acked = false;
      this.send(ws, { op: 1, d: this.seq });
    };
    this.firstBeat = setTimeout(() => {
      tick();
      this.heartbeat = setInterval(tick, interval);
    }, Math.floor(interval * Math.random()));
  }

  private stopBeating(): void {
    clearTimeout(this.firstBeat);
    clearInterval(this.heartbeat);
    this.firstBeat = undefined;
    this.heartbeat = undefined;
  }

  /** Closes this connection and opens the next one (resuming when the session allows it). */
  private drop(ws: WebSocket, code: number, reconnect: boolean, waitMs?: number): void {
    this.stopBeating();
    this.retired.add(ws);
    if (this.ws === ws) this.ws = undefined;
    try {
      ws.close(code);
    } catch {
      // already closing
    }
    if (reconnect && !this.stopping) this.schedule(waitMs);
  }

  private onClose(ws: WebSocket, code: number, reason: string): void {
    this.stopBeating();
    if (this.ws === ws) this.ws = undefined;
    this.closed?.();
    this.closed = undefined;
    if (this.stopping) return;
    const fatal = FATAL[code];
    if (fatal) {
      this.o.logger.error(fatal);
      this.stopping = true;
      if (this.ready) {
        this.ready.reject(new Error(fatal));
        this.ready = undefined;
      } else {
        this.o.onFatal(fatal);
      }
      return;
    }
    if (FRESH.has(code)) {
      this.sessionId = '';
      this.seq = null;
    }
    this.o.logger.warn('discord connection closed; reconnecting', { code, ...(reason ? { reason } : {}) });
    this.schedule();
  }

  private schedule(waitMs?: number): void {
    clearTimeout(this.reconnectTimer);
    this.failures++;
    const wait = waitMs ?? Math.min(30_000, (this.o.backoffMs?.() ?? 1000) * 2 ** (this.failures - 1));
    this.reconnectTimer = setTimeout(() => {
      if (!this.stopping) this.connect(Boolean(this.sessionId));
    }, wait);
  }
}
