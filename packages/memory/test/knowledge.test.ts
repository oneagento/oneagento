import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmbeddingIdentity, LlmGateway, ModelRef } from '@oneagento/contracts';
import { Registry, silentLogger } from '@oneagento/kernel';
import { SqliteVectorStore, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, testDsn } from '@oneagento/testkit';
import { KnowledgeService, RagEngine, markdownChunker, plainChunker, textLoader } from '../src/index.ts';
import type { KbChunker, KbLoader, KnowledgeBase, KnowledgeSettings } from '../src/index.ts';

/** Model "small" makes 3-dimension vectors, model "large" 4; words pick axes. */
const AXES = ['install', 'linux', 'billing', 'refund'];
const vectorOf = (text: string, dims: number) => {
  const v = Array.from({ length: dims }, () => 0.01);
  for (const w of text.toLowerCase().match(/\w+/g) ?? []) {
    const i = AXES.indexOf(w);
    if (i >= 0 && i < dims) v[i] = (v[i] as number) + 1;
  }
  return v;
};
const dimsOf = (m?: ModelRef) => (m && 'id' in m && m.id === 'large' ? 4 : 3);
const llm: LlmGateway = {
  stream: () => { throw new Error('not used'); },
  generate: () => { throw new Error('not used'); },
  embeddingIdentity: (m) => ({ modelId: m && 'id' in m ? m.id : 'small', provider: 'fake', model: m && 'id' in m ? m.id : 'small' }) as EmbeddingIdentity,
  embed: async (r) => {
    if (embedDown) throw new Error('DEGRADED function cannot be invoked');
    return { vectors: r.texts.map((t) => vectorOf(t, dimsOf(r.model))), tokens: 1, identity: { modelId: 'x', provider: 'fake', model: r.model && 'id' in r.model ? r.model.id : 'small', dims: dimsOf(r.model) } };
  },
};

let embedDown = false;
let db: Db;
let dir: string;
let settings: KnowledgeSettings;
let reports: Map<string, string | undefined>;
let kb: KnowledgeService;
let store: SqliteVectorStore;
let rag: RagEngine;
let clock: FakeClock;

const base = (over: Partial<KnowledgeBase> & { id: string }): KnowledgeBase => ({
  description: '', sources: [], watch: false, chunkSize: 0, chunkOverlap: -1, extensions: [], chunker: 'auto', collection: `kb_${over.id}`, ...over,
});

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  dir = mkdtempSync(join(tmpdir(), 'agento-kb-'));
  embedDown = false;
  clock = new FakeClock(Date.UTC(2026, 10, 1));
  store = new SqliteVectorStore(db, () => clock.now());
  rag = new RagEngine({
    store, llm, clock, logger: silentLogger,
    settings: () => ({ chunkSize: 200, chunkOverlap: 0, retrieval: { mode: 'hybrid', vectorWeight: 0.7, textWeight: 0.3, candidateMultiplier: 4, recency: { enabled: false, halfLifeDays: 30 }, mmr: { enabled: false, lambda: 0.7 } } }),
  });
  const loaders = new Registry<KbLoader>('kb-loader');
  loaders.add('text', textLoader, 'test');
  const chunkers = new Registry<KbChunker>('kb-chunker');
  chunkers.add('text', plainChunker, 'test');
  chunkers.add('markdown', markdownChunker, 'test');
  settings = { bases: [], topK: 5, maxFileBytes: 1_000_000 };
  reports = new Map();
  kb = new KnowledgeService({ rag, db, logger: silentLogger, now: () => clock.now(), settings: () => settings, loaders, chunkers, baseDir: dir, report: (c, p) => reports.set(c, p) });
});
afterEach(async () => {
  kb.stopWatching();
  await rag.close();
  await db.destroy();
  rmSync(dir, { recursive: true, force: true });
});

describe('knowledge bases (spec 13 §4.12)', () => {
  // TST-0910
  it('syncs incrementally: new, changed, unchanged and removed files; skips foreign folders', async () => {
    mkdirSync(join(dir, 'docs', 'node_modules'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'install.md'), '# Install\n\nRun the installer.\n\n## Linux\n\nUse the tarball on Linux.');
    writeFileSync(join(dir, 'docs', 'billing.txt'), 'Billing questions go to finance. Refund within 30 days.');
    writeFileSync(join(dir, 'docs', 'node_modules', 'x.md'), 'should be skipped');
    writeFileSync(join(dir, 'docs', 'image.png'), 'not text');
    settings.bases = [base({ id: 'manual', sources: [join(dir, 'docs')] })];

    expect(await kb.sync('manual')).toEqual({ added: 2, updated: 0, removed: 0, unchanged: 0, failed: 0 });
    expect(await kb.status()).toEqual([expect.objectContaining({ id: 'manual', collection: 'kb_manual', files: 2, chunks: 3 })]);
    expect(await kb.sync('manual')).toEqual({ added: 0, updated: 0, removed: 0, unchanged: 2, failed: 0 });

    writeFileSync(join(dir, 'docs', 'billing.txt'), 'Billing questions go to accounts now.');
    rmSync(join(dir, 'docs', 'install.md'));
    expect(await kb.sync('manual')).toEqual({ added: 0, updated: 1, removed: 1, unchanged: 0, failed: 0 });
    expect((await store.get('kb_manual')).map((r) => r.text)).toEqual(['Billing questions go to accounts now.']);
  });

  it('keeps what it read when the folder moves, and reads again what an older version lost', async () => {
    const put = (root: string) => {
      mkdirSync(join(dir, root, 'docs'), { recursive: true });
      writeFileSync(join(dir, root, 'docs', 'a.txt'), 'install linux');
      writeFileSync(join(dir, root, 'docs', 'b.txt'), 'billing refund');
      settings.bases = [base({ id: 'manual', sources: [join(dir, root, 'docs')] })];
    };
    put('here');
    await kb.sync('manual');
    rmSync(join(dir, 'here'), { recursive: true });
    put('there');
    writeFileSync(join(dir, 'there', 'docs', 'b.txt'), 'billing refund in five days');
    // Only the changed one costs a call of the embedding model.
    expect(await kb.sync('manual')).toEqual({ added: 0, updated: 1, removed: 0, unchanged: 1, failed: 0 });
    expect((await store.get('kb_manual')).map((r) => r.text).sort()).toEqual(['billing refund in five days', 'install linux']);
    expect((await kb.search('linux'))[0]?.source).toBe('docs/a.txt');

    await store.delete('kb_manual', { where: { field: 'kb', op: 'eq', value: 'manual' } });
    expect(await kb.sync('manual')).toMatchObject({ updated: 2 });
    expect(await store.get('kb_manual')).toHaveLength(2);
    expect(await kb.sync('manual')).toMatchObject({ unchanged: 2 });
  });

  it('two files with one name: when one goes, the other is still found', async () => {
    for (const root of ['one', 'two']) mkdirSync(join(dir, root, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'one', 'docs', 'a.txt'), 'install linux');
    settings.bases = [base({ id: 'manual', sources: [join(dir, 'one', 'docs'), join(dir, 'two', 'docs')] })];
    await kb.sync('manual');
    writeFileSync(join(dir, 'two', 'docs', 'a.txt'), 'billing refund');
    await kb.sync('manual');
    rmSync(join(dir, 'two', 'docs', 'a.txt'));
    await kb.sync('manual');
    expect((await store.get('kb_manual')).map((r) => r.text)).toEqual(['install linux']);
  });

  it('keeps Markdown sections for citations and searches every allowed base, best first', async () => {
    writeFileSync(join(dir, 'install.md'), '# Install\n\nGeneral notes.\n\n## Linux\n\nInstall on Linux with the tarball.\n\n```\n# not a heading\n```');
    writeFileSync(join(dir, 'billing.md'), '# Billing\n\nA refund takes five days.');
    settings.bases = [base({ id: 'manual', sources: [join(dir, 'install.md')] }), base({ id: 'finance', sources: [join(dir, 'billing.md')] })];
    await kb.syncAll();
    const linux = await kb.search('install linux');
    expect(linux[0]).toMatchObject({ base: 'manual', source: 'install.md', section: 'Install > Linux' });
    expect(linux[0]?.text).toContain('# not a heading'); // a code fence is not a heading
    expect((await kb.search('refund', { bases: ['finance'] })).map((h) => h.base)).toEqual(['finance']);
    expect(await kb.search('refund', { bases: ['manual'] })).not.toContainEqual(expect.objectContaining({ base: 'finance' }));
  });

  // TST-0913 TST-0914
  it('uses each base\'s own embedding model, and reports a missing source without failing', async () => {
    writeFileSync(join(dir, 'a.txt'), 'install linux');
    writeFileSync(join(dir, 'b.txt'), 'billing refund');
    settings.bases = [base({ id: 'small', sources: [join(dir, 'a.txt')] }), base({ id: 'large', sources: [join(dir, 'b.txt'), join(dir, 'gone')], embeddingModel: 'large' })];
    await kb.syncAll();
    expect((await store.readStamp('kb_small'))?.dims).toBe(3);
    expect((await store.readStamp('kb_large'))?.dims).toBe(4);
    expect(reports.get('knowledge:large')).toMatch(/^1 problem\(s\) — source not found: .*gone$/);
    expect(reports.get('knowledge:small')).toBeUndefined();
    expect((await kb.search('refund')).map((h) => h.base)).toContain('large');
  });

  it('cites files by their source folder, never by absolute path, and relabels older entries (#36)', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'agento-kb-outside-'));
    mkdirSync(join(outside, 'adr', 'sub'), { recursive: true });
    writeFileSync(join(outside, 'adr', 'sub', 'one.md'), 'Install on linux.');
    settings.bases = [base({ id: 'adr', sources: [join(outside, 'adr')] })];
    await kb.sync('adr');
    expect((await store.get('kb_adr')).map((r) => r.meta.source)).toEqual(['adr/sub/one.md']);
    // A row from before labels were stored (label null, indexed under the absolute path):
    await db.updateTable('kb_files').set({ label: null }).execute();
    await store.upsert('kb_adr', [{ id: 'old', text: 'Install on linux.', meta: { source: join(outside, 'adr', 'sub', 'one.md'), kb: 'adr' } }]);
    await store.delete('kb_adr', { where: { field: 'source', op: 'eq', value: 'adr/sub/one.md' } });
    expect(await kb.sync('adr')).toMatchObject({ updated: 1 });
    expect((await store.get('kb_adr')).map((r) => r.meta.source)).toEqual(['adr/sub/one.md']);
    expect((await kb.search('linux'))[0]?.source).toBe('adr/sub/one.md');
    rmSync(outside, { recursive: true, force: true });
  });

  it('indexes and answers by words while the embedding model is down, says so, and adds the vectors at the next sync', async () => {
    writeFileSync(join(dir, 'billing.md'), '# Billing\n\nA refund takes five days.');
    settings.bases = [base({ id: 'manual', sources: [join(dir, 'billing.md')] })];
    embedDown = true;
    expect(await kb.sync('manual')).toMatchObject({ added: 1, failed: 0 });
    expect(await kb.find('refund')).toMatchObject({ hits: [{ base: 'manual', source: 'billing.md' }], notices: [{ base: 'manual', kind: 'words_only' }] });
    embedDown = false;
    clock.advance(31_000);
    expect(await kb.sync('manual')).toMatchObject({ unchanged: 1 });
    expect(await store.missingVectors('kb_manual')).toEqual([]);
    expect(await kb.find('refund')).toMatchObject({ hits: [{ base: 'manual', vectorScore: expect.any(Number) }], notices: [] });
  });

  it('says when a base is not read yet, only partly read, or could not be searched', async () => {
    writeFileSync(join(dir, 'a.md'), 'Install on linux.');
    settings.bases = [base({ id: 'manual', sources: [join(dir, 'a.md'), join(dir, 'gone')] }), base({ id: 'broken', sources: [join(dir, 'a.md')] })];
    expect((await kb.find('install', { bases: ['manual'] })).notices).toEqual([{ base: 'manual', kind: 'indexing' }]);
    await kb.syncAll();
    expect((await kb.find('install', { bases: ['manual'] })).notices).toEqual([{ base: 'manual', kind: 'unread' }]);
    const keyword = store.keyword.bind(store);
    store.keyword = (collection, ...rest) => (collection === 'kb_broken' ? Promise.reject(new Error('disk I/O error')) : keyword(collection, ...rest));
    const r = await kb.find('install');
    expect(r.notices).toEqual([{ base: 'manual', kind: 'unread' }, { base: 'broken', kind: 'failed' }]);
    expect(r.hits.map((h) => h.base)).toEqual(['manual']);
  });

  // TST-0915
  it('follows a watched folder: a new file is indexed, a deleted one forgotten', async () => {
    mkdirSync(join(dir, 'w'));
    settings.bases = [base({ id: 'live', sources: [join(dir, 'w')], watch: true })];
    await kb.configure();
    kb.stopWatching();
    kb.startWatching(50);
    // The OS watcher needs a moment before it reports changes (macOS FSEvents especially).
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(join(dir, 'w', 'new.md'), '# New\n\nThe billing portal moved.');
    const until = async (check: () => Promise<boolean>) => {
      // File events can lag under load: allow up to 15 s.
      for (let i = 0; i < 300; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('timed out');
    };
    await until(async () => (await store.count('kb_live')) === 1);
    rmSync(join(dir, 'w', 'new.md'));
    await until(async () => (await store.count('kb_live')) === 0);
    expect((await kb.status())[0]).toMatchObject({ files: 0, watching: true });
  }, 40_000);

  it('follows a folder inside the instance folder, which is itself called .agento, and still skips node_modules in it', async () => {
    const docs = join(dir, '.agento', 'knowledge', 'handbook');
    mkdirSync(join(docs, 'node_modules'), { recursive: true });
    settings.bases = [base({ id: 'live', sources: [docs], watch: true })];
    await kb.configure();
    kb.stopWatching();
    kb.startWatching(50);
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(join(docs, 'node_modules', 'readme.md'), '# Not ours\n\nSome package.');
    writeFileSync(join(docs, 'new.md'), '# New\n\nThe billing portal moved.');
    for (let i = 0; i < 300 && (await store.count('kb_live')) === 0; i++) await new Promise((r) => setTimeout(r, 50));
    await kb.idle();
    expect((await kb.status())[0]).toMatchObject({ files: 1, watching: true });
  }, 40_000);

  // TST-0889
  it('stops following folders: an edit still settling is dropped, and later ones are not seen', async () => {
    mkdirSync(join(dir, 'w'));
    settings.bases = [base({ id: 'live', sources: [join(dir, 'w')], watch: true })];
    await kb.configure();
    kb.stopWatching();
    kb.startWatching(1500);
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(join(dir, 'w', 'before.md'), '# New\n\nThe billing portal moved.');
    // Seen by the watcher by now, and still waiting for the file to settle.
    await new Promise((r) => setTimeout(r, 700));
    kb.stopWatching();
    writeFileSync(join(dir, 'w', 'after.md'), '# New\n\nThe refund desk moved.');
    await new Promise((r) => setTimeout(r, 1500));
    await kb.idle();
    expect(await store.count('kb_live')).toBe(0);
    expect((await kb.status())[0]).toMatchObject({ files: 0, watching: false });
    // The next start picks both up.
    expect(await kb.sync('live')).toMatchObject({ added: 2 });
  });
});
