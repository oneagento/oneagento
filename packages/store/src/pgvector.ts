import { sql } from 'kysely';
import type { Kysely, RawBuilder } from 'kysely';

// Optional pgvector on Postgres (ADR 0030). The float32 blob in vec_items stays
// the record of every vector; when the extension is installed, an `embedding` column holds the
// same vector so similarity search runs in the database, with an HNSW index per dimension count.

type AnyDb = Kysely<any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

/** pgvector's HNSW limits: `vector` up to 2,000 dimensions, `halfvec` (pgvector 0.7+) up to 4,000. Wider ones are searched without an index. */
export const HNSW_MAX_VECTOR_DIMS = 2000;
export const HNSW_MAX_HALFVEC_DIMS = 4000;

/** Startup and writes build an index only up to this many rows (seconds); a larger one is left to the operator. */
export const SYNC_INDEX_MAX_ROWS = 5000;

export interface PgVectorInfo {
  /** The schema the extension lives in: its type and operators are named with it, whatever the search_path. */
  ns: string;
  version: string;
  /** pgvector 0.8+ keeps scanning the index until a filtered query has enough rows. */
  iterative: boolean;
  /** pgvector 0.7+ has `halfvec`, which indexes up to 4,000 dimensions. */
  halfvec: boolean;
  /** Dimension counts that have a usable HNSW index. */
  indexed: Set<number>;
}

type Ext = Pick<PgVectorInfo, 'ns' | 'halfvec'>;

/**
 * The type a dimension count is indexed and searched as: `vector`, `halfvec` (half precision,
 * for the ordering only), or none when HNSW cannot take it.
 */
export function hnswType(ext: Ext, dims: number): 'vector' | 'halfvec' | undefined {
  if (!Number.isInteger(dims) || dims < 1) return undefined;
  if (dims <= HNSW_MAX_VECTOR_DIMS) return 'vector';
  return ext.halfvec && dims <= HNSW_MAX_HALFVEC_DIMS ? 'halfvec' : undefined;
}

/**
 * Runs one statement that may fail (no extension, no permission) inside the caller's
 * transaction. A failed statement aborts a Postgres transaction, so it gets a savepoint.
 */
export async function tryPg(tx: AnyDb, stmt: RawBuilder<unknown>): Promise<boolean> {
  await sql`SAVEPOINT agento_try`.execute(tx);
  try {
    await stmt.execute(tx);
    await sql`RELEASE SAVEPOINT agento_try`.execute(tx);
    return true;
  } catch {
    await sql`ROLLBACK TO SAVEPOINT agento_try`.execute(tx);
    return false;
  }
}

/**
 * Installs an extension (if it is not there yet and this user may), into `public` when it can:
 * an extension lives in one schema for the whole database, so it must not land in one
 * instance's `?schema=`, where dropping that schema would take it from every other instance.
 * True when the extension is installed afterwards.
 */
export async function createExtension(tx: AnyDb, name: 'vector' | 'unaccent'): Promise<boolean> {
  const installed = async () => (await sql`SELECT 1 FROM pg_extension WHERE extname = ${name}`.execute(tx)).rows.length > 0;
  if (await installed()) return true;
  const available = await sql`SELECT 1 FROM pg_available_extensions WHERE name = ${name}`.execute(tx);
  if (!available.rows.length) return false;
  const hasPublic = (await sql`SELECT 1 FROM pg_namespace WHERE nspname = 'public'`.execute(tx)).rows.length > 0;
  if (hasPublic && (await tryPg(tx, sql.raw(`CREATE EXTENSION IF NOT EXISTS ${name} WITH SCHEMA public`)))) return true;
  return (await tryPg(tx, sql.raw(`CREATE EXTENSION IF NOT EXISTS ${name}`))) && installed();
}

/** `[1,2,3]`, pgvector's text form; undefined for a vector it would refuse (NaN, infinity, empty). */
export function vectorLiteral(v: readonly number[]): string | undefined {
  if (!v.length || !v.every(Number.isFinite)) return undefined;
  return `[${v.join(',')}]`;
}

function atLeast(version: string, major: number, minor: number): boolean {
  const [a = 0, b = 0] = version.split('.').map((x) => Number.parseInt(x, 10) || 0);
  return a > major || (a === major && b >= minor);
}

async function extension(db: AnyDb): Promise<{ ns: string; version: string } | undefined> {
  const r = await sql<{ ns: string; version: string }>`SELECT n.nspname AS ns, e.extversion AS version
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'`.execute(db);
  const row = r.rows[0];
  return row && IDENT.test(row.ns) ? row : undefined;
}

/** The extension and this database's `embedding` column, when both are there. */
export async function pgvectorInfo(db: AnyDb): Promise<PgVectorInfo | undefined> {
  const ext = await extension(db);
  if (!ext) return undefined;
  const col = await sql`SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'vec_items' AND column_name = 'embedding'`.execute(db);
  if (!col.rows.length) return undefined;
  return { ...ext, iterative: atLeast(ext.version, 0, 8), halfvec: atLeast(ext.version, 0, 7), indexed: await validIndexes(db) };
}

/** Dimension counts with a usable HNSW index (a failed concurrent build leaves an invalid one). */
async function validIndexes(db: AnyDb): Promise<Set<number>> {
  const idx = await sql<{ name: string }>`SELECT c.relname AS name FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = current_schema() AND t.relname = 'vec_items' AND c.relname LIKE 'vec_items_hnsw_%' AND x.indisvalid`.execute(db);
  return new Set(idx.rows.map((x) => Number(x.name.slice('vec_items_hnsw_'.length))).filter((d) => Number.isInteger(d) && d > 0));
}

/** A partial expression index for one dimension count, as pgvector's docs advise for mixed dimensions. */
function indexDdl(ext: Ext, dims: number, concurrently: boolean, schema?: string): string {
  const type = hnswType(ext, dims);
  if (!IDENT.test(ext.ns) || !type || (schema !== undefined && !IDENT.test(schema))) throw new Error(`no HNSW index for ${dims} dimensions`);
  const table = schema ? `${schema}.vec_items` : 'vec_items';
  return `CREATE INDEX ${concurrently ? 'CONCURRENTLY ' : ''}IF NOT EXISTS vec_items_hnsw_${dims} ON ${table} USING hnsw ((embedding::${ext.ns}.${type}(${dims})) ${ext.ns}.${type}_cosine_ops) WHERE dims = ${dims}`;
}

export function hnswIndexSql(ext: Ext, dims: number): RawBuilder<unknown> {
  return sql.raw(indexDdl(ext, dims, false));
}

export type PgvectorState = 'ready' | 'not_installed' | 'not_allowed';

export interface PgvectorStatus {
  state: PgvectorState;
  /** Dimension counts in use with no usable index, and the statements that build one without blocking writes. */
  unindexed: { dims: number; rows: number; sql: string }[];
  /** Dimension counts too wide for HNSW: searched in the database without an index. */
  unindexable: { dims: number; rows: number }[];
}

/** For doctor: whether pgvector is in use, and which dimension counts lack an index. */
export async function pgvectorStatus(db: AnyDb): Promise<PgvectorStatus> {
  const info = await pgvectorInfo(db);
  if (!info) {
    const available = await sql`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`.execute(db);
    return { state: available.rows.length ? 'not_allowed' : 'not_installed', unindexed: [], unindexable: [] };
  }
  const used = (await dimsInUse(db)).filter((d) => !info.indexed.has(d.dims));
  // Named with the schema: the operator runs these in psql, outside the instance's search_path.
  const schema = (await sql<{ s: string }>`SELECT current_schema() AS s`.execute(db)).rows[0]?.s ?? 'public';
  return {
    state: 'ready',
    unindexed: used.filter((d) => hnswType(info, d.dims)).map((d) => ({ ...d, sql: `DROP INDEX CONCURRENTLY IF EXISTS ${schema}.vec_items_hnsw_${d.dims}; ${indexDdl(info, d.dims, true, schema)};` })),
    unindexable: used.filter((d) => !hnswType(info, d.dims)),
  };
}

async function dimsInUse(db: AnyDb): Promise<{ dims: number; rows: number }[]> {
  const r = await sql<{ dims: number; rows: number }>`SELECT dims, count(*) AS rows FROM vec_items
    WHERE embedding IS NOT NULL AND dims > 0 GROUP BY dims ORDER BY dims`.execute(db);
  return r.rows.map((x) => ({ dims: Number(x.dims), rows: Number(x.rows) }));
}

/**
 * Brings pgvector in when the server has it: the extension (if this user may create it), the
 * `embedding` column filled from the blobs, and an index for each dimension count in use that
 * is small enough to build now (see `pgvectorStatus` for the rest). Safe to run at every start
 * and from several replicas at once; it changes nothing when it is done.
 */
export async function ensurePgvector(db: AnyDb): Promise<PgvectorState> {
  return db.transaction().execute(async (tx) => {
    // One replica at a time per schema; the lock ends with the transaction.
    await sql`SELECT pg_advisory_xact_lock(hashtext('agento:pgvector:' || current_schema()))`.execute(tx);
    if (!(await createExtension(tx, 'vector'))) {
      const available = await sql`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`.execute(tx);
      return available.rows.length ? 'not_allowed' : 'not_installed';
    }
    const found = await extension(tx);
    if (!found) return 'not_allowed';
    const ext: Ext = { ns: found.ns, halfvec: atLeast(found.version, 0, 7) };
    await sql.raw(`ALTER TABLE vec_items ADD COLUMN IF NOT EXISTS embedding ${ext.ns}.vector`).execute(tx);
    await backfill(tx, ext.ns);
    const indexed = await validIndexes(tx);
    for (const d of await dimsInUse(tx)) {
      if (!indexed.has(d.dims) && hnswType(ext, d.dims) && d.rows <= SYNC_INDEX_MAX_ROWS) await hnswIndexSql(ext, d.dims).execute(tx);
    }
    return 'ready';
  });
}

/** Copies blobs into `embedding` for rows that have none (vectors written before pgvector came in), 500 rows a statement. */
async function backfill(tx: AnyDb, ns: string): Promise<void> {
  let after: { collection: string; id: string } | undefined;
  for (;;) {
    const page = await sql<{ collection: string; id: string; vector: Uint8Array }>`SELECT collection, id, vector FROM vec_items
      WHERE embedding IS NULL AND vector IS NOT NULL ${after ? sql`AND (collection, id) > (${after.collection}, ${after.id})` : sql``}
      ORDER BY collection, id LIMIT 500`.execute(tx);
    const rows = page.rows.flatMap((r) => {
      const lit = vectorLiteral(Array.from(new Float32Array(r.vector.slice().buffer)));
      return lit ? [{ c: r.collection, i: r.id, e: lit }] : [];
    });
    if (rows.length) {
      await sql`UPDATE vec_items v SET embedding = x.e::${sql.raw(`${ns}.vector`)}
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(c text, i text, e text)
        WHERE v.collection = x.c AND v.id = x.i`.execute(tx);
    }
    const last = page.rows.at(-1);
    if (!last || page.rows.length < 500) return;
    after = { collection: last.collection, id: last.id };
  }
}
