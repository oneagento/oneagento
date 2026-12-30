import type { CredentialStore } from './credentials.ts';
import type { Db } from './driver.ts';

const KIND = 'connection';
/** Longer than a login server takes to answer. A server that stopped in between does not block the next one for longer. */
const RENEWING_MS = 30_000;

export interface StoredConnection<T> {
  service: string;
  userId: string;
  data: T;
  version: number;
  connectedAt: number;
}

/** Accounts of people at other services, one per person and service. What is in them is encrypted. */
export class ConnectionStore {
  private readonly db: Db;
  private readonly crypt: () => CredentialStore;
  private readonly now: () => number;

  constructor(db: Db, crypt: () => CredentialStore, now: () => number = Date.now) {
    this.db = db;
    this.crypt = crypt;
    this.now = now;
  }

  /** Bound to both, so a row copied to another person cannot be read. */
  private name(service: string, userId: string): string {
    return JSON.stringify([service, userId]);
  }

  async get<T>(service: string, userId: string): Promise<StoredConnection<T> | undefined> {
    const r = await this.db.selectFrom('connections').selectAll().where('service', '=', service).where('user_id', '=', userId).executeTakeFirst();
    const data = r && this.crypt().open<T>(KIND, this.name(service, userId), r.data);
    return r && data !== undefined ? { service, userId, data, version: Number(r.version), connectedAt: Number(r.connected_at) } : undefined;
  }

  /** A new connection, in place of an earlier one. No version is used twice, so a renewal of the earlier one cannot land here. */
  async put(service: string, userId: string, data: unknown): Promise<void> {
    const now = this.now();
    const row = { data: this.crypt().seal(KIND, this.name(service, userId), data), renewing_until: 0, connected_at: now, updated_at: now };
    await this.db
      .insertInto('connections').values({ service, user_id: userId, version: now, ...row })
      .onConflict((oc) => oc.columns(['service', 'user_id']).doUpdateSet((eb) => ({ ...row, version: eb.case().when('connections.version', '<', now).then(now).else(eb('connections.version', '+', 1)).end() })))
      .execute();
  }

  /** True for the one who may renew this version now. A key that can be used for renewing once must not be sent twice. */
  async claim(c: Pick<StoredConnection<unknown>, 'service' | 'userId' | 'version'>): Promise<boolean> {
    const now = this.now();
    const r = await this.db
      .updateTable('connections').set({ renewing_until: now + RENEWING_MS })
      .where('service', '=', c.service).where('user_id', '=', c.userId).where('version', '=', c.version).where('renewing_until', '<=', now).executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  /** What the claim gave, or nothing: then the next one may try. False when the connection has ended or is another one now. */
  async renewed(c: Pick<StoredConnection<unknown>, 'service' | 'userId' | 'version'>, data?: unknown): Promise<boolean> {
    const change = data === undefined ? {} : { data: this.crypt().seal(KIND, this.name(c.service, c.userId), data), version: c.version + 1, updated_at: this.now() };
    const r = await this.db
      .updateTable('connections').set({ ...change, renewing_until: 0 })
      .where('service', '=', c.service).where('user_id', '=', c.userId).where('version', '=', c.version).executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  /** `version`: only if nobody has changed it since. */
  async delete(service: string, userId: string, version?: number): Promise<boolean> {
    let q = this.db.deleteFrom('connections').where('service', '=', service).where('user_id', '=', userId);
    if (version !== undefined) q = q.where('version', '=', version);
    return Number((await q.executeTakeFirst()).numDeletedRows) > 0;
  }

  async ofUser(userId: string): Promise<{ service: string; connectedAt: number }[]> {
    const rows = await this.db.selectFrom('connections').select(['service', 'connected_at']).where('user_id', '=', userId).orderBy('service').execute();
    return rows.map((r) => ({ service: r.service, connectedAt: Number(r.connected_at) }));
  }

  /** People connected to a service, a page at a time. */
  async usersOf(service: string, after = '', limit = 100): Promise<string[]> {
    return (await this.db.selectFrom('connections').select('user_id').where('service', '=', service).where('user_id', '>', after).orderBy('user_id').limit(limit).execute()).map((r) => r.user_id);
  }
}
