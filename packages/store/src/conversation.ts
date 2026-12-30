import { sql } from 'kysely';
import { EPHEMERAL_EVENTS, EVENT_VERSION, Message, Session, SessionCommand, newId, payloadSchema } from '@oneagento/contracts';
import type { ContentPart, EngineEvent, EventPayload, EventType, LedgerEntry, SessionKind, SessionState, TrustLevel, TurnStatus, Usage, ToolSelector } from '@oneagento/contracts';
import { dialectOf } from './driver.ts';
import type { Db } from './driver.ts';
import { JobQueue } from './jobs.ts';
import { ftsWords, pgTsQuery } from './vectors.ts';
import type { MessagesTable, SessionsTable } from './schema.ts';

const DAY_MS = 86_400_000;

export interface CreateSession {
  id?: string;
  ownerUserId: string;
  tenantId?: string;
  agent: string;
  kind?: SessionKind;
  parentId?: string;
  visibility?: Session['visibility'];
  title?: string;
  surface?: string;
}

/**
 * Which part of a conversation the model sees. Messages before `keptFromSeq` are covered by
 * the summary message; tool results before `clearedBeforeSeq` are shown as cleared. Nothing
 * is ever deleted: the full conversation stays stored.
 */
export interface ContextState {
  sessionId: string;
  summaryMessageId?: string;
  keptFromSeq: number;
  clearedBeforeSeq: number;
  /** The current summary text (also in the summary message), fed into the next compaction. */
  summary: string;
  compactions: number;
  updatedAt: number;
}

export interface TurnRecord {
  id: string;
  sessionId: string;
  trigger: string;
  trust: TrustLevel;
  status: TurnStatus;
  startedAt: number;
  completedAt?: number;
  usage?: Usage;
  ledger?: LedgerEntry[];
  error?: string;
}

export interface InboxItem {
  id: string;
  sessionId: string;
  command: SessionCommand;
  receivedAt: number;
}

export type NewMessage = Omit<Message, 'seq' | 'id' | 'createdAt' | 'meta'> & { id?: string; createdAt?: number; meta?: Message['meta'] };

export type NewEvent<T extends EventType = EventType> = {
  [K in T]: { sessionId: string; type: K; payload: EventPayload<K>; turnId?: string; origin?: { surface: string; connectionId?: string } };
}[T];

export class SessionNotFoundError extends Error {
  constructor(id: string) {
    super(`session '${id}' does not exist`);
    this.name = 'SessionNotFoundError';
  }
}

const toSession = (r: SessionsTable): Session => ({
  id: r.id,
  ownerUserId: r.owner_user_id,
  ...(r.tenant_id ? { tenantId: r.tenant_id } : {}),
  agent: r.agent,
  kind: r.kind as SessionKind,
  ...(r.parent_id ? { parentId: r.parent_id } : {}),
  visibility: r.visibility as Session['visibility'],
  state: r.state as SessionState,
  ...(r.model_override ? { modelOverride: r.model_override } : {}),
  ...(r.tool_selector ? { toolSelector: JSON.parse(r.tool_selector) as ToolSelector } : {}),
  ...(r.title ? { title: r.title } : {}),
  ...(r.surface ? { surface: r.surface } : {}),
  ...(r.participants ? { participants: JSON.parse(r.participants) as string[] } : {}),
  createdAt: r.created_at,
  lastActiveAt: r.last_active_at,
});

const toMessage = (r: MessagesTable): Message => ({
  id: r.id,
  sessionId: r.session_id,
  ...(r.turn_id ? { turnId: r.turn_id } : {}),
  seq: r.seq,
  role: r.role as Message['role'],
  parts: JSON.parse(r.parts) as Message['parts'],
  ...(r.author ? { author: JSON.parse(r.author) as Message['author'] } : {}),
  meta: JSON.parse(r.meta) as Message['meta'],
  createdAt: r.created_at,
});

/**
 * Sessions, messages, turns, the durable inbox and the event log.
 *
 * Use `transaction` to make a state change and the events that describe it land together:
 * sequence numbers are assigned inside the transaction, so they are gap-free per session.
 */
export class ConversationStore {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  /** Runs `fn` atomically. Calls made on the store passed to `fn` commit or roll back together. */
  transaction<T>(fn: (store: ConversationStore) => Promise<T>): Promise<T> {
    if (this.db.isTransaction) return fn(this);
    return this.db.transaction().execute((trx) => fn(new ConversationStore(trx, this.now)));
  }

  /** The job queue of the same database. Inside a transaction, jobs are queued with it or not at all. */
  jobs(): JobQueue {
    return new JobQueue(this.db, { now: this.now });
  }

  // ── sessions ──────────────────────────────────────────────────────────────

  async createSession(input: CreateSession): Promise<Session> {
    const now = this.now();
    const session = Session.parse({
      id: input.id ?? newId('ses', now),
      ownerUserId: input.ownerUserId,
      tenantId: input.tenantId,
      agent: input.agent,
      kind: input.kind ?? 'chat',
      parentId: input.parentId,
      visibility: input.visibility ?? 'normal',
      state: 'idle',
      title: input.title,
      surface: input.surface,
      createdAt: now,
      lastActiveAt: now,
    });
    await this.db.insertInto('users').values({ id: session.ownerUserId, display_name: null, created_at: now }).onConflict((oc) => oc.column('id').doNothing()).execute();
    await this.db
      .insertInto('sessions')
      .values({
        id: session.id, owner_user_id: session.ownerUserId, tenant_id: session.tenantId ?? null, agent: session.agent, kind: session.kind,
        parent_id: session.parentId ?? null, visibility: session.visibility, state: session.state, model_override: null, tool_selector: null, title: session.title ?? null, surface: session.surface ?? null,
        created_at: now, last_active_at: now,
      })
      .execute();
    return session;
  }

  async getSession(id: string): Promise<Session | undefined> {
    const row = await this.db.selectFrom('sessions').selectAll().where('id', '=', id).executeTakeFirst();
    return row ? toSession(row) : undefined;
  }

  /** Like `getSession`, but only if the session belongs to this user. */
  async getOwnedSession(id: string, ownerUserId: string): Promise<Session | undefined> {
    const s = await this.getSession(id);
    return s && s.ownerUserId === ownerUserId ? s : undefined;
  }

  /** Lists sessions. Pass `ownerUserId` for anything a non-operator caller can reach. */
  async listSessions(filter: { ownerUserId?: string; kind?: SessionKind; parentId?: string; state?: SessionState; limit?: number; offset?: number; before?: { at: number; id: string } } = {}): Promise<Session[]> {
    let q = this.db.selectFrom('sessions').selectAll();
    if (filter.ownerUserId) q = q.where('owner_user_id', '=', filter.ownerUserId);
    if (filter.kind) q = q.where('kind', '=', filter.kind);
    if (filter.parentId) q = q.where('parent_id', '=', filter.parentId);
    if (filter.state) q = q.where('state', '=', filter.state);
    const before = filter.before;
    if (before) q = q.where((eb) => eb.or([eb('last_active_at', '<', before.at), eb.and([eb('last_active_at', '=', before.at), eb('id', '<', before.id)])]));
    return (await q.orderBy('last_active_at', 'desc').orderBy('id', 'desc').limit(filter.limit ?? 100).offset(filter.offset ?? 0).execute()).map(toSession);
  }

  /**
   * Retention candidates: top-level sessions of these kinds not active since `before`, oldest
   * first, not running. Children (sub-agents) go with their parent.
   */
  async idleSessions(before: number, kinds: readonly SessionKind[], limit = 200): Promise<Session[]> {
    if (!kinds.length) return [];
    const rows = await this.db.selectFrom('sessions').selectAll().where('last_active_at', '<', before).where('kind', 'in', [...kinds]).where('parent_id', 'is', null)
      .where('state', '!=', 'running').orderBy('last_active_at').limit(limit).execute();
    return rows.map(toSession);
  }

  /** Sessions with no messages and nothing waiting, created before `before` (spec 08 ENG-110). */
  async emptySessions(before: number, limit = 500): Promise<Session[]> {
    const rows = await this.db.selectFrom('sessions').selectAll().where('created_at', '<', before)
      .where((eb) => eb.not(eb.exists(eb.selectFrom('messages').select('messages.id').whereRef('messages.session_id', '=', 'sessions.id'))))
      .where((eb) => eb.not(eb.exists(eb.selectFrom('inbox').select('inbox.id').whereRef('inbox.session_id', '=', 'sessions.id').where('inbox.processed_at', 'is', null))))
      .limit(limit).execute();
    return rows.map(toSession);
  }

  /** A session's children (sub-agents, incidents opened from it), any depth not included. */
  async childSessions(parentId: string): Promise<Session[]> {
    return (await this.db.selectFrom('sessions').selectAll().where('parent_id', '=', parentId).execute()).map(toSession);
  }

  async countSessions(filter: { ownerUserId?: string } = {}): Promise<number> {
    let q = this.db.selectFrom('sessions').select((eb) => eb.fn.countAll<number>().as('n'));
    if (filter.ownerUserId) q = q.where('owner_user_id', '=', filter.ownerUserId);
    return Number((await q.executeTakeFirstOrThrow()).n);
  }

  /** Token totals per session, summed over finished turns. */
  async usageTotals(sessionIds: readonly string[]): Promise<Map<string, { inputTokens: number; outputTokens: number }>> {
    const out = new Map<string, { inputTokens: number; outputTokens: number }>();
    if (sessionIds.length === 0) return out;
    const rows = await this.db.selectFrom('turns').select(['session_id', 'usage']).where('session_id', 'in', [...sessionIds]).where('usage', 'is not', null).execute();
    for (const r of rows) {
      const u = JSON.parse(r.usage as string) as { inputTokens?: number; outputTokens?: number };
      const t = out.get(r.session_id) ?? { inputTokens: 0, outputTokens: 0 };
      t.inputTokens += u.inputTokens ?? 0;
      t.outputTokens += u.outputTokens ?? 0;
      out.set(r.session_id, t);
    }
    return out;
  }

  /**
   * Model tokens (in + out) this user has used from the UTC day of `since` on, from the daily
   * usage ledger: tokens stay counted after their conversation is deleted.
   */
  async tokensUsedSince(userId: string, since: number): Promise<number> {
    const row = await this.db
      .selectFrom('usage_daily')
      .select((eb) => [eb.fn.sum<number>('input_tokens').as('i'), eb.fn.sum<number>('output_tokens').as('o')])
      .where('user_id', '=', userId)
      .where('day', '>=', since - (since % DAY_MS))
      .executeTakeFirst();
    return Number(row?.i ?? 0) + Number(row?.o ?? 0);
  }

  async updateSession(id: string, patch: { state?: SessionState; agent?: string; modelOverride?: string | null; toolSelector?: ToolSelector | null; title?: string | null; touch?: boolean }): Promise<void> {
    const set: Partial<SessionsTable> = {};
    if (patch.state !== undefined) set.state = patch.state;
    if (patch.agent !== undefined) set.agent = patch.agent;
    if (patch.modelOverride !== undefined) set.model_override = patch.modelOverride;
    if (patch.toolSelector !== undefined) set.tool_selector = patch.toolSelector === null ? null : JSON.stringify(patch.toolSelector);
    if (patch.title !== undefined) set.title = patch.title;
    if (patch.touch) set.last_active_at = this.now();
    if (Object.keys(set).length === 0) return;
    const r = await this.db.updateTable('sessions').set(set).where('id', '=', id).executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw new SessionNotFoundError(id);
  }

  /** RT-402: records an agent taking part in the conversation (once, in joining order). Returns whether it was new. */
  async addParticipant(id: string, name: string): Promise<boolean> {
    const row = await this.db.selectFrom('sessions').select('participants').where('id', '=', id).executeTakeFirst();
    if (!row) throw new SessionNotFoundError(id);
    const names = row.participants ? (JSON.parse(row.participants) as string[]) : [];
    if (names.includes(name)) return false;
    await this.db.updateTable('sessions').set({ participants: JSON.stringify([...names, name]) }).where('id', '=', id).execute();
    return true;
  }

  /** Removes the session and, by cascade, its messages, turns, inbox, events and child sessions. */
  async deleteSession(id: string): Promise<boolean> {
    const r = await this.db.deleteFrom('sessions').where('id', '=', id).executeTakeFirst();
    return Number(r.numDeletedRows) > 0;
  }

  // ── bindings: names surfaces give to conversations ───────────────────────

  /** Points `key` (per surface and user) at a session, replacing any earlier binding. */
  async bindSession(surface: string, ownerUserId: string, key: string, sessionId: string): Promise<void> {
    await this.db
      .insertInto('session_bindings')
      .values({ surface, owner_user_id: ownerUserId, key, session_id: sessionId, created_at: this.now() })
      .onConflict((oc) => oc.columns(['surface', 'owner_user_id', 'key']).doUpdateSet({ session_id: sessionId, created_at: this.now() }))
      .execute();
  }

  async boundSession(surface: string, ownerUserId: string, key: string): Promise<Session | undefined> {
    const row = await this.db.selectFrom('session_bindings').select('session_id').where('surface', '=', surface).where('owner_user_id', '=', ownerUserId).where('key', '=', key).executeTakeFirst();
    return row ? this.getSession(row.session_id) : undefined;
  }

  /** Every binding of a surface, for all users (a chat channel reconnects its conversations at start). */
  async surfaceBindings(surface: string): Promise<{ ownerUserId: string; key: string; sessionId: string }[]> {
    const rows = await this.db.selectFrom('session_bindings').select(['owner_user_id', 'key', 'session_id']).where('surface', '=', surface).execute();
    return rows.map((r) => ({ ownerUserId: r.owner_user_id, key: r.key, sessionId: r.session_id }));
  }

  async bindings(surface: string, ownerUserId: string): Promise<{ key: string; session: Session }[]> {
    const rows = await this.db
      .selectFrom('session_bindings')
      .innerJoin('sessions', 'sessions.id', 'session_bindings.session_id')
      .selectAll('sessions')
      .select('session_bindings.key as binding_key')
      .where('session_bindings.surface', '=', surface)
      .where('session_bindings.owner_user_id', '=', ownerUserId)
      .orderBy('sessions.last_active_at', 'desc')
      .execute();
    return rows.map((r) => ({ key: r.binding_key, session: toSession(r) }));
  }

  async messageCount(sessionId: string): Promise<number> {
    const row = await this.db.selectFrom('messages').select((eb) => eb.fn.countAll<number>().as('n')).where('session_id', '=', sessionId).executeTakeFirstOrThrow();
    return Number(row.n);
  }

  // ── context state ────────────────────────────────────────────────────────

  async contextState(sessionId: string): Promise<ContextState> {
    const row = await this.db.selectFrom('context_state').selectAll().where('session_id', '=', sessionId).executeTakeFirst();
    if (!row) return { sessionId, keptFromSeq: 0, clearedBeforeSeq: 0, summary: '', compactions: 0, updatedAt: 0 };
    return {
      sessionId, keptFromSeq: row.kept_from_seq, clearedBeforeSeq: row.cleared_before_seq, summary: row.summary, compactions: row.compactions, updatedAt: row.updated_at,
      ...(row.summary_message_id ? { summaryMessageId: row.summary_message_id } : {}),
    };
  }

  async saveContextState(state: Omit<ContextState, 'updatedAt'>): Promise<void> {
    const values = {
      session_id: state.sessionId, summary_message_id: state.summaryMessageId ?? null, kept_from_seq: state.keptFromSeq, cleared_before_seq: state.clearedBeforeSeq,
      summary: state.summary, compactions: state.compactions, updated_at: this.now(),
    };
    const { session_id: _id, ...update } = values;
    await this.db.insertInto('context_state').values(values).onConflict((oc) => oc.column('session_id').doUpdateSet(update)).execute();
  }

  /**
   * Past messages of one user that contain the query's words, best first (history_search,
   * spec 13 MEM-139). Words only, so FTS syntax in the query cannot fail the search; nothing
   * from other users, ever (D18).
   */
  async searchMessages(ownerUserId: string, query: string, limit = 10): Promise<{ messageId: string; sessionId: string; role: string; createdAt: number; snippet: string }[]> {
    const words = ftsWords(query);
    if (!ownerUserId || !words.length) return [];
    if (dialectOf(this.db) === 'postgres') {
      const q = pgTsQuery(words);
      const rows = await sql<{ message_id: string; session_id: string; role: string; created_at: number; snippet: string }>`
        SELECT f.message_id, f.session_id, m.role, m.created_at,
          ts_headline('simple'::regconfig, f.text, ${q}, 'StartSel=[, StopSel=], MaxWords=12, MinWords=4, ShortWord=1, FragmentDelimiter=…, MaxFragments=1') AS snippet
        FROM messages_fts f JOIN messages m ON m.id = f.message_id JOIN sessions s ON s.id = f.session_id
        WHERE f.tsv @@ ${q} AND s.owner_user_id = ${ownerUserId}
        ORDER BY ts_rank(f.tsv, ${q}) DESC, m.created_at DESC LIMIT ${Math.min(50, Math.max(1, limit))}`.execute(this.db);
      return rows.rows.map((r) => ({ messageId: r.message_id, sessionId: r.session_id, role: r.role, createdAt: r.created_at, snippet: r.snippet }));
    }
    const match = words.map((w) => `"${w.replaceAll('"', '""')}"`).join(' OR ');
    const rows = await sql<{ message_id: string; session_id: string; role: string; created_at: number; snippet: string }>`
      SELECT f.message_id, f.session_id, m.role, m.created_at, snippet(messages_fts, 0, '[', ']', '…', 12) AS snippet
      FROM messages_fts f JOIN messages m ON m.id = f.message_id JOIN sessions s ON s.id = f.session_id
      WHERE messages_fts MATCH ${match} AND s.owner_user_id = ${ownerUserId}
      ORDER BY bm25(messages_fts) LIMIT ${Math.min(50, Math.max(1, limit))}`.execute(this.db);
    return rows.rows.map((r) => ({ messageId: r.message_id, sessionId: r.session_id, role: r.role, createdAt: r.created_at, snippet: r.snippet }));
  }

  // ── messages ──────────────────────────────────────────────────────────────

  /** Stores a message at the next sequence number. Rejects messages that break role rules. */
  /** Whether a message of this user's conversations names the file. */
  async usesMedia(ownerUserId: string, mediaId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('messages').innerJoin('sessions', 'sessions.id', 'messages.session_id').select('messages.id')
      .where('sessions.owner_user_id', '=', ownerUserId).where(sql<boolean>`messages.parts like ${`%"${mediaId}"%`}`).limit(1).executeTakeFirst();
    return row !== undefined;
  }

  async appendMessage(input: NewMessage): Promise<Message> {
    const now = this.now();
    return this.transaction(async (tx) => {
      const last = await tx.db.selectFrom('messages').select(sql<number>`coalesce(max(seq), 0)`.as('seq')).where('session_id', '=', input.sessionId).executeTakeFirstOrThrow();
      const message = Message.parse({ ...input, id: input.id ?? newId('msg', now), seq: last.seq + 1, meta: input.meta ?? {}, createdAt: input.createdAt ?? now });
      await tx.db
        .insertInto('messages')
        .values({
          id: message.id, session_id: message.sessionId, turn_id: message.turnId ?? null, seq: message.seq, role: message.role,
          parts: JSON.stringify(message.parts), author: message.author ? JSON.stringify(message.author) : null, meta: JSON.stringify(message.meta),
          created_at: message.createdAt,
        })
        .execute();
      for (const p of message.parts) {
        if (p.type !== 'tool_result') continue;
        await tx.db
          .insertInto('tool_results')
          .values({ session_id: message.sessionId, call_id: p.callId, message_id: message.id, status: p.status })
          .onConflict((oc) => oc.columns(['session_id', 'call_id']).doUpdateSet({ message_id: message.id, status: p.status }))
          .execute();
      }
      return message;
    });
  }

  /** Retention: messages of a session older than `before` go (archives such as `heartbeat-history`). */
  async deleteMessagesBefore(sessionId: string, before: number): Promise<number> {
    return this.transaction(async (tx) => {
      const old = await tx.db.selectFrom('messages').select('id').where('session_id', '=', sessionId).where('created_at', '<', before).execute();
      if (!old.length) return 0;
      const ids = old.map((r) => r.id);
      await tx.db.deleteFrom('tool_results').where('session_id', '=', sessionId).where('message_id', 'in', ids).execute();
      const r = await tx.db.deleteFrom('messages').where('id', 'in', ids).executeTakeFirst();
      return Number(r.numDeletedRows);
    });
  }

  async getMessage(id: string): Promise<Message | undefined> {
    const row = await this.db.selectFrom('messages').selectAll().where('id', '=', id).executeTakeFirst();
    return row ? toMessage(row) : undefined;
  }

  async loadMessages(sessionId: string, opts: { fromSeq?: number; limit?: number } = {}): Promise<Message[]> {
    let q = this.db.selectFrom('messages').selectAll().where('session_id', '=', sessionId);
    if (opts.fromSeq !== undefined) q = q.where('seq', '>=', opts.fromSeq);
    if (opts.limit !== undefined) q = q.limit(opts.limit);
    return (await q.orderBy('seq').execute()).map(toMessage);
  }

  /** The newest `limit` messages, oldest first. */
  async recentMessages(sessionId: string, limit: number): Promise<Message[]> {
    const rows = await this.db.selectFrom('messages').selectAll().where('session_id', '=', sessionId).orderBy('seq', 'desc').limit(limit).execute();
    return rows.reverse().map(toMessage);
  }

  /**
   * Replaces a pending tool result with its real outcome, in place. The previous content
   * is kept as a revision. Returns the updated message, or undefined if there is no
   * pending result for this call (already resolved, or unknown).
   */
  async resolveToolResult(sessionId: string, callId: string, outcome: { status: 'ok' | 'error'; content: ContentPart[] }): Promise<Message | undefined> {
    return this.transaction(async (tx) => {
      const index = await tx.db.selectFrom('tool_results').selectAll().where('session_id', '=', sessionId).where('call_id', '=', callId).executeTakeFirst();
      if (!index || index.status !== 'pending') return undefined;
      const row = await tx.db.selectFrom('messages').selectAll().where('id', '=', index.message_id).executeTakeFirstOrThrow();
      const message = toMessage(row);
      const parts = message.parts.map((p) =>
        p.type === 'tool_result' && p.callId === callId ? { type: 'tool_result' as const, callId, name: p.name, status: outcome.status, content: outcome.content } : p,
      );
      const updated = Message.parse({ ...message, parts });
      await tx.db.insertInto('message_revisions').values({ message_id: message.id, parts: row.parts, replaced_at: this.now() }).execute();
      await tx.db.updateTable('messages').set({ parts: JSON.stringify(updated.parts) }).where('id', '=', message.id).execute();
      await tx.db.updateTable('tool_results').set({ status: outcome.status }).where('session_id', '=', sessionId).where('call_id', '=', callId).execute();
      return updated;
    });
  }

  /** Which of these call ids the conversation has used already. */
  async usedCallIds(sessionId: string, callIds: readonly string[]): Promise<Set<string>> {
    if (!callIds.length) return new Set();
    const rows = await this.db.selectFrom('tool_results').select('call_id').where('session_id', '=', sessionId).where('call_id', 'in', [...callIds]).execute();
    return new Set(rows.map((r) => r.call_id));
  }

  /** Call ids in this session whose result has not arrived yet. */
  async pendingToolCalls(sessionId: string): Promise<string[]> {
    const rows = await this.db.selectFrom('tool_results').select('call_id').where('session_id', '=', sessionId).where('status', '=', 'pending').orderBy('call_id').execute();
    return rows.map((r) => r.call_id);
  }

  async revisionCount(messageId: string): Promise<number> {
    const r = await this.db.selectFrom('message_revisions').select(sql<number>`count(*)`.as('n')).where('message_id', '=', messageId).executeTakeFirstOrThrow();
    return r.n;
  }

  // ── turns ─────────────────────────────────────────────────────────────────

  async startTurn(input: { sessionId: string; trigger: string; trust: TrustLevel; id?: string }): Promise<TurnRecord> {
    const now = this.now();
    const turn: TurnRecord = { id: input.id ?? newId('trn', now), sessionId: input.sessionId, trigger: input.trigger, trust: input.trust, status: 'running', startedAt: now };
    await this.db
      .insertInto('turns')
      .values({ id: turn.id, session_id: turn.sessionId, trigger: turn.trigger, trust: turn.trust, status: 'running', started_at: now, completed_at: null, usage: null, ledger: null, error: null })
      .execute();
    return turn;
  }

  /**
   * Finishes a turn and adds its tokens to the daily usage ledger in the same transaction.
   * The tokens go to `userId` (the principal the turn ran as), else to the conversation's owner.
   * They are added once: a turn already finished is not counted again, and a turn whose
   * conversation was deleted while it ran still counts.
   */
  async completeTurn(id: string, result: { status: Exclude<TurnStatus, 'running'>; usage?: Usage; ledger?: LedgerEntry[]; error?: string; userId?: string }): Promise<void> {
    await this.transaction(async (tx) => {
      const before = await tx.db
        .selectFrom('turns').leftJoin('sessions', 'sessions.id', 'turns.session_id')
        .select(['turns.status', 'sessions.owner_user_id']).where('turns.id', '=', id).executeTakeFirst();
      await tx.db
        .updateTable('turns')
        .set({
          status: result.status, completed_at: tx.now(), usage: result.usage ? JSON.stringify(result.usage) : null,
          ledger: result.ledger ? JSON.stringify(result.ledger) : null, error: result.error ?? null,
        })
        .where('id', '=', id)
        .execute();
      const userId = result.userId ?? before?.owner_user_id ?? undefined;
      const input = result.usage?.inputTokens ?? 0;
      const output = result.usage?.outputTokens ?? 0;
      if (!userId || input + output <= 0 || (before && before.status !== 'running')) return;
      const now = tx.now();
      await tx.db
        .insertInto('usage_daily')
        .values({ user_id: userId, day: now - (now % DAY_MS), input_tokens: input, output_tokens: output, turns: 1 })
        .onConflict((oc) => oc.columns(['user_id', 'day']).doUpdateSet((eb) => ({
          input_tokens: eb('usage_daily.input_tokens', '+', input), output_tokens: eb('usage_daily.output_tokens', '+', output), turns: eb('usage_daily.turns', '+', 1),
        })))
        .execute();
    });
  }

  async getTurn(id: string): Promise<TurnRecord | undefined> {
    const r = await this.db.selectFrom('turns').selectAll().where('id', '=', id).executeTakeFirst();
    if (!r) return undefined;
    return {
      id: r.id, sessionId: r.session_id, trigger: r.trigger, trust: r.trust as TrustLevel, status: r.status as TurnStatus, startedAt: r.started_at,
      ...(r.completed_at !== null ? { completedAt: r.completed_at } : {}),
      ...(r.usage ? { usage: JSON.parse(r.usage) as Usage } : {}),
      ...(r.ledger ? { ledger: JSON.parse(r.ledger) as LedgerEntry[] } : {}),
      ...(r.error ? { error: r.error } : {}),
    };
  }

  /**
   * Boot recovery: turns still marked running belong to a process that died. Marks them
   * crashed and returns them, so each session can be told what happened.
   */
  /**
   * Marks turns still `running` as crashed: every session's at boot, or one session's when a
   * replica takes it over from one that stopped (session leases).
   */
  async markCrashedTurns(sessionId?: string): Promise<{ turnId: string; sessionId: string }[]> {
    return this.transaction(async (tx) => {
      const rows = await tx.db.selectFrom('turns').select(['id', 'session_id']).where('status', '=', 'running')
        .$if(sessionId !== undefined, (q) => q.where('session_id', '=', sessionId as string)).orderBy('started_at').execute();
      if (rows.length === 0) return [];
      await tx.db.updateTable('turns').set({ status: 'crashed', completed_at: this.now(), error: 'the process stopped while this turn was running' }).where('status', '=', 'running')
        .$if(sessionId !== undefined, (q) => q.where('session_id', '=', sessionId as string)).execute();
      await tx.db.updateTable('sessions').set({ state: 'idle' }).where('state', '=', 'running')
        .$if(sessionId !== undefined, (q) => q.where('id', '=', sessionId as string)).execute();
      return rows.map((r) => ({ turnId: r.id, sessionId: r.session_id }));
    });
  }

  /** Sessions with a turn marked running (cut off, unless a replica is running it now). */
  async sessionsWithRunningTurns(): Promise<string[]> {
    const rows = await this.db.selectFrom('turns').select('session_id').distinct().where('status', '=', 'running').execute();
    return rows.map((r) => r.session_id);
  }

  // ── inbox ─────────────────────────────────────────────────────────────────

  /**
   * Saves a command before it is processed, so it survives a crash. With an idempotency
   * key, a repeat delivery (e.g. a platform retry) returns the first item instead.
   */
  async enqueue(sessionId: string, command: SessionCommand, idempotencyKey?: string): Promise<{ id: string; duplicate: boolean }> {
    const parsed = SessionCommand.parse(command);
    if (idempotencyKey) {
      const existing = await this.db.selectFrom('inbox').select('id').where('session_id', '=', sessionId).where('idempotency_key', '=', idempotencyKey).executeTakeFirst();
      if (existing) return { id: existing.id, duplicate: true };
    }
    const now = this.now();
    const id = newId('cmd', now);
    await this.db.insertInto('inbox').values({ id, session_id: sessionId, command: JSON.stringify(parsed), idempotency_key: idempotencyKey ?? null, received_at: now, processed_at: null, outcome: null }).execute();
    return { id, duplicate: false };
  }

  /** Unprocessed commands for a session, in arrival order. */
  async pendingCommands(sessionId: string, limit = 100): Promise<InboxItem[]> {
    const rows = await this.db.selectFrom('inbox').selectAll().where('session_id', '=', sessionId).where('processed_at', 'is', null).orderBy('id').limit(limit).execute();
    return rows.map((r) => ({ id: r.id, sessionId: r.session_id, command: JSON.parse(r.command) as SessionCommand, receivedAt: r.received_at }));
  }

  /** `outcome` is kept for a caller that waits on the command from another replica. */
  async markProcessed(id: string, outcome?: unknown): Promise<void> {
    await this.db.updateTable('inbox').set({ processed_at: this.now(), ...(outcome !== undefined ? { outcome: JSON.stringify(outcome) } : {}) }).where('id', '=', id).where('processed_at', 'is', null).execute();
  }

  /** Whether a command has been processed, and what it produced. Undefined when it is gone. */
  async commandOutcome(id: string): Promise<{ processed: boolean; outcome?: unknown } | undefined> {
    const row = await this.db.selectFrom('inbox').select(['processed_at', 'outcome']).where('id', '=', id).executeTakeFirst();
    if (!row) return undefined;
    return { processed: row.processed_at !== null, ...(row.outcome !== null ? { outcome: JSON.parse(row.outcome) as unknown } : {}) };
  }

  /** Sessions that have commands waiting; used at boot to resume work. */
  async sessionsWithPendingCommands(): Promise<{ sessionId: string; oldestReceivedAt: number; count: number }[]> {
    const rows = await this.db
      .selectFrom('inbox')
      .select(['session_id', sql<number>`min(received_at)`.as('oldest'), sql<number>`count(*)`.as('n')])
      .where('processed_at', 'is', null)
      .groupBy('session_id')
      .orderBy('oldest')
      .execute();
    return rows.map((r) => ({ sessionId: r.session_id, oldestReceivedAt: r.oldest, count: r.n }));
  }

  async pruneInbox(processedBefore: number): Promise<number> {
    const r = await this.db.deleteFrom('inbox').where('processed_at', '<', processedBefore).executeTakeFirst();
    return Number(r.numDeletedRows);
  }

  // ── events ────────────────────────────────────────────────────────────────

  /** Validates and stores an event at the session's next sequence number. */
  async appendEvent<T extends EventType>(input: NewEvent<T>): Promise<EngineEvent<T>> {
    if (EPHEMERAL_EVENTS.has(input.type)) throw new Error(`event '${input.type}' is streamed only and cannot be stored`);
    const payload = payloadSchema(input.type).parse(input.payload) as EventPayload<T>;
    const now = this.now();
    return this.transaction(async (tx) => {
      const last = await tx.db.selectFrom('events').select(sql<number>`coalesce(max(seq), 0)`.as('seq')).where('session_id', '=', input.sessionId).executeTakeFirstOrThrow();
      const event = {
        v: EVENT_VERSION, id: newId('evt', now), seq: last.seq + 1, sessionId: input.sessionId, ts: now, type: input.type, payload,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...(input.origin ? { origin: input.origin } : {}),
      } as EngineEvent<T>;
      await tx.db
        .insertInto('events')
        .values({
          id: event.id, session_id: event.sessionId, seq: event.seq, type: event.type, turn_id: input.turnId ?? null, payload: JSON.stringify(payload),
          origin: input.origin ? JSON.stringify(input.origin) : null, ts: now,
        })
        .execute();
      return event;
    });
  }

  /**
   * Events after `sinceSeq`, oldest first. `truncated` is true when older events the caller
   * asked for have been pruned, so the client should take a fresh snapshot instead.
   */
  async eventsSince(sessionId: string, sinceSeq: number, limit = 1000): Promise<{ events: EngineEvent[]; truncated: boolean; lastSeq: number }> {
    const rows = await this.db.selectFrom('events').selectAll().where('session_id', '=', sessionId).where('seq', '>', sinceSeq).orderBy('seq').limit(limit).execute();
    const bounds = await this.db
      .selectFrom('events')
      .select([sql<number>`coalesce(min(seq), 0)`.as('first'), sql<number>`coalesce(max(seq), 0)`.as('last')])
      .where('session_id', '=', sessionId)
      .executeTakeFirstOrThrow();
    const events = rows.map(
      (r) =>
        ({
          v: EVENT_VERSION, id: r.id, seq: r.seq, sessionId: r.session_id, ts: r.ts, type: r.type, payload: JSON.parse(r.payload) as unknown,
          ...(r.turn_id ? { turnId: r.turn_id } : {}),
          ...(r.origin ? { origin: JSON.parse(r.origin) as { surface: string; connectionId?: string } } : {}),
        }) as EngineEvent,
    );
    return { events, truncated: bounds.first > sinceSeq + 1 && bounds.last > sinceSeq, lastSeq: bounds.last };
  }

  /**
   * Retention for every session at once (D-RETENTION): events older than `olderThan` go, and of
   * the rest each session keeps its newest `keep`. Returns how many were removed.
   */
  async pruneAllEvents(opts: { keep: number; olderThan: number }): Promise<number> {
    let removed = Number((await this.db.deleteFrom('events').where('ts', '<', opts.olderThan).executeTakeFirst()).numDeletedRows);
    const big = await this.db.selectFrom('events').select(['session_id', sql<number>`max(seq)`.as('last'), sql<number>`count(*)`.as('n')]).groupBy('session_id').having(sql<number>`count(*)`, '>', opts.keep).execute();
    for (const b of big) {
      removed += Number((await this.db.deleteFrom('events').where('session_id', '=', b.session_id).where('seq', '<=', b.last - opts.keep).executeTakeFirst()).numDeletedRows);
    }
    return removed;
  }

  /** Keeps the newest `keep` events of a session and drops those older than `olderThan`. */
  async pruneEvents(sessionId: string, opts: { keep: number; olderThan?: number }): Promise<number> {
    const bounds = await this.db.selectFrom('events').select(sql<number>`coalesce(max(seq), 0)`.as('last')).where('session_id', '=', sessionId).executeTakeFirstOrThrow();
    let q = this.db.deleteFrom('events').where('session_id', '=', sessionId).where('seq', '<=', bounds.last - opts.keep);
    if (opts.olderThan !== undefined) q = q.where('ts', '<', opts.olderThan);
    return Number((await q.executeTakeFirst()).numDeletedRows);
  }
}
