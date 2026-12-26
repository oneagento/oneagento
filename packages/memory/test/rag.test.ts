import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmbedRequest, EmbeddingIdentity, LlmGateway } from '@agento/contracts';
import { silentLogger } from '@agento/kernel';
import { SqliteVectorStore, migrate, openDb } from '@agento/store';
import type { Db } from '@agento/store';
import { FakeClock, testDsn } from '@agento/testkit';
import { EmbeddingMismatchError, RagEngine } from '../src/index.ts';
import type { RagSettings } from '../src/index.ts';

/** Embeds by looking words up: each known word adds its axis, so vectors are predictable. */
const AXES: Record<string, number[]> = { cat: [1, 0, 0], dog: [0, 1, 0], car: [0, 0, 1], kitten: [0.9, 0.1, 0] };
function vectorOf(text: string): number[] {
  const v = [0, 0, 0];
  for (const w of text.toLowerCase().match(/\w+/g) ?? []) (AXES[w] ?? [0, 0, 0]).forEach((x, i) => (v[i] = (v[i] as number) + x));
  return v.every((x) => x === 0) ? [0.01, 0.01, 0.01] : v;
}

let db: Db;
let clock: FakeClock;
let store: SqliteVectorStore;
let identity: EmbeddingIdentity | undefined;
let settings: RagSettings;
let reports: [string, string | undefined][];
let embedCalls: EmbedRequest[];

const llm: LlmGateway = {
  stream: () => { throw new Error('not used'); },
  generate: () => { throw new Error('not used'); },
  embeddingIdentity: () => identity,
  embed: async (r) => {
    embedCalls.push(r);
    if (!identity) throw new Error('no embedding model');
    return { vectors: r.texts.map(vectorOf), tokens: 1, identity: { ...identity, dims: 3 } };
  },
};

let rag: RagEngine;
beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(Date.UTC(2026, 10, 1));
  store = new SqliteVectorStore(db, () => clock.now());
  identity = { modelId: 'emb', provider: 'fake', model: 'm1' };
  reports = [];
  embedCalls = [];
  settings = {
    chunkSize: 500, chunkOverlap: 50,
    retrieval: { mode: 'hybrid', vectorWeight: 0.7, textWeight: 0.3, candidateMultiplier: 4, recency: { enabled: false, halfLifeDays: 30 }, mmr: { enabled: false, lambda: 0.7 } },
  };
  rag = new RagEngine({ store, llm, clock, logger: silentLogger, settings: () => settings, report: (c, p) => reports.push([c, p]) });
});
afterEach(async () => {
  await db.destroy();
});

const ingest = (texts: string[], meta = {}) => Promise.all(texts.map((t) => rag.ingestText('notes', t, meta)));

describe('hybrid retrieval (spec 13 MEM-079..086) — golden numbers', () => {
  // TST-0894
  it('fuses 0.7 × cosine and 0.3 × bm25/(bm25+1), exactly', async () => {
    await ingest(['the cat sat', 'a dog barked at the cat', 'my car is red']);
    const hits = await rag.search('notes', 'cat', { topK: 3 });
    const bm25 = new Map((await store.keyword('notes', 'cat', { topK: 10 })).map((h) => [h.text, h.bm25]));
    const expected = (text: string) => {
      const v = vectorOf(text);
      const cos = Math.max(0, Math.min(1, (v[0] ?? 0) / Math.hypot(...v)));
      const b = bm25.get(text);
      const t = b === undefined ? 0 : b / (b + 1);
      return Math.round(((0.7 * cos + 0.3 * t) / 1) * 10_000) / 10_000;
    };
    expect(hits.map((h) => h.text)).toEqual(['the cat sat', 'a dog barked at the cat', 'my car is red']);
    for (const h of hits) expect(h.score, h.text).toBe(expected(h.text));
    expect(hits[2]).toMatchObject({ textScore: 0, vectorScore: 0 });
    expect(hits[0]).toMatchObject({ source: '<inline>', chunkIndex: 0 });
  });

  // TST-0897
  it('scores a keyword-only find by the cosine of its stored vector; vector and keyword modes use one leg', async () => {
    // Documents without "cat" give the word weight in BM25 (in half of all documents it would weigh nothing).
    await ingest(['cat', 'kitten pictures', 'kitten photos', 'zebra dog car cat', 'dog walk', 'car wash', 'dog and car']);
    // Vector leg (2 candidates): "cat", then a kitten. "zebra dog car cat" only comes from the keyword leg,
    // and gets the cosine of its stored vector, (1,1,1)·(1,0,0) = 1/√3.
    settings.retrieval.candidateMultiplier = 1;
    settings.retrieval.vectorWeight = 0.1;
    settings.retrieval.textWeight = 0.9;
    const hits = await rag.search('notes', 'cat', { topK: 2 });
    const viaKeyword = hits.find((h) => h.text === 'zebra dog car cat');
    expect(viaKeyword?.vectorScore).toBe(Math.round((1 / Math.sqrt(3)) * 10_000) / 10_000);
    settings.retrieval.vectorWeight = 0.7;
    settings.retrieval.textWeight = 0.3;
    settings.retrieval.mode = 'vector';
    expect((await rag.search('notes', 'cat', { topK: 1 }))[0]).toMatchObject({ text: 'cat', textScore: 0 });
    settings.retrieval.mode = 'keyword';
    const calls = embedCalls.length;
    const kw = await rag.search('notes', 'cat', { topK: 3 });
    expect(embedCalls.length).toBe(calls); // keyword mode: no embedding call at query time
    expect(kw.map((h) => h.text).sort()).toEqual(['cat', 'zebra dog car cat']);
    expect(kw[0]?.vectorScore).toBeNull();
  });

  // TST-0899
  it('halves a score per half-life when recency is asked for and on', async () => {
    await rag.ingestText('notes', 'cat facts old');
    clock.advance(30 * 86_400_000);
    await rag.ingestText('notes', 'cat facts new');
    settings.retrieval.mode = 'vector';
    const plain = await rag.search('notes', 'cat', { topK: 2, recency: true });
    expect(plain[0]?.score).toBe(plain[1]?.score); // recency off in settings: no decay
    settings.retrieval.recency.enabled = true;
    const decayed = await rag.search('notes', 'cat', { topK: 2, recency: true });
    expect(decayed.map((h) => h.text)).toEqual(['cat facts new', 'cat facts old']);
    expect(decayed[1]?.score).toBeCloseTo((decayed[0]?.score ?? 0) / 2, 3);
  });

  // TST-0900
  it('with MMR prefers a different second result over a near-copy', async () => {
    await ingest(['cat', 'cat cat kitten', 'cat dog']);
    settings.retrieval.mode = 'vector';
    expect((await rag.search('notes', 'cat', { topK: 2 })).map((h) => h.text)).toEqual(['cat', 'cat cat kitten']);
    settings.retrieval.mmr.enabled = true;
    // λ·score − (1−λ)·similarity to what is already picked: the near-copy loses at λ 0.3.
    settings.retrieval.mmr.lambda = 0.3;
    expect((await rag.search('notes', 'cat', { topK: 2 })).map((h) => h.text)).toEqual(['cat', 'cat dog']);
  });

  it('applies filters and returns nothing for an empty query', async () => {
    await rag.ingestText('notes', 'cat for alice', { user_id: 'alice' });
    await rag.ingestText('notes', 'cat for bob', { user_id: 'bob' });
    const mine = await rag.search('notes', 'cat', { topK: 5, where: { field: 'user_id', op: 'eq', value: 'alice' } });
    expect(mine.map((h) => h.text)).toEqual(['cat for alice']);
    expect(await rag.search('notes', '   ', { topK: 5 })).toEqual([]);
    expect(await rag.search('notes', 'cat', { topK: 0 })).toEqual([]);
  });
});

describe('stamps, models and reindex (spec 13 MEM-075, 078, 087)', () => {
  // TST-0903 TST-0905 TST-0907
  it('stamps a collection with its model and refuses to mix another model in', async () => {
    await rag.ingestText('notes', 'cat');
    expect(await store.readStamp('notes')).toEqual({ modelId: 'emb', provider: 'fake', model: 'm1', dims: 3 });
    identity = { modelId: 'emb2', provider: 'fake', model: 'm2' };
    await expect(rag.ingestText('notes', 'dog')).rejects.toBeInstanceOf(EmbeddingMismatchError);
    expect(await rag.search('notes', 'cat', { topK: 3 })).toEqual([]);
    expect(reports.find(([c, p]) => c === 'rag_index:notes' && p)?.[1]).toMatch(/written by fake\/m1 .* configured embedding model is fake\/m2; run `agento memory reindex --collection notes`/);
    expect((await rag.status('notes')).problem).toMatch(/fake\/m1/);

    const progress: number[] = [];
    expect(await rag.reindex('notes', { progress: (done) => progress.push(done), batch: 1 })).toBe(1);
    expect(progress).toEqual([1]);
    expect(await store.readStamp('notes')).toMatchObject({ model: 'm2' });
    expect((await rag.search('notes', 'cat', { topK: 3 })).map((h) => h.text)).toEqual(['cat']);
    expect((await rag.status('notes')).problem).toBeUndefined();
    expect(reports.at(-1)).toEqual(['memory_rag', undefined]);
  });

  it('works by keyword with no embedding model, and gains vectors (keeping record times) on reindex', async () => {
    identity = undefined;
    await rag.ingestText('notes', 'the cat sat');
    expect(embedCalls).toEqual([]);
    expect(await store.readStamp('notes')).toBeUndefined();
    expect((await rag.search('notes', 'cat', { topK: 3 })).map((h) => h.text)).toEqual(['the cat sat']);
    const created = (await store.get('notes'))[0]?.createdAt;

    identity = { modelId: 'emb', provider: 'fake', model: 'm1' };
    expect((await rag.status('notes')).problem).toMatch(/stored without vectors/);
    clock.advance(1000);
    await rag.reindex('notes');
    expect(await store.storedDims('notes')).toBe(3);
    expect((await store.get('notes'))[0]?.createdAt).toBe(created);
    expect((await rag.status('notes')).problem).toBeUndefined();
  });

  // TST-0904
  it('replaces a source without duplicates and drops chunks that are gone', async () => {
    const chunks = (text: string) => rag.chunk(text, 'doc.md', { size: 12, overlap: 0 });
    const first = await rag.replaceSource('kb', 'doc.md', chunks('cat one\n\ndog two\n\ncar three'), { kb: 'docs' });
    expect(first.ids).toHaveLength(3);
    const again = await rag.replaceSource('kb', 'doc.md', chunks('cat one\n\ndog two\n\ncar three'), { kb: 'docs' });
    expect(again).toEqual({ ids: first.ids, removed: 0 });
    const edited = await rag.replaceSource('kb', 'doc.md', chunks('cat one\n\ncar three'), { kb: 'docs' });
    expect(edited.removed).toBe(2); // "dog two" is gone and "car three" moved to a new position
    expect((await store.get('kb')).map((r) => r.text).sort()).toEqual(['car three', 'cat one']);
    expect(await store.count('kb')).toBe(2);
  });
});

describe('hybrid search and legacy collections', () => {
  // TST-0893
  it('finds an exact identifier that the embedder blurs: every text gets the same vector, the words still decide', async () => {
    const blur: LlmGateway = {
      ...llm,
      embed: async (r) => ({ vectors: r.texts.map(() => [0.5, 0.5, 0.5]), tokens: 1, identity: { ...(identity as EmbeddingIdentity), dims: 3 } }),
    };
    const blurred = new RagEngine({ store, llm: blur, clock, logger: silentLogger, settings: () => settings });
    for (const t of ['Ticket E7731: login page is slow', 'Ticket E7730: printer jams on tray 2', 'Ticket E7732: VPN drops at night', 'Ticket E7729: email bounces']) await blurred.ingestText('tickets', t);
    const hits = await blurred.search('tickets', 'E7730', { topK: 3 });
    expect(hits[0]?.text).toContain('E7730');
    expect(hits[0]?.textScore).toBeGreaterThan(0);
    expect(hits.slice(1).every((h) => h.textScore === 0 && (h.score < (hits[0]?.score ?? 0)))).toBe(true);
  });

  // TST-0906
  it('adopts an unstamped collection whose stored vectors have the right length, and names the older model\'s length when they do not', async () => {
    await store.upsert('legacy', [{ id: 'l1', text: 'the cat sat', meta: {}, vector: [1, 0, 0] }]);
    expect(await store.readStamp('legacy')).toBeUndefined();
    expect(await rag.mismatch('legacy', { ...(identity as EmbeddingIdentity), dims: 3 })).toBeUndefined();
    expect((await rag.status('legacy')).problem).toBeUndefined();
    expect((await rag.search('legacy', 'cat', { topK: 1 })).map((h) => h.text)).toEqual(['the cat sat']);

    await store.upsert('legacy32', [{ id: 'l2', text: 'the dog ran', meta: {}, vector: Array.from({ length: 32 }, (_, i) => i / 32) }]);
    const problem = await rag.mismatch('legacy32', { ...(identity as EmbeddingIdentity), dims: 3 });
    expect(problem).toMatch(/32-dimension vectors from an older model, but fake\/m1 makes 3/);
    expect(await rag.status('legacy32')).toMatchObject({ problemKind: 'mismatch', problem: expect.stringContaining('older model') });
  });
});

describe('inline text is never taken for a file path (spec 13 D9)', () => {
  it('ingestText given the path of a real file stores the path string, not the file', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'agento-rag-'));
    try {
      const path = join(dir, 'secret.txt');
      writeFileSync(path, 'the vault combination is 4-8-15');
      const [id] = await rag.ingestText('notes', path);
      const [row] = await store.get('notes', { ids: [id as string] });
      expect(row?.text).toBe(path);
      expect(row?.meta.source).toBe('<inline>');
      expect(await store.keyword('notes', 'vault', { topK: 5 })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
