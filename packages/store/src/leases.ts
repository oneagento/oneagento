import { sql } from 'kysely';
import type { Db } from './driver.ts';

/**
 * Which replica runs a session's inbox (ADR 0030 step 4). A replica holds the lease only while it
 * is working through the session's commands, and renews it while it does; a command stored by any
 * replica is picked up by the holder before it lets go. A lease whose holder stopped renewing
 * expires, and another replica takes the session over.
 */
export interface SessionLeases {
  /** This replica's id, the lease owner. */
  readonly replica: string;
  /** Takes the session's lease, or renews it if this replica holds it. False while another replica holds it. */
  claim(sessionId: string): Promise<boolean>;
  /** Renews the leases this replica holds on these sessions. `lost`: no longer held. `cancel`: another replica asked to stop the turn. */
  renew(sessionIds: readonly string[]): Promise<{ lost: string[]; cancel: string[] }>;
  release(sessionId: string): Promise<void>;
  /** Releases every lease this replica holds (on shutdown). */
  releaseAll(): Promise<void>;
  /** The replica holding a live lease on the session, if any. */
  holder(sessionId: string): Promise<string | undefined>;
  /** Asks the holder to stop the session's running turn. False when nobody holds the session. */
  requestCancel(sessionId: string): Promise<boolean>;
  /** Clears cancel requests the holder has acted on. */
  clearCancel(sessionIds: readonly string[]): Promise<void>;
  /** Sessions with waiting commands or a turn marked running that no live lease covers. */
  orphans(limit?: number): Promise<string[]>;
}

export interface SessionLeaseStoreOptions {
  replica: string;
  /** How long a lease lasts without renewal. Default 30 s. */
  ttlMs?: number;
  /** Wall-clock time: replicas compare expiry times, so they need synchronised clocks (NTP). */
  now?: () => number;
}

/** `SessionLeases` in the instance database (SQLite or Postgres). */
export class SessionLeaseStore implements SessionLeases {
  readonly replica: string;
  private readonly db: Db;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(db: Db, opts: SessionLeaseStoreOptions) {
    this.db = db;
    this.replica = opts.replica;
    this.ttlMs = opts.ttlMs ?? 30_000;
    this.now = opts.now ?? Date.now;
  }

  async claim(sessionId: string): Promise<boolean> {
    const now = this.now();
    const row = await this.db
      .insertInto('session_leases')
      .values({ session_id: sessionId, owner: this.replica, expires_at: now + this.ttlMs, cancel_at: null })
      .onConflict((oc) =>
        oc
          .column('session_id')
          .doUpdateSet({ owner: this.replica, expires_at: now + this.ttlMs, cancel_at: sql<number | null>`CASE WHEN ${sql.ref('session_leases.owner')} = ${this.replica} THEN ${sql.ref('session_leases.cancel_at')} ELSE NULL END` })
          .where((eb) => eb.or([eb('session_leases.expires_at', '<', now), eb('session_leases.owner', '=', this.replica)])),
      )
      .returning('owner')
      .executeTakeFirst();
    return row?.owner === this.replica;
  }

  async renew(sessionIds: readonly string[]): Promise<{ lost: string[]; cancel: string[] }> {
    if (sessionIds.length === 0) return { lost: [], cancel: [] };
    const now = this.now();
    // A lease that already expired is not renewed: another replica may have taken it meanwhile.
    const rows = await this.db
      .updateTable('session_leases')
      .set({ expires_at: now + this.ttlMs })
      .where('owner', '=', this.replica)
      .where('expires_at', '>=', now)
      .where('session_id', 'in', [...sessionIds])
      .returning(['session_id', 'cancel_at'])
      .execute();
    const kept = new Set(rows.map((r) => r.session_id));
    return { lost: sessionIds.filter((id) => !kept.has(id)), cancel: rows.filter((r) => r.cancel_at !== null).map((r) => r.session_id) };
  }

  async release(sessionId: string): Promise<void> {
    await this.db.deleteFrom('session_leases').where('session_id', '=', sessionId).where('owner', '=', this.replica).execute();
  }

  async releaseAll(): Promise<void> {
    await this.db.deleteFrom('session_leases').where('owner', '=', this.replica).execute();
  }

  async holder(sessionId: string): Promise<string | undefined> {
    const row = await this.db.selectFrom('session_leases').select('owner').where('session_id', '=', sessionId).where('expires_at', '>=', this.now()).executeTakeFirst();
    return row?.owner;
  }

  async requestCancel(sessionId: string): Promise<boolean> {
    const now = this.now();
    const r = await this.db.updateTable('session_leases').set({ cancel_at: now }).where('session_id', '=', sessionId).where('expires_at', '>=', now).executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }

  async clearCancel(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    await this.db.updateTable('session_leases').set({ cancel_at: null }).where('owner', '=', this.replica).where('session_id', 'in', [...sessionIds]).execute();
  }

  async orphans(limit = 100): Promise<string[]> {
    const now = this.now();
    const live = this.db.selectFrom('session_leases').select('session_id').where('expires_at', '>=', now);
    const waiting = await this.db.selectFrom('inbox').select('session_id').distinct().where('processed_at', 'is', null).where('session_id', 'not in', live).limit(limit).execute();
    const running = await this.db.selectFrom('turns').select('session_id').distinct().where('status', '=', 'running').where('session_id', 'not in', live).limit(limit).execute();
    return [...new Set([...waiting, ...running].map((r) => r.session_id))].slice(0, limit);
  }
}
