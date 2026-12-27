import type { Clock, EmbedResult, EmbeddingIdentity, LlmGateway, ModelRef } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { CollectionStamp, Meta, StoredRecord, VectorStore, Where } from '@oneagento/store';
import { chunkText } from './chunker.ts';
import type { Chunk } from './chunker.ts';
import { chunkId } from './ids.ts';

/** `memory.retrieval` (spec 13 RagRetrievalConfig). */
export interface RetrievalSettings {
  mode: 'hybrid' | 'vector' | 'keyword';
  vectorWeight: number;
  textWeight: number;
  candidateMultiplier: number;
  recency: { enabled: boolean; halfLifeDays: number };
  mmr: { enabled: boolean; lambda: number };
}

export interface RagSettings {
  retrieval: RetrievalSettings;
  chunkSize: number;
  chunkOverlap: number;
}

export interface SearchHit {
  id: string;
  text: string;
  source: string;
  chunkIndex: number;
  /** Fused score, 0–1, four decimals. */
  score: number;
  vectorScore: number | null;
  textScore: number;
  meta: Meta;
  createdAt: number;
}

export interface CollectionStatus {
  name: string;
  count: number;
  stamp?: CollectionStamp;
  /** Why searches of this collection are not working as they should; absent when fine. */
  problem?: string;
  /**
   * What kind of problem: `mismatch` and `no_vectors` are fixed by a reindex; `model_unavailable`
   * by fixing the embedding model's configuration; `words_only` by configuring one.
   */
  problemKind?: 'mismatch' | 'no_vectors' | 'model_unavailable' | 'words_only';
}

export interface RagDeps {
  store: VectorStore;
  llm: LlmGateway;
  clock: Clock;
  logger: Logger;
  settings: () => RagSettings;
  /** Diagnostics: a component (`memory_rag`, `rag_index:<collection>`) and its problem, or undefined when it is fine again. */
  report?: (component: string, problem: string | undefined) => void;
}

/** Writes and queries that would mix vectors of different models are refused (spec 13 MEM-078). */
export class EmbeddingMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmbeddingMismatchError';
  }
}

const DAY_MS = 86_400_000;
/** After a failure the embedding model is left alone this long, so that searches and imports do not each wait for it. */
const PAUSE_MS = 30_000;
/** How long a query may wait for its vector; after that it is searched by words. */
const QUERY_TIMEOUT_MS = 20_000;
/** For stored texts, per 64 of them. */
const DOCUMENTS_TIMEOUT_MS = 120_000;
const FILL_BATCH = 64;
/** First and longest wait before missing vectors are tried again. */
const RETRY_MS = 60_000;
const MAX_RETRY_MS = 15 * 60_000;
/** Failed calls after which the rest of a batch is left for later. */
const MAX_SPLIT_FAILURES = 20;
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += (a[i] as number) * (b[i] as number);
    aa += (a[i] as number) ** 2;
    bb += (b[i] as number) ** 2;
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

/**
 * Collections of searchable text with vectors (spec 13 §4.7): ingest, hybrid search, stamps
 * and reindex. Each collection is stamped with the embedding model that wrote it; a different
 * model never mixes in. Without an embedding model the engine still works, by keyword only.
 * While the embedding model does not answer it works the same way: texts are stored without
 * vectors, which are added later, and searches go by words.
 */
export class RagEngine {
  private readonly deps: RagDeps;
  /** Embedding models that failed, by provider and model: left alone until then. */
  private readonly paused = new Map<string, { until: number; problem: string }>();
  private readonly retries = new Map<string, { timer: NodeJS.Timeout; waitMs: number }>();
  private readonly filling = new Map<string, Promise<number>>();
  private readonly closing = new AbortController();

  constructor(deps: RagDeps) {
    this.deps = deps;
  }

  /** Stops adding missing vectors; what is left is added at the next start. */
  async close(): Promise<void> {
    this.closing.abort();
    for (const r of this.retries.values()) clearTimeout(r.timer);
    this.retries.clear();
    await Promise.all(this.filling.values());
  }

  get store(): VectorStore {
    return this.deps.store;
  }

  private identity(model?: ModelRef): EmbeddingIdentity | undefined {
    return this.deps.llm.embeddingIdentity?.(model);
  }

  /**
   * Why `identity` must not read or write this collection, or undefined when it may
   * (spec 13 MEM-078): with a stamp, provider and model must match and so must the length,
   * when both are known; without one, any vectors already stored must have that length.
   */
  async mismatch(collection: string, identity: EmbeddingIdentity, dims = identity.dims): Promise<string | undefined> {
    const stamp = await this.deps.store.readStamp(collection);
    const fix = `run \`agento memory reindex --collection ${collection}\` to re-embed it with the configured model`;
    if (stamp) {
      const same = stamp.provider === identity.provider && stamp.model === identity.model && (!dims || !stamp.dims || stamp.dims === dims);
      return same ? undefined : `collection '${collection}' was written by ${stamp.provider}/${stamp.model}${stamp.dims ? ` (${stamp.dims} dimensions)` : ''}, but the configured embedding model is ${identity.provider}/${identity.model}${dims ? ` (${dims})` : ''}; ${fix}`;
    }
    const stored = await this.deps.store.storedDims(collection);
    if (!stored || !dims || stored === dims) return undefined;
    return `collection '${collection}' holds ${stored}-dimension vectors from an older model, but ${identity.provider}/${identity.model} makes ${dims}; ${fix}`;
  }

  /** One embedding call with a time limit. A failure pauses the model, unless `pause` is false. */
  private async embed(identity: EmbeddingIdentity, texts: string[], purpose: 'query' | 'document', opts: { model?: ModelRef; signal?: AbortSignal; pause?: boolean }): Promise<EmbedResult> {
    const key = `${identity.provider}/${identity.model}`;
    const paused = this.paused.get(key);
    if (paused && this.deps.clock.now() < paused.until) throw new Error(paused.problem);
    if (!this.deps.llm.embed) throw new Error('no embedding model');
    const ms = purpose === 'query' ? QUERY_TIMEOUT_MS : DOCUMENTS_TIMEOUT_MS * Math.ceil(texts.length / 64);
    const limit = AbortSignal.timeout(ms);
    try {
      const r = await this.deps.llm.embed({ ...(opts.model ? { model: opts.model } : {}), texts, purpose, signal: opts.signal ? AbortSignal.any([opts.signal, limit]) : limit });
      this.paused.delete(key);
      this.deps.report?.('memory_rag', undefined);
      return r;
    } catch (err) {
      if (opts.signal?.aborted || opts.pause === false) throw err;
      throw this.pause(key, limit.aborted ? `no answer within ${ms / 1000} s` : describeError(err));
    }
  }

  private pause(key: string, reason: string): Error {
    const problem = `the embedding model failed: ${reason}`;
    this.paused.set(key, { until: this.deps.clock.now() + PAUSE_MS, problem });
    this.deps.report?.('memory_rag', `${problem}; searching by words until it answers`);
    this.deps.logger.warn('embedding failed; working by words', { model: key, error: reason });
    return new Error(problem);
  }

  /**
   * Vectors for texts to store; a text without one is `undefined`. When a batch fails, a short
   * test text tells whether the model is down (`down`) or one of the texts is the trouble; then
   * the batch is split to find it, and only that text goes without.
   */
  private async embedDocuments(identity: EmbeddingIdentity, texts: string[], opts: { model?: ModelRef; signal?: AbortSignal }): Promise<{ vectors: (number[] | undefined)[]; identity?: EmbeddingIdentity; down: boolean }> {
    const none = () => texts.map(() => undefined);
    let failures = 0;
    let used: EmbeddingIdentity | undefined;
    const split = async (part: string[]): Promise<(number[] | undefined)[]> => {
      if (failures >= MAX_SPLIT_FAILURES) return part.map(() => undefined);
      try {
        const r = await this.embed(identity, part, 'document', { ...opts, pause: false });
        used = r.identity;
        return r.vectors;
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        failures++;
        if (part.length === 1) return [undefined];
        const half = Math.ceil(part.length / 2);
        return [...(await split(part.slice(0, half))), ...(await split(part.slice(half)))];
      }
    };
    try {
      const r = await this.embed(identity, texts, 'document', { ...opts, pause: false });
      return { vectors: r.vectors, identity: r.identity, down: false };
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      try {
        await this.embed(identity, ['dimension probe'], 'document', opts);
      } catch (probe) {
        if (opts.signal?.aborted) throw probe;
        return { vectors: none(), down: true };
      }
    }
    const half = Math.ceil(texts.length / 2);
    const vectors = texts.length === 1 ? none() : [...(await split(texts.slice(0, half))), ...(await split(texts.slice(half)))];
    this.deps.logger.warn('some texts could not be embedded; they are found by words only', { texts: vectors.filter((v) => !v).length });
    return { vectors, ...(used ? { identity: used } : {}), down: false };
  }

  private async stampIfNew(collection: string, identity: EmbeddingIdentity): Promise<void> {
    if (await this.deps.store.readStamp(collection)) return;
    await this.deps.store.writeStamp(collection, { modelId: identity.modelId, provider: identity.provider, model: identity.model, ...(identity.dims ? { dims: identity.dims } : {}) });
  }

  /**
   * Gives records stored without vectors (the embedding model was down, or there was none) their
   * vectors. While the model does not answer it tries again by itself, less and less often.
   * Never throws. Returns how many records got one.
   */
  fill(collection: string, model?: ModelRef): Promise<number> {
    const running = this.filling.get(collection);
    if (running) return running;
    const run = this.fillNow(collection, model)
      .catch((err: unknown) => {
        if (this.closing.signal.aborted) return 0;
        this.deps.logger.warn('could not add missing vectors', { collection, error: describeError(err) });
        this.retryLater(collection, model);
        return 0;
      })
      .finally(() => this.filling.delete(collection));
    this.filling.set(collection, run);
    return run;
  }

  private async fillNow(collection: string, model?: ModelRef): Promise<number> {
    const { store } = this.deps;
    const { signal } = this.closing;
    const identity = this.identity(model);
    if (signal.aborted || !identity || !this.deps.llm.embed || !store.missingVectors || !store.addVectors) return 0;
    const ids = await store.missingVectors(collection);
    if (!ids.length || (await this.mismatch(collection, identity))) {
      this.forgetRetry(collection);
      return 0;
    }
    let done = 0;
    for (let i = 0; i < ids.length && !signal.aborted; i += FILL_BATCH) {
      const rows = await store.get(collection, { ids: ids.slice(i, i + FILL_BATCH) });
      if (!rows.length) continue;
      const r = await this.embedDocuments(identity, rows.map((x) => x.text), { ...(model ? { model } : {}), signal });
      if (r.down) {
        this.retryLater(collection, model);
        return done;
      }
      if (!r.identity || (await this.mismatch(collection, r.identity))) continue;
      const vectors = new Map(rows.flatMap((x, n) => (r.vectors[n] ? [[x.id, r.vectors[n]] as const] : [])));
      await store.addVectors(collection, vectors);
      await this.stampIfNew(collection, r.identity);
      done += vectors.size;
    }
    this.forgetRetry(collection);
    if (done) this.deps.logger.info('missing vectors added', { collection, records: done });
    return done;
  }

  private forgetRetry(collection: string): void {
    clearTimeout(this.retries.get(collection)?.timer);
    this.retries.delete(collection);
  }

  private retryLater(collection: string, model?: ModelRef): void {
    if (this.closing.signal.aborted) return;
    const before = this.retries.get(collection);
    // One is waiting already; only a try that failed again waits longer.
    if (before && !this.filling.has(collection)) return;
    clearTimeout(before?.timer);
    const waitMs = Math.min(MAX_RETRY_MS, before ? before.waitMs * 2 : RETRY_MS);
    const timer = setTimeout(() => void this.fill(collection, model), waitMs);
    timer.unref();
    this.retries.set(collection, { timer, waitMs });
  }

  private report(collection: string, problem: string | undefined): void {
    this.deps.report?.(`rag_index:${collection}`, problem);
  }

  /** The configured chunk size and overlap (`memory.chunk_size`, `memory.chunk_overlap`). */
  chunkDefaults(): { size: number; overlap: number } {
    const s = this.deps.settings();
    return { size: s.chunkSize, overlap: s.chunkOverlap };
  }

  /** Splits text into chunks with the configured (or given) size and overlap. */
  chunk(text: string, source: string, opts: { size?: number; overlap?: number } = {}): Chunk[] {
    const s = this.deps.settings();
    return chunkText(text, { size: opts.size || s.chunkSize, overlap: opts.overlap === undefined || opts.overlap < 0 ? s.chunkOverlap : opts.overlap, source });
  }

  /**
   * Stores chunks (spec 13 MEM-075): ids are content-addressed, so storing the same thing again
   * is an update. With an embedding model the chunks get vectors and the collection its stamp;
   * without one, or while it does not answer, they are stored for keyword search (and get their
   * vectors later, see `fill`). Returns the ids.
   */
  async upsertChunks(collection: string, chunks: readonly Chunk[], meta: Meta = {}, opts: { model?: ModelRef; signal?: AbortSignal; createdAt?: number } = {}): Promise<string[]> {
    if (!chunks.length) return [];
    const identity = this.identity(opts.model);
    const ids = chunks.map((c) => chunkId(collection, c, meta));
    let vectors: (readonly number[] | undefined)[] | undefined;
    if (identity && this.deps.llm.embed) {
      const before = await this.mismatch(collection, identity);
      if (before) {
        this.report(collection, before);
        throw new EmbeddingMismatchError(before);
      }
      const r = await this.embedDocuments(identity, chunks.map((c) => c.text), { ...(opts.model ? { model: opts.model } : {}), ...(opts.signal ? { signal: opts.signal } : {}) });
      const after = r.identity && (await this.mismatch(collection, r.identity));
      if (after) {
        this.report(collection, after);
        throw new EmbeddingMismatchError(after);
      }
      vectors = r.vectors;
      if (r.identity) await this.stampIfNew(collection, r.identity);
      if (vectors.some((v) => !v)) {
        // The id is made from the text, so a record that is stored already keeps the vector it has.
        const known = await this.deps.store.vectors(collection, ids.filter((_id, i) => !vectors?.[i]));
        vectors = vectors.map((v, i) => v ?? known.get(ids[i] as string));
      }
      if (r.down) this.retryLater(collection, opts.model);
    }
    const records = chunks.map((c, i) => {
      const id = ids[i] as string;
      return { id, text: c.text, meta: { ...meta, source: c.source, chunk_idx: c.index, ...(c.section ? { section: c.section } : {}) }, ...(vectors?.[i] ? { vector: vectors[i] } : {}), ...(opts.createdAt ? { createdAt: opts.createdAt } : {}) };
    });
    await this.deps.store.upsert(collection, records);
    return records.map((r) => r.id);
  }

  /** Stores a text (chunked when long) from no file: memory records, facts. */
  /** `createdAt` keeps an earlier record's time (a fact updated in place). */
  async ingestText(collection: string, text: string, meta: Meta = {}, opts: { model?: ModelRef; signal?: AbortSignal; createdAt?: number } = {}): Promise<string[]> {
    return this.upsertChunks(collection, this.chunk(text, '<inline>'), meta, opts);
  }

  /**
   * Replaces one source's chunks (spec 13 MEM-077): the new chunks first, then the old ones
   * that are gone, so a failure leaves the previous version searchable.
   */
  async replaceSource(collection: string, source: string, chunks: readonly Chunk[], meta: Meta = {}, opts: { model?: ModelRef; signal?: AbortSignal } = {}): Promise<{ ids: string[]; removed: number }> {
    const ids = await this.upsertChunks(collection, chunks, meta, opts);
    const keep = new Set(ids);
    const stale = (await this.deps.store.get(collection, { where: { field: 'source', op: 'eq', value: source } })).map((r) => r.id).filter((id) => !keep.has(id));
    const removed = stale.length ? await this.deps.store.delete(collection, { ids: stale }) : 0;
    return { ids, removed };
  }

  /**
   * Hybrid search (spec 13 MEM-079..086, kept exactly; a golden test pins the numbers):
   * candidates from the vector and keyword legs, `score = (vw·vector + tw·text) / (vw + tw)`
   * with `text = bm25 / (bm25 + 1)`, optional recency decay and MMR, then the top k.
   * When the query cannot get a vector that fits the collection, it is searched by words, and
   * `onWordsOnly` hears why.
   */
  async search(collection: string, query: string, opts: { topK: number; where?: Where; recency?: boolean; model?: ModelRef; signal?: AbortSignal; onWordsOnly?: (problem: string) => void }): Promise<SearchHit[]> {
    if (!query.trim() || opts.topK <= 0) return [];
    const r = this.deps.settings().retrieval;
    const identity = this.identity(opts.model);
    // Without an embedding model, or with keyword mode, only the keyword leg runs.
    let mode = !identity || !this.deps.llm.embed ? 'keyword' : r.mode;
    let queryVector: number[] | undefined;
    if (mode !== 'keyword' && identity) {
      const q = await this.queryVector(collection, query, identity, opts);
      if ('vector' in q) queryVector = q.vector;
      else {
        mode = 'keyword';
        opts.onWordsOnly?.(q.problem);
      }
    }
    const recency = Boolean(opts.recency && r.recency.enabled);
    const n = mode === 'hybrid' || r.mmr.enabled || recency ? opts.topK * Math.max(1, r.candidateMultiplier) : opts.topK;

    const found = new Map<string, { rec: StoredRecord; vectorScore: number | null; textScore: number }>();
    if (queryVector) {
      for (const h of await this.deps.store.query(collection, queryVector, { topK: n, ...(opts.where ? { where: opts.where } : {}) })) {
        found.set(h.id, { rec: h, vectorScore: clamp01(h.cosine), textScore: 0 });
      }
    }
    if (mode === 'hybrid' || mode === 'keyword') {
      const kw = await this.deps.store.keyword(collection, query, { topK: n, ...(opts.where ? { where: opts.where } : {}) });
      const missing = kw.filter((h) => !found.has(h.id)).map((h) => h.id);
      const stored = queryVector && missing.length ? await this.deps.store.vectors(collection, missing) : new Map<string, number[]>();
      for (const h of kw) {
        const textScore = h.bm25 / (h.bm25 + 1);
        const known = found.get(h.id);
        if (known) known.textScore = textScore;
        else {
          const v = stored.get(h.id);
          found.set(h.id, { rec: h, vectorScore: queryVector ? (v ? Math.max(0, cosine(queryVector, v)) : 0) : null, textScore });
        }
      }
    }

    const now = this.deps.clock.now();
    let ranked = [...found.values()].map(({ rec, vectorScore, textScore }) => {
      let score = mode === 'hybrid' ? (r.vectorWeight * (vectorScore ?? 0) + r.textWeight * textScore) / (r.vectorWeight + r.textWeight || 1) : mode === 'vector' ? (vectorScore ?? 0) : textScore;
      if (recency) {
        const at = typeof rec.meta.created_at === 'string' ? Date.parse(rec.meta.created_at) : rec.createdAt;
        if (Number.isFinite(at)) score *= 0.5 ** (Math.max(0, now - at) / DAY_MS / r.recency.halfLifeDays);
      }
      return { rec, vectorScore, textScore, score };
    });
    ranked.sort((a, b) => b.score - a.score);

    if (r.mmr.enabled && ranked.length > 1) {
      const vecs = await this.deps.store.vectors(collection, ranked.map((x) => x.rec.id));
      const pool = ranked.filter((x) => vecs.has(x.rec.id));
      const chosen: typeof ranked = [];
      while (chosen.length < opts.topK && pool.length) {
        let best = 0;
        let bestValue = Number.NEGATIVE_INFINITY;
        pool.forEach((c, i) => {
          const sim = chosen.length ? Math.max(...chosen.map((x) => cosine(vecs.get(c.rec.id) as number[], vecs.get(x.rec.id) as number[]))) : 0;
          const value = r.mmr.lambda * c.score - (1 - r.mmr.lambda) * sim;
          if (value > bestValue) {
            bestValue = value;
            best = i;
          }
        });
        chosen.push(...pool.splice(best, 1));
      }
      const picked = new Set(chosen.map((x) => x.rec.id));
      ranked = [...chosen, ...ranked.filter((x) => !picked.has(x.rec.id))];
    } else ranked.sort((a, b) => b.score - a.score);

    if (!identity) this.deps.report?.('memory_rag', undefined);
    return ranked.slice(0, opts.topK).map(({ rec, vectorScore, textScore, score }) => ({
      id: rec.id, text: rec.text, source: typeof rec.meta.source === 'string' ? rec.meta.source : '', chunkIndex: typeof rec.meta.chunk_idx === 'number' ? rec.meta.chunk_idx : 0,
      score: round4(score), vectorScore: vectorScore === null ? null : round4(vectorScore), textScore: round4(textScore), meta: rec.meta, createdAt: rec.createdAt,
    }));
  }

  /** The query's vector, or why this collection cannot be searched with one. Throws only when the caller cancelled. */
  private async queryVector(collection: string, query: string, identity: EmbeddingIdentity, opts: { model?: ModelRef; signal?: AbortSignal }): Promise<{ vector: number[] } | { problem: string }> {
    const refused = (problem: string) => {
      this.report(collection, problem);
      return { problem };
    };
    const before = await this.mismatch(collection, identity);
    if (before) return refused(before);
    try {
      const e = await this.embed(identity, [query], 'query', opts);
      const after = await this.mismatch(collection, e.identity);
      if (after) return refused(after);
      return e.vectors[0] ? { vector: e.vectors[0] } : { problem: 'the embedding model returned no vector' };
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      return { problem: describeError(err) };
    }
  }

  /** Count, stamp and anything wrong with a collection (spec 13 MEM-088). */
  async status(collection: string, model?: ModelRef): Promise<CollectionStatus> {
    const count = await this.deps.store.count(collection);
    const stamp = await this.deps.store.readStamp(collection);
    const out: CollectionStatus = { name: collection, count, ...(stamp ? { stamp } : {}) };
    const identity = this.identity(model);
    if (!identity) return stamp && count ? { ...out, problem: 'no embedding model is configured: searched by keyword only', problemKind: 'words_only' } : out;
    let dims = identity.dims;
    if (!dims && count && this.deps.llm.embed) {
      try {
        dims = (await this.deps.llm.embed({ ...(model ? { model } : {}), texts: ['dimension probe'], purpose: 'query' })).identity.dims;
      } catch (err) {
        return { ...out, problem: `embedding model unavailable: ${describeError(err)}`, problemKind: 'model_unavailable' };
      }
    }
    const problem = await this.mismatch(collection, identity, dims);
    if (problem) return { ...out, problem, problemKind: 'mismatch' };
    const missing = count ? ((await this.deps.store.missingVectors?.(collection))?.length ?? 0) : 0;
    if (missing) return { ...out, problem: `${missing} of ${count} stored without vectors, found by words only: a running agent adds them by itself, or reindex`, problemKind: 'no_vectors' };
    return out;
  }

  /**
   * Re-embeds a collection with the configured model (spec 13 MEM-087): built aside in
   * `<name>__reindex` and swapped in at the end, so an interruption leaves the original intact.
   */
  async reindex(collection: string, opts: { model?: ModelRef; batch?: number; progress?: (done: number, total: number) => void; signal?: AbortSignal } = {}): Promise<number> {
    const temp = `${collection}__reindex`;
    const store = this.deps.store;
    await store.drop(temp);
    const total = await store.count(collection);
    if (total === 0) {
      await store.drop(collection);
      this.report(collection, undefined);
      return 0;
    }
    const identity = this.identity(opts.model);
    const batch = opts.batch ?? 256;
    let done = 0;
    for (let offset = 0; offset < total; offset += batch) {
      const rows = await store.get(collection, { limit: batch, offset });
      let vectors: number[][] | undefined;
      if (identity && this.deps.llm.embed) {
        const r = await this.deps.llm.embed({ ...(opts.model ? { model: opts.model } : {}), texts: rows.map((x) => x.text), purpose: 'document', ...(opts.signal ? { signal: opts.signal } : {}) });
        vectors = r.vectors;
        if (offset === 0) await store.writeStamp(temp, { modelId: r.identity.modelId, provider: r.identity.provider, model: r.identity.model, ...(r.identity.dims ? { dims: r.identity.dims } : {}) });
      }
      await store.upsert(temp, rows.map((x, i) => ({ id: x.id, text: x.text, meta: x.meta, createdAt: x.createdAt, ...(vectors?.[i] ? { vector: vectors[i] } : {}) })));
      done += rows.length;
      opts.progress?.(done, total);
    }
    await store.rename(temp, collection);
    this.report(collection, undefined);
    this.deps.logger.info('collection re-indexed', { collection, records: done, model: identity ? `${identity.provider}/${identity.model}` : 'none (keyword only)' });
    return done;
  }
}
