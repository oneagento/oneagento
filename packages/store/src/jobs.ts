import { sql } from 'kysely';
import { newId } from '@oneagento/contracts';
import type { Clock } from '@oneagento/contracts';
import { dialectOf } from './driver.ts';
import type { Db } from './driver.ts';
import type { JobStatus } from './schema.ts';

export interface Job<P = unknown> {
  id: string;
  kind: string;
  key: string | null;
  payload: P;
  runAt: number;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
}

export interface EnqueueOptions<P> {
  kind: string;
  payload: P;
  /** When to run. Default: now. */
  runAt?: number;
  /** At most one live job per key: enqueueing again returns the existing job. */
  key?: string;
  maxAttempts?: number;
}

/**
 * Durable work queue in the main database. Delivery is at-least-once: a worker leases a
 * job, and if it dies the lease expires and another worker picks the job up again, so
 * handlers must be idempotent or record that they may have run.
 */
export class JobQueue {
  private readonly db: Db;
  private readonly clock: Pick<Clock, 'now'>;

  private readonly pg: boolean;

  constructor(db: Db, clock: Pick<Clock, 'now'>) {
    this.db = db;
    this.clock = clock;
    this.pg = dialectOf(db) === 'postgres';
  }

  async enqueue<P>(opts: EnqueueOptions<P>): Promise<string> {
    const now = this.clock.now();
    if (opts.key) {
      const live = await this.db
        .selectFrom('jobs').select('id').where('key', '=', opts.key).where('status', 'in', ['pending', 'leased']).executeTakeFirst();
      if (live) return live.id;
    }
    const id = newId('job', now);
    try {
      await this.db
        .insertInto('jobs')
        .values({
          id, kind: opts.kind, key: opts.key ?? null, payload: JSON.stringify(opts.payload ?? null), run_at: opts.runAt ?? now,
          status: 'pending', lease_until: null, attempts: 0, max_attempts: opts.maxAttempts ?? 5, last_error: null, created_at: now, updated_at: now,
        })
        .execute();
    } catch (err) {
      // Another process queued the same key between the check above and this insert (jobs_live_key).
      if (!opts.key) throw err;
      const live = await this.db.selectFrom('jobs').select('id').where('key', '=', opts.key).where('status', 'in', ['pending', 'leased']).executeTakeFirst();
      if (!live) throw err;
      return live.id;
    }
    return id;
  }

  /** Takes up to `limit` due jobs of the given kinds and holds them for `leaseMs`. */
  async lease<P = unknown>(kinds: readonly string[], leaseMs: number, limit = 1): Promise<Job<P>[]> {
    if (kinds.length === 0) return [];
    const now = this.clock.now();
    return this.db.transaction().execute(async (tx) => {
      const due = await tx
        .selectFrom('jobs')
        .selectAll()
        .where('kind', 'in', [...kinds])
        .where((eb) =>
          eb.or([
            eb.and([eb('status', '=', 'pending'), eb('run_at', '<=', now)]),
            eb.and([eb('status', '=', 'leased'), eb('lease_until', '<', now)]),
          ]),
        )
        .orderBy('run_at')
        .orderBy('id')
        .limit(limit)
        // Postgres: another replica leasing at the same moment skips these rows instead of taking them too.
        .$if(this.pg, (qb) => qb.forUpdate().skipLocked())
        .execute();
      const out: Job<P>[] = [];
      for (const row of due) {
        if (row.attempts >= row.max_attempts) {
          await tx.updateTable('jobs').set({ status: 'dead', updated_at: now, last_error: row.last_error ?? 'lease expired too many times' }).where('id', '=', row.id).execute();
          continue;
        }
        await tx.updateTable('jobs').set({ status: 'leased', lease_until: now + leaseMs, attempts: row.attempts + 1, updated_at: now }).where('id', '=', row.id).execute();
        out.push(toJob<P>({ ...row, status: 'leased', attempts: row.attempts + 1 }));
      }
      return out;
    });
  }

  async complete(id: string): Promise<void> {
    await this.db.updateTable('jobs').set({ status: 'done', lease_until: null, updated_at: this.clock.now() }).where('id', '=', id).execute();
  }

  /** Records a failure. The job retries after `retryDelayMs` unless its attempts are used up. */
  async fail(id: string, error: string, retryDelayMs: number): Promise<JobStatus> {
    const now = this.clock.now();
    const row = await this.db.selectFrom('jobs').select(['attempts', 'max_attempts']).where('id', '=', id).executeTakeFirst();
    if (!row) return 'dead';
    const status: JobStatus = row.attempts >= row.max_attempts ? 'dead' : 'pending';
    await this.db
      .updateTable('jobs')
      .set({ status, lease_until: null, last_error: error.slice(0, 2000), run_at: status === 'pending' ? now + retryDelayMs : now, updated_at: now })
      .where('id', '=', id)
      .execute();
    return status;
  }

  /**
   * Puts a leased job back to run again later, for work that waits on something (a provider
   * job still running). Not a failure: the attempt is given back. `payload` replaces the stored one.
   */
  async reschedule<P>(id: string, runAt: number, payload?: P): Promise<void> {
    const now = this.clock.now();
    await this.db
      .updateTable('jobs')
      .set((eb) => ({
        status: 'pending', lease_until: null, run_at: runAt, updated_at: now, attempts: sql<number>`CASE WHEN ${eb.ref("attempts")} > 0 THEN ${eb.ref("attempts")} - 1 ELSE 0 END`,
        ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
      }))
      .where('id', '=', id).where('status', '=', 'leased')
      .execute();
  }

  /** Extends a lease for long-running work. */
  async heartbeat(id: string, leaseMs: number): Promise<void> {
    const now = this.clock.now();
    await this.db.updateTable('jobs').set({ lease_until: now + leaseMs, updated_at: now }).where('id', '=', id).where('status', '=', 'leased').execute();
  }

  async cancel(id: string): Promise<boolean> {
    const r = await this.db
      .updateTable('jobs').set({ status: 'cancelled', lease_until: null, updated_at: this.clock.now() })
      .where('id', '=', id).where('status', 'in', ['pending', 'leased']).executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }

  async get<P = unknown>(id: string): Promise<Job<P> | undefined> {
    const row = await this.db.selectFrom('jobs').selectAll().where('id', '=', id).executeTakeFirst();
    return row ? toJob<P>(row) : undefined;
  }

  async list<P = unknown>(filter: { kind?: string; status?: JobStatus } = {}): Promise<Job<P>[]> {
    let q = this.db.selectFrom('jobs').selectAll();
    if (filter.kind) q = q.where('kind', '=', filter.kind);
    if (filter.status) q = q.where('status', '=', filter.status);
    return (await q.orderBy('run_at').orderBy('id').execute()).map((r) => toJob<P>(r));
  }

  /** Deletes jobs whose key begins like this, whatever their state. */
  async removeKeys(prefix: string): Promise<number> {
    const r = await this.db.deleteFrom('jobs').where(sql<boolean>`key like ${likePrefix(prefix)} escape '!'`).executeTakeFirst();
    return Number(r.numDeletedRows);
  }

  /** Deletes jobs of kinds that begin like this and are none of `keep`, queued before the cutoff. */
  async dropKinds(prefix: string, keep: readonly string[], olderThan: number): Promise<number> {
    let q = this.db.deleteFrom('jobs').where(sql<boolean>`kind like ${likePrefix(prefix)} escape '!'`).where('created_at', '<', olderThan);
    if (keep.length) q = q.where('kind', 'not in', [...keep]);
    return Number((await q.executeTakeFirst()).numDeletedRows);
  }

  /** Deletes finished jobs older than the cutoff. Returns how many were removed. */
  async prune(olderThan: number): Promise<number> {
    const r = await this.db.deleteFrom('jobs').where('status', 'in', ['done', 'dead', 'cancelled']).where('updated_at', '<', olderThan).executeTakeFirst();
    return Number(r.numDeletedRows);
  }
}

const likePrefix = (prefix: string): string => `${prefix.replace(/[!%_]/g, '!$&')}%`;

function toJob<P>(row: { id: string; kind: string; key: string | null; payload: string; run_at: number; status: JobStatus; attempts: number; max_attempts: number; last_error: string | null }): Job<P> {
  return {
    id: row.id, kind: row.kind, key: row.key, payload: JSON.parse(row.payload) as P, runAt: row.run_at, status: row.status,
    attempts: row.attempts, maxAttempts: row.max_attempts, lastError: row.last_error,
  };
}
