import { newId } from '@oneagento/contracts';
import type { Clock, LlmGateway, MemoryMode, ModelRef, TrustLevel } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { Meta, Where } from '@oneagento/store';
import type { RagEngine, SearchHit } from './rag.ts';

/** Who is asking, as far as memory cares. Built from the turn's principal. */
export interface MemoryCaller {
  userId: string;
  sessionId?: string;
  /** The role's memory mode: `private` reads and writes, `read_only` reads, `none` neither. */
  mode: MemoryMode;
  /** An untrusted turn never reads or writes the owner's memory (owner principle P16). */
  trust: TrustLevel;
}

/** `note`: belongs to one conversation, is offered only there, and goes with it. */
export type MemoryKind = 'fact' | 'history' | 'note';
export type MemoryCategory = 'all' | 'facts' | 'history';
export type MemoryScope = 'session' | 'user';

export interface MemoryHit {
  id: string;
  kind: MemoryKind;
  text: string;
  score: number;
  createdAt: number;
  updatedAt?: number;
  shared: boolean;
}

export interface MemorySettings {
  enabled: boolean;
  /** Longest text one record keeps. */
  maxSaveLength: number;
  /** `allUpTo`: with at most this many facts, all of them are offered, matching or not. */
  autoFeed: { topK: number; minScore: number; category: MemoryCategory; allUpTo: number };
  /** `askFirst`: a person confirms each lasting fact, so none are taken from summaries either. */
  facts: { reconcile: 'similarity' | 'llm' | 'off'; duplicateThreshold: number; askFirst?: boolean };
  /** After a conversation is compacted: keep its summary, and pull lasting facts out of it. */
  fromSummaries: { saveSummary: boolean; extractFacts: boolean };
}

export interface MemoryServiceDeps {
  rag: RagEngine;
  /** For fact extraction; without it summaries are kept but no facts are pulled out. */
  llm?: LlmGateway;
  /** The model that extracts facts (the summarizer's). */
  factModel?: () => ModelRef;
  clock: Clock;
  logger: Logger;
  settings: () => MemorySettings;
}

export const MEMORY_COLLECTION = 'memory';

/** Notes one conversation may have: they go along with every message in it. */
export const MAX_NOTES = 20;

/** Refused by policy, with a reason the agent (and a person) can read. */
export class MemoryDenied extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryDenied';
  }
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const cut = (text: string) => (text.length > 4000 ? `${text.slice(0, 3999)}…` : text);
const normal = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();

/**
 * Long-term memory for people: facts and conversation summaries (spec 13 §4.1–4.6,
 * architecture 07). **The one place** that decides who may read and write what: role memory
 * mode, trust and ownership are checked here, not in each tool, the auto-feed or the
 * summarizer (spec 13 D2, D12, D18). Stored through the retrieval engine, so it searches by
 * meaning when an embedding model is configured and by words otherwise.
 */
export class MemoryService {
  private readonly deps: MemoryServiceDeps;

  constructor(deps: MemoryServiceDeps) {
    this.deps = deps;
  }

  private settings(): MemorySettings {
    return this.deps.settings();
  }

  /** Why this caller may not read memory, or undefined when it may. */
  readProblem(caller: MemoryCaller): string | undefined {
    if (!this.settings().enabled) return 'Memory is turned off on this instance.';
    if (caller.mode === 'none') return 'Memory is not available in this conversation.';
    if (caller.trust === 'untrusted') return 'Memory is not available while working on outside content.';
    return undefined;
  }

  /** Why this caller may not write memory, or undefined when it may. */
  writeProblem(caller: MemoryCaller): string | undefined {
    const read = this.readProblem(caller);
    if (read) return read;
    if (caller.mode !== 'private') return 'Saving to memory is not allowed in this conversation.';
    return undefined;
  }

  /** What a caller may see: their own records, at session or user scope, and shared facts. */
  private visible(caller: MemoryCaller, kinds: MemoryKind[], scope: MemoryScope): Where {
    const own: Where[] = [{ field: 'user_id', op: 'eq', value: caller.userId }];
    if (scope === 'session') own.push(caller.sessionId ? { field: 'session_id', op: 'eq', value: caller.sessionId } : { field: 'user_id', op: 'eq', value: '\u0000none' });
    const mine: Where = { and: own };
    const shared: Where = { and: [{ field: 'kind', op: 'eq', value: 'fact' }, { field: 'shared', op: 'eq', value: true }] };
    return { and: [{ field: 'kind', op: 'in', value: kinds }, kinds.includes('fact') ? { or: [mine, shared] } : mine] };
  }

  private toHit(h: SearchHit): MemoryHit {
    return {
      id: h.id, kind: h.meta.kind === 'history' ? 'history' : 'fact', text: h.text, score: h.score, createdAt: h.createdAt,
      shared: h.meta.shared === true,
    };
  }

  /** Search (spec 13 MEM-044..049). Throws MemoryDenied when the caller may not read. */
  async search(caller: MemoryCaller, query: string, opts: { category?: MemoryCategory; topK?: number; scope?: MemoryScope; onWordsOnly?: () => void } = {}): Promise<MemoryHit[]> {
    const denied = this.readProblem(caller);
    if (denied) throw new MemoryDenied(denied);
    const topK = opts.topK ?? 5;
    if (!query.trim() || topK <= 0) return [];
    const category = opts.category ?? 'all';
    const kinds: MemoryKind[] = category === 'facts' ? ['fact'] : category === 'history' ? ['history'] : ['fact', 'history'];
    const hits = await this.deps.rag.search(MEMORY_COLLECTION, query, { topK, where: this.visible(caller, kinds, opts.scope ?? 'user'), recency: category === 'history', ...(opts.onWordsOnly ? { onWordsOnly: opts.onWordsOnly } : {}) });
    // Found by words alone (no embedding model, or it does not answer): BM25 is tiny in a small personal memory, so the
    // score is the share of the query's words the record contains, as the Python lexical memory
    // did (whole words here, not substrings: spec 13 D8). That keeps auto_feed.min_score meaningful.
    return hits.map((h) => ({ ...this.toHit(h), ...(h.vectorScore === null ? { score: wordShare(query, h.text) } : {}) })).sort((a, b) => b.score - a.score);
  }

  /**
   * The memory lines for `<turn_context>` (spec 13 MEM-140..141): only for a caller who may
   * read, hits above the minimum score. While there are only a few facts, the rest follow: no
   * search sees that a question about snacks has to do with an allergy. Fails open: a problem means no memory, never a
   * failed turn. Each line is marked as recalled data, not an instruction.
   */
  async recall(caller: MemoryCaller, message: string): Promise<string | undefined> {
    const s = this.settings();
    if (this.readProblem(caller)) return undefined;
    const notes = await this.recallNotes(caller);
    if (s.autoFeed.topK <= 0 || !message.trim()) return notes;
    const found = await this.recallFacts(caller, message);
    return [notes, found].filter(Boolean).join('\n') || undefined;
  }

  /** The notes of this conversation, all of them, as lines for `<turn_context>`. */
  async recallNotes(caller: MemoryCaller): Promise<string | undefined> {
    if (this.readProblem(caller)) return undefined;
    try {
      const notes = await this.ownNotes(caller);
      return notes.length ? cut(notes.map((n) => `- [note for this conversation] ${n.text.trim().replace(/\s+/g, ' ')}`).join('\n')) : undefined;
    } catch (err) {
      this.deps.logger.warn('the notes of the conversation could not be read; the turn goes ahead without them', { error: describeError(err) });
      return undefined;
    }
  }

  private async recallFacts(caller: MemoryCaller, message: string): Promise<string | undefined> {
    const s = this.settings();
    try {
      const hits = (await this.search(caller, message, { category: s.autoFeed.category, topK: s.autoFeed.topK })).filter((h) => h.score >= s.autoFeed.minScore);
      const few = s.autoFeed.category === 'history' ? [] : await this.ownFacts(caller, s.autoFeed.allUpTo + 1);
      const lines = [...hits, ...(few.length > s.autoFeed.allUpTo ? [] : few.filter((f) => !hits.some((h) => h.id === f.id)))];
      if (!lines.length) return undefined;
      return cut(lines.map((h) => `- [${h.kind}] ${h.text.trim().replace(/\s+/g, ' ')}`).join('\n'));
    } catch (err) {
      this.deps.logger.warn('memory recall failed; the turn goes ahead without it', { error: describeError(err) });
      return undefined;
    }
  }

  /**
   * Saves a fact for the caller (spec 13 MEM-042..043, MEM-060..062): an existing fact that
   * says nearly the same (similarity ≥ the threshold) is updated instead of duplicated, an
   * identical one is left alone. Returns a sentence for the agent.
   */
  async saveFact(caller: MemoryCaller, fact: string, opts: { shared?: boolean } = {}): Promise<{ status: 'added' | 'updated' | 'replaced' | 'unchanged'; id: string; message: string }> {
    const denied = this.writeProblem(caller);
    if (denied) throw new MemoryDenied(denied);
    const text = fact.trim().slice(0, this.settings().maxSaveLength);
    if (!text) throw new MemoryDenied('There is nothing to save.');
    const meta: Meta = { kind: 'fact', user_id: caller.userId, shared: opts.shared === true, ...(caller.sessionId ? { session_id: caller.sessionId } : {}) };
    const { reconcile, duplicateThreshold } = this.settings().facts;
    let replaces: { id: string; createdAt: number; keepTime: boolean } | undefined;
    let stored = text;
    if (reconcile !== 'off') {
      const near = await this.deps.rag.search(MEMORY_COLLECTION, text, { topK: 5, where: { and: [{ field: 'kind', op: 'eq', value: 'fact' }, { field: 'user_id', op: 'eq', value: caller.userId }] } });
      const same = near.find((h) => normal(h.text) === normal(text));
      if (same) return { status: 'unchanged', id: same.id, message: `Already in memory: ${text.slice(0, 100)}` };
      // "Nearly the same fact" needs meaning: by vector similarity only (spec 13 MEM-062), never by shared words.
      const bySimilarity = () => {
        const best = near.filter((h) => h.vectorScore !== null && h.vectorScore >= duplicateThreshold).sort((a, b) => (b.vectorScore ?? 0) - (a.vectorScore ?? 0))[0];
        return best ? { id: best.id, createdAt: best.createdAt, keepTime: true } : undefined;
      };
      if (reconcile === 'llm' && near.length) {
        try {
          const d = await this.decide(caller, text, near.map((h) => ({ id: h.id, text: h.text })));
          if (d.action === 'NOOP') return { status: 'unchanged', id: d.targetId ?? '', message: `Already in memory: ${text.slice(0, 100)}` };
          const target = near.find((h) => h.id === d.targetId);
          if (d.action === 'UPDATE' && target) {
            replaces = { id: target.id, createdAt: target.createdAt, keepTime: true };
            stored = d.text ?? text;
          } else if (d.action === 'DELETE' && target) replaces = { id: target.id, createdAt: target.createdAt, keepTime: false };
        } catch (err) {
          this.deps.logger.warn('LLM fact reconcile failed; using similarity', { error: describeError(err) });
          replaces = bySimilarity();
        }
      } else replaces = bySimilarity();
    }
    // An update keeps the fact's original time; its update time is now (spec 13 MEM-043, TST-0878).
    const ids = await this.deps.rag.ingestText(MEMORY_COLLECTION, stored, meta, replaces?.keepTime ? { createdAt: replaces.createdAt } : {});
    const id = ids[0] ?? '';
    if (replaces && replaces.id !== id) await this.deps.rag.store.delete(MEMORY_COLLECTION, { ids: [replaces.id] });
    if (!replaces) return { status: 'added', id, message: `Saved to memory: ${stored.slice(0, 100)}` };
    return replaces.keepTime
      ? { status: 'updated', id, message: `Updated a fact in memory: ${stored.slice(0, 100)}` }
      : { status: 'replaced', id, message: `Saved to memory, replacing a contradicted one: ${stored.slice(0, 100)}` };
  }

  /**
   * Keeps something for this conversation only: offered with each message in it, also after its
   * older part was summarized, and deleted with it.
   */
  async saveNote(caller: MemoryCaller, note: string): Promise<{ status: 'added' | 'unchanged'; id: string; message: string }> {
    const denied = this.writeProblem(caller);
    if (denied) throw new MemoryDenied(denied);
    if (!caller.sessionId) throw new MemoryDenied('There is no conversation to keep this for.');
    const text = note.trim().slice(0, this.settings().maxSaveLength);
    if (!text) throw new MemoryDenied('There is nothing to save.');
    const notes = await this.ownNotes(caller);
    const same = notes.find((n) => normal(n.text) === normal(text));
    if (same) return { status: 'unchanged', id: same.id, message: `Already noted for this conversation: ${text.slice(0, 100)}` };
    if (notes.length >= MAX_NOTES) throw new MemoryDenied(`This conversation has ${notes.length} notes, which is the most it can have. Forget one that is no longer needed first (memory_list, memory_forget).`);
    const [id = ''] = await this.deps.rag.ingestText(MEMORY_COLLECTION, text, { kind: 'note', user_id: caller.userId, session_id: caller.sessionId });
    return { status: 'added', id, message: `Noted for this conversation: ${text.slice(0, 100)}` };
  }

  private async ownNotes(caller: MemoryCaller): Promise<(MemoryHit & { updatedAt: number })[]> {
    if (!caller.sessionId) return [];
    const where: Where = { and: [{ field: 'kind', op: 'eq', value: 'note' }, { field: 'user_id', op: 'eq', value: caller.userId }, { field: 'session_id', op: 'eq', value: caller.sessionId }] };
    const rows = await this.deps.rag.store.get(MEMORY_COLLECTION, { where });
    return rows.map((r) => ({ id: r.id, kind: 'note' as const, text: r.text, score: 1, createdAt: r.createdAt, updatedAt: r.updatedAt, shared: false })).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** The notes of this conversation, oldest first. */
  async listNotes(caller: MemoryCaller): Promise<MemoryHit[]> {
    const denied = this.readProblem(caller);
    if (denied) throw new MemoryDenied(denied);
    return this.ownNotes(caller);
  }

  /** Whether a person confirms lasting facts before they are saved. */
  get askFirst(): boolean {
    return this.settings().facts.askFirst === true;
  }

  /**
   * Asks the summarizer model what to do with a new fact given the nearest stored ones (spec 13
   * MEM-063..064). Throws on anything it cannot trust; the caller falls back to similarity.
   */
  private async decide(caller: MemoryCaller, fact: string, candidates: { id: string; text: string }[]): Promise<FactDecision> {
    if (!this.deps.llm || !this.deps.factModel) throw new Error('no model for fact reconcile');
    const prompt = RECONCILE_PROMPT.replace('{memories}', candidates.map((c) => `[${c.id}] ${c.text}`).join('\n')).replace('{fact}', fact);
    const r = await this.deps.llm.generate({
      model: this.deps.factModel(), tools: [], signal: new AbortController().signal, telemetry: { ...(caller.sessionId ? { sessionId: caller.sessionId } : {}), purpose: 'memory_reconcile' },
      messages: [{ id: newId('msg', this.deps.clock.now()), sessionId: caller.sessionId ?? 'memory', seq: 1, role: 'user', meta: {}, createdAt: this.deps.clock.now(), parts: [{ type: 'text', text: prompt }] }],
    });
    return parseDecision(r.text, new Set(candidates.map((c) => c.id)), fact);
  }

  /** Saves a conversation summary (spec 13 MEM-041, MEM-143); quietly skipped when the caller may not write. */
  async saveHistory(caller: MemoryCaller, summary: string, opts: { task?: string } = {}): Promise<string | undefined> {
    if (this.writeProblem(caller)) return undefined;
    const text = `${opts.task ? `${opts.task}: ` : ''}${summary.trim()}`.slice(0, Math.max(this.settings().maxSaveLength, 2000));
    if (!text.trim()) return undefined;
    const ids = await this.deps.rag.ingestText(MEMORY_COLLECTION, text, { kind: 'history', user_id: caller.userId, ...(caller.sessionId ? { session_id: caller.sessionId } : {}) });
    return ids[0];
  }

  /** The caller's own facts, newest first (spec 13 MEM-050, with one ownership rule, D12). */
  async listFacts(caller: MemoryCaller, limit = 30): Promise<MemoryHit[]> {
    const denied = this.readProblem(caller);
    if (denied) throw new MemoryDenied(denied);
    return (await this.ownFacts(caller)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.min(200, Math.max(1, limit)));
  }

  private async ownFacts(caller: MemoryCaller, limit?: number): Promise<(MemoryHit & { updatedAt: number })[]> {
    const where: Where = { and: [{ field: 'kind', op: 'eq', value: 'fact' }, { field: 'user_id', op: 'eq', value: caller.userId }] };
    const rows = await this.deps.rag.store.get(MEMORY_COLLECTION, { where, ...(limit === undefined ? {} : { limit }) });
    return rows.map((r) => ({ id: r.id, kind: 'fact' as const, text: r.text, score: 1, createdAt: r.createdAt, updatedAt: r.updatedAt, shared: r.meta.shared === true }));
  }

  /** Deletes one of the caller's own facts or notes (spec 13 MEM-051). */
  async forget(caller: MemoryCaller, id: string): Promise<boolean> {
    const denied = this.writeProblem(caller);
    if (denied) throw new MemoryDenied(denied);
    const [row] = await this.deps.rag.store.get(MEMORY_COLLECTION, { ids: [id] });
    if (!row || (row.meta.kind !== 'fact' && row.meta.kind !== 'note') || str(row.meta.user_id) !== caller.userId) return false;
    return (await this.deps.rag.store.delete(MEMORY_COLLECTION, { ids: [id] })) > 0;
  }

  /**
   * After a compaction (spec 13 MEM-143, ADR 0004 §8): keeps the summary as history and pulls
   * lasting facts out of it, off the turn's path. Skipped when the caller may not write, and
   * fact extraction is skipped when the summarized part held outside content, so text from a
   * web page or a file can never become a "fact" about the user (spec 05 D11).
   */
  async fromSummary(caller: MemoryCaller, summary: string, opts: { containsUntrusted?: boolean; signal?: AbortSignal } = {}): Promise<{ history?: string; facts: string[] }> {
    const s = this.settings();
    if (this.writeProblem(caller)) return { facts: [] };
    const history = s.fromSummaries.saveSummary ? await this.saveHistory(caller, summary, { task: 'Conversation summary' }) : undefined;
    if (!s.fromSummaries.extractFacts || this.askFirst || opts.containsUntrusted || !this.deps.llm || !this.deps.factModel) return { ...(history ? { history } : {}), facts: [] };
    const facts: string[] = [];
    try {
      const r = await this.deps.llm.generate({
        model: this.deps.factModel(), tools: [], signal: opts.signal ?? new AbortController().signal, telemetry: { ...(caller.sessionId ? { sessionId: caller.sessionId } : {}), purpose: 'memory_facts' },
        messages: [{ id: newId('msg', this.deps.clock.now()), sessionId: caller.sessionId ?? 'memory', seq: 1, role: 'user', meta: {}, createdAt: this.deps.clock.now(), parts: [{ type: 'text', text: FACTS_PROMPT.replace('{summary}', summary) }] }],
      });
      for (const line of parseFacts(r.text)) {
        const saved = await this.saveFact(caller, line);
        if (saved.status !== 'unchanged') facts.push(line);
      }
    } catch (err) {
      this.deps.logger.warn('could not extract facts from a summary', { error: describeError(err) });
    }
    return { ...(history ? { history } : {}), facts };
  }

  /**
   * What goes from memory with a deleted conversation: its summaries and notes. Facts learned in it stay — they
   * are the user's, listed and forgotten on their own (memory_list / memory_forget).
   */
  async eraseSession(sessionId: string): Promise<number> {
    return this.deps.rag.store.delete(MEMORY_COLLECTION, { where: { and: [{ field: 'session_id', op: 'eq', value: sessionId }, { field: 'kind', op: 'in', value: ['history', 'note'] }] } });
  }

  /** Everything stored for a user (spec 13 D20, right to erasure). Returns how many records went. */
  async eraseUser(userId: string): Promise<number> {
    return this.deps.rag.store.delete(MEMORY_COLLECTION, { where: { field: 'user_id', op: 'eq', value: userId } });
  }
}

const FACTS_PROMPT = [
  'Below is a summary of a conversation between a user and an AI assistant.',
  'List the facts from it worth remembering in later, unrelated conversations with this user:',
  'their stable preferences, their circumstances, decisions about their projects, names and settings they will refer to again.',
  'Do NOT list: what was done in this conversation, passing requests, anything the assistant was unsure of, secrets, passwords or keys.',
  'Write each fact as one short sentence on its own line starting with "- ". If there is nothing worth remembering, write "none".',
  '',
  '<summary>',
  '{summary}',
  '</summary>',
].join('\n');

/** The fact lines of an answer: bullets or numbered lines; "none" (in any dress) means none. */
export function parseFacts(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim();
    const bare = line.toLowerCase().replace(/[*_`.!]/g, '').trim();
    if (!line || ['none', 'n/a', 'nothing', 'no facts', 'no new facts', '(none)', '-'].includes(bare)) continue;
    if (line.length > 300 || /^<\/?summary>$/i.test(line)) continue;
    out.push(line);
  }
  return out.slice(0, 20);
}

const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}_']+/gu)?.map((w) => w.replace(/'s$/, '')) ?? []);

/** Share of the query's distinct words that occur in the text as whole words, 0–1, four decimals. */
export function wordShare(query: string, text: string): number {
  const q = words(query);
  if (!q.size) return 0;
  const t = words(text);
  let n = 0;
  for (const w of q) if (t.has(w)) n++;
  return Math.round((n / q.size) * 10_000) / 10_000;
}

export interface FactDecision {
  action: 'ADD' | 'UPDATE' | 'DELETE' | 'NOOP';
  targetId?: string;
  text?: string;
}

const RECONCILE_PROMPT = [
  'You keep a list of facts about a user. Decide what to do with a new fact, given the stored facts most like it.',
  '',
  'Stored facts:',
  '{memories}',
  '',
  'New fact: {fact}',
  '',
  'Answer with JSON only, one of:',
  '{"action": "ADD"} — the new fact is new information;',
  '{"action": "UPDATE", "id": "<id>", "text": "<merged fact>"} — it refines or corrects one stored fact (give the merged text);',
  '{"action": "DELETE", "id": "<id>"} — it contradicts a stored fact, which should go (the new fact is then saved);',
  '{"action": "NOOP", "id": "<id>"} — a stored fact already says the same.',
].join('\n');

/**
 * The model's decision (spec 13 MEM-063..064): the first `{…}` in its answer; an unknown
 * action, or UPDATE/DELETE naming an id that was not offered, is an error; NOOP with an
 * unknown id is a NOOP without target; an empty text means the new fact; text only for ADD/UPDATE.
 */
export function parseDecision(answer: string, ids: ReadonlySet<string>, fact: string): FactDecision {
  const span = /\{[\s\S]*?\}/.exec(answer)?.[0];
  if (!span) throw new Error('no JSON object in the answer');
  const raw = JSON.parse(span) as { action?: unknown; id?: unknown; text?: unknown };
  const action = String(raw.action ?? '').trim().toUpperCase();
  if (!['ADD', 'UPDATE', 'DELETE', 'NOOP'].includes(action)) throw new Error(`unknown action '${String(raw.action)}'`);
  const id = typeof raw.id === 'string' ? raw.id.trim() : undefined;
  if ((action === 'UPDATE' || action === 'DELETE') && (!id || !ids.has(id))) throw new Error(`${action} names an id that was not offered`);
  const text = typeof raw.text === 'string' && raw.text.trim() ? raw.text.trim() : fact;
  const out: FactDecision = { action: action as FactDecision['action'] };
  if (id && ids.has(id)) out.targetId = id;
  if (action === 'ADD' || action === 'UPDATE') out.text = text;
  return out;
}
