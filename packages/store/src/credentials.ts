import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { Db } from './driver.ts';

const VERSION = 'v1';

/**
 * Credentials this instance holds for other services (OAuth tokens for MCP servers, later
 * peer keys), encrypted with AES-256-GCM under a key kept in the secret store. A copy of
 * the database alone does not reveal them. The row's kind and name are bound to the
 * ciphertext, so a value cannot be moved to another row and still decrypt.
 */
export class CredentialStore {
  private readonly db: Db;
  private readonly key: () => string | undefined;
  private readonly now: () => number;

  /** `key` returns the secret the encryption key is derived from; undefined = cannot store. */
  constructor(db: Db, key: () => string | undefined, now: () => number = Date.now) {
    this.db = db;
    this.key = key;
    this.now = now;
  }

  private cipherKey(): Buffer {
    const secret = this.key();
    if (!secret) throw new Error('credentials cannot be stored: there is no writable secret store for the encryption key');
    return createHash('sha256').update(`agento-credentials:${secret}`).digest();
  }

  /** The stored value, or undefined when there is none or it cannot be read (key changed, damaged row). */
  async get<T>(kind: string, name: string): Promise<T | undefined> {
    const row = await this.db.selectFrom('credentials').select('data').where('kind', '=', kind).where('name', '=', name).executeTakeFirst();
    return row ? this.open<T>(kind, name, row.data) : undefined;
  }

  /** Reads what `seal` made for the same kind and name; undefined when it cannot be read. */
  open<T>(kind: string, name: string, sealed: string): T | undefined {
    try {
      const [version, iv, tag, body] = sealed.split('.');
      if (version !== VERSION || !iv || !tag || body === undefined) return undefined;
      const decipher = createDecipheriv('aes-256-gcm', this.cipherKey(), Buffer.from(iv, 'base64url'));
      decipher.setAAD(Buffer.from(`${kind}/${name}`));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      const plain = Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]);
      return JSON.parse(plain.toString('utf8')) as T;
    } catch {
      return undefined;
    }
  }

  /** Encrypts a value for a row kept elsewhere. */
  seal(kind: string, name: string, value: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.cipherKey(), iv);
    cipher.setAAD(Buffer.from(`${kind}/${name}`));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return [VERSION, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
  }

  /** Stores the value if there is none yet. False when another process was first. */
  async create(kind: string, name: string, value: unknown): Promise<boolean> {
    const r = await this.db
      .insertInto('credentials')
      .values({ kind, name, data: this.seal(kind, name, value), updated_at: this.now() })
      .onConflict((oc) => oc.columns(['kind', 'name']).doNothing())
      .executeTakeFirst();
    return Number(r.numInsertedOrUpdatedRows ?? 0) > 0;
  }

  async put(kind: string, name: string, value: unknown): Promise<void> {
    const data = this.seal(kind, name, value);
    await this.db
      .insertInto('credentials')
      .values({ kind, name, data, updated_at: this.now() })
      .onConflict((oc) => oc.columns(['kind', 'name']).doUpdateSet({ data, updated_at: this.now() }))
      .execute();
  }

  /** Reads, changes and writes one value. `change` returning undefined deletes it. */
  async update<T>(kind: string, name: string, change: (current: T | undefined) => T | undefined): Promise<T | undefined> {
    const next = change(await this.get<T>(kind, name));
    if (next === undefined) await this.delete(kind, name);
    else await this.put(kind, name, next);
    return next;
  }

  async delete(kind: string, name: string): Promise<boolean> {
    const r = await this.db.deleteFrom('credentials').where('kind', '=', kind).where('name', '=', name).executeTakeFirst();
    return Number(r.numDeletedRows) > 0;
  }

  async names(kind: string): Promise<string[]> {
    return (await this.db.selectFrom('credentials').select('name').where('kind', '=', kind).orderBy('name').execute()).map((r) => r.name);
  }
}
