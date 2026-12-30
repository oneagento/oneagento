import { createHash, randomBytes } from 'node:crypto';
import type { CredentialStore } from './credentials.ts';
import type { Db } from './driver.ts';

/**
 * Values that can be fetched once, by whoever brings back the secret made for them, on any server that
 * shares the database. Only a hash of the secret is stored, and the value is encrypted.
 */
export class OneTimeStore {
  private readonly db: Db;
  private readonly crypt: () => CredentialStore;
  private readonly now: () => number;

  constructor(db: Db, crypt: () => CredentialStore, now: () => number = Date.now) {
    this.db = db;
    this.crypt = crypt;
    this.now = now;
  }

  private id(kind: string, secret: string): string {
    return createHash('sha256').update(`${kind}\0${secret}`).digest('hex');
  }

  /** Keeps a value and returns the secret that fetches it. */
  async put(kind: string, value: unknown, ttlMs: number): Promise<string> {
    const now = this.now();
    await this.db.deleteFrom('one_time').where('expires_at', '<=', now).execute();
    const secret = randomBytes(32).toString('base64url');
    const id = this.id(kind, secret);
    await this.db.insertInto('one_time').values({ id, kind, data: this.crypt().seal(kind, id, value), expires_at: now + ttlMs }).execute();
    return secret;
  }

  /** The value, for the first who asks; undefined when it is gone, too old or was never there. */
  async take<T>(kind: string, secret: string): Promise<T | undefined> {
    const id = this.id(kind, secret);
    // One statement, so of two requests at the same moment only one gets the row.
    const row = await this.db.deleteFrom('one_time').where('id', '=', id).where('kind', '=', kind).returning(['data', 'expires_at']).executeTakeFirst();
    return row && Number(row.expires_at) > this.now() ? this.crypt().open<T>(kind, id, row.data) : undefined;
  }
}
