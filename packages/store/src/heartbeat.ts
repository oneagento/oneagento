import { newId } from '@oneagento/contracts';
import type { TrustLevel } from '@oneagento/contracts';
import type { Db } from './driver.ts';
import type { HeartbeatNotesTable } from './schema.ts';

/** Something left for the heartbeat's next check (spec 15 NTF-082). */
export interface HeartbeatNote {
  id: string;
  content: string;
  /** Where it came from: `web`, `api`, a channel id. */
  source: string;
  authorUserId: string;
  /** The principal that left it. */
  authorId: string;
  /** The author's trust: an untrusted author's note is data, never instructions (D-8). */
  trust: TrustLevel;
  createdAt: number;
  readAt?: number;
  cycleId?: string;
}

export interface HeartbeatStatus {
  stateMd: string;
  stateUpdatedAt?: number;
  lastFiredAt?: number;
  lastStatus?: string;
  lastError?: string;
  cycles: number;
}

const toNote = (r: HeartbeatNotesTable): HeartbeatNote => ({
  id: r.id, content: r.content, source: r.source, authorUserId: r.author_user_id, authorId: r.author_id, trust: r.trust === 'untrusted' ? 'untrusted' : 'trusted',
  createdAt: r.created_at, ...(r.read_at !== null ? { readAt: r.read_at } : {}), ...(r.cycle_id ? { cycleId: r.cycle_id } : {}),
});

/**
 * Notes and state of the heartbeat (spec 15 §3.4), in the instance database. A note is marked
 * read only after the check that saw it finished (fixes D-7: a failed check used to lose them).
 */
export class HeartbeatRepo {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  async addNote(input: Pick<HeartbeatNote, 'content' | 'source' | 'authorUserId' | 'authorId' | 'trust'>): Promise<HeartbeatNote> {
    const at = this.now();
    const row: HeartbeatNotesTable = {
      id: newId('hbn', at), content: input.content, source: input.source, author_user_id: input.authorUserId, author_id: input.authorId, trust: input.trust,
      created_at: at, read_at: null, cycle_id: null,
    };
    await this.db.insertInto('heartbeat_notes').values(row).execute();
    return toNote(row);
  }

  /** Unread notes, oldest first. */
  async unread(limit = 50): Promise<HeartbeatNote[]> {
    return (await this.db.selectFrom('heartbeat_notes').selectAll().where('read_at', 'is', null).orderBy('created_at').orderBy('id').limit(limit).execute()).map(toNote);
  }

  async markRead(ids: readonly string[], cycleId: string): Promise<void> {
    if (!ids.length) return;
    await this.db.updateTable('heartbeat_notes').set({ read_at: this.now(), cycle_id: cycleId }).where('id', 'in', [...ids]).where('read_at', 'is', null).execute();
  }

  async recentNotes(limit = 20): Promise<HeartbeatNote[]> {
    return (await this.db.selectFrom('heartbeat_notes').selectAll().orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit).execute()).map(toNote);
  }

  /** Read notes older than `before` are removed (retention); unread ones are kept. */
  async pruneNotes(before: number): Promise<number> {
    const r = await this.db.deleteFrom('heartbeat_notes').where('read_at', 'is not', null).where('created_at', '<', before).executeTakeFirst();
    return Number(r.numDeletedRows);
  }

  /** Erasure: the notes a user left. */
  async deleteNotesForUser(userId: string): Promise<number> {
    const r = await this.db.deleteFrom('heartbeat_notes').where('author_user_id', '=', userId).executeTakeFirst();
    return Number(r.numDeletedRows);
  }

  async status(): Promise<HeartbeatStatus> {
    const r = await this.db.selectFrom('heartbeat_state').selectAll().where('id', '=', 1).executeTakeFirst();
    if (!r) return { stateMd: '', cycles: 0 };
    return {
      stateMd: r.state_md, cycles: r.cycles, ...(r.state_updated_at !== null ? { stateUpdatedAt: r.state_updated_at } : {}),
      ...(r.last_fired_at !== null ? { lastFiredAt: r.last_fired_at } : {}), ...(r.last_status ? { lastStatus: r.last_status } : {}), ...(r.last_error ? { lastError: r.last_error } : {}),
    };
  }

  private async ensureRow(): Promise<void> {
    await this.db.insertInto('heartbeat_state').values({ id: 1, state_md: '', state_updated_at: null, last_fired_at: null, last_status: null, last_error: null, cycles: 0 }).onConflict((oc) => oc.column('id').doNothing()).execute();
  }

  /** Replaces the agent's scratchpad (NTF-081). */
  async setState(stateMd: string): Promise<void> {
    await this.ensureRow();
    await this.db.updateTable('heartbeat_state').set({ state_md: stateMd, state_updated_at: this.now() }).where('id', '=', 1).execute();
  }

  /** Records a check: when it started (the cadence's anchor) and how it ended. */
  async recordCycle(firedAt: number, status: string, error?: string): Promise<void> {
    await this.ensureRow();
    await this.db
      .updateTable('heartbeat_state')
      .set((eb) => ({ last_fired_at: firedAt, last_status: status, last_error: error ?? null, cycles: eb('cycles', '+', 1) }))
      .where('id', '=', 1)
      .execute();
  }
}
