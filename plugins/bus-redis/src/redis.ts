import { randomBytes } from 'node:crypto';
import { createClient } from '@redis/client';
import type { EngineEvent } from '@oneagento/contracts';
import type { BusTransport } from '@oneagento/engine';
import { DEFAULT_RATE_WINDOW_MS, MemoryRateLimiter } from '@oneagento/kernel';
import type { HeldLock, Locks, RateLimiter } from '@oneagento/kernel';


/** Commands that take longer than this fail, so a stalled Redis never stalls a request. */
export const COMMAND_TIMEOUT_MS = 2_000;

export function withTimeout<T>(p: Promise<T>, ms = COMMAND_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Redis did not answer within ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const build = (url: string) =>
  createClient({
    url,
    disableOfflineQueue: true,
    pingInterval: 10_000,
    socket: { connectTimeout: 5_000, reconnectStrategy: (retries: number) => Math.min(200 * 2 ** Math.min(retries, 5), 5_000) },
  });

export type RedisClient = ReturnType<typeof build>;

/** A client that fails commands while disconnected (no offline queue) and keeps reconnecting. */
export function redisClient(url: string, onError: (err: Error) => void): RedisClient {
  const client = build(url);
  // An error event with no listener would end the process.
  client.on('error', onError);
  return client;
}

const evalScript = async (client: RedisClient, script: string, keys: string[], args: string[]): Promise<unknown> =>
  withTimeout(client.sendCommand(['EVAL', script, String(keys.length), ...keys, ...args]));

/**
 * Sliding window on a sorted set, in one atomic script: drop hits older than the window,
 * count, and record this one when it fits (and `record` is set).
 */
const WINDOW_SCRIPT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]) - tonumber(ARGV[2]))
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
if ARGV[4] == '1' then
  redis.call('ZADD', KEYS[1], tonumber(ARGV[1]), ARGV[5])
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
end
return 1`;

/**
 * Rate limits every replica shares. When Redis cannot answer, it counts in this process's
 * memory instead (limits then hold per replica) and says so through `onFailure`.
 */
export class RedisRateLimiter implements RateLimiter {
  readonly kind = 'redis';
  private readonly client: RedisClient;
  private readonly prefix: string;
  private readonly fallback = new MemoryRateLimiter();
  private readonly onFailure: (err: unknown) => void;

  constructor(client: RedisClient, prefix: string, onFailure: (err: unknown) => void = () => undefined) {
    this.client = client;
    this.prefix = prefix;
    this.onFailure = onFailure;
  }

  private async run(key: string, limit: number, now: number, windowMs: number, record: boolean): Promise<boolean> {
    const member = `${now}:${randomBytes(6).toString('hex')}`;
    const r = await evalScript(this.client, WINDOW_SCRIPT, [`${this.prefix}:rl:${windowMs}:${key}`], [String(now), String(windowMs), String(limit), record ? '1' : '0', member]);
    return Number(r) === 1;
  }

  async allow(key: string, limit: number, now: number, windowMs = DEFAULT_RATE_WINDOW_MS): Promise<boolean> {
    if (limit <= 0) return true;
    try {
      return await this.run(key, limit, now, windowMs, true);
    } catch (err) {
      this.onFailure(err);
      return this.fallback.allow(key, limit, now, windowMs);
    }
  }

  async blocked(key: string, limit: number, now: number, windowMs = DEFAULT_RATE_WINDOW_MS): Promise<boolean> {
    try {
      return !(await this.run(key, limit, now, windowMs, false));
    } catch (err) {
      this.onFailure(err);
      return this.fallback.blocked(key, limit, now, windowMs);
    }
  }
}

const RENEW_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) else return 0 end`;
const RELEASE_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;

interface Holding {
  ctl: AbortController;
  token: string;
  timer: NodeJS.Timeout;
  /** Until when the lock is known to be ours (the last confirmed expiry, less a margin). */
  safeUntil: number;
}

/**
 * Named locks as Redis keys with an expiry (`SET NX PX`), renewed at a third of the expiry.
 * A lock whose renewal is refused, or not confirmed before the expiry, is marked lost; work
 * under it must stop. One Redis server: no Redlock across several.
 */
export class RedisLocks implements Locks {
  readonly kind = 'redis';
  private readonly client: RedisClient;
  private readonly prefix: string;
  private readonly ttlMs: number;
  private readonly held = new Map<string, Holding>();
  private readonly now: () => number;
  private readonly ready?: () => Promise<void>;

  /**
   * `ready`: opens the connection if nothing has yet. Plugins that take a lock while starting
   * (the heartbeat, chat bots) may start before this one has connected.
   */
  constructor(client: RedisClient, prefix: string, opts: { ttlMs?: number; now?: () => number; ready?: () => Promise<void> } = {}) {
    this.client = client;
    this.prefix = prefix;
    this.ttlMs = opts.ttlMs ?? 30_000;
    this.now = opts.now ?? Date.now;
    if (opts.ready) this.ready = opts.ready;
  }

  private key(name: string): string {
    return `${this.prefix}:lock:${name}`;
  }

  private lose(name: string, h: Holding, why: string): void {
    clearInterval(h.timer);
    if (this.held.get(name) === h) this.held.delete(name);
    h.ctl.abort(new Error(why));
  }

  private renew(name: string, h: Holding): void {
    const started = this.now();
    evalScript(this.client, RENEW_SCRIPT, [this.key(name)], [h.token, String(this.ttlMs)]).then(
      (r) => {
        if (this.held.get(name) !== h) return;
        if (Number(r) === 1) h.safeUntil = started + this.ttlMs - Math.min(1_000, this.ttlMs / 10);
        else this.lose(name, h, 'the lock expired or was taken over');
      },
      () => {
        if (this.held.get(name) === h && this.now() >= h.safeUntil) this.lose(name, h, 'the lock could not be renewed before it expired (Redis unreachable)');
      },
    );
  }

  async tryAcquire(name: string): Promise<HeldLock | undefined> {
    if (this.held.has(name)) return undefined;
    if (!this.client.isReady) await this.ready?.();
    const token = randomBytes(16).toString('hex');
    const started = this.now();
    const r = await withTimeout(this.client.set(this.key(name), token, { condition: 'NX', expiration: { type: 'PX', value: this.ttlMs } }));
    if (r !== 'OK' || this.held.has(name)) return undefined;
    const ctl = new AbortController();
    const h: Holding = { ctl, token, safeUntil: started + this.ttlMs - Math.min(1_000, this.ttlMs / 10), timer: setInterval(() => this.renew(name, h), Math.max(50, Math.floor(this.ttlMs / 3))) };
    h.timer.unref();
    this.held.set(name, h);
    return {
      name,
      lost: ctl.signal,
      release: async () => {
        if (this.held.get(name) !== h) return;
        clearInterval(h.timer);
        this.held.delete(name);
        await evalScript(this.client, RELEASE_SCRIPT, [this.key(name)], [token]).catch(() => undefined);
      },
    };
  }

  async close(): Promise<void> {
    const all = [...this.held];
    for (const [name, h] of all) this.lose(name, h, 'locks closed');
    await Promise.all(all.map(([name, h]) => evalScript(this.client, RELEASE_SCRIPT, [this.key(name)], [h.token]).catch(() => undefined)));
  }
}

/**
 * Events between replicas over Redis pub/sub: at most once, to replicas connected now (stored
 * events stay in the database for catching up). Each process drops its own messages.
 */
export class RedisBusTransport implements BusTransport {
  readonly kind = 'redis';
  private readonly publisher: RedisClient;
  private readonly subscriber: RedisClient;
  private readonly channel: string;
  private readonly origin = randomBytes(8).toString('hex');
  private readonly receivers = new Set<(event: EngineEvent) => void>();
  private readonly onFailure: (err: unknown) => void;
  private subscribed?: Promise<void>;
  /** Events that could not be sent (Redis down); for diagnostics. */
  dropped = 0;

  constructor(publisher: RedisClient, subscriber: RedisClient, prefix: string, onFailure: (err: unknown) => void = () => undefined) {
    this.publisher = publisher;
    this.subscriber = subscriber;
    this.channel = `${prefix}:events`;
    this.onFailure = onFailure;
  }

  /** Subscribes to the channel (the subscriber client must be connected). */
  start(): Promise<void> {
    this.subscribed ??= this.subscriber.subscribe(this.channel, (message: string) => this.onMessage(message)).catch((err: unknown) => {
      this.subscribed = undefined;
      throw err;
    });
    return this.subscribed;
  }

  private onMessage(message: string): void {
    let parsed: { o?: unknown; e?: unknown };
    try {
      parsed = JSON.parse(message) as { o?: unknown; e?: unknown };
    } catch {
      return;
    }
    if (parsed.o === this.origin || !parsed.e || typeof parsed.e !== 'object') return;
    const event = parsed.e as EngineEvent;
    if (typeof event.sessionId !== 'string' || typeof event.type !== 'string') return;
    for (const r of this.receivers) r(event);
  }

  send(event: EngineEvent): void {
    if (!this.publisher.isReady) {
      this.dropped += 1;
      return;
    }
    withTimeout(this.publisher.publish(this.channel, JSON.stringify({ o: this.origin, e: event }))).catch((err: unknown) => {
      this.dropped += 1;
      this.onFailure(err);
    });
  }

  listen(receive: (event: EngineEvent) => void): () => void {
    this.receivers.add(receive);
    return () => this.receivers.delete(receive);
  }
}
