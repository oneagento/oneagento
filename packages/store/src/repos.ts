import type { Actor, OverlayEntry, OverlayStore } from '@oneagento/config';
import type { Db } from './driver.ts';

export class UsersRepo {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  async ensure(id: string, displayName?: string): Promise<void> {
    await this.db
      .insertInto('users')
      .values({ id, display_name: displayName ?? null, created_at: this.now() })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
  }

  async exists(id: string): Promise<boolean> {
    return Boolean(await this.db.selectFrom('users').select('id').where('id', '=', id).executeTakeFirst());
  }

  /** Maps a platform identity (e.g. a Telegram user id) to a user. Re-linking moves it. */
  async linkIdentity(surface: string, platformRef: string, userId: string): Promise<void> {
    await this.ensure(userId);
    await this.db
      .insertInto('identities')
      .values({ surface, platform_ref: platformRef, user_id: userId, created_at: this.now() })
      .onConflict((oc) => oc.columns(['surface', 'platform_ref']).doUpdateSet({ user_id: userId }))
      .execute();
  }

  async resolveIdentity(surface: string, platformRef: string): Promise<string | undefined> {
    const row = await this.db.selectFrom('identities').select('user_id').where('surface', '=', surface).where('platform_ref', '=', platformRef).executeTakeFirst();
    return row?.user_id;
  }

  async identitiesOf(userId: string): Promise<{ surface: string; platformRef: string }[]> {
    const rows = await this.db.selectFrom('identities').select(['surface', 'platform_ref']).where('user_id', '=', userId).orderBy('surface').execute();
    return rows.map((r) => ({ surface: r.surface, platformRef: r.platform_ref }));
  }

  /** Removes the user and, by cascade, everything owned by them. */
  async erase(userId: string): Promise<boolean> {
    const r = await this.db.deleteFrom('users').where('id', '=', userId).executeTakeFirst();
    return Number(r.numDeletedRows) > 0;
  }
}

export interface SecurityEvent {
  id: number;
  ts: number;
  kind: string;
  principalId: string | null;
  detail: Record<string, unknown>;
}

/** Append-only audit trail: auth failures, approvals, config changes, token mint/revoke. */
export class SecurityEventsRepo {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  async append(kind: string, detail: Record<string, unknown> = {}, principalId?: string): Promise<void> {
    await this.db.insertInto('security_events').values({ ts: this.now(), kind, principal_id: principalId ?? null, detail: JSON.stringify(detail) }).execute();
  }

  async list(opts: { kind?: string; since?: number; limit?: number; beforeId?: number } = {}): Promise<SecurityEvent[]> {
    let q = this.db.selectFrom('security_events').selectAll();
    if (opts.kind) q = q.where('kind', '=', opts.kind);
    if (opts.since !== undefined) q = q.where('ts', '>=', opts.since);
    if (opts.beforeId !== undefined) q = q.where('id', '<', opts.beforeId);
    const rows = await q.orderBy('id', 'desc').limit(opts.limit ?? 100).execute();
    return rows.map((r) => ({ id: r.id, ts: r.ts, kind: r.kind, principalId: r.principal_id, detail: JSON.parse(r.detail) as Record<string, unknown> }));
  }
}

/**
 * Runtime config changes kept in the database. Reads are served from memory (the config
 * service is synchronous); writes go to the database in order. Call `flush()` to wait for
 * pending writes, e.g. before reporting a change as saved or at shutdown. With `shared`
 * (Postgres, where several copies of the agent may run), `refresh()` takes over what the others changed.
 */
export class DbOverlayStore implements OverlayStore {
  private readonly db: Db;
  private entries = new Map<string, OverlayEntry>();
  private readonly onError: (err: unknown) => void;
  private readonly shared: boolean;
  private queue: Promise<void> = Promise.resolve();
  /** Changes made here so far: a read that began before one of them is out of date. */
  private writes = 0;
  /** Paths whose last write failed; `refresh` writes them again before it reads. */
  private readonly unsaved = new Set<string>();

  constructor(db: Db, onError: (err: unknown) => void = () => undefined, opts: { shared?: boolean } = {}) {
    this.db = db;
    this.onError = onError;
    this.shared = opts.shared ?? false;
  }

  /** Loads stored changes. Must be awaited once before the config service is created. */
  async init(): Promise<void> {
    this.entries = await this.stored();
  }

  private async stored(): Promise<Map<string, OverlayEntry>> {
    const rows = await this.db.selectFrom('config_overrides').selectAll().orderBy('created_at').orderBy('path').execute();
    return new Map(rows.map((r) => [r.path, {
      path: r.path,
      value: JSON.parse(r.value) as unknown,
      baseline: r.baseline === null ? undefined : (JSON.parse(r.baseline) as unknown),
      actor: JSON.parse(r.actor) as Actor,
      reason: r.reason ?? undefined,
      createdAt: r.created_at,
    }]));
  }

  list(): OverlayEntry[] {
    return [...this.entries.values()];
  }

  put(entry: OverlayEntry): void {
    // Changes apply in the order they were made, so one made again goes to the end.
    this.entries.delete(entry.path);
    this.entries.set(entry.path, entry);
    this.enqueue([entry.path], () => this.save(entry));
  }

  delete(path: string): boolean {
    const had = this.entries.delete(path);
    if (had) this.enqueue([path], () => this.remove(path));
    return had;
  }

  clear(): void {
    const paths = [...this.entries.keys()];
    this.entries.clear();
    this.enqueue(paths, async () => void (await this.db.deleteFrom('config_overrides').execute()));
  }

  flush(): Promise<void> {
    return this.queue;
  }

  /** In order with the writes, so that a change made here is never taken back by an older read. */
  refresh(): Promise<boolean> {
    if (!this.shared) return Promise.resolve(false);
    const writes = this.writes;
    const run = this.queue.then(async () => {
      for (const path of this.unsaved) {
        const entry = this.entries.get(path);
        await (entry ? this.save(entry) : this.remove(path));
        this.unsaved.delete(path);
      }
      const stored = await this.stored();
      if (this.writes !== writes || JSON.stringify([...stored]) === JSON.stringify([...this.entries].map(([path, e]) => [path, plain(e)]))) return false;
      this.entries = stored;
      return true;
    });
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async save(entry: OverlayEntry): Promise<void> {
    const row = {
      value: JSON.stringify(entry.value),
      baseline: entry.baseline === undefined ? null : JSON.stringify(entry.baseline),
      actor: JSON.stringify(entry.actor),
      reason: entry.reason ?? null,
      created_at: entry.createdAt,
    };
    await this.db.insertInto('config_overrides').values({ path: entry.path, ...row }).onConflict((oc) => oc.column('path').doUpdateSet(row)).execute();
  }

  private async remove(path: string): Promise<void> {
    await this.db.deleteFrom('config_overrides').where('path', '=', path).execute();
  }

  private enqueue(paths: string[], op: () => Promise<void>): void {
    this.writes++;
    this.queue = this.queue.then(op).then(
      () => paths.forEach((p) => this.unsaved.delete(p)),
      (err: unknown) => {
        paths.forEach((p) => this.unsaved.add(p));
        this.onError(err);
      },
    );
  }
}

/** An entry with its keys in the order `stored()` gives them, to compare the two. */
const plain = (e: OverlayEntry): OverlayEntry => ({ path: e.path, value: e.value, baseline: e.baseline, actor: e.actor, reason: e.reason, createdAt: e.createdAt });
