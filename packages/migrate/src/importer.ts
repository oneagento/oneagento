import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { newId } from '@oneagento/contracts';
import type { ContentPart } from '@oneagento/contracts';
import { ConversationStore } from '@oneagento/store';
import type { BlobStore, Db } from '@oneagento/store';
import { contentText, convertMessages, isoToMs, parseEnvelope, pythonKeptStart } from './convert.ts';
import type { PyArtifact, PyMessageRow, StoreFile } from './convert.ts';
import { PyDb, pythonPaths } from './source.ts';
import type { PathOverrides, PythonPaths } from './source.ts';

/** One memory record for the Node memory store (ADR 0028 decision 6). */
export interface MemoryRecord {
  /** The Python record id, kept so a second run adds nothing. */
  pyId: string;
  kind: 'fact' | 'history';
  text: string;
  userId: string;
  sessionId?: string;
  shared: boolean;
  createdAt: number;
}

/** Where the import writes: the Node instance's database, blobs and memory. */
export interface ImportTarget {
  db: Db;
  blobs: BlobStore;
  defaultUser: string;
  defaultAgent: string;
  /** `state/agent_key.pem` of the Node instance. */
  keyPath: string;
  workspaceDir?: string;
  /** Stores a memory record; answers false when a record with that Python id is already there. */
  saveMemory?: (r: MemoryRecord, apply: boolean) => Promise<boolean>;
  /** False when the Node instance has no embedding model: memory is then stored for word search only. */
  memoryEmbedded?: boolean;
  /**
   * `heartbeat.archive_days` of the Node instance (0 = keep all). Python never deleted its
   * heartbeat history; Node prunes it to this many days at each archive (D-26).
   */
  heartbeatArchiveDays?: number;
  /** The agent id of a PEM key (for the report). */
  agentIdOf?: (pem: string) => string;
  now?: () => number;
}

export interface ImportOptions {
  apply: boolean;
  /** Python user id → Node user id. Python's default user maps to the Node default unless named here. */
  users?: Record<string, string>;
  paths?: PathOverrides;
  /** JSON lines from tools/python-export (Chroma memory collections). */
  memoryExport?: string;
  replaceKey?: boolean;
  workspace?: boolean;
}

export interface SectionReport {
  found: number;
  imported: number;
  existing: number;
  skipped: number;
  notes: string[];
}

export interface ImportReport {
  applied: boolean;
  from: string;
  /** `empty`: the file was opened and held nothing to import. */
  files: { name: string; path: string; found: boolean; empty?: boolean }[];
  sections: Record<string, SectionReport>;
  warnings: string[];
}

type Row = Record<string, unknown>;

/** Python's and Node's heartbeat archive conversation id. */
const HEARTBEAT_HISTORY = 'heartbeat-history';
const s = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
const n = (v: unknown): number => (typeof v === 'number' ? v : Number(v) || 0);
const json = (v: unknown, fallback: unknown): unknown => {
  try {
    return JSON.parse(s(v)) as unknown;
  } catch {
    return fallback;
  }
};

/** Python visibility and channel → Node session kind and visibility. */
function sessionShape(visibility: string, surface: string): { kind: string; visibility: string } {
  if (visibility === 'heartbeat') return { kind: 'heartbeat', visibility: 'system' };
  if (visibility === 'subagent') return { kind: 'subagent', visibility: 'normal' };
  if (surface === 'p2p' || surface === 'network') return { kind: 'peer', visibility: 'normal' };
  return { kind: 'chat', visibility: 'normal' };
}

const TURN_STATUS: Record<string, string> = { ok: 'ok', error: 'error', crashed: 'crashed', running: 'crashed', cancelled: 'cancelled' };
const NOTIFICATION_STATUS: Record<string, string> = { unread: 'unread', read: 'read', actioned: 'actioned', dismissed: 'dismissed', continued: 'actioned' };

export class PythonImport {
  readonly paths: PythonPaths;
  private readonly t: ImportTarget;
  private readonly o: ImportOptions;
  private readonly report: ImportReport;
  private readonly now: () => number;
  /** Node session ids known to exist (imported now or before). */
  private readonly sessions = new Set<string>();
  private readonly sessionOwner = new Map<string, string>();
  /** Python session id → Node session id, where they differ. */
  private readonly renamed = new Map<string, string>();
  /** Imported heartbeat messages Node's history retention would remove at its next archive. */
  private heartbeatOld = 0;

  constructor(from: string, target: ImportTarget, options: ImportOptions) {
    this.paths = pythonPaths(from, options.paths);
    this.t = target;
    this.o = options;
    this.now = target.now ?? Date.now;
    this.report = { applied: options.apply, from: this.paths.root, files: [], sections: {}, warnings: [] };
  }

  /** The Node conversation a Python session id became, if it was imported (now or before). */
  private nodeSession(pyId: string): string | null {
    if (!pyId) return null;
    return this.renamed.get(pyId) ?? (this.sessions.has(pyId) ? pyId : null);
  }

  private section(name: string): SectionReport {
    return (this.report.sections[name] ??= { found: 0, imported: 0, existing: 0, skipped: 0, notes: [] });
  }

  private note(name: string, text: string): void {
    const sec = this.section(name);
    if (!sec.notes.includes(text)) sec.notes.push(text);
  }

  /** Python user id → Node user id. */
  user(pyId: unknown): string {
    const id = s(pyId).trim();
    if (!id || id === 'default' || id === this.paths.defaultUser) return this.o.users?.[id || this.paths.defaultUser] ?? this.t.defaultUser;
    return this.o.users?.[id] ?? id;
  }

  private open(name: string, path: string): PyDb | undefined {
    const db = PyDb.open(path);
    this.report.files.push({ name, path, found: Boolean(db) });
    return db;
  }

  async run(): Promise<ImportReport> {
    const engine = this.open('engine.db', this.paths.engineDb);
    if (!engine && !existsSync(join(this.paths.root, 'config.yaml'))) {
      this.report.warnings.push(`${this.paths.root} does not look like a Python AgentO instance (no config.yaml, no engine.db).`);
      return this.report;
    }
    const legacy = this.open('sessions.db (legacy)', this.paths.sessionsDb);
    const scheduler = this.open('scheduler.db', this.paths.schedulerDb);
    const auth = this.open('auth.db', this.paths.authDb);
    const pairing = this.open('pairing.db', this.paths.pairingDb);
    try {
      for (const id of (await this.t.db.selectFrom('sessions').select('id').execute()).map((r) => r.id)) this.sessions.add(id);
      if (engine) {
        await this.users(engine);
        await this.conversations(engine);
        await this.notifications(engine);
        await this.heartbeat(engine);
        await this.contacts(engine);
        await this.modelLimits(engine);
      }
      if (legacy) await this.legacySessions(legacy, engine);
      if (scheduler) await this.schedules(scheduler, engine);
      if (auth) await this.auth(auth);
      if (pairing) await this.devices(pairing);
      await this.memory();
      this.agentKey();
      if (this.o.workspace !== false) this.workspace();
      this.notes();
    } finally {
      for (const db of [engine, legacy, scheduler, auth, pairing]) {
        if (!db) continue;
        const file = this.report.files.find((f) => f.path === db.path);
        if (file && db.rowsRead === 0) file.empty = true;
        db.close();
      }
    }
    return this.report;
  }

  // ── users ────────────────────────────────────────────────────────────────

  private async ensureUser(db: Db, id: string, displayName: string | null, createdAt: number): Promise<void> {
    if (!this.o.apply) return;
    await db.insertInto('users').values({ id, display_name: displayName, created_at: createdAt }).onConflict((oc) => oc.column('id').doNothing()).execute();
  }

  private async users(engine: PyDb): Promise<void> {
    const sec = this.section('users');
    const seen = new Set<string>();
    for (const r of engine.rows('users')) {
      const id = this.user(r.user_id);
      if (seen.has(id)) continue;
      seen.add(id);
      sec.found++;
      const exists = await this.t.db.selectFrom('users').select('id').where('id', '=', id).executeTakeFirst();
      if (exists) {
        sec.existing++;
        continue;
      }
      await this.ensureUser(this.t.db, id, s(r.display_name).trim() || null, isoToMs(s(r.created_at), this.now()));
      sec.imported++;
    }
    const ids = this.section('identities');
    for (const r of engine.rows('identities')) {
      ids.found++;
      const surface = s(r.channel_type);
      const ref = s(r.platform_ref);
      const exists = await this.t.db.selectFrom('identities').select('user_id').where('surface', '=', surface).where('platform_ref', '=', ref).executeTakeFirst();
      if (exists) {
        ids.existing++;
        continue;
      }
      const userId = this.user(r.user_id);
      const at = isoToMs(s(r.linked_at), this.now());
      if (this.o.apply) {
        await this.ensureUser(this.t.db, userId, null, at);
        await this.t.db.insertInto('identities').values({ surface, platform_ref: ref, user_id: userId, created_at: at }).execute();
      }
      ids.imported++;
    }
  }

  // ── conversations ────────────────────────────────────────────────────────

  private async conversations(engine: PyDb): Promise<void> {
    const sec = this.section('conversations');
    const msgSec = this.section('messages');
    const channelType = new Map(engine.rows('channels').map((c) => [s(c.channel_id), s(c.channel_type)]));
    const usage = new Map<string, { input: number; output: number; at: number }>();
    for (const u of engine.rows('session_token_usage')) {
      const t = usage.get(s(u.session_id)) ?? { input: 0, output: 0, at: 0 };
      t.input += n(u.input_tokens);
      t.output += n(u.output_tokens);
      t.at = Math.max(t.at, isoToMs(s(u.updated_at)));
      usage.set(s(u.session_id), t);
    }
    const summaries = new Map(engine.rows('session_summary_state').map((r) => [s(r.session_id), r]));
    const hasSeq = engine.columns('messages').has('seq');
    // Parents before their sub-agents (sessions.parent_id references sessions).
    const pending = engine.rows('sessions', 'created_at');
    const byId = new Set(pending.map((r) => s(r.session_id)));
    const order: Row[] = [];
    const placed = new Set<string>();
    while (pending.length) {
      const before = pending.length;
      for (let i = 0; i < pending.length; i++) {
        const r = pending[i] as Row;
        const parent = s(r.parent_session_id);
        if (!parent || !byId.has(parent) || placed.has(parent)) {
          order.push(r);
          placed.add(s(r.session_id));
          pending.splice(i--, 1);
        }
      }
      if (pending.length === before) order.push(...pending.splice(0));
    }
    for (const r of order) {
      const pyId = s(r.session_id);
      sec.found++;
      const rows = engine.all<PyMessageRow>(`SELECT id, msg_id, session_id, role, content, metadata_json, created_at, ${engine.columns('messages').has('turn_id') ? 'turn_id' : 'NULL AS turn_id'}, ${engine.columns('messages').has('lc_json') ? 'lc_json' : 'NULL AS lc_json'} FROM messages WHERE session_id = ? ORDER BY id`, pyId);
      let id = pyId;
      if (this.sessions.has(pyId)) {
        // Imported before (its messages are here), or a Node conversation with the same id (the
        // heartbeat archive, when Node's heartbeat ran first): Python's then comes in beside it.
        const first = rows[0]?.msg_id;
        const imported = !first || Boolean(await this.t.db.selectFrom('messages').select('id').where('id', '=', first).where('session_id', 'in', [pyId, `${pyId}-python`]).executeTakeFirst());
        if (imported || this.sessions.has(`${pyId}-python`)) {
          this.sessionOwner.set(pyId, this.user(r.user_id));
          sec.existing++;
          continue;
        }
        id = `${pyId}-python`;
        this.note('conversations', `this instance already had its own conversation '${pyId}'; Python's is imported beside it as '${id}'`);
      }
      this.sessionOwner.set(pyId, this.user(r.user_id));
      const surface = (channelType.get(s(r.channel_id)) || s(r.channel_id).split(':')[0] || '').toLowerCase();
      const shape = sessionShape(s(r.visibility), surface);
      const owner = this.user(r.user_id);
      const createdAt = isoToMs(s(r.created_at), this.now());
      const lastActive = isoToMs(s(r.last_active), createdAt);
      const parent = s(r.parent_session_id);
      const turns = engine.hasTable('turns') ? engine.all('SELECT * FROM turns WHERE session_id = ? ORDER BY started_at', id) : [];
      const media = engine.hasTable('media') ? engine.all('SELECT * FROM media WHERE session_id = ? ORDER BY created_at', id) : [];
      const written: string[] = [];
      try {
        const result = await this.inTransaction(async (db) => {
          await this.ensureUser(db, owner, null, createdAt);
          if (this.o.apply) {
            await db.insertInto('sessions').values({
              id, owner_user_id: owner, tenant_id: null, agent: this.t.defaultAgent, kind: shape.kind, parent_id: parent ? this.nodeSession(parent) : null,
              // Python's heartbeat archive is closed, like Node's own (nobody talks to it).
              visibility: shape.visibility, state: pyId === HEARTBEAT_HISTORY ? 'closed' : 'idle', model_override: s(r.model_id) || null, tool_selector: null, title: s(r.purpose).trim() || null,
              surface: surface || null, participants: null, created_at: createdAt, last_active_at: lastActive,
            }).execute();
          }
          // Media rows and files keep their Python ids; a tool artifact with the same bytes reuses one.
          const bySha = new Map<string, Extract<ContentPart, { type: 'media' }>>();
          for (const m of media) {
            const file = this.mediaFile(s(m.storage_path), s(m.media_id), s(m.filename));
            if (!file) {
              this.section('media').skipped++;
              this.note('media', 'a media file was missing on disk; its row was not imported');
              continue;
            }
            const data = readFileSync(file);
            const sha = createHash('sha256').update(data).digest('hex');
            const key = `${s(m.media_id)}${extname(s(m.filename)).toLowerCase().replace(/[^.a-z0-9]/g, '')}`;
            const part = { type: 'media' as const, mediaId: s(m.media_id), mime: s(m.mime_type) || 'application/octet-stream', kind: kindOf(s(m.kind), s(m.mime_type)), filename: s(m.filename), size: data.length };
            if (this.o.apply) {
              await this.t.blobs.put(key, data);
              written.push(key);
              await db.insertInto('media').values({
                id: part.mediaId, session_id: id, owner_user_id: this.user(m.user_id) || owner, turn_id: s(m.turn_id) || null, kind: part.kind, mime: part.mime,
                filename: part.filename, size: data.length, sha256: sha, blob_key: key, direction: s(m.direction) || 'outbound', created_at: isoToMs(s(m.created_at), createdAt),
              }).execute();
            }
            bySha.set(sha, part);
            this.section('media').found++;
            this.section('media').imported++;
          }
          const storeFile: StoreFile = async (f: PyArtifact) => {
            const sha = createHash('sha256').update(f.data).digest('hex');
            const known = bySha.get(sha);
            if (known) return known;
            const mediaId = newId('med', this.now());
            const key = `${mediaId}${extname(f.filename).toLowerCase().replace(/[^.a-z0-9]/g, '')}`;
            const part = { type: 'media' as const, mediaId, mime: f.mime, kind: kindOf(f.kind, f.mime), filename: f.filename, size: f.data.length };
            if (this.o.apply) {
              await this.t.blobs.put(key, f.data);
              written.push(key);
              await db.insertInto('media').values({
                id: mediaId, session_id: id, owner_user_id: owner, turn_id: null, kind: part.kind, mime: f.mime, filename: f.filename, size: f.data.length, sha256: sha,
                blob_key: key, direction: 'outbound', created_at: createdAt,
              }).execute();
            }
            bySha.set(sha, part);
            this.section('media').found++;
            this.section('media').imported++;
            return part;
          };
          const { messages, skipped } = await convertMessages(rows, storeFile);
          // Heartbeat messages end up in Node's `heartbeat-history` (a leftover check-in is merged
          // into it at the first start), which Node prunes to archive_days. Python's history
          // imported beside Node's own (`heartbeat-history-python`) is left alone.
          const days = this.t.heartbeatArchiveDays ?? 0;
          if (shape.kind === 'heartbeat' && days > 0 && id === pyId) {
            const cutoff = this.now() - days * 86_400_000;
            this.heartbeatOld += messages.filter((m) => m.createdAt < cutoff).length;
          }
          const store = new ConversationStore(db, this.now);
          const seqOf = new Map<string, number>();
          let seq = 0;
          for (const m of messages) {
            seq++;
            seqOf.set(m.id, seq);
            if (this.o.apply) {
              await store.appendMessage({ sessionId: id, id: m.id, role: m.role, parts: m.parts, meta: m.meta, createdAt: m.createdAt, ...(m.turnId ? { turnId: m.turnId } : {}), ...(m.author ? { author: m.author } : {}) });
            }
          }
          // Turns, and the session's token totals on its last turn.
          const total = usage.get(id);
          let lastTurn: string | undefined;
          for (const t of turns) {
            const status = TURN_STATUS[s(t.status)] ?? 'ok';
            const started = isoToMs(s(t.started_at), createdAt);
            if (this.o.apply) {
              await db.insertInto('turns').values({
                id: s(t.turn_id), session_id: id, trigger: s(t.trigger_kind) || 'human', trust: s(t.trust_level) === 'untrusted' ? 'untrusted' : 'trusted', status,
                started_at: started, completed_at: t.completed_at ? isoToMs(s(t.completed_at), started) : status === 'crashed' ? started : null, usage: null, ledger: null,
                error: status === 'crashed' && s(t.status) === 'running' ? 'The turn was still running when Python AgentO stopped.' : null,
              }).onConflict((oc) => oc.column('id').doNothing()).execute();
            }
            lastTurn = s(t.turn_id);
          }
          if (total && (total.input || total.output) && this.o.apply) {
            const usageJson = JSON.stringify({ inputTokens: total.input, outputTokens: total.output });
            if (lastTurn) await db.updateTable('turns').set({ usage: usageJson }).where('id', '=', lastTurn).execute();
            else {
              await db.insertInto('turns').values({
                id: `${id}:import`, session_id: id, trigger: 'import', trust: 'trusted', status: 'ok', started_at: total.at || lastActive, completed_at: total.at || lastActive,
                usage: usageJson, ledger: null, error: null,
              }).execute();
            }
          }
          // Compaction: the newest summary and where the kept part starts.
          const sum = summaries.get(id);
          const summaryIds = messages.filter((m) => m.meta.eventKind === 'summary').map((m) => m.id);
          if (sum && this.o.apply) {
            const summaryId = summaryIds.includes(s(sum.last_summary_msg_id)) ? s(sum.last_summary_msg_id) : summaryIds.at(-1);
            // Old state without kept_from_msg_id: Python rebuilds the kept part from its settings.
            const start = s(sum.kept_from_msg_id) || (summaryId ? pythonKeptStart(rows, summaryId, this.paths.keepRecent) : undefined);
            // A start row that was folded into another message: the next row that was imported.
            const startAt = rows.findIndex((r) => r.msg_id === start);
            const keptRow = startAt >= 0 ? rows.slice(startAt).find((r) => seqOf.has(r.msg_id)) : undefined;
            const keptFrom = (keptRow && seqOf.get(keptRow.msg_id)) ?? (summaryId ? (seqOf.get(summaryId) ?? 0) + 1 : 1);
            await db.insertInto('context_state').values({
              session_id: id, summary_message_id: summaryId ?? null, kept_from_seq: keptFrom, cleared_before_seq: 0, summary: s(sum.current_summary),
              compactions: Math.max(1, summaryIds.length), updated_at: isoToMs(s(sum.updated_at), lastActive),
            }).execute();
          }
          return { messages: messages.length, skipped, rows: rows.length };
        });
        this.sessions.add(id);
        this.renamed.set(pyId, id);
        sec.imported++;
        msgSec.found += result.rows;
        msgSec.imported += result.messages;
        msgSec.skipped += result.skipped;
        if (!hasSeq) this.note('messages', 'engine.db predates turn ids and lc_json: messages were rebuilt from their text');
      } catch (err) {
        for (const key of written) await this.t.blobs.delete(key).catch(() => false);
        sec.skipped++;
        this.report.warnings.push(`Conversation ${id} was not imported: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (msgSec.skipped) this.note('messages', 'rows that repeat a reply already stored (Python wrote a reply that calls tools twice), and empty rows, are not separate messages');
  }

  /** The media file: its recorded path, else the same name in the media folder. */
  private mediaFile(storagePath: string, mediaId: string, filename: string): string | undefined {
    const candidates = [storagePath, join(this.paths.mediaDir, basename(storagePath || '')), join(this.paths.mediaDir, `${mediaId}${extname(filename)}`)];
    return candidates.find((p) => p && existsSync(p) && statSync(p).isFile());
  }

  private inTransaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    if (!this.o.apply) return fn(this.t.db);
    return this.t.db.transaction().execute((trx) => fn(trx as unknown as Db));
  }

  // ── legacy sessions.db ───────────────────────────────────────────────────

  private async legacySessions(legacy: PyDb, engine: PyDb | undefined): Promise<void> {
    const sec = this.section('legacy conversations');
    const inEngine = new Set(engine ? engine.rows('sessions').map((r) => s(r.session_id)) : []);
    for (const w of legacy.rows('sessions')) {
      const id = s(w.session_id);
      sec.found++;
      if (this.sessions.has(id) || inEngine.has(id)) {
        sec.existing++;
        continue;
      }
      const archive = legacy.hasTable('session_archive') ? legacy.all('SELECT * FROM session_archive WHERE session_id = ? ORDER BY id', id) : [];
      const envelopes: { env: string; at: string }[] = archive.length
        ? archive.map((a) => {
          const list = json(a.content_json, []);
          return { env: JSON.stringify(Array.isArray(list) ? list[0] : list), at: s(a.created_at) };
        })
        : (() => {
          const list = json(w.messages_json, []);
          return (Array.isArray(list) ? list : []).map((e) => ({ env: JSON.stringify(e), at: s(w.updated_at) }));
        })();
      // A plain SystemMessage in the old history is the system prompt of the time, not an engine event.
      const prompts = envelopes.filter((e) => isPrompt(parseEnvelope(e.env))).length;
      if (prompts) this.note('legacy conversations', 'the system prompts stored in the old history are not imported (the agent has its own)');
      const rows: PyMessageRow[] = envelopes.filter((e) => !isPrompt(parseEnvelope(e.env))).map((e, i) => {
        const env = parseEnvelope(e.env);
        const role = env?.type === 'human' ? 'human' : env?.type === 'tool' ? 'tool_result' : env?.type === 'system' ? 'system' : 'ai';
        return { id: i + 1, msg_id: `${id}:legacy:${i + 1}`, session_id: id, role, content: contentText(env?.data.content), metadata_json: '{}', created_at: e.at, turn_id: null, lc_json: e.env };
      });
      if (!rows.length) {
        sec.skipped++;
        continue;
      }
      const owner = this.t.defaultUser;
      const at = isoToMs(rows[0]?.created_at, this.now());
      const last = isoToMs(rows.at(-1)?.created_at, at);
      try {
        await this.inTransaction(async (db) => {
          const { messages } = await convertMessages(rows, () => Promise.reject(new Error('the legacy history has no files')));
          if (!this.o.apply) return;
          await this.ensureUser(db, owner, null, at);
          await db.insertInto('sessions').values({
            id, owner_user_id: owner, tenant_id: null, agent: this.t.defaultAgent, kind: 'chat', parent_id: null, visibility: 'normal', state: 'idle', model_override: null,
            tool_selector: null, title: `Imported ${id}`, surface: null, participants: null, created_at: at, last_active_at: last,
          }).execute();
          const store = new ConversationStore(db, this.now);
          for (const m of messages) await store.appendMessage({ sessionId: id, id: m.id, role: m.role, parts: m.parts, meta: m.meta, createdAt: m.createdAt || at, ...(m.author ? { author: m.author } : {}) });
        });
        this.sessions.add(id);
        sec.imported++;
      } catch (err) {
        sec.skipped++;
        this.report.warnings.push(`Legacy conversation ${id} was not imported: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // ── engine side tables ───────────────────────────────────────────────────

  private async notifications(engine: PyDb): Promise<void> {
    const sec = this.section('notifications');
    for (const r of engine.rows('notifications', 'created_at')) {
      sec.found++;
      const id = s(r.notification_id);
      if (await this.t.db.selectFrom('notifications').select('id').where('id', '=', id).executeTakeFirst()) {
        sec.existing++;
        continue;
      }
      const userId = this.sessionOwner.get(s(r.origin_session_id)) ?? this.sessionOwner.get(s(r.session_id)) ?? this.t.defaultUser;
      if (this.o.apply) {
        await this.ensureUser(this.t.db, userId, null, this.now());
        await this.t.db.insertInto('notifications').values({
          id, user_id: userId, source: s(r.source) || 'python', level: s(r.level) || 'info', text: s(r.user_notify_text), handover: s(r.agent_handover_prompt),
          status: NOTIFICATION_STATUS[s(r.status)] ?? 'read', origin_session_id: this.nodeSession(s(r.origin_session_id)),
          session_id: this.nodeSession(s(r.session_id)), actioned_by: null, created_at: isoToMs(s(r.created_at), this.now()),
          actioned_at: r.actioned_at ? isoToMs(s(r.actioned_at)) : null,
        }).execute();
      }
      sec.imported++;
    }
  }

  private async heartbeat(engine: PyDb): Promise<void> {
    const sec = this.section('heartbeat');
    for (const r of engine.rows('heartbeat_unread', 'id')) {
      sec.found++;
      const id = `py-hb-${n(r.id)}`;
      if (r.read_at) {
        sec.skipped++;
        this.note('heartbeat', 'notes the heartbeat had already read are not imported');
        continue;
      }
      if (await this.t.db.selectFrom('heartbeat_notes').select('id').where('id', '=', id).executeTakeFirst()) {
        sec.existing++;
        continue;
      }
      const author = this.user(r.source_user_id);
      if (this.o.apply) {
        await this.t.db.insertInto('heartbeat_notes').values({
          id, content: s(r.content), source: s(r.source_channel_id) || 'python', author_user_id: author, author_id: author, trust: 'trusted',
          created_at: isoToMs(s(r.created_at), this.now()), read_at: null, cycle_id: null,
        }).execute();
      }
      sec.imported++;
    }
    const state = engine.rows('heartbeat_state')[0];
    if (state && s(state.state_md).trim()) {
      sec.found++;
      const node = await this.t.db.selectFrom('heartbeat_state').selectAll().where('id', '=', 1).executeTakeFirst();
      if (node?.state_md.trim()) {
        sec.existing++;
        this.note('heartbeat', 'the Node heartbeat already has a state text; Python\'s was not copied over it');
      } else {
        if (this.o.apply) {
          const at = isoToMs(s(state.updated_at), this.now());
          if (node) await this.t.db.updateTable('heartbeat_state').set({ state_md: s(state.state_md), state_updated_at: at }).where('id', '=', 1).execute();
          else await this.t.db.insertInto('heartbeat_state').values({ id: 1, state_md: s(state.state_md), state_updated_at: at, last_fired_at: null, last_status: null, last_error: null, cycles: 0 }).execute();
        }
        sec.imported++;
      }
    }
  }

  private async contacts(engine: PyDb): Promise<void> {
    const sec = this.section('p2p contacts');
    for (const r of engine.rows('network_contacts')) {
      sec.found++;
      const id = s(r.peer_id);
      if (await this.t.db.selectFrom('p2p_contacts').select('peer_id').where('peer_id', '=', id).executeTakeFirst()) {
        sec.existing++;
        continue;
      }
      const at = isoToMs(s(r.last_connected_at), this.now());
      if (this.o.apply) {
        await this.t.db.insertInto('p2p_contacts').values({
          peer_id: id, peer_url: s(r.peer_url), pubkey: null, e2e: 0, session_id: this.nodeSession(s(r.session_id)), created_at: at, last_connected_at: at,
        }).execute();
      }
      sec.imported++;
    }
    if (sec.imported) this.note('p2p contacts', 'contacts come without a public key; the next signed handshake records it');
  }

  private async modelLimits(engine: PyDb): Promise<void> {
    const sec = this.section('model limits');
    for (const r of engine.rows('model_limits')) {
      sec.found++;
      const key = s(r.key);
      const kind = s(r.kind);
      if (await this.t.db.selectFrom('model_limits').select('key').where('key', '=', key).where('kind', '=', kind).executeTakeFirst()) {
        sec.existing++;
        continue;
      }
      if (this.o.apply) {
        await this.t.db.insertInto('model_limits').values({
          key, kind, entry_id: s(r.entry_id), max_input_tokens: n(r.max_input_tokens), max_output_tokens: r.max_output_tokens === null ? null : n(r.max_output_tokens),
          limit_includes_output: r.limit_includes_output === null || r.limit_includes_output === undefined ? null : n(r.limit_includes_output), detail: s(r.detail), observed_at: isoToMs(s(r.observed_at), this.now()),
        }).execute();
      }
      sec.imported++;
    }
  }

  // ── schedules ────────────────────────────────────────────────────────────

  private async schedules(scheduler: PyDb, engine: PyDb | undefined): Promise<void> {
    const sec = this.section('schedules');
    const roles = new Map((engine?.columns('sessions').has('role') ? engine.rows('sessions') : []).map((r) => [s(r.session_id), s(r.role)]));
    for (const r of scheduler.rows('scheduled_jobs', 'fire_at_utc')) {
      sec.found++;
      const status = s(r.status);
      if (status !== 'pending' && status !== 'paused') {
        sec.skipped++;
        this.note('schedules', 'fired, done and cancelled rows are past runs and are not imported');
        continue;
      }
      if (s(r.task_description).startsWith('[Resume] sleep_wait')) {
        sec.skipped++;
        this.note('schedules', 'pending sleep_wait resumes are not imported (Python cannot resume them after a restart either)');
        continue;
      }
      const id = s(r.id);
      if (await this.t.db.selectFrom('schedules').select('id').where('id', '=', id).executeTakeFirst()) {
        sec.existing++;
        continue;
      }
      const sessionId = s(r.session_id);
      const owner = this.sessionOwner.get(sessionId) ?? this.t.defaultUser;
      const fireAt = isoToMs(s(r.fire_at_utc), this.now());
      const created = isoToMs(s(r.created_at_utc), this.now());
      const nodeSession = this.nodeSession(sessionId);
      const known = nodeSession !== null;
      if (this.o.apply) {
        await this.ensureUser(this.t.db, owner, null, created);
        await this.t.db.insertInto('schedules').values({
          id, owner_user_id: owner, session_id: nodeSession, agent: null, description: s(r.task_description), notes: s(r.notes), rule: s(r.recurrence_rule),
          timezone: 'UTC', first_fire_at: fireAt, next_fire_at: fireAt, status, target: known ? 'origin_session' : 'new_session', target_name: null, catch_up: 'latest',
          run_as: JSON.stringify({ userId: owner, role: roles.get(sessionId) || 'operator', memoryMode: 'private', trust: 'trusted' }), created_by: 'agent', config_id: null,
          last_fired_at: null, last_done_at: null, fire_count: 0, created_at: created, updated_at: created,
        }).execute();
      }
      sec.imported++;
    }
  }

  // ── auth ─────────────────────────────────────────────────────────────────

  private async auth(auth: PyDb): Promise<void> {
    const keys = this.section('api keys');
    for (const r of auth.rows('api_keys')) {
      keys.found++;
      const id = s(r.key_id);
      if (await this.t.db.selectFrom('api_keys').select('key_id').where('key_id', '=', id).executeTakeFirst()) {
        keys.existing++;
        continue;
      }
      if (this.o.apply) {
        await this.t.db.insertInto('api_keys').values({
          key_id: id, name: s(r.name) || 'unnamed', secret_hash: s(r.secret_hash), role: s(r.role), origins: s(r.origins_json) || '[]', trusted_user: n(r.trusted_user) ? 1 : 0,
          created_at: isoToMs(s(r.created_at), this.now()), last_used_at: r.last_used_at ? isoToMs(s(r.last_used_at)) : null, revoked_at: r.revoked_at ? isoToMs(s(r.revoked_at)) : null,
        }).execute();
      }
      keys.imported++;
    }
    if (keys.imported) this.note('api keys', 'the token format and hash are the same: existing keys keep working (check their roles exist in agento.yaml)');
    const clients = this.section('a2a clients');
    for (const r of auth.rows('a2a_clients')) {
      clients.found++;
      const id = s(r.client_id);
      if (await this.t.db.selectFrom('a2a_clients').select('client_id').where('client_id', '=', id).executeTakeFirst()) {
        clients.existing++;
        continue;
      }
      if (this.o.apply) {
        await this.t.db.insertInto('a2a_clients').values({
          client_id: id, client_secret_hash: s(r.client_secret_hash), name: s(r.name), agent_card_url: s(r.agent_card_url) || null, agent_pubkey: s(r.agent_pubkey) || null,
          status: s(r.status) || 'pending', created_at: isoToMs(s(r.created_at), this.now()), approved_at: r.approved_at ? isoToMs(s(r.approved_at)) : null,
          last_token_at: r.last_token_at ? isoToMs(s(r.last_token_at)) : null,
        }).execute();
      }
      clients.imported++;
    }
    const creds = this.section('a2a credentials');
    for (const r of auth.rows('a2a_client_credentials')) {
      creds.found++;
      const url = s(r.target_url).replace(/\/+$/, '');
      if (await this.t.db.selectFrom('a2a_credentials').select('target_url').where('target_url', '=', url).executeTakeFirst()) {
        creds.existing++;
        continue;
      }
      if (this.o.apply) {
        await this.t.db.insertInto('a2a_credentials').values({ target_url: url, client_id: s(r.client_id), client_secret: s(r.client_secret), status: s(r.status) || 'pending', created_at: isoToMs(s(r.created_at), this.now()) }).execute();
      }
      creds.imported++;
    }
  }

  private async devices(pairing: PyDb): Promise<void> {
    const sec = this.section('paired devices');
    for (const r of pairing.rows('devices')) {
      sec.found++;
      const id = s(r.device_id);
      if (await this.t.db.selectFrom('devices').select('device_id').where('device_id', '=', id).executeTakeFirst()) {
        sec.existing++;
        continue;
      }
      if (this.o.apply) {
        await this.t.db.insertInto('devices').values({
          device_id: id, device_name: s(r.device_name), token_hash: s(r.token_hash), created_at: isoToMs(s(r.created_at), this.now()), last_seen_at: r.last_seen_at ? isoToMs(s(r.last_seen_at)) : null,
          revoked_at: r.revoked_at ? isoToMs(s(r.revoked_at)) : null, paired_from_code: s(r.paired_from_code) || null, is_admin: n(r.is_admin) ? 1 : 0, user_id: s(r.user_id) ? this.user(r.user_id) : null,
        }).execute();
      }
      sec.imported++;
    }
    if (sec.imported) this.note('paired devices', 'devices keep working only with the same pairing signing secret (carried by config migration)');
  }

  // ── memory ───────────────────────────────────────────────────────────────

  private async memory(): Promise<void> {
    const sec = this.section('memory');
    const records: MemoryRecord[] = [];
    const db = this.open('memory.db', join(this.paths.memoryDir, 'memory.db'));
    if (db) {
      const cols = db.columns('memories');
      for (const r of db.rows('memories', 'ts')) records.push(this.memoryRecord(r, cols.has('is_global') ? s(r.is_global) === 'true' : undefined));
      db.close();
    }
    const jsonl = join(this.paths.memoryDir, 'memory.jsonl');
    this.report.files.push({ name: 'memory.jsonl', path: jsonl, found: existsSync(jsonl) });
    if (existsSync(jsonl)) {
      for (const line of readFileSync(jsonl, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        const r = json(line, undefined);
        if (r && typeof r === 'object') records.push(this.memoryRecord(r as Row, undefined));
      }
    }
    if (this.o.memoryExport) {
      const found = existsSync(this.o.memoryExport);
      this.report.files.push({ name: 'memory export (Chroma)', path: this.o.memoryExport, found });
      if (found) {
        for (const line of readFileSync(this.o.memoryExport, 'utf8').split('\n')) {
          const r = line.trim() ? (json(line, undefined) as Row | undefined) : undefined;
          if (r && typeof r === 'object') {
            const rec = this.chromaRecord(r);
            if (rec) records.push(rec);
          }
        }
      }
    } else if (this.paths.memoryBackend === 'rag') {
      this.report.warnings.push('Python memory uses the rag backend (Chroma). Export it with tools/python-export/export.py and pass the file with --memory-export to bring memory across.');
    }
    if (!records.length) return;
    if (!this.t.saveMemory) {
      sec.found += records.length;
      sec.skipped += records.length;
      this.note('memory', 'memory is turned off on this Node instance; records were not imported');
      return;
    }
    for (const r of records) {
      sec.found++;
      if (!r.text.trim()) {
        sec.skipped++;
        continue;
      }
      if (await this.t.saveMemory(r, this.o.apply)) sec.imported++;
      else sec.existing++;
    }
    if (sec.imported && this.t.memoryEmbedded === false) {
      this.note('memory', 'this instance has no embedding model, so memory is stored for search by words; set positions.embedding and run `agento memory reindex` for search by meaning');
    }
  }

  /** A record of the sqlite/jsonl backends: facts are `fact-…` with the scope in `task`. */
  private memoryRecord(r: Row, isGlobal: boolean | undefined): MemoryRecord {
    const id = s(r.job_id);
    const task = s(r.task);
    const fact = id.startsWith('fact-') || task.startsWith('[explicit-fact]');
    const shared = isGlobal ?? /scope:global/.test(task);
    const userId = this.user(r.user_id);
    const sessionId = s(r.session_id);
    const text = fact ? s(r.summary) : [task && task !== 'Rolling Session Summary' ? `Task: ${task}` : '', s(r.summary)].filter(Boolean).join('\n');
    return { pyId: `py-mem-${id}`, kind: fact ? 'fact' : 'history', text, userId, shared: fact && shared, createdAt: isoToMs(s(r.ts), this.now()), ...(sessionId ? { sessionId } : {}) };
  }

  /** A line of tools/python-export: `{collection, id, text, metadata}`. */
  private chromaRecord(r: Row): MemoryRecord | undefined {
    const collection = s(r.collection);
    const meta = (r.metadata && typeof r.metadata === 'object' ? r.metadata : {}) as Row;
    const kind = collection.endsWith('_facts') ? 'fact' : collection.endsWith('_history') ? 'history' : undefined;
    if (!kind) return undefined;
    const raw = s(r.text);
    const text = raw.replace(/^\[(GLOBAL|PRIVATE) FACT\]\s*/, '');
    const shared = kind === 'fact' && (s(meta.is_global) === 'true' || s(meta.is_shared) === 'true' || /^\[GLOBAL FACT\]/.test(raw));
    const sessionId = s(meta.session_id);
    const created = typeof meta.created_at === 'number' ? (meta.created_at < 1e12 ? meta.created_at * 1000 : meta.created_at) : isoToMs(s(meta.created_at), this.now());
    return { pyId: `py-chroma-${s(r.id)}`, kind, text, userId: this.user(meta.user_id), shared, createdAt: created, ...(sessionId ? { sessionId } : {}) };
  }

  // ── agent key ────────────────────────────────────────────────────────────

  private agentKey(): void {
    const sec = this.section('agent key');
    const source = [this.paths.p2pKey, this.paths.a2aKey].find((p) => existsSync(p));
    this.report.files.push({ name: 'agent key (P2P)', path: this.paths.p2pKey, found: existsSync(this.paths.p2pKey) });
    this.report.files.push({ name: 'agent key (A2A)', path: this.paths.a2aKey, found: existsSync(this.paths.a2aKey) });
    if (!source) return;
    sec.found++;
    const pem = readFileSync(source, 'utf8');
    const id = (p: string) => (this.t.agentIdOf ? ` (agent ${this.t.agentIdOf(p)})` : '');
    if (source === this.paths.p2pKey && existsSync(this.paths.a2aKey)) {
      const other = readFileSync(this.paths.a2aKey, 'utf8');
      if (other.trim() !== pem.trim()) this.note('agent key', `Python also had a separate A2A key${id(other)}; it is not imported (Node has one key). Agents that registered it can approve the new one; their credentials keep working.`);
    }
    if (existsSync(this.t.keyPath)) {
      const current = readFileSync(this.t.keyPath, 'utf8');
      if (current.trim() === pem.trim()) {
        sec.existing++;
        return;
      }
      if (!this.o.replaceKey) {
        sec.skipped++;
        this.note('agent key', `this Node instance already has its own key${id(current)}; Python's${id(pem)} was not copied (use --replace-key to take it over)`);
        return;
      }
    }
    if (this.o.apply) {
      mkdirSync(dirname(this.t.keyPath), { recursive: true });
      writeFileSync(this.t.keyPath, pem, { mode: 0o600 });
    }
    sec.imported++;
    this.note('agent key', `Python's agent key${id(pem)} becomes this instance's identity`);
  }

  // ── workspace ────────────────────────────────────────────────────────────

  private workspace(): void {
    const target = this.t.workspaceDir;
    if (!target || !existsSync(this.paths.workspaceDir)) return;
    const sec = this.section('workspace files');
    const media = this.paths.mediaDir;
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const from = join(dir, e.name);
        if (from === media || from.startsWith(media + sep)) continue;
        if (e.isDirectory()) walk(from);
        else if (e.isFile()) {
          sec.found++;
          const to = join(target, relative(this.paths.workspaceDir, from));
          if (existsSync(to)) {
            sec.existing++;
            continue;
          }
          if (this.o.apply) {
            mkdirSync(dirname(to), { recursive: true });
            copyFileSync(from, to);
          }
          sec.imported++;
        }
      }
    };
    walk(this.paths.workspaceDir);
    if (sec.existing) this.note('workspace files', 'files that already exist in the Node workspace were left as they are');
  }

  private notes(): void {
    if (this.heartbeatOld) {
      const days = this.t.heartbeatArchiveDays;
      this.report.warnings.push(`${this.heartbeatOld} imported heartbeat message(s) are older than heartbeat.archive_days (${days}). Python never deleted its heartbeat history, but Node prunes it to that many days, at its first start if Python left a check-in unfinished. To keep them, set heartbeat.archive_days: 0 in agento.yaml before starting the agent.`);
    }
    this.note('conversations', 'the session event buffer (session_events) is not imported: it only serves clients connected at the time');
    if (this.report.sections.conversations?.found) this.note('messages', 'channel details per message (Telegram/Discord ids, in_reply_to) have no place in Node messages and are dropped');
  }
}

function isPrompt(env: ReturnType<typeof parseEnvelope>): boolean {
  if (env?.type !== 'system') return false;
  const kw = env.data.additional_kwargs;
  return !(kw && typeof kw === 'object' && (kw as Row).agento_system_event === true);
}

function kindOf(kind: string, mime: string): 'image' | 'audio' | 'video' | 'file' {
  if (kind === 'image' || kind === 'audio' || kind === 'video' || kind === 'file') return kind;
  return mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : 'file';
}

export async function importPython(from: string, target: ImportTarget, options: ImportOptions): Promise<ImportReport> {
  return new PythonImport(from, target, options).run();
}
