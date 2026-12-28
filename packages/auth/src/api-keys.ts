import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db } from '@oneagento/store';

export interface ApiKey {
  keyId: string;
  name: string;
  role: string;
  /** Browser origins the key may be used from. Empty = any. */
  origins: string[];
  /** The holder may say which of its own users is calling (`X-AgentO-User`). */
  trustedUser: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/** API keys look like `ak_<id>.<secret>`. Only a hash of the secret is stored. */
export class ApiKeyStore {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  /** The full token is returned here and never again. */
  async create(input: { name?: string; role: string; origins?: string[]; trustedUser?: boolean }): Promise<ApiKey & { token: string }> {
    const keyId = randomBytes(8).toString('hex');
    const secret = randomBytes(32).toString('base64url');
    const row = {
      key_id: keyId, name: input.name?.trim() || 'unnamed', secret_hash: sha256(secret).toString('hex'), role: input.role,
      origins: JSON.stringify(input.origins ?? []), trusted_user: input.trustedUser ? 1 : 0, created_at: this.now(), last_used_at: null, revoked_at: null,
    };
    await this.db.insertInto('api_keys').values(row).execute();
    return { ...toKey(row), token: `ak_${keyId}.${secret}` };
  }

  async verify(token: string): Promise<ApiKey | undefined> {
    if (!token.startsWith('ak_')) return undefined;
    const dot = token.indexOf('.');
    const keyId = dot > 3 ? token.slice(3, dot) : '';
    const secret = dot > 3 ? token.slice(dot + 1) : '';
    if (!keyId || !secret) return undefined;
    const row = await this.db.selectFrom('api_keys').selectAll().where('key_id', '=', keyId).executeTakeFirst();
    if (!row || row.revoked_at !== null) return undefined;
    if (!timingSafeEqual(sha256(secret), Buffer.from(row.secret_hash, 'hex'))) return undefined;
    await this.db.updateTable('api_keys').set({ last_used_at: this.now() }).where('key_id', '=', keyId).execute();
    return toKey(row);
  }

  async active(keyId: string): Promise<boolean> {
    const row = await this.db.selectFrom('api_keys').select('revoked_at').where('key_id', '=', keyId).executeTakeFirst();
    return row !== undefined && row.revoked_at === null;
  }

  /** True when an active key was revoked. */
  async revoke(keyId: string): Promise<boolean> {
    const r = await this.db.updateTable('api_keys').set({ revoked_at: this.now() }).where('key_id', '=', keyId).where('revoked_at', 'is', null).executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }

  async list(): Promise<ApiKey[]> {
    return (await this.db.selectFrom('api_keys').selectAll().orderBy('created_at').execute()).map(toKey);
  }
}

function toKey(r: { key_id: string; name: string; role: string; origins: string; trusted_user: number; created_at: number; last_used_at: number | null; revoked_at: number | null }): ApiKey {
  return {
    keyId: r.key_id, name: r.name, role: r.role, origins: JSON.parse(r.origins) as string[], trustedUser: r.trusted_user === 1,
    createdAt: r.created_at, lastUsedAt: r.last_used_at, revokedAt: r.revoked_at,
  };
}
