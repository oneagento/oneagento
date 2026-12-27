import pg from 'pg';
import type { HeldLock, Locks } from '@oneagento/kernel';
import { parsePostgresDsn } from './postgres.ts';

export interface PgAdvisoryLocksOptions {
  /** How often a connection holding locks is checked (default 10 s). A failed check marks every lock lost. */
  checkMs?: number;
}

/**
 * Named locks as Postgres session advisory locks. They live on one connection
 * of their own, opened when the first lock is asked for and outside the store's pool, so a
 * process that dies or loses the network frees its locks when Postgres drops the connection.
 * Names are scoped by the DSN's schema, so instances sharing a database do not contend.
 */
export class PgAdvisoryLocks implements Locks {
  readonly kind = 'postgres';
  private readonly connectionString: string;
  private readonly space: string;
  private readonly checkMs: number;
  private client?: Promise<pg.Client>;
  private readonly held = new Map<string, AbortController>();
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(dsn: string, opts: PgAdvisoryLocksOptions = {}) {
    const target = parsePostgresDsn(dsn);
    this.connectionString = target.connectionString;
    this.space = `agento:locks:${target.schema ?? 'public'}`;
    this.checkMs = opts.checkMs ?? 10_000;
  }

  private connection(): Promise<pg.Client> {
    if (this.client) return this.client;
    const client = new pg.Client({ connectionString: this.connectionString, keepAlive: true, connectionTimeoutMillis: 10_000, query_timeout: 10_000, application_name: 'agento-locks' });
    const drop = (why: string) => {
      if (this.client !== attempt) return;
      this.client = undefined;
      this.loseAll(new Error(why));
      client.end().catch(() => undefined);
    };
    // A lost connection means every lock on it is gone (Postgres frees them).
    client.on('error', (err) => drop(`the locks connection failed: ${err.message}`));
    client.on('end', () => drop('the locks connection closed'));
    const attempt: Promise<pg.Client> = client.connect().then(
      () => client,
      (err: unknown) => {
        if (this.client === attempt) this.client = undefined;
        throw err;
      },
    );
    this.client = attempt;
    return attempt;
  }

  private loseAll(reason: Error): void {
    for (const ctl of this.held.values()) ctl.abort(reason);
    this.held.clear();
    this.stopChecks();
  }

  private startChecks(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      const current = this.client;
      if (!current || this.held.size === 0) return this.stopChecks();
      current.then((c) => c.query('SELECT 1')).catch((err: unknown) => {
        if (this.client !== current) return;
        this.client = undefined;
        this.loseAll(new Error(`the locks connection stopped answering: ${err instanceof Error ? err.message : String(err)}`));
        current.then((c) => c.end()).catch(() => undefined);
      });
    }, this.checkMs);
    this.timer.unref();
  }

  private stopChecks(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async tryAcquire(name: string): Promise<HeldLock | undefined> {
    if (this.closed) throw new Error('locks are closed');
    // Advisory locks are re-entrant per connection; this process holds a name once.
    if (this.held.has(name)) return undefined;
    const ctl = new AbortController();
    this.held.set(name, ctl);
    let ok = false;
    try {
      const client = await this.connection();
      const res = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS ok', [this.space, name]);
      ok = res.rows[0]?.ok === true;
    } finally {
      if (!ok && this.held.get(name) === ctl) this.held.delete(name);
    }
    if (!ok || ctl.signal.aborted) return undefined;
    this.startChecks();
    return {
      name,
      lost: ctl.signal,
      release: async () => {
        if (this.held.get(name) !== ctl) return;
        this.held.delete(name);
        if (this.held.size === 0) this.stopChecks();
        const client = this.client;
        if (!client) return;
        await client.then((c) => c.query('SELECT pg_advisory_unlock(hashtext($1), hashtext($2))', [this.space, name])).catch(() => undefined);
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = undefined;
    this.loseAll(new Error('locks closed'));
    // Ending the session frees every advisory lock it held.
    if (client) {
      await client
        .then(async (c) => {
          await c.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
          await c.end();
        })
        .catch(() => undefined);
    }
  }
}
