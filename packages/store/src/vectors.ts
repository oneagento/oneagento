import { sql } from 'kysely';
import type { RawBuilder } from 'kysely';
import { dialectOf } from './driver.ts';
import type { Db, Dialect } from './driver.ts';
import { SYNC_INDEX_MAX_ROWS, hnswIndexSql, hnswType, pgvectorInfo, vectorLiteral } from './pgvector.ts';
import type { PgVectorInfo } from './pgvector.ts';

/** Metadata values a record may carry and be filtered on. */
export type MetaValue = string | number | boolean;
export type Meta = Record<string, MetaValue>;

/**
 * A metadata filter (spec 13 MEM-093, as a typed AST instead of Chroma's dict dialect).
 * A comparison against a field the record does not have is false, including `ne` and `nin`.
 */
export type Where =
  | { and: Where[] }
  | { or: Where[] }
  | { field: string; op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte'; value: MetaValue }
  | { field: string; op: 'in' | 'nin'; value: MetaValue[] };

export const eq = (field: string, value: MetaValue): Where => ({ field, op: 'eq', value });

/** The reference evaluator: what every store's native filtering must agree with. */
export function matches(meta: Meta, where: Where | undefined): boolean {
  if (!where) return true;
  if ('and' in where) return where.and.every((w) => matches(meta, w));
  if ('or' in where) return where.or.some((w) => matches(meta, w));
  const v = meta[where.field];
  if (v === undefined) return false;
  switch (where.op) {
    case 'eq': return v === where.value;
    case 'ne': return v !== where.value;
    case 'in': return where.value.includes(v);
    case 'nin': return !where.value.includes(v);
    case 'gt': return typeof v === typeof where.value && v > where.value;
    case 'gte': return typeof v === typeof where.value && v >= where.value;
    case 'lt': return typeof v === typeof where.value && v < where.value;
    case 'lte': return typeof v === typeof where.value && v <= where.value;
  }
}

/** Which embedding model wrote a collection (spec 13 "stamp"). */
export interface CollectionStamp {
  /** Registry id: a label, not compared. */
  modelId: string;
  provider: string;
  model: string;
  dims?: number;
}

export interface StoredRecord {
  id: string;
  text: string;
  meta: Meta;
  createdAt: number;
  updatedAt: number;
}

export interface VectorHit extends StoredRecord {
  /** Cosine similarity, −1…1. */
  cosine: number;
}

export interface KeywordHit extends StoredRecord {
  /** BM25, positive, higher is better. */
  bm25: number;
}

/**
 * Where vectors, their text and metadata live (spec 13 MEM-095). The default keeps them in
 * the instance database; `sqlite-vec`, pgvector or LanceDB can be added as plugins behind
 * the same interface. A store that has no keyword index answers `keyword` with [] and search
 * degrades to vector only.
 */
export interface VectorStore {
  readonly kind: string;
  /** Inserts or replaces by id. A record may have no vector (keyword-only collections). */
  /** `createdAt` keeps a record's original time (reindex); otherwise an existing record keeps its own. */
  upsert(collection: string, records: readonly { id: string; text: string; meta: Meta; vector?: readonly number[]; createdAt?: number }[]): Promise<void>;
  query(collection: string, vector: readonly number[], opts: { topK: number; where?: Where }): Promise<VectorHit[]>;
  keyword(collection: string, text: string, opts: { topK: number; where?: Where }): Promise<KeywordHit[]>;
  get(collection: string, opts?: { where?: Where; ids?: readonly string[]; limit?: number; offset?: number }): Promise<StoredRecord[]>;
  vectors(collection: string, ids: readonly string[]): Promise<Map<string, number[]>>;
  delete(collection: string, opts: { where?: Where; ids?: readonly string[] }): Promise<number>;
  count(collection: string): Promise<number>;
  collections(): Promise<string[]>;
  drop(collection: string): Promise<void>;
  /** Replaces `to` with `from` (used by reindex: build aside, then swap). */
  rename(from: string, to: string): Promise<void>;
  readStamp(collection: string): Promise<CollectionStamp | undefined>;
  writeStamp(collection: string, stamp: CollectionStamp): Promise<void>;
  /** Length of the vectors already stored, if any. */
  storedDims(collection: string): Promise<number | undefined>;
  /** Ids of records stored without a vector, oldest first. A store without these two never fills vectors in later. */
  missingVectors?(collection: string): Promise<string[]>;
  /** Gives existing records their vector. One that is gone, or has a vector by now, is left alone: nothing comes back from the dead. */
  addVectors?(collection: string, vectors: ReadonlyMap<string, readonly number[]>): Promise<void>;
}

const FIELD = /^[A-Za-z0-9_.-]{1,64}$/;

function bind(v: MetaValue): string | number {
  return typeof v === 'boolean' ? (v ? 1 : 0) : v;
}

/** The filter as SQL over the JSON `meta` column. Same results as `matches()`. */
export function whereSql(where: Where | undefined, column = 'meta', dialect: Dialect = 'sqlite'): RawBuilder<unknown> {
  if (!where) return sql`TRUE`;
  if ('and' in where) return where.and.length ? sql`(${sql.join(where.and.map((w) => whereSql(w, column, dialect)), sql` AND `)})` : sql`TRUE`;
  if ('or' in where) return where.or.length ? sql`(${sql.join(where.or.map((w) => whereSql(w, column, dialect)), sql` OR `)})` : sql`FALSE`;
  if (!FIELD.test(where.field)) throw new Error(`invalid filter field '${where.field}'`);
  if (dialect === 'postgres') return pgWhere(where, column);
  const path = `$."${where.field}"`;
  const v = sql`json_extract(${sql.ref(column)}, ${path})`;
  const present = sql`json_type(${sql.ref(column)}, ${path}) IS NOT NULL`;
  switch (where.op) {
    case 'eq': return sql`(${present} AND ${v} = ${bind(where.value)})`;
    case 'ne': return sql`(${present} AND ${v} <> ${bind(where.value)})`;
    case 'gt': return sql`(${present} AND ${v} > ${bind(where.value)})`;
    case 'gte': return sql`(${present} AND ${v} >= ${bind(where.value)})`;
    case 'lt': return sql`(${present} AND ${v} < ${bind(where.value)})`;
    case 'lte': return sql`(${present} AND ${v} <= ${bind(where.value)})`;
    case 'in': return where.value.length ? sql`(${present} AND ${v} IN (${sql.join(where.value.map(bind))}))` : sql`FALSE`;
    case 'nin': return where.value.length ? sql`(${present} AND ${v} NOT IN (${sql.join(where.value.map(bind))}))` : present;
  }
}

/** Postgres: jsonb comparisons, so types never mix (an ordering needs both sides of one type, as in `matches()`). */
function pgWhere(where: Extract<Where, { field: string }>, column: string): RawBuilder<unknown> {
  const v = sql`(${sql.ref(column)}::jsonb -> ${where.field})`;
  const present = sql`${v} IS NOT NULL`;
  const j = (x: MetaValue) => sql`${JSON.stringify(x)}::jsonb`;
  const ordered = (op: string, x: MetaValue) => sql`(${present} AND jsonb_typeof(${v}) = jsonb_typeof(${j(x)}) AND ${v} ${sql.raw(op)} ${j(x)})`;
  switch (where.op) {
    case 'eq': return sql`(${present} AND ${v} = ${j(where.value)})`;
    case 'ne': return sql`(${present} AND ${v} <> ${j(where.value)})`;
    case 'gt': return ordered('>', where.value);
    case 'gte': return ordered('>=', where.value);
    case 'lt': return ordered('<', where.value);
    case 'lte': return ordered('<=', where.value);
    case 'in': return where.value.length ? sql`(${present} AND ${v} IN (${sql.join(where.value.map(j))}))` : sql`FALSE`;
    case 'nin': return where.value.length ? sql`(${present} AND ${v} NOT IN (${sql.join(where.value.map(j))}))` : present;
  }
}

/** The words a keyword search looks for (spec 13 MEM-090): Unicode words, lower-cased, de-duplicated, the first 64. */
export function ftsWords(text: string): string[] {
  return [...new Set((text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []))].slice(0, 64);
}

/** FTS5 query from free text: the words, each quoted, OR-ed. Undefined when there are no words. */
export function ftsQuery(text: string): string | undefined {
  const words = ftsWords(text);
  return words.length ? words.map((w) => `"${w.replaceAll('"', '""')}"`).join(' OR ') : undefined;
}

/**
 * The same as a Postgres tsquery: the words OR-ed (they hold only letters, digits and `_`, so
 * no tsquery syntax), accents removed like the indexed text.
 */
export function pgTsQuery(words: readonly string[]): RawBuilder<unknown> {
  return sql`to_tsquery('simple'::regconfig, agento_unaccent(${words.join(' | ')}))`;
}

function toBlob(v: readonly number[]): Uint8Array {
  return new Uint8Array(Float32Array.from(v).buffer);
}

function fromBlob(b: Uint8Array): Float32Array {
  // Copy: the driver's buffer may not be 4-byte aligned.
  return new Float32Array(b.slice().buffer);
}

function cosine(a: Float32Array, b: ArrayLike<number>, bNorm: number): number {
  let dot = 0;
  let aa = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    dot += x * (b[i] as number);
    aa += x * x;
  }
  return aa === 0 || bNorm === 0 ? 0 : dot / (Math.sqrt(aa) * bNorm);
}

interface ItemRow {
  id: string;
  text: string;
  meta: string;
  created_at: number;
  updated_at: number;
}

const toRecord = (r: ItemRow): StoredRecord => ({ id: r.id, text: r.text, meta: JSON.parse(r.meta) as Meta, createdAt: r.created_at, updatedAt: r.updated_at });

export interface DbVectorStoreOptions {
  /** Postgres with pgvector: search in the database (default). false: exact search in Node, as on SQLite. */
  pgvector?: boolean;
}

/**
 * The default store, in the instance database: vectors as float32 blobs, searched by exact
 * cosine over the rows the filter leaves (about 40 ms for 50,000 vectors of 768 dimensions),
 * with a full-text table for BM25 kept in the same transaction. No native extension needed.
 * On Postgres with pgvector, an `embedding` column mirrors the blob and similarity search runs
 * in the database, through an HNSW index per dimension count (approximate, like any HNSW).
 */
export class SqliteVectorStore implements VectorStore {
  readonly kind = 'sqlite';
  private readonly db: Db;
  private readonly now: () => number;
  private readonly dialect: Dialect;
  private readonly usePgvector: boolean;
  private pgv?: Promise<PgVectorInfo | undefined>;
  private readonly looked = new Set<number>();

  constructor(db: Db, now: () => number = Date.now, opts: DbVectorStoreOptions = {}) {
    this.db = db;
    this.now = now;
    this.dialect = dialectOf(db);
    this.usePgvector = opts.pgvector ?? true;
  }

  /** pgvector's state in this database, looked up once (migrate() adds the column when it can). */
  pgvector(): Promise<PgVectorInfo | undefined> {
    if (this.dialect !== 'postgres') return Promise.resolve(undefined);
    return (this.pgv ??= pgvectorInfo(this.db).catch(() => {
      this.pgv = undefined;
      return undefined;
    }));
  }

  /** Where similarity search runs: 'pgvector' (in Postgres) or 'exact' (cosine in Node). */
  async searchMode(): Promise<'pgvector' | 'exact'> {
    return this.usePgvector && (await this.pgvector()) ? 'pgvector' : 'exact';
  }

  private where(where: Where | undefined, column = 'meta'): RawBuilder<unknown> {
    return whereSql(where, column, this.dialect);
  }

  async upsert(collection: string, records: readonly { id: string; text: string; meta: Meta; vector?: readonly number[]; createdAt?: number }[]): Promise<void> {
    if (!records.length) return;
    const at = this.now();
    // The embedding column is kept whenever it exists, whatever `pgvector` says about searching.
    const pv = await this.pgvector();
    const vecType = pv ? sql.raw(`${pv.ns}.vector`) : undefined;
    await this.db.transaction().execute(async (tx) => {
      for (const r of records) {
        const old = await sql<{ created_at: number }>`SELECT created_at FROM vec_items WHERE collection = ${collection} AND id = ${r.id}`.execute(tx);
        const created = r.createdAt ?? old.rows[0]?.created_at ?? at;
        const emb = vecType ? sql`, ${(r.vector && vectorLiteral(r.vector)) ?? null}::${vecType}` : sql``;
        await sql`INSERT INTO vec_items (collection, id, text, meta, vector, dims, created_at, updated_at${vecType ? sql`, embedding` : sql``})
          VALUES (${collection}, ${r.id}, ${r.text}, ${JSON.stringify(r.meta)}, ${r.vector ? toBlob(r.vector) : null}, ${r.vector?.length ?? null}, ${created}, ${at}${emb})
          ON CONFLICT (collection, id) DO UPDATE SET text = excluded.text, meta = excluded.meta, vector = excluded.vector, dims = excluded.dims,
            created_at = excluded.created_at, updated_at = excluded.updated_at${vecType ? sql`, embedding = excluded.embedding` : sql``}`.execute(tx);
        await sql`DELETE FROM vec_fts WHERE collection = ${collection} AND id = ${r.id}`.execute(tx);
        await sql`INSERT INTO vec_fts (collection, id, text) VALUES (${collection}, ${r.id}, ${r.text})`.execute(tx);
      }
    });
    if (pv) await this.indexDims(pv, records);
  }

  /**
   * The first vectors of a new dimension count get their HNSW index (nearly empty, so quick to
   * build). A large unindexed set is the operator's to index without blocking writes (doctor
   * shows the statement); each dimension count is looked at once per process.
   */
  private async indexDims(pv: PgVectorInfo, records: readonly { vector?: readonly number[] }[]): Promise<void> {
    const fresh = new Set(records.map((r) => r.vector?.length ?? 0).filter((d) => hnswType(pv, d) && !pv.indexed.has(d) && !this.looked.has(d)));
    for (const d of fresh) {
      this.looked.add(d);
      try {
        const n = await sql<{ n: number }>`SELECT count(*) AS n FROM vec_items WHERE dims = ${d}`.execute(this.db);
        if (Number(n.rows[0]?.n ?? 0) > SYNC_INDEX_MAX_ROWS) continue;
        await hnswIndexSql(pv, d).execute(this.db);
        pv.indexed.add(d);
      } catch {
        // Another replica built it at the same moment, or no permission: search still works, unindexed.
      }
    }
  }

  async query(collection: string, vector: readonly number[], opts: { topK: number; where?: Where }): Promise<VectorHit[]> {
    if (opts.topK <= 0) return [];
    if (this.usePgvector) {
      const pv = await this.pgvector();
      const lit = pv && vectorLiteral(vector);
      // A zero query vector has no direction; the exact search answers it (every cosine 0).
      if (pv && lit && vector.some((x) => x !== 0)) return this.pgQuery(pv, collection, lit, vector.length, opts);
    }
    const rows = await sql<ItemRow & { vector: Uint8Array }>`SELECT id, text, meta, vector, created_at, updated_at FROM vec_items
      WHERE collection = ${collection} AND vector IS NOT NULL AND ${this.where(opts.where)}`.execute(this.db);
    let qn = 0;
    for (const x of vector) qn += x * x;
    qn = Math.sqrt(qn);
    const scored = rows.rows.map((r) => ({ row: r, cos: cosine(fromBlob(r.vector), vector, qn) }));
    scored.sort((a, b) => b.cos - a.cos);
    return scored.slice(0, opts.topK).map(({ row, cos }) => ({ ...toRecord(row), cosine: cos }));
  }

  /**
   * Similarity in Postgres. The cast to `vector(n)` (or `halfvec(n)` past 2,000 dimensions) and
   * `dims = n` are written out as literals so the planner can match them to the partial HNSW
   * index; the cosine reported is always the full-precision one. Only rows with the query's dimension
   * count can match (the blob search would compare mismatched vectors). Stored all-zero vectors
   * never match: they have no direction, and pgvector's cosine index leaves them out, so a
   * sequential scan skips them too.
   */
  private async pgQuery(pv: PgVectorInfo, collection: string, lit: string, dims: number, opts: { topK: number; where?: Where }): Promise<VectorHit[]> {
    const op = sql.raw(`OPERATOR(${pv.ns}.<=>)`);
    const full = sql.raw(`${pv.ns}.vector(${dims})`);
    const t = sql.raw(`${pv.ns}.${hnswType(pv, dims) ?? 'vector'}(${dims})`);
    const order = sql`(embedding::${t}) ${op} (${lit}::${t})`;
    const dist = sql`(embedding::${full}) ${op} (${lit}::${full})`;
    // HNSW returns at most ef_search rows; pgvector 0.8+ keeps scanning when filters drop some.
    const ef = String(Math.min(1000, Math.max(40, opts.topK * 2)));
    const rows = await this.db.transaction().execute(async (tx) => {
      await sql`SELECT set_config('hnsw.ef_search', ${ef}, true)`.execute(tx);
      if (pv.iterative) await sql`SELECT set_config('hnsw.iterative_scan', 'strict_order', true)`.execute(tx);
      return sql<ItemRow & { dist: number | string | null }>`SELECT id, text, meta, created_at, updated_at, ${dist} AS dist FROM vec_items
        WHERE collection = ${collection} AND dims = ${sql.raw(String(dims))} AND ${sql.raw(`${pv.ns}.vector_norm(embedding)`)} > 0 AND ${this.where(opts.where)}
        ORDER BY ${order} LIMIT ${opts.topK}`.execute(tx);
    });
    return rows.rows.map((r) => ({ ...toRecord(r), cosine: 1 - Number(r.dist) }));
  }

  async keyword(collection: string, text: string, opts: { topK: number; where?: Where }): Promise<KeywordHit[]> {
    const match = ftsQuery(text);
    if (!match || opts.topK <= 0) return [];
    if (this.dialect === 'postgres') return this.pgKeyword(collection, ftsWords(text), opts);
    try {
      const rows = await sql<ItemRow & { rank: number }>`SELECT i.id, i.text, i.meta, i.created_at, i.updated_at, bm25(vec_fts) AS rank
        FROM vec_fts JOIN vec_items i ON i.collection = vec_fts.collection AND i.id = vec_fts.id
        WHERE vec_fts MATCH ${match} AND vec_fts.collection = ${collection} AND ${this.where(opts.where, 'i.meta')}
        ORDER BY rank LIMIT ${opts.topK}`.execute(this.db);
      return rows.rows.map((r) => ({ ...toRecord(r), bm25: -r.rank }));
    } catch {
      return []; // an FTS syntax problem means no keyword hits, not a failed search
    }
  }

  /**
   * Postgres keyword search with SQLite's numbers: FTS5's BM25 (k1 1.2, b 0.75, its IDF), from
   * the collection's statistics and each candidate's term counts, so `min_score` settings mean
   * the same on both. `ts_rank` only picks the candidates. Word counts come from the tsvector,
   * which keeps at most 256 positions per word, so very repetitive texts count a little short.
   */
  private async pgKeyword(collection: string, words: readonly string[], opts: { topK: number; where?: Where }): Promise<KeywordHit[]> {
    // The query's words as the index stores them (lower case, accents removed, split alike).
    const lex = (await sql<{ l: string }>`SELECT lexeme AS l FROM unnest(agento_fts(${words.join(' ')}))`.execute(this.db)).rows.map((r) => r.l);
    if (!lex.length) return [];
    const q = sql`${lex.map((l) => `'${l.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`).join(' | ')}::tsquery`;
    const one = (l: string) => sql`quote_literal(${l})::tsquery`;
    // Like FTS5, over the whole table (every collection), lengths in words.
    const stats = (await sql<Record<string, number>>`SELECT count(*) AS n, coalesce(avg(ntok), 0) AS avgdl,
      ${sql.join(lex.map((l, i) => sql`count(*) FILTER (WHERE tsv @@ ${one(l)}) AS ${sql.ref(`df${i}`)}`))}
      FROM vec_fts`.execute(this.db)).rows[0] ?? {};
    const n = Number(stats.n ?? 0);
    const avgdl = Number(stats.avgdl ?? 0) || 1;
    const idf = lex.map((_l, i) => {
      const df = Number(stats[`df${i}`] ?? 0);
      const v = Math.log((n - df + 0.5) / (df + 0.5));
      return v > 0 ? v : 1e-6; // FTS5 floors a word found in most rows
    });
    const rows = await sql<ItemRow & { dl: number; tf: Record<string, number> | null }>`SELECT i.id, i.text, i.meta, i.created_at, i.updated_at, f.ntok AS dl,
        (SELECT json_object_agg(u.lexeme, coalesce(array_length(u.positions, 1), 1)) FROM unnest(f.tsv) u WHERE u.lexeme IN (${sql.join(lex)})) AS tf
      FROM vec_fts f JOIN vec_items i ON i.collection = f.collection AND i.id = f.id
      WHERE f.tsv @@ ${q} AND f.collection = ${collection} AND ${this.where(opts.where, 'i.meta')}
      ORDER BY ts_rank(f.tsv, ${q}) DESC, i.id LIMIT ${Math.max(100, opts.topK * 10)}`.execute(this.db);
    const k1 = 1.2;
    const b = 0.75;
    const scored = rows.rows.map((r) => {
      let score = 0;
      lex.forEach((l, i) => {
        const tf = r.tf?.[l] ?? 0;
        if (tf) score += (idf[i] ?? 0) * (tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * r.dl) / avgdl));
      });
      return { row: r, score };
    });
    scored.sort((x, y) => y.score - x.score || (x.row.id < y.row.id ? -1 : 1));
    return scored.slice(0, opts.topK).map(({ row, score }) => ({ ...toRecord(row), bm25: score }));
  }

  async get(collection: string, opts: { where?: Where; ids?: readonly string[]; limit?: number; offset?: number } = {}): Promise<StoredRecord[]> {
    if (opts.ids && !opts.ids.length) return [];
    const ids = opts.ids ? sql`AND id IN (${sql.join([...opts.ids])})` : sql``;
    // SQLite needs a LIMIT before OFFSET (-1 = none); Postgres takes no negative one.
    const limit = opts.limit !== undefined ? sql`LIMIT ${opts.limit}` : this.dialect === 'sqlite' ? sql`LIMIT -1` : sql``;
    const rows = await sql<ItemRow>`SELECT id, text, meta, created_at, updated_at FROM vec_items WHERE collection = ${collection} ${ids} AND ${this.where(opts.where)}
      ORDER BY created_at, id ${limit} OFFSET ${opts.offset ?? 0}`.execute(this.db);
    return rows.rows.map(toRecord);
  }

  async vectors(collection: string, ids: readonly string[]): Promise<Map<string, number[]>> {
    if (!ids.length) return new Map();
    const rows = await sql<{ id: string; vector: Uint8Array }>`SELECT id, vector FROM vec_items WHERE collection = ${collection} AND vector IS NOT NULL AND id IN (${sql.join([...ids])})`.execute(this.db);
    return new Map(rows.rows.map((r) => [r.id, Array.from(fromBlob(r.vector))]));
  }

  async delete(collection: string, opts: { where?: Where; ids?: readonly string[] }): Promise<number> {
    if (!opts.where && !opts.ids) return 0;
    const victims = (await this.get(collection, opts)).map((r) => r.id);
    if (!victims.length) return 0;
    await this.db.transaction().execute(async (tx) => {
      for (let i = 0; i < victims.length; i += 500) {
        const part = victims.slice(i, i + 500);
        await sql`DELETE FROM vec_items WHERE collection = ${collection} AND id IN (${sql.join(part)})`.execute(tx);
        await sql`DELETE FROM vec_fts WHERE collection = ${collection} AND id IN (${sql.join(part)})`.execute(tx);
      }
    });
    return victims.length;
  }

  async count(collection: string): Promise<number> {
    const r = await sql<{ n: number }>`SELECT count(*) AS n FROM vec_items WHERE collection = ${collection}`.execute(this.db);
    return Number(r.rows[0]?.n ?? 0);
  }

  async collections(): Promise<string[]> {
    const r = await sql<{ name: string }>`SELECT name FROM vec_collections UNION SELECT DISTINCT collection AS name FROM vec_items ORDER BY name`.execute(this.db);
    return r.rows.map((x) => x.name);
  }

  async drop(collection: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`DELETE FROM vec_items WHERE collection = ${collection}`.execute(tx);
      await sql`DELETE FROM vec_fts WHERE collection = ${collection}`.execute(tx);
      await sql`DELETE FROM vec_collections WHERE name = ${collection}`.execute(tx);
    });
  }

  async rename(from: string, to: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`DELETE FROM vec_items WHERE collection = ${to}`.execute(tx);
      await sql`DELETE FROM vec_fts WHERE collection = ${to}`.execute(tx);
      await sql`DELETE FROM vec_collections WHERE name = ${to}`.execute(tx);
      await sql`UPDATE vec_items SET collection = ${to} WHERE collection = ${from}`.execute(tx);
      await sql`UPDATE vec_fts SET collection = ${to} WHERE collection = ${from}`.execute(tx);
      await sql`UPDATE vec_collections SET name = ${to} WHERE name = ${from}`.execute(tx);
    });
  }

  async readStamp(collection: string): Promise<CollectionStamp | undefined> {
    const r = await sql<{ model_id: string; provider: string; model: string; dims: number | null }>`SELECT model_id, provider, model, dims FROM vec_collections WHERE name = ${collection}`.execute(this.db);
    const row = r.rows[0];
    return row ? { modelId: row.model_id, provider: row.provider, model: row.model, ...(row.dims ? { dims: row.dims } : {}) } : undefined;
  }

  async writeStamp(collection: string, stamp: CollectionStamp): Promise<void> {
    await sql`INSERT INTO vec_collections (name, model_id, provider, model, dims, created_at)
      VALUES (${collection}, ${stamp.modelId}, ${stamp.provider}, ${stamp.model}, ${stamp.dims ?? null}, ${this.now()})
      ON CONFLICT (name) DO UPDATE SET model_id = excluded.model_id, provider = excluded.provider, model = excluded.model, dims = excluded.dims, created_at = excluded.created_at`.execute(this.db);
  }

  async storedDims(collection: string): Promise<number | undefined> {
    const r = await sql<{ dims: number }>`SELECT dims FROM vec_items WHERE collection = ${collection} AND dims IS NOT NULL LIMIT 1`.execute(this.db);
    return r.rows[0]?.dims ?? undefined;
  }

  async missingVectors(collection: string): Promise<string[]> {
    const r = await sql<{ id: string }>`SELECT id FROM vec_items WHERE collection = ${collection} AND vector IS NULL ORDER BY created_at, id`.execute(this.db);
    return r.rows.map((x) => x.id);
  }

  async addVectors(collection: string, vectors: ReadonlyMap<string, readonly number[]>): Promise<void> {
    if (!vectors.size) return;
    const pv = await this.pgvector();
    await this.db.transaction().execute(async (tx) => {
      for (const [id, v] of vectors) {
        const emb = pv ? sql`, embedding = ${vectorLiteral(v) ?? null}::${sql.raw(`${pv.ns}.vector`)}` : sql``;
        await sql`UPDATE vec_items SET vector = ${toBlob(v)}, dims = ${v.length}${emb} WHERE collection = ${collection} AND id = ${id} AND vector IS NULL`.execute(tx);
      }
    });
    if (pv) await this.indexDims(pv, [...vectors.values()].map((vector) => ({ vector })));
  }
}
