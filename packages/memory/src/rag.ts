import type { Clock, EmbeddingIdentity, LlmGateway, ModelRef } from '@agento/contracts';
import { describeError } from '@agento/kernel';
import type { Logger } from '@agento/kernel';
import type { CollectionStamp, Meta, StoredRecord, VectorStore, Where } from '@agento/store';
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
 */
export class RagEngine {
  private readonly deps: RagDeps;

  constructor(deps: RagDeps) {
    this.deps = deps;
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
   * without one they are stored for keyword search. Returns the ids.
   */
  async upsertChunks(collection: string, chunks: readonly Chunk[], meta: Meta = {}, opts: { model?: ModelRef; signal?: AbortSignal; createdAt?: number } = {}): Promise<string[]> {
    if (!chunks.length) return [];
    const identity = this.identity(opts.model);
    let vectors: number[][] | undefined;
    if (identity && this.deps.llm.embed) {
      const before = await this.mismatch(collection, identity);
      if (before) {
        this.report(collection, before);
        throw new EmbeddingMismatchError(before);
      }
      const r = await this.deps.llm.embed({ ...(opts.model ? { model: opts.model } : {}), texts: chunks.map((c) => c.text), purpose: 'document', ...(opts.signal ? { signal: opts.signal } : {}) });
      const after = await this.mismatch(collection, r.identity);
      if (after) {
        this.report(collection, after);
        throw new EmbeddingMismatchError(after);
      }
      vectors = r.vectors;
      if (!(await this.deps.store.readStamp(collection))) await this.deps.store.writeStamp(collection, { modelId: r.identity.modelId, provider: r.identity.provider, model: r.identity.model, ...(r.identity.dims ? { dims: r.identity.dims } : {}) });
    }
    const records = chunks.map((c, i) => {
      const id = chunkId(collection, c, meta);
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
   */
  async search(collection: string, query: string, opts: { topK: number; where?: Where; recency?: boolean; model?: ModelRef; signal?: AbortSignal }): Promise<SearchHit[]> {
    if (!query.trim() || opts.topK <= 0) return [];
    const r = this.deps.settings().retrieval;
    const identity = this.identity(opts.model);
    // Without an embedding model, or with keyword mode, only the keyword leg runs.
    const mode = !identity || !this.deps.llm.embed ? 'keyword' : r.mode;
    const recency = Boolean(opts.recency && r.recency.enabled);
    const n = mode === 'hybrid' || r.mmr.enabled || recency ? opts.topK * Math.max(1, r.candidateMultiplier) : opts.topK;

    const found = new Map<string, { rec: StoredRecord; vectorScore: number | null; textScore: number }>();
    let queryVector: number[] | undefined;
    if (mode !== 'keyword' && identity) {
      const problem = await this.mismatch(collection, identity);
      if (problem) {
        this.report(collection, problem);
        return [];
      }
      try {
        const e = await this.deps.llm.embed?.({ ...(opts.model ? { model: opts.model } : {}), texts: [query], purpose: 'query', ...(opts.signal ? { signal: opts.signal } : {}) });
        queryVector = e?.vectors[0];
        const after = e && (await this.mismatch(collection, e.identity));
        if (after) {
          this.report(collection, after);
          return [];
        }
      } catch (err) {
        this.deps.report?.('memory_rag', `the embedding model failed: ${describeError(err)}`);
        throw new Error(`could not embed the query: ${describeError(err)}`, { cause: err });
      }
      if (queryVector) {
        for (const h of await this.deps.store.query(collection, queryVector, { topK: n, ...(opts.where ? { where: opts.where } : {}) })) {
          found.set(h.id, { rec: h, vectorScore: clamp01(h.cosine), textScore: 0 });
        }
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

    this.deps.report?.('memory_rag', undefined);
    return ranked.slice(0, opts.topK).map(({ rec, vectorScore, textScore, score }) => ({
      id: rec.id, text: rec.text, source: typeof rec.meta.source === 'string' ? rec.meta.source : '', chunkIndex: typeof rec.meta.chunk_idx === 'number' ? rec.meta.chunk_idx : 0,
      score: round4(score), vectorScore: vectorScore === null ? null : round4(vectorScore), textScore: round4(textScore), meta: rec.meta, createdAt: rec.createdAt,
    }));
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
    if (count && !stamp && !(await this.deps.store.storedDims(collection))) return { ...out, problem: 'stored without vectors (no embedding model was configured then): reindex for meaning-based search', problemKind: 'no_vectors' };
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
