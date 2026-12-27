import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteVectorStore, ftsQuery, matches, migrate, openDb } from '../src/index.ts';
import type { Db, Meta, Where } from '../src/index.ts';
import { testDsn } from '@oneagento/testkit';

let db: Db;
let store: SqliteVectorStore;
let t = 1000;

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  t = 1000;
  store = new SqliteVectorStore(db, () => t++);
});
afterEach(async () => {
  await db.destroy();
});

const META: Meta[] = [
  { user_id: 'u1', kind: 'fact', n: 1, global: true },
  { user_id: 'u2', kind: 'fact', n: 5, global: false },
  { user_id: 'u1', kind: 'history', n: 10 },
  { kind: 'chunk', n: 3, source: 'a.md' },
  { user_id: 'u3', n: 7, global: true },
];

describe('vector store filters (spec 13 MEM-093)', () => {
  // TST-0901
  it('SQL filtering agrees with the reference evaluator, missing fields included', async () => {
    await store.upsert('c', META.map((meta, i) => ({ id: `r${i}`, text: `record ${i}`, meta })));
    const filters: Where[] = [
      { field: 'user_id', op: 'eq', value: 'u1' },
      { field: 'user_id', op: 'ne', value: 'u1' },
      { field: 'n', op: 'gt', value: 3 }, { field: 'n', op: 'gte', value: 5 }, { field: 'n', op: 'lt', value: 5 }, { field: 'n', op: 'lte', value: 3 },
      { field: 'kind', op: 'in', value: ['fact', 'chunk'] }, { field: 'kind', op: 'nin', value: ['fact'] }, { field: 'kind', op: 'in', value: [] },
      { field: 'global', op: 'eq', value: true }, { field: 'global', op: 'eq', value: false },
      { and: [{ field: 'kind', op: 'eq', value: 'fact' }, { or: [{ field: 'user_id', op: 'eq', value: 'u1' }, { field: 'global', op: 'eq', value: true }] }] },
      { or: [] }, { and: [] }, { field: 'missing', op: 'ne', value: 'x' },
    ];
    for (const where of filters) {
      const viaSql = (await store.get('c', { where })).map((r) => r.id).sort();
      const viaRef = META.flatMap((m, i) => (matches(m, where) ? [`r${i}`] : [])).sort();
      expect(viaSql, JSON.stringify(where)).toEqual(viaRef);
    }
    await expect(store.get('c', { where: { field: "x') OR 1=1 --", op: 'eq', value: 1 } })).rejects.toThrow(/invalid filter field/);
  });
});

describe('keyword scores are the same BM25 on SQLite and Postgres (P8-03)', () => {
  it("match FTS5's formula, with statistics over every collection", async () => {
    const docs = { a: 'red fox jumps high', b: 'blue fox sleeps', c: 'green owl hoots at night', d: 'red owl' };
    await store.upsert('one', Object.entries(docs).slice(0, 3).map(([id, text]) => ({ id, text, meta: {} })));
    await store.upsert('two', [{ id: 'd', text: docs.d, meta: {} }]);
    const all = Object.values(docs).map((t) => t.split(' '));
    const n = all.length;
    const avgdl = all.reduce((x, d) => x + d.length, 0) / n;
    const bm25 = (words: string[], doc: string[]) => words.reduce((sum, w) => {
      const df = all.filter((d) => d.includes(w)).length;
      const idf = Math.max(Math.log((n - df + 0.5) / (df + 0.5)), 1e-6);
      const tf = doc.filter((x) => x === w).length;
      return sum + (tf ? (idf * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * doc.length) / avgdl)) : 0);
    }, 0);
    const hits = await store.keyword('one', 'Red FOX', { topK: 5 });
    expect(hits.map((h) => h.id)).toEqual(['a', 'b']);
    expect(hits[0]?.bm25).toBeCloseTo(bm25(['red', 'fox'], docs.a.split(' ')), 9);
    expect(hits[1]?.bm25).toBeCloseTo(bm25(['red', 'fox'], docs.b.split(' ')), 9);
    // A word in only some rows scores high enough for memory's default min_score (0.3 of bm25/(bm25+1)).
    const owl = await store.keyword('one', 'hoots', { topK: 5 });
    expect((owl[0]?.bm25 ?? 0) / ((owl[0]?.bm25 ?? 0) + 1)).toBeGreaterThan(0.3);
  });
});

describe('sqlite vector store', () => {
  // TST-0895 TST-0898
  it('finds by cosine and by BM25 within a collection and filter, and keeps both in step', async () => {
    await store.upsert('notes', [
      { id: 'a', text: 'the database port is 5433', meta: { user_id: 'u1' }, vector: [1, 0, 0] },
      { id: 'b', text: 'deploys happen on thursday', meta: { user_id: 'u1' }, vector: [0, 1, 0] },
      { id: 'c', text: 'the database is postgres', meta: { user_id: 'u2' }, vector: [0.9, 0.1, 0] },
      { id: 'd', text: 'keyword only record about database', meta: { user_id: 'u1' } },
    ]);
    await store.upsert('other', [{ id: 'a', text: 'database elsewhere', meta: {}, vector: [1, 0, 0] }]);

    const near = await store.query('notes', [1, 0, 0], { topK: 2 });
    expect(near.map((h) => h.id)).toEqual(['a', 'c']);
    expect(near[0]?.cosine).toBeCloseTo(1);
    expect((await store.query('notes', [1, 0, 0], { topK: 5, where: { field: 'user_id', op: 'eq', value: 'u1' } })).map((h) => h.id)).toEqual(['a', 'b']);

    const kw = await store.keyword('notes', 'Database PORT?', { topK: 10 });
    expect(kw[0]?.id).toBe('a');
    expect(kw.map((h) => h.id).sort()).toEqual(['a', 'c', 'd']);
    expect(kw.every((h) => h.bm25 > 0)).toBe(true);
    expect(await store.keyword('notes', 'database', { topK: 10, where: { field: 'user_id', op: 'eq', value: 'u2' } })).toHaveLength(1);
    expect(await store.keyword('notes', '  ?!  ', { topK: 10 })).toEqual([]);

    // Replacing a record replaces its keyword entry too; created time is kept.
    const before = (await store.get('notes', { ids: ['a'] }))[0];
    await store.upsert('notes', [{ id: 'a', text: 'the cache port is 6379', meta: { user_id: 'u1' }, vector: [1, 0, 0] }]);
    expect((await store.keyword('notes', '5433', { topK: 5 }))).toEqual([]);
    expect((await store.keyword('notes', '6379', { topK: 5 })).map((h) => h.id)).toEqual(['a']);
    const after = (await store.get('notes', { ids: ['a'] }))[0];
    expect(after?.createdAt).toBe(before?.createdAt);
    expect(after?.updatedAt).toBeGreaterThan(before?.updatedAt ?? 0);

    expect(await store.vectors('notes', ['b', 'd'])).toEqual(new Map([['b', [0, 1, 0]]]));
    expect(await store.storedDims('notes')).toBe(3);
    expect(await store.delete('notes', { where: { field: 'user_id', op: 'eq', value: 'u2' } })).toBe(1);
    expect(await store.keyword('notes', 'postgres', { topK: 5 })).toEqual([]);
    expect(await store.count('notes')).toBe(3);
    expect(await store.count('other')).toBe(1);
  });

  it('keeps a stamp per collection, lists, renames over a target and drops', async () => {
    await store.upsert('kb', [{ id: 'x', text: 'old', meta: {}, vector: [1, 2] }]);
    await store.writeStamp('kb', { modelId: 'emb', provider: 'openai', model: 'small', dims: 2 });
    await store.upsert('kb__reindex', [{ id: 'x', text: 'new', meta: {}, vector: [1, 2, 3] }]);
    await store.writeStamp('kb__reindex', { modelId: 'emb2', provider: 'openai', model: 'large', dims: 3 });
    expect(await store.collections()).toEqual(['kb', 'kb__reindex']);
    await store.rename('kb__reindex', 'kb');
    expect(await store.collections()).toEqual(['kb']);
    expect(await store.readStamp('kb')).toEqual({ modelId: 'emb2', provider: 'openai', model: 'large', dims: 3 });
    expect((await store.keyword('kb', 'new', { topK: 5 })).map((h) => h.text)).toEqual(['new']);
    expect(await store.keyword('kb', 'old', { topK: 5 })).toEqual([]);
    await store.drop('kb');
    expect(await store.collections()).toEqual([]);
    expect(await store.readStamp('kb')).toBeUndefined();
  });

  it('builds FTS queries from words only', () => {
    expect(ftsQuery('Hello, "world" hello Ünïcode_1!')).toBe('"hello" OR "world" OR "ünïcode_1"');
    expect(ftsQuery('... ---')).toBeUndefined();
  });
});

describe('history search over messages (spec 13 MEM-139)', () => {
  // TST-0939 TST-0942 TST-0943 TST-0944 TST-0940
  it('finds one user\'s words across conversations, never another user\'s, and degrades quietly', async () => {
    const { ConversationStore } = await import('../src/index.ts');
    const conv = new ConversationStore(db, () => t++);
    const a1 = await conv.createSession({ ownerUserId: 'alice', agent: 'assistant' });
    const a2 = await conv.createSession({ ownerUserId: 'alice', agent: 'assistant' });
    const b = await conv.createSession({ ownerUserId: 'bob', agent: 'assistant' });
    await conv.appendMessage({ sessionId: a1.id, role: 'user', parts: [{ type: 'text', text: 'the blue heron project uses port 5433' }] });
    await conv.appendMessage({ sessionId: a2.id, role: 'assistant', parts: [{ type: 'text', text: 'Noted: heron deploys on Thursday.' }] });
    await conv.appendMessage({ sessionId: b.id, role: 'user', parts: [{ type: 'text', text: 'my heron secret is 1234' }] });
    for (let i = 0; i < 5; i++) await conv.appendMessage({ sessionId: a2.id, role: 'user', parts: [{ type: 'text', text: `heron note ${i}` }] });

    const hits = await conv.searchMessages('alice', 'heron port', 3);
    expect(hits).toHaveLength(3);
    expect(hits[0]).toMatchObject({ sessionId: a1.id, role: 'user', snippet: expect.stringContaining('[heron]') });
    expect((await conv.searchMessages('alice', 'heron', 50)).every((h) => h.sessionId !== b.id)).toBe(true);
    expect(await conv.searchMessages('alice', '1234')).toEqual([]);
    expect(await conv.searchMessages('alice', 'zebra')).toEqual([]);
    expect(await conv.searchMessages('alice', 'NEAR(a b) OR "x -- drop')).toEqual([]);
    expect(await conv.searchMessages('', 'heron')).toEqual([]);
    // Deleting a conversation takes its words out of the index.
    await conv.deleteSession(a1.id);
    expect((await conv.searchMessages('alice', 'port')).length).toBe(0);
  });
});
