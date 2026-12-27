import { createHash } from 'node:crypto';
import type { Db } from '@oneagento/store';

/** Pending handshakes keep only a hash of the client secret, and look it up by hash (spec 09 D12). */
export const secretHash = (secret: string): string => createHash('sha256').update(secret).digest('hex');

export interface Contact {
  peerId: string;
  peerUrl: string;
  /** Proven by a signed handshake; null for a peer that never signed. */
  pubkey: string | null;
  /** Once true, a plaintext handshake claiming to be this peer is refused. */
  e2e: boolean;
  sessionId: string | null;
  createdAt: number;
  lastConnectedAt: number;
}

export interface Pending {
  requestId: string;
  role: 'inbound' | 'outbound';
  peerId: string;
  peerUrl: string;
  /** sha256 of the client secret; the secret itself is never stored (spec 09 D12). */
  secretHash: string;
  pubkey: string | null;
  e2e: string | null;
  status: 'pending' | 'accepted' | 'rejected';
  address: string | null;
  createdAt: number;
  expiresAt: number;
}

/** Waits for the operator: a reply over the auto-reply limit (whole, D21) or a peer's task request. */
export interface Held {
  heldId: string;
  peerId: string;
  sessionId: string | null;
  kind: 'reply' | 'task';
  text: string;
  args: unknown;
  createdAt: number;
}

type ContactRow = { peer_id: string; peer_url: string; pubkey: string | null; e2e: number; session_id: string | null; created_at: number; last_connected_at: number };
type PendingRow = {
  request_id: string; role: string; peer_id: string; peer_url: string; client_secret: string; server_secret: string | null; pubkey: string | null; e2e: string | null;
  status: string; address: string | null; created_at: number; expires_at: number;
};

const contact = (r: ContactRow): Contact => ({
  peerId: r.peer_id, peerUrl: r.peer_url, pubkey: r.pubkey, e2e: r.e2e === 1, sessionId: r.session_id, createdAt: r.created_at, lastConnectedAt: r.last_connected_at,
});
const pending = (r: PendingRow): Pending => ({
  requestId: r.request_id, role: r.role as Pending['role'], peerId: r.peer_id, peerUrl: r.peer_url, secretHash: r.client_secret,
  pubkey: r.pubkey, e2e: r.e2e, status: r.status as Pending['status'], address: r.address, createdAt: r.created_at, expiresAt: r.expires_at,
});

/** Contacts (peers this agent has connected with) and handshakes in progress (`p2p_*`, migration 0022). */
export class P2pStore {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number) {
    this.db = db;
    this.now = now;
  }

  async contact(peerId: string): Promise<Contact | undefined> {
    const row = await this.db.selectFrom('p2p_contacts').selectAll().where('peer_id', '=', peerId).executeTakeFirst();
    return row ? contact(row) : undefined;
  }

  async contacts(): Promise<Contact[]> {
    return (await this.db.selectFrom('p2p_contacts').selectAll().orderBy('created_at').execute()).map(contact);
  }

  /**
   * Records a connection. A key once proven is kept (an unsigned handshake cannot clear it),
   * E2E once used stays required, and the session is never touched here (TST-1081).
   */
  async remember(c: { peerId: string; peerUrl: string; pubkey?: string | null; e2e: boolean }): Promise<void> {
    const now = this.now();
    const old = await this.contact(c.peerId);
    if (!old) {
      await this.db.insertInto('p2p_contacts').values({
        peer_id: c.peerId, peer_url: c.peerUrl, pubkey: c.pubkey ?? null, e2e: c.e2e ? 1 : 0, session_id: null, created_at: now, last_connected_at: now,
      }).execute();
      return;
    }
    await this.db.updateTable('p2p_contacts').set({
      peer_url: c.peerUrl || old.peerUrl, pubkey: c.pubkey ?? old.pubkey, e2e: c.e2e || old.e2e ? 1 : 0, last_connected_at: now,
    }).where('peer_id', '=', c.peerId).execute();
  }

  /** TST-1080: setting the session keeps the address. */
  async setSession(peerId: string, sessionId: string): Promise<void> {
    await this.db.updateTable('p2p_contacts').set({ session_id: sessionId }).where('peer_id', '=', peerId).execute();
  }

  /** A conversation was erased (spec 09 D4): contacts and held messages keep no link to it. */
  async forgetSession(sessionId: string): Promise<number> {
    const a = await this.db.updateTable('p2p_contacts').set({ session_id: null }).where('session_id', '=', sessionId).executeTakeFirst();
    const b = await this.db.updateTable('p2p_held').set({ session_id: null }).where('session_id', '=', sessionId).executeTakeFirst();
    return Number(a.numUpdatedRows) + Number(b.numUpdatedRows);
  }

  async forget(peerId: string): Promise<boolean> {
    const r = await this.db.deleteFrom('p2p_contacts').where('peer_id', '=', peerId).executeTakeFirst();
    return Number(r.numDeletedRows) > 0;
  }

  /** `clientSecret` is hashed before it is stored; the `client_secret` column holds that hash and `server_secret` stays empty. */
  async addPending(p: Omit<Pending, 'createdAt' | 'expiresAt' | 'status' | 'secretHash'> & { clientSecret: string; ttlMs: number }): Promise<Pending> {
    const now = this.now();
    const row: PendingRow = {
      request_id: p.requestId, role: p.role, peer_id: p.peerId, peer_url: p.peerUrl, client_secret: secretHash(p.clientSecret), server_secret: null, pubkey: p.pubkey,
      e2e: p.e2e, status: 'pending', address: p.address, created_at: now, expires_at: now + p.ttlMs,
    };
    await this.db.insertInto('p2p_pending').values(row).execute();
    return pending(row);
  }

  async pending(requestId: string): Promise<Pending | undefined> {
    const row = await this.db.selectFrom('p2p_pending').selectAll().where('request_id', '=', requestId).where('expires_at', '>=', this.now()).executeTakeFirst();
    return row ? pending(row) : undefined;
  }

  async outboundBySecret(clientSecret: string): Promise<Pending | undefined> {
    const row = await this.db.selectFrom('p2p_pending').selectAll()
      .where('client_secret', '=', secretHash(clientSecret)).where('role', '=', 'outbound').where('expires_at', '>=', this.now()).executeTakeFirst();
    return row ? pending(row) : undefined;
  }

  /** Inbound requests waiting for the operator (NET-514). */
  async waiting(): Promise<Pending[]> {
    return (await this.db.selectFrom('p2p_pending').selectAll()
      .where('role', '=', 'inbound').where('status', '=', 'pending').where('expires_at', '>=', this.now()).orderBy('created_at').execute()).map(pending);
  }

  /** NET-713: this agent's pasted WebRTC invites still waiting for an answer. */
  async invites(): Promise<Pending[]> {
    return (await this.db.selectFrom('p2p_pending').selectAll()
      .where('role', '=', 'outbound').where('peer_url', '=', 'webrtc').where('expires_at', '>=', this.now()).orderBy('created_at').execute()).map(pending);
  }

  async setStatus(requestId: string, status: Pending['status'], fields: { peerId?: string } = {}): Promise<void> {
    await this.db.updateTable('p2p_pending').set({
      status, ...(fields.peerId !== undefined ? { peer_id: fields.peerId } : {}),
    }).where('request_id', '=', requestId).execute();
  }

  async deletePending(requestId: string): Promise<void> {
    await this.db.deleteFrom('p2p_pending').where('request_id', '=', requestId).execute();
  }

  async hold(h: Omit<Held, 'createdAt'>): Promise<Held> {
    const createdAt = this.now();
    await this.db.insertInto('p2p_held').values({
      held_id: h.heldId, peer_id: h.peerId, session_id: h.sessionId, kind: h.kind, text: h.text, args: h.args === undefined ? null : JSON.stringify(h.args), created_at: createdAt,
    }).execute();
    return { ...h, createdAt };
  }

  async held(heldId?: string): Promise<Held[]> {
    let q = this.db.selectFrom('p2p_held').selectAll().orderBy('created_at');
    if (heldId) q = q.where('held_id', '=', heldId);
    return (await q.execute()).map((r) => ({
      heldId: r.held_id, peerId: r.peer_id, sessionId: r.session_id, kind: r.kind as Held['kind'], text: r.text, args: r.args === null ? undefined : (JSON.parse(r.args) as unknown), createdAt: r.created_at,
    }));
  }

  async release(heldId: string): Promise<boolean> {
    const r = await this.db.deleteFrom('p2p_held').where('held_id', '=', heldId).executeTakeFirst();
    return Number(r.numDeletedRows) > 0;
  }

  /** NET-522: expired handshakes go. */
  async sweep(): Promise<number> {
    const r = await this.db.deleteFrom('p2p_pending').where('expires_at', '<', this.now()).executeTakeFirst();
    return Number(r.numDeletedRows);
  }
}
