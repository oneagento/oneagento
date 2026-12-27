import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { describeError } from './diagnostics.ts';
import type { Logger } from './logger.ts';
import { token } from './services.ts';
import type { ServiceContainer } from './services.ts';

/**
 * Counts attempts per key in a sliding window. The in-memory one is right for one
 * process; a shared one (`@oneagento/bus-redis`) makes the limits hold across replicas.
 * `now` comes from the caller's clock, so replicas need their clocks in step (NTP).
 */
export interface RateLimiter {
  /** Where the counts live, for diagnostics: `memory`, `redis`. */
  readonly kind: string;
  /** Records an attempt and says whether it is within `limit`. A limit of 0 or less means unlimited. */
  allow(key: string, limit: number, now: number, windowMs?: number): Promise<boolean>;
  /** True when `limit` attempts were already recorded in the window; records nothing. */
  blocked(key: string, limit: number, now: number, windowMs?: number): Promise<boolean>;
}

export const DEFAULT_RATE_WINDOW_MS = 60_000;

/**
 * Sliding window per key, in this process's memory. Past 10k keys the expired ones are dropped;
 * past `maxKeys` the least recently used go too, so a flood of new addresses cannot grow it
 * without bound.
 */
export class MemoryRateLimiter implements RateLimiter {
  readonly kind = 'memory';
  private readonly hits = new Map<string, number[]>();
  private readonly maxKeys: number;

  constructor(opts: { maxKeys?: number } = {}) {
    this.maxKeys = opts.maxKeys ?? 100_000;
  }

  /** Keys held now (for tests and diagnostics). */
  get size(): number {
    return this.hits.size;
  }

  private recent(key: string, now: number, windowMs: number): number[] {
    return (this.hits.get(key) ?? []).filter((t) => t > now - windowMs);
  }

  blocked(key: string, limit: number, now: number, windowMs = DEFAULT_RATE_WINDOW_MS): Promise<boolean> {
    return Promise.resolve(this.recent(`${windowMs}:${key}`, now, windowMs).length >= limit);
  }

  allow(key: string, limit: number, now: number, windowMs = DEFAULT_RATE_WINDOW_MS): Promise<boolean> {
    if (limit <= 0) return Promise.resolve(true);
    const k = `${windowMs}:${key}`;
    const recent = this.recent(k, now, windowMs);
    if (recent.length >= limit) {
      // A refused caller counts as recently used too: its limit must outlive a flood of others.
      this.hits.delete(k);
      this.hits.set(k, recent);
      return Promise.resolve(false);
    }
    recent.push(now);
    // Re-inserted, so the map's order is least recently used first.
    this.hits.delete(k);
    this.hits.set(k, recent);
    if (this.hits.size > Math.min(10_000, this.maxKeys)) {
      for (const [hk, v] of this.hits) {
        const w = Number(hk.slice(0, hk.indexOf(':')));
        if (!v.some((t) => t > now - w)) this.hits.delete(hk);
      }
      for (const hk of this.hits.keys()) {
        if (this.hits.size <= this.maxKeys) break;
        this.hits.delete(hk);
      }
    }
    return Promise.resolve(true);
  }
}

/** A named lock this process holds until it releases it or `lost` fires. */
export interface HeldLock {
  readonly name: string;
  /** Aborted when the lock can no longer be vouched for (connection lost, renewal failed). Stop the work then. */
  readonly lost: AbortSignal;
  /** Gives the lock up. Safe to call more than once, and after `lost`. */
  release(): Promise<void>;
}

/**
 * Named locks across every process that shares the backing store: one holder at a time.
 * In-memory for SQLite (one process per instance directory already), Postgres advisory locks,
 * or Redis (`@oneagento/bus-redis`). Asking for a lock this process already holds returns undefined.
 */
export interface Locks {
  /** Where the locks live, for diagnostics: `memory`, `postgres`, `redis`. */
  readonly kind: string;
  /** Takes the lock if it is free; never waits. Throws when the backend cannot be reached. */
  tryAcquire(name: string): Promise<HeldLock | undefined>;
  /** Releases every lock this process holds and stops any background renewal. */
  close(): Promise<void>;
}

/** Locks inside one process. */
export class MemoryLocks implements Locks {
  readonly kind = 'memory';
  private readonly held = new Map<string, AbortController>();

  tryAcquire(name: string): Promise<HeldLock | undefined> {
    if (this.held.has(name)) return Promise.resolve(undefined);
    const ctl = new AbortController();
    this.held.set(name, ctl);
    return Promise.resolve({
      name,
      lost: ctl.signal,
      release: () => {
        if (this.held.get(name) === ctl) this.held.delete(name);
        return Promise.resolve();
      },
    });
  }

  close(): Promise<void> {
    for (const ctl of this.held.values()) ctl.abort(new Error('locks closed'));
    this.held.clear();
    return Promise.resolve();
  }
}

/** The shared rate limiter. The platform provides the in-memory one; a plugin may replace it. */
export const RATE_LIMITER = token<RateLimiter>('rate-limiter');
/** Named locks. The platform provides memory (SQLite) or Postgres advisory locks; a plugin may replace them. */
export const LOCKS = token<Locks>('locks');

/**
 * A limiter that looks up RATE_LIMITER on every call, so one built early still uses the one a
 * plugin provides later. Without one it counts in this process's memory.
 */
export function sharedLimiter(services: ServiceContainer): RateLimiter {
  const fallback = new MemoryRateLimiter();
  const current = () => services.tryGet(RATE_LIMITER) ?? fallback;
  return {
    get kind() {
      return current().kind;
    },
    allow: (key, limit, now, windowMs) => current().allow(key, limit, now, windowMs),
    blocked: (key, limit, now, windowMs) => current().blocked(key, limit, now, windowMs),
  };
}

/** A process's id among replicas: host, process id and a random part (a restart is a new replica). */
export function newReplicaId(): string {
  return `${hostname().split('.')[0] || 'host'}-${process.pid}-${randomBytes(3).toString('hex')}`;
}

/** `active`: this replica runs it. `standby`: another one does (or the lock cannot be checked). */
export type SingletonState = 'active' | 'standby' | 'stopped';

export interface SingletonOptions {
  /** The lock's name: `heartbeat`, `channel:telegram`. */
  name: string;
  /** The locks to use; none (undefined) runs it without one. Read at each attempt. */
  locks: () => Locks | undefined;
  /** Starts the work: each time this replica gets the lock. */
  start(): void | Promise<void>;
  /** Stops it: when ended, or when the lock is lost. */
  stop(): void | Promise<void>;
  logger: Logger;
  /** How often a standby replica tries for the lock. Default 10 s. */
  retryMs?: number;
  /** Told when the state changes; `problem` when the locks cannot be reached. */
  onState?(state: SingletonState, problem?: string): void;
}

/**
 * Runs something on one replica at a time (ADR 0030 step 4): the heartbeat, polled inbound
 * sources, a chat bot. The replica holding the named lock runs it; the others wait on standby and
 * try again every `retryMs`, so one takes over within that time of the holder stopping or losing
 * the lock. With one process (memory locks) it simply runs.
 */
export class Singleton {
  private readonly o: SingletonOptions;
  private held?: HeldLock;
  private begun = false;
  private timer?: ReturnType<typeof setTimeout>;
  private queue: Promise<void> = Promise.resolve();
  private current: SingletonState = 'stopped';

  constructor(options: SingletonOptions) {
    this.o = options;
  }

  get state(): SingletonState {
    return this.current;
  }

  /** Tries for the lock now and keeps trying while on standby. Resolves after the first try. */
  begin(): Promise<void> {
    if (this.begun) return this.queue;
    this.begun = true;
    return this.serial(() => this.attempt());
  }

  /** Stops the work if it runs here and gives the lock up. */
  end(): Promise<void> {
    this.begun = false;
    clearTimeout(this.timer);
    return this.serial(async () => {
      const lock = this.held;
      this.held = undefined;
      if (lock) {
        await this.safely('stop', () => this.o.stop());
        await lock.release().catch(() => undefined);
      }
      this.set('stopped');
    });
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(fn, fn);
    return this.queue;
  }

  private set(state: SingletonState, problem?: string): void {
    this.current = state;
    this.o.onState?.(state, problem);
  }

  private retry(): void {
    if (!this.begun) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.serial(() => this.attempt()), this.o.retryMs ?? 10_000);
    this.timer.unref();
  }

  private async safely(what: string, fn: () => void | Promise<void>): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (err) {
      this.o.logger.warn(`${this.o.name}: could not ${what}`, { error: describeError(err) });
      return false;
    }
  }

  private async attempt(): Promise<void> {
    if (!this.begun || this.held) return;
    const locks = this.o.locks();
    let lock: HeldLock | undefined;
    if (!locks) lock = { name: this.o.name, lost: new AbortController().signal, release: () => Promise.resolve() };
    else {
      try {
        lock = await locks.tryAcquire(this.o.name);
      } catch (err) {
        this.set('standby', `the ${locks.kind} locks cannot be reached (${describeError(err)}), so it is not run here until they can`);
        this.retry();
        return;
      }
    }
    if (!lock) {
      // Debug only: diagnostics say it where it matters (a bot or source that is off is never "on standby" there).
      if (this.current !== 'standby') this.o.logger.debug(`${this.o.name}: another replica runs it; this one waits on standby`);
      this.set('standby');
      this.retry();
      return;
    }
    const taken = lock;
    this.held = taken;
    taken.lost.addEventListener('abort', () => void this.serial(() => this.lose(taken)), { once: true });
    if (await this.safely('start', () => this.o.start())) {
      if (this.current === 'standby') this.o.logger.info(`${this.o.name}: taken over; it runs on this replica now`);
      this.set('active');
      return;
    }
    // Could not start: let another replica (or the next try here) have it.
    this.held = undefined;
    await taken.release().catch(() => undefined);
    this.set('standby', 'it could not start here; see the log');
    this.retry();
  }

  private async lose(lock: HeldLock): Promise<void> {
    if (this.held !== lock) return;
    this.held = undefined;
    this.o.logger.warn(`${this.o.name}: lost its lock; stopped here so that only one replica runs it`);
    await this.safely('stop', () => this.o.stop());
    this.set('standby', 'its lock was lost; trying to take it again');
    this.retry();
  }
}
