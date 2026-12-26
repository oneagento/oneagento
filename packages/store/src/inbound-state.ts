import type { Db } from './driver.ts';

/**
 * The last snapshot of each polled inbound source: a file listing, the last answer of a
 * polled URL, the ids a social source has seen. Kept with a fingerprint of what the source
 * watches; a source whose settings changed gets nothing back and starts afresh.
 */
export class InboundStateStore {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  async load(source: string, fingerprint: string): Promise<unknown> {
    const row = await this.db.selectFrom('inbound_state').selectAll().where('source', '=', source).executeTakeFirst();
    if (!row || row.fingerprint !== fingerprint) return undefined;
    try {
      return JSON.parse(row.state) as unknown;
    } catch {
      return undefined;
    }
  }

  async save(source: string, fingerprint: string, state: unknown): Promise<void> {
    const row = { source, fingerprint, state: JSON.stringify(state), updated_at: this.now() };
    await this.db.insertInto('inbound_state').values(row).onConflict((oc) => oc.column('source').doUpdateSet({ fingerprint: row.fingerprint, state: row.state, updated_at: row.updated_at })).execute();
  }

  /** Sources no longer configured are forgotten. */
  async keepOnly(sources: readonly string[]): Promise<void> {
    let q = this.db.deleteFrom('inbound_state');
    if (sources.length) q = q.where('source', 'not in', [...sources]);
    await q.execute();
  }
}
