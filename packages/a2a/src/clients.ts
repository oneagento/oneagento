import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CredentialStore, Db } from '@oneagento/store';

export type ClientStatus = 'pending' | 'approved' | 'rejected' | 'revoked';

/** An agent that registered to call this one: we are its OAuth authorization server. */
export interface A2aClient {
  clientId: string;
  name: string;
  status: ClientStatus;
  agentCardUrl: string | null;
  agentPubkey: string | null;
  createdAt: number;
  approvedAt: number | null;
  lastTokenAt: number | null;
}

/** Our credentials for calling another agent: we are its OAuth client. */
export interface A2aCredential {
  targetUrl: string;
  clientId: string;
  /** Empty while the other agent has not approved us. */
  clientSecret: string;
  status: 'pending' | 'approved';
  createdAt: number;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const trim = (url: string): string => url.replace(/\/+$/, '');

type ClientRow = { client_id: string; name: string; status: string; agent_card_url: string | null; agent_pubkey: string | null; created_at: number; approved_at: number | null; last_token_at: number | null };
const toClient = (r: ClientRow): A2aClient => ({
  clientId: r.client_id, name: r.name, status: r.status as ClientStatus, agentCardUrl: r.agent_card_url, agentPubkey: r.agent_pubkey,
  createdAt: r.created_at, approvedAt: r.approved_at, lastTokenAt: r.last_token_at,
});

/** Where our outbound secrets are kept: the encrypted credential store, one row per agent. */
const SECRET_KIND = 'a2a-peer';

/**
 * Both A2A OAuth tables (migration 0021). Client secrets are kept only as a SHA-256 hash and
 * shown once, at approval. Our outbound secrets go to the encrypted credential store
 * (SEC-V33); `a2a_credentials` holds only the client id and status.
 */
export class A2aClientStore {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly vault: () => CredentialStore | undefined;

  constructor(db: Db, now: () => number = Date.now, vault: () => CredentialStore | undefined = () => undefined) {
    this.db = db;
    this.now = now;
    this.vault = vault;
  }

  private safe(): CredentialStore {
    const v = this.vault();
    if (!v) throw new Error('A2A credentials cannot be stored: the encrypted credential store is not available');
    return v;
  }

  /** A pending client; its secret is made at approval (NET-210). */
  async register(c: { name: string; agentCardUrl?: string | null; agentPubkey?: string | null }): Promise<string> {
    const clientId = randomBytes(8).toString('hex');
    await this.db.insertInto('a2a_clients').values({
      client_id: clientId, client_secret_hash: '', name: c.name, agent_card_url: c.agentCardUrl ?? null, agent_pubkey: c.agentPubkey ?? null,
      status: 'pending', created_at: this.now(), approved_at: null, last_token_at: null,
    }).execute();
    return clientId;
  }

  async countPending(): Promise<number> {
    const row = await this.db.selectFrom('a2a_clients').select((eb) => eb.fn.countAll<number>().as('n')).where('status', '=', 'pending').executeTakeFirst();
    return Number(row?.n ?? 0);
  }

  /** pending → approved with a fresh secret, returned raw this once (NET-216). */
  async approve(clientId: string): Promise<{ client: A2aClient; secret: string } | undefined> {
    const secret = randomBytes(32).toString('base64url');
    const r = await this.db.updateTable('a2a_clients').set({ status: 'approved', approved_at: this.now(), client_secret_hash: sha256(secret) })
      .where('client_id', '=', clientId).where('status', '=', 'pending').executeTakeFirst();
    if (Number(r.numUpdatedRows) !== 1) return undefined;
    const client = await this.get(clientId);
    return client ? { client, secret } : undefined;
  }

  async reject(clientId: string): Promise<boolean> {
    const r = await this.db.updateTable('a2a_clients').set({ status: 'rejected' }).where('client_id', '=', clientId).where('status', '=', 'pending').executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  /** pending or approved → revoked; its tokens stop working at once (SEC-V16). */
  async revoke(clientId: string): Promise<boolean> {
    const r = await this.db.updateTable('a2a_clients').set({ status: 'revoked' }).where('client_id', '=', clientId).where('status', 'in', ['pending', 'approved']).executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  /** The approved client these credentials belong to (constant-time compare), noting the use. */
  async verify(clientId: string, secret: string): Promise<A2aClient | undefined> {
    const row = await this.db.selectFrom('a2a_clients').selectAll().where('client_id', '=', clientId).executeTakeFirst();
    if (row?.status !== 'approved' || !row.client_secret_hash) return undefined;
    const a = Buffer.from(sha256(secret), 'hex');
    const b = Buffer.from(row.client_secret_hash, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
    const now = this.now();
    await this.db.updateTable('a2a_clients').set({ last_token_at: now }).where('client_id', '=', clientId).execute();
    return toClient({ ...row, last_token_at: now });
  }

  async get(clientId: string): Promise<A2aClient | undefined> {
    const row = await this.db.selectFrom('a2a_clients').selectAll().where('client_id', '=', clientId).executeTakeFirst();
    return row ? toClient(row) : undefined;
  }

  async list(status?: string): Promise<A2aClient[]> {
    let q = this.db.selectFrom('a2a_clients').selectAll().orderBy('created_at', 'desc');
    if (status) q = q.where('status', '=', status);
    return (await q.execute()).map(toClient);
  }

  // ── outbound credentials ────────────────────────────────────────────────

  async putCredential(c: { targetUrl: string; clientId: string; clientSecret: string; status: 'pending' | 'approved' }): Promise<void> {
    const target = trim(c.targetUrl);
    // The secret first: a row never says approved without a secret that can be read.
    if (c.clientSecret) await this.safe().put(SECRET_KIND, target, c.clientSecret);
    else await this.vault()?.delete(SECRET_KIND, target);
    const row = { target_url: target, client_id: c.clientId, client_secret: '', status: c.status, created_at: this.now() };
    await this.db.insertInto('a2a_credentials').values(row)
      .onConflict((oc) => oc.column('target_url').doUpdateSet({ client_id: row.client_id, client_secret: row.client_secret, status: row.status, created_at: row.created_at }))
      .execute();
  }

  async getCredential(targetUrl: string): Promise<A2aCredential | undefined> {
    const row = await this.db.selectFrom('a2a_credentials').selectAll().where('target_url', '=', trim(targetUrl)).executeTakeFirst();
    if (!row) return undefined;
    // A secret saved in plain text by an earlier build moves to the encrypted store now.
    if (row.client_secret) {
      await this.safe().put(SECRET_KIND, row.target_url, row.client_secret);
      await this.db.updateTable('a2a_credentials').set({ client_secret: '' }).where('target_url', '=', row.target_url).execute();
    }
    const secret = row.client_secret || ((await this.vault()?.get<string>(SECRET_KIND, row.target_url)) ?? '');
    return { targetUrl: row.target_url, clientId: row.client_id, clientSecret: secret, status: row.status as A2aCredential['status'], createdAt: row.created_at };
  }

  /** Every agent we registered with; secrets are not read (`clientSecret` is empty). */
  async listCredentials(): Promise<A2aCredential[]> {
    const rows = await this.db.selectFrom('a2a_credentials').selectAll().orderBy('target_url').execute();
    return rows.map((row) => ({ targetUrl: row.target_url, clientId: row.client_id, clientSecret: '', status: row.status as A2aCredential['status'], createdAt: row.created_at }));
  }

  async deleteCredential(targetUrl: string): Promise<boolean> {
    const target = trim(targetUrl);
    await this.vault()?.delete(SECRET_KIND, target);
    const r = await this.db.deleteFrom('a2a_credentials').where('target_url', '=', target).executeTakeFirst();
    return Number(r.numDeletedRows) === 1;
  }
}
