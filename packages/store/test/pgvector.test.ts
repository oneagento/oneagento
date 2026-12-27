import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { SqliteVectorStore, migrate, openDb, pgvectorStatus, tryPg, vectorLiteral } from '../src/index.ts';
import type { Db, Meta } from '../src/index.ts';
import { testDsn, testingPostgres } from '@oneagento/testkit';

// P8-03 step 2 (ADR 0030): pgvector, when the Postgres server has it. CI's Postgres job uses
// the pgvector image; a server without it runs only the first two tests.

let db: Db;
let pgvector: string | undefined;

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  pgvector = (await migrate(db)).pgvector;
});
afterEach(async () => {
  await db.destroy();
});

/** A small seeded generator, so a failure can be replayed. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32 - 0.5;
  };
}

const hasPgvector = async (): Promise<boolean> =>
  (await sql`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`.execute(db)).rows.length > 0;

/**
 * The plan for the store's query shape, with the primary key dropped in a transaction that is
 * rolled back: the index must be able to answer it. (For a few hundred rows the planner rightly
 * prefers the key and an exact sort; ADR 0030 has the numbers at 50,000.)
 */
async function indexPlan(collection: string, dims: number, type: 'vector' | 'halfvec', lit: string): Promise<string> {
  const ns = (await sql<{ ns: string }>`SELECT n.nspname AS ns FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'`.execute(db)).rows[0]?.ns ?? 'public';
  let plan: { 'QUERY PLAN': string }[] = [];
  await db.transaction().execute(async (tx) => {
    await sql`ALTER TABLE vec_items DROP CONSTRAINT vec_items_pk`.execute(tx);
    await sql`SET LOCAL enable_seqscan = off`.execute(tx);
    const t = sql.raw(`${ns}.${type}(${dims})`);
    const order = sql`(embedding::${t}) ${sql.raw(`OPERATOR(${ns}.<=>)`)} (${lit}::${t})`;
    plan = (await sql<{ 'QUERY PLAN': string }>`EXPLAIN SELECT id FROM vec_items WHERE collection = ${collection} AND dims = ${sql.raw(String(dims))} AND ${sql.raw(`${ns}.vector_norm(embedding)`)} > 0 ORDER BY ${order} LIMIT 5`.execute(tx)).rows;
    throw new Error('roll back');
  }).catch((err: unknown) => {
    if (!(err instanceof Error && err.message === 'roll back')) throw err;
  });
  return plan.map((x) => x['QUERY PLAN']).join('\n');
}

describe.runIf(testingPostgres())('pgvector setup (P8-03)', () => {
  it('migrate reports whether vector search runs in the database', async () => {
    expect(pgvector).toBe((await hasPgvector()) ? 'ready' : 'not_installed');
    expect(await new SqliteVectorStore(db).searchMode()).toBe(pgvector === 'ready' ? 'pgvector' : 'exact');
    expect(await new SqliteVectorStore(db, Date.now, { pgvector: false }).searchMode()).toBe('exact');
  });

  it('a statement that may fail does not abort the transaction around it', async () => {
    const after = await db.transaction().execute(async (tx) => {
      expect(await tryPg(tx, sql`SELECT 1 / 0`)).toBe(false);
      expect(await tryPg(tx, sql`SELECT 1`)).toBe(true);
      return (await sql<{ n: number }>`SELECT 2 AS n`.execute(tx)).rows[0]?.n;
    });
    expect(after).toBe(2);
  });
});

describe.runIf(testingPostgres())('pgvector search (P8-03)', () => {
  beforeEach(async (ctx) => {
    if (pgvector !== 'ready') ctx.skip();
  });

  const DIMS = 16;
  const seed = async (store: SqliteVectorStore, n: number) => {
    const r = rng(7);
    const rows = Array.from({ length: n }, (_v, i) => ({
      id: `r${String(i).padStart(4, '0')}`,
      text: `row ${i}`,
      meta: { group: i % 25 === 0 ? 'rare' : 'common', n: i } as Meta,
      vector: Array.from({ length: DIMS }, r),
    }));
    for (let i = 0; i < rows.length; i += 100) await store.upsert('c', rows.slice(i, i + 100));
  };

  it('finds the same neighbours as the exact search, filters included', async () => {
    const fast = new SqliteVectorStore(db);
    const exact = new SqliteVectorStore(db, Date.now, { pgvector: false });
    await seed(fast, 400);
    const r = rng(99);
    for (let q = 0; q < 5; q++) {
      const v = Array.from({ length: DIMS }, r);
      for (const where of [undefined, { field: 'group', op: 'eq', value: 'rare' } as const]) {
        const a = await fast.query('c', v, { topK: 8, ...(where ? { where } : {}) });
        const b = await exact.query('c', v, { topK: 8, ...(where ? { where } : {}) });
        expect(a.map((h) => h.id)).toEqual(b.map((h) => h.id));
        a.forEach((h, i) => expect(h.cosine).toBeCloseTo(b[i]?.cosine ?? 0, 5));
      }
    }
    // Only rows of the query's dimension count match; other collections stay out.
    await fast.upsert('c', [{ id: 'short', text: 'short', meta: {}, vector: [1, 0, 0] }]);
    await fast.upsert('other', [{ id: 'x', text: 'x', meta: {}, vector: Array.from({ length: DIMS }, () => 1) }]);
    expect((await fast.query('c', [1, 0, 0], { topK: 5 })).map((h) => h.id)).toEqual(['short']);
    expect((await fast.query('c', Array.from({ length: DIMS }, () => 1), { topK: 500 })).some((h) => h.id === 'x')).toBe(false);
  });

  it('uses the HNSW index, and a narrow filter still fills topK', async () => {
    const store = new SqliteVectorStore(db);
    await seed(store, 400);
    const idx = await sql<{ indexname: string }>`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'vec_items' AND indexname LIKE 'vec_items_hnsw_%'`.execute(db);
    expect(idx.rows.map((x) => x.indexname)).toEqual([`vec_items_hnsw_${DIMS}`]);
    const v = Array.from({ length: DIMS }, rng(5));
    const lit = vectorLiteral(v) ?? '';
    expect(await indexPlan('c', DIMS, 'vector', lit)).toContain(`vec_items_hnsw_${DIMS}`);
    // 16 of 400 rows are 'rare': all of them come back, in the exact order.
    const rare = await store.query('c', v, { topK: 50, where: { field: 'group', op: 'eq', value: 'rare' } });
    const exact = await new SqliteVectorStore(db, Date.now, { pgvector: false }).query('c', v, { topK: 50, where: { field: 'group', op: 'eq', value: 'rare' } });
    expect(rare).toHaveLength(16);
    expect(rare.map((h) => h.id)).toEqual(exact.map((h) => h.id));
  });

  it('fills the column from vectors written before pgvector, at the next start', async () => {
    await sql`ALTER TABLE vec_items DROP COLUMN embedding`.execute(db);
    const before = new SqliteVectorStore(db);
    expect(await before.searchMode()).toBe('exact');
    await seed(before, 120);
    await before.upsert('c', [{ id: 'zero', text: 'zero', meta: {}, vector: Array.from({ length: DIMS }, () => 0) }]);
    expect((await migrate(db)).pgvector).toBe('ready');
    const after = new SqliteVectorStore(db);
    expect(await after.searchMode()).toBe('pgvector');
    const missing = await sql<{ n: number }>`SELECT count(*) AS n FROM vec_items WHERE vector IS NOT NULL AND embedding IS NULL`.execute(db);
    expect(missing.rows[0]?.n).toBe(0);
    const v = Array.from({ length: DIMS }, rng(11));
    const hits = await after.query('c', v, { topK: 200 });
    const exact = await new SqliteVectorStore(db, Date.now, { pgvector: false }).query('c', v, { topK: 200 });
    // An all-zero vector has no direction: the exact search gives it cosine 0, pgvector never finds it.
    expect(exact.find((h) => h.id === 'zero')?.cosine).toBe(0);
    expect(hits.map((h) => h.id)).toEqual(exact.filter((h) => h.id !== 'zero').map((h) => h.id));
    expect((await after.query('c', Array.from({ length: DIMS }, () => 0), { topK: 3 })).map((h) => h.cosine)).toEqual([0, 0, 0]);
  });

  it('rebuilds a missing small index at start, and doctor gives the statement for any other', async () => {
    const store = new SqliteVectorStore(db);
    await seed(store, 50);
    expect(await pgvectorStatus(db)).toEqual({ state: 'ready', unindexed: [], unindexable: [] });
    await sql.raw(`DROP INDEX vec_items_hnsw_${DIMS}`).execute(db);
    const status = await pgvectorStatus(db);
    expect(status.unindexed).toMatchObject([{ dims: DIMS, rows: 50 }]);
    // The operator's statements run as given (CONCURRENTLY, outside a transaction).
    for (const stmt of status.unindexed[0]?.sql.split(';').map((x) => x.trim()).filter(Boolean) ?? []) await sql.raw(stmt).execute(db);
    expect((await pgvectorStatus(db)).unindexed).toEqual([]);
    await sql.raw(`DROP INDEX vec_items_hnsw_${DIMS}`).execute(db);
    expect((await migrate(db)).pgvector).toBe('ready');
    expect((await pgvectorStatus(db)).unindexed).toEqual([]);
  });

  it('indexes 2,001 to 4,000 dimensions as halfvec, and searches wider ones without an index', async () => {
    const store = new SqliteVectorStore(db);
    const exact = new SqliteVectorStore(db, Date.now, { pgvector: false });
    for (const dims of [2048, 4096]) {
      const r = rng(dims);
      const rows = Array.from({ length: 30 }, (_v, i) => ({ id: `w${i}`, text: `wide ${i}`, meta: {}, vector: Array.from({ length: dims }, r) }));
      await store.upsert(`w${dims}`, rows);
      // Close to one row: a clear winner whatever the ordering's precision.
      const q = (rows[17]?.vector ?? []).map((x) => x + r() * 0.05);
      const [hit] = await store.query(`w${dims}`, q, { topK: 3 });
      const [want] = await exact.query(`w${dims}`, q, { topK: 3 });
      expect(hit?.id).toBe('w17');
      expect(hit?.cosine).toBeCloseTo(want?.cosine ?? 0, 5); // full precision, not half
    }
    const idx = await sql<{ def: string }>`SELECT indexdef AS def FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'vec_items_hnsw_2048'`.execute(db);
    expect(idx.rows[0]?.def).toContain('halfvec_cosine_ops');
    expect(await indexPlan('w2048', 2048, 'halfvec', vectorLiteral(Array.from({ length: 2048 }, rng(1))) ?? '')).toContain('vec_items_hnsw_2048');
    expect(await pgvectorStatus(db)).toEqual({ state: 'ready', unindexed: [], unindexable: [{ dims: 4096, rows: 30 }] });
  });

  it('keeps the column in step through replace, delete and rename', async () => {
    const store = new SqliteVectorStore(db);
    await store.upsert('a', [{ id: '1', text: 'one', meta: {}, vector: [1, 0] }, { id: '2', text: 'two', meta: {}, vector: [0, 1] }]);
    await store.upsert('a', [{ id: '1', text: 'one again', meta: {}, vector: [0, -1] }, { id: '3', text: 'no vector', meta: {} }]);
    expect((await store.query('a', [0, 1], { topK: 5 })).map((h) => [h.id, Math.round(h.cosine)])).toEqual([['2', 1], ['1', -1]]);
    await store.rename('a', 'b');
    expect((await store.query('b', [0, 1], { topK: 1 })).map((h) => h.id)).toEqual(['2']);
    await store.delete('b', { ids: ['2'] });
    expect((await store.query('b', [0, 1], { topK: 5 })).map((h) => h.id)).toEqual(['1']);
    expect(await store.vectors('b', ['1'])).toEqual(new Map([['1', [0, -1]]]));
  });
});

describe('pgvector literals', () => {
  it('writes the text form and refuses what pgvector would', () => {
    expect(vectorLiteral([1, -0.5, 1e-7])).toBe('[1,-0.5,1e-7]');
    expect(vectorLiteral([])).toBeUndefined();
    expect(vectorLiteral([1, Number.NaN])).toBeUndefined();
    expect(vectorLiteral([Number.POSITIVE_INFINITY])).toBeUndefined();
  });
});
