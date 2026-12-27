import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LlmGateway } from '@oneagento/contracts';
import { Registry, silentLogger } from '@oneagento/kernel';
import { SqliteVectorStore, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, testDsn } from '@oneagento/testkit';
import { KnowledgeService, RagEngine, markdownChunker, plainChunker, textLoader } from '../src/index.ts';
import type { KbChunker, KbLoader, RagSettings } from '../src/index.ts';

/**
 * Retrieval evaluation (spec 13 D15, ISS-065): recall@k over a golden set of query → document
 * pairs, through the real knowledge pipeline (loader, Markdown chunker, vector store, hybrid
 * ranking). The embedder is a fake that maps words to a few fixed concepts, so the numbers are
 * the same on every run and a ranking change that loses answers fails here.
 */
const golden = JSON.parse(readFileSync(new URL('./fixtures/retrieval/golden.json', import.meta.url), 'utf8')) as {
  concepts: Record<string, string[]>;
  docs: Record<string, string>;
  queries: { q: string; expect: string }[];
};
const axes = Object.values(golden.concepts);
const embed = (text: string): number[] => {
  const v = axes.map(() => 0).concat(0.05);
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) axes.forEach((words, i) => { if (words.includes(w)) v[i] = (v[i] as number) + 1; });
  return v;
};
const llm: LlmGateway = {
  stream: () => { throw new Error('not used'); },
  generate: () => { throw new Error('not used'); },
  embeddingIdentity: () => ({ modelId: 'concepts', provider: 'fake', model: 'concepts' }),
  embed: async (r) => ({ vectors: r.texts.map(embed), tokens: 1, identity: { modelId: 'concepts', provider: 'fake', model: 'concepts', dims: axes.length + 1 } }),
};

let db: Db;
let dir: string;
let kb: KnowledgeService;
let retrieval: RagSettings['retrieval'];

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  dir = mkdtempSync(join(tmpdir(), 'agento-recall-'));
  for (const [name, text] of Object.entries(golden.docs)) writeFileSync(join(dir, name), text);
  const clock = new FakeClock(Date.UTC(2026, 11, 1));
  retrieval = { mode: 'hybrid', vectorWeight: 0.7, textWeight: 0.3, candidateMultiplier: 4, recency: { enabled: false, halfLifeDays: 30 }, mmr: { enabled: false, lambda: 0.7 } };
  const rag = new RagEngine({ store: new SqliteVectorStore(db, () => clock.now()), llm, clock, logger: silentLogger, settings: () => ({ chunkSize: 500, chunkOverlap: 50, retrieval }) });
  const loaders = new Registry<KbLoader>('kb-loader');
  loaders.add('text', textLoader, 'test');
  const chunkers = new Registry<KbChunker>('kb-chunker');
  chunkers.add('text', plainChunker, 'test');
  chunkers.add('markdown', markdownChunker, 'test');
  const bases = [{ id: 'help', description: '', sources: [dir], watch: false, chunkSize: 0, chunkOverlap: -1, extensions: [], chunker: 'auto', collection: 'kb_help' }];
  kb = new KnowledgeService({ rag, db, logger: silentLogger, now: () => clock.now(), settings: () => ({ bases, topK: 5, maxFileBytes: 1_000_000 }), loaders, chunkers, baseDir: dir });
  await kb.syncAll();
});
afterEach(async () => {
  await db.destroy();
  rmSync(dir, { recursive: true, force: true });
});

/** Share of queries whose expected document is among the first k results. */
async function recallAt(k: number): Promise<{ recall: number; missed: string[] }> {
  const missed: string[] = [];
  for (const { q, expect: doc } of golden.queries) {
    const sources = (await kb.search(q, { topK: k })).map((h) => basename(h.source));
    if (!sources.includes(doc)) missed.push(`${q} → ${doc} (got ${sources.join(', ') || 'nothing'})`);
  }
  return { recall: (golden.queries.length - missed.length) / golden.queries.length, missed };
}

describe('retrieval evaluation: recall@k on a golden set (spec 13 D15, ISS-065)', () => {
  it('hybrid search finds the answering document in the top 3 for at least 90% of queries, and first for at least 85%', async () => {
    expect(golden.queries.length).toBeGreaterThanOrEqual(15);
    const at3 = await recallAt(3);
    expect(at3.recall, at3.missed.join('\n')).toBeGreaterThanOrEqual(0.9);
    const at1 = await recallAt(1);
    expect(at1.recall, at1.missed.join('\n')).toBeGreaterThanOrEqual(0.85);
  });

  it('words alone miss queries that share no word with their answer, which the meaning leg finds', async () => {
    const hybrid = (await recallAt(3)).recall;
    retrieval = { ...retrieval, mode: 'keyword' };
    const keyword = await recallAt(3);
    expect(keyword.recall).toBeLessThan(hybrid);
    expect(keyword.missed.join('\n')).toContain('when will my parcel arrive → shipping.md (got nothing)');
    expect(keyword.recall).toBeGreaterThanOrEqual(0.6);
  });
});
