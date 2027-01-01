import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import type { ModelRef } from '@oneagento/contracts';
import { describeError, registryKind } from '@oneagento/kernel';
import type { Logger, Registry } from '@oneagento/kernel';
import type { Db } from '@oneagento/store';
import { chunkText } from './chunker.ts';
import type { Chunk } from './chunker.ts';
import type { RagEngine, SearchHit } from './rag.ts';

/** One configured knowledge base, with sources resolved to absolute paths. */
export interface KnowledgeBase {
  id: string;
  description: string;
  sources: string[];
  watch: boolean;
  /** Embedding model id; undefined = the default embedding model. */
  embeddingModel?: string;
  chunkSize: number;
  chunkOverlap: number;
  /** Lower-case, with the dot. Empty = DEFAULT_EXTENSIONS. */
  extensions: string[];
  /** `auto`: markdown for Markdown files, text otherwise; or a registered chunker name. */
  chunker: string;
  collection: string;
}

export interface KnowledgeSettings {
  bases: KnowledgeBase[];
  topK: number;
  /** Larger files are skipped (counted as failed). */
  maxFileBytes: number;
}

/** Turns a file's bytes into text. Plugins add PDF, DOCX, HTML… with `ctx.register(KB_LOADERS, name, loader)`. */
export interface KbLoader {
  extensions: string[];
  load(bytes: Uint8Array, path: string): Promise<string> | string;
}
/** Splits a document's text into chunks. */
export type KbChunker = (text: string, opts: { source: string; size: number; overlap: number }) => Chunk[];

export const KB_LOADERS = registryKind<KbLoader>('kb-loader');
export const KB_CHUNKERS = registryKind<KbChunker>('kb-chunker');

/** Spec 13 MEM-124. */
export const DEFAULT_EXTENSIONS = ['.txt', '.md', '.markdown', '.mdx', '.rst', '.py', '.js', '.ts', '.tsx', '.jsx', '.java', '.go', '.rs', '.c', '.h', '.cpp', '.cs', '.rb', '.php', '.sh', '.sql', '.yaml', '.yml', '.json', '.toml', '.csv', '.log', '.html', '.htm'];
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.mypy_cache', '.pytest_cache', '.agento']);
const MARKDOWN = new Set(['.md', '.markdown', '.mdx']);

export const textLoader: KbLoader = {
  extensions: DEFAULT_EXTENSIONS,
  load: (bytes) => new TextDecoder('utf-8', { fatal: false }).decode(bytes),
};

/**
 * Markdown by heading: each section is chunked on its own and its chunks remember where they
 * are ("Install > Linux"), which citations show (spec 13 D14, never produced in Python).
 */
export const markdownChunker: KbChunker = (text, { source, size, overlap }) => {
  const out: Chunk[] = [];
  const path: string[] = [];
  let section: string | undefined;
  let buf: string[] = [];
  let carry: string[] = [];
  let fence = false;
  const flush = () => {
    const lines = [...carry, ...buf];
    buf = [];
    // A heading with nothing under it is carried into the next section's text instead of becoming a chunk of its own.
    if (lines.every((l) => !l.trim() || /^#{1,6}\s/.test(l))) {
      carry = lines.filter((l) => l.trim());
      return;
    }
    carry = [];
    for (const c of chunkText(lines.join('\n'), { size, overlap, source })) out.push({ ...c, index: out.length, ...(section ? { section } : {}) });
  };
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = fence ? null : /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      const level = (h[1] as string).length;
      path.splice(level - 1);
      path[level - 1] = (h[2] as string).trim();
      section = path.filter(Boolean).join(' > ');
    }
    buf.push(line);
  }
  flush();
  // A document that is nothing but headings still gets indexed.
  if (!out.length && carry.length) for (const c of chunkText(carry.join('\n'), { size, overlap, source })) out.push({ ...c, index: out.length, ...(section ? { section } : {}) });
  return out;
};

export const plainChunker: KbChunker = (text, opts) => chunkText(text, opts);

export interface SyncCounts {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  failed: number;
}

export interface BaseStatus {
  id: string;
  description: string;
  collection: string;
  files: number;
  chunks: number;
  lastSyncedAt?: number;
  watching: boolean;
  /** A sync is running: counts are still growing. */
  syncing: boolean;
  problem?: string;
}

export interface KnowledgeHit extends SearchHit {
  base: string;
  section?: string;
}

/**
 * Why a search may have missed something, so that "nothing found" is not taken for "not in the
 * documents": `words_only` = the embedding model gave no vector; `indexing` = files are still
 * being read; `unread` = some files or folders could not be read; `failed` = not searched at all.
 */
export interface KnowledgeNotice {
  base: string;
  kind: 'words_only' | 'indexing' | 'unread' | 'failed';
}

export interface KnowledgeDeps {
  rag: RagEngine;
  db: Db;
  logger: Logger;
  now: () => number;
  settings: () => KnowledgeSettings;
  loaders: Registry<KbLoader>;
  chunkers: Registry<KbChunker>;
  /** Where relative source paths start (the instance folder); citations show paths relative to it. */
  baseDir: string;
  report?: (component: string, problem: string | undefined) => void;
}

/** A source path as written in config: `~` is home, relative paths start at the instance folder (spec 13 MEM-121). */
export function resolveSource(path: string, baseDir: string): string {
  const p = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
  return isAbsolute(p) ? resolve(p) : resolve(baseDir, p);
}

/**
 * Knowledge bases (spec 13 §4.12): configured documents synced incrementally into their own
 * collection, searched with citations. Nothing here ever fails a turn: problems show up in
 * diagnostics as `knowledge:<id>`.
 */
export class KnowledgeService {
  private readonly deps: KnowledgeDeps;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly watchers = new Map<string, FSWatcher[]>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly problems = new Map<string, string>();
  private readonly syncing = new Set<string>();
  /** Bases synced since this process started. */
  private readonly synced = new Set<string>();
  private fingerprint = '';

  constructor(deps: KnowledgeDeps) {
    this.deps = deps;
  }

  bases(): KnowledgeBase[] {
    return this.deps.settings().bases;
  }

  base(id: string): KnowledgeBase | undefined {
    return this.bases().find((b) => b.id === id);
  }

  private model(base: KnowledgeBase): ModelRef | undefined {
    return base.embeddingModel ? { id: base.embeddingModel } : undefined;
  }

  /** The files a base indexes (spec 13 MEM-124): named files as they are, folders walked for known extensions. */
  files(base: KnowledgeBase): { files: string[]; missing: string[] } {
    const exts = new Set(base.extensions.length ? base.extensions : DEFAULT_EXTENSIONS);
    const out = new Set<string>();
    const missing: string[] = [];
    const walk = (dir: string) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name));
        } else if (e.isFile() && exts.has(extname(e.name).toLowerCase())) out.add(join(dir, e.name));
      }
    };
    for (const src of base.sources) {
      if (!existsSync(src)) {
        missing.push(src);
        continue;
      }
      if (statSync(src).isDirectory()) walk(src);
      else out.add(src);
    }
    return { files: [...out].sort(), missing };
  }

  /**
   * How a file is shown in citations: its source folder's name and the path inside it
   * (`docs/install.md`), or a named file's own name — never an absolute path, which would show
   * the machine's folders (a user name, for one) to the model and the provider.
   */
  private label(base: KnowledgeBase, path: string): string {
    for (const src of base.sources) {
      if (path === src) return basename(path);
      const rel = relative(src, path);
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return [basename(src), ...rel.split(sep)].join('/');
    }
    return basename(path);
  }

  /** The label rows from before migration 0015 were stored under. */
  private legacyLabel(path: string): string {
    const rel = relative(this.deps.baseDir, path);
    return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : path;
  }

  private async read(base: KnowledgeBase, path: string): Promise<Chunk[]> {
    const bytes = readFileSync(path);
    if (bytes.byteLength > this.deps.settings().maxFileBytes) throw new Error(`larger than knowledge.max_file_mb`);
    const ext = extname(path).toLowerCase();
    const loader = this.deps.loaders.entries().map((e) => e.value).find((l) => l.extensions.includes(ext)) ?? textLoader;
    const text = await loader.load(bytes, path);
    const name = base.chunker === 'auto' ? (MARKDOWN.has(ext) ? 'markdown' : 'text') : base.chunker;
    const chunker = this.deps.chunkers.get(name);
    if (!chunker) throw new Error(`no chunker named '${name}'`);
    return chunker(text, { source: this.label(base, path), size: base.chunkSize || this.deps.rag.chunkDefaults().size, overlap: base.chunkOverlap < 0 ? this.deps.rag.chunkDefaults().overlap : base.chunkOverlap });
  }

  /** One base at a time; a second sync of the same base waits for the first. */
  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.locks.set(id, next.catch(() => undefined));
    return next;
  }

  private async manifest(baseId: string): Promise<Map<string, { sha: string; chunks: number; synced_at: number; label: string | null }>> {
    const rows = await this.deps.db.selectFrom('kb_files').selectAll().where('base', '=', baseId).execute();
    return new Map(rows.map((r) => [r.path, r]));
  }

  /** Brings one file up to date; returns what happened to it. */
  private async syncOne(base: KnowledgeBase, path: string, known?: { sha: string; label: string | null }): Promise<'added' | 'updated' | 'unchanged'> {
    const sha = createHash('sha256').update(readFileSync(path)).digest('hex');
    const label = this.label(base, path);
    const oldLabel = known ? (known.label ?? this.legacyLabel(path)) : undefined;
    if (known?.sha === sha && oldLabel === label) return 'unchanged';
    const chunks = await this.read(base, path);
    const { ids } = await this.deps.rag.replaceSource(base.collection, label, chunks, { kb: base.id }, this.model(base) ? { model: this.model(base) as ModelRef } : {});
    // Shown under another name before (a renamed source folder, rows from before labels): drop the old copy.
    if (oldLabel !== undefined && oldLabel !== label) await this.deps.rag.store.delete(base.collection, { where: { field: 'source', op: 'eq', value: oldLabel } });
    await this.deps.db
      .insertInto('kb_files').values({ base: base.id, path, label, sha, chunks: ids.length, synced_at: this.deps.now() })
      .onConflict((oc) => oc.columns(['base', 'path']).doUpdateSet({ sha, label, chunks: ids.length, synced_at: this.deps.now() }))
      .execute();
    return known ? 'updated' : 'added';
  }

  /** Forgets one file. Returns other files shown under the same name: what was stored under it is gone, so they have to be read again. */
  private async removeOne(base: KnowledgeBase, path: string): Promise<string[]> {
    const known = await this.manifest(base.id);
    const label = known.get(path)?.label ?? this.legacyLabel(path);
    await this.deps.rag.store.delete(base.collection, { where: { field: 'source', op: 'eq', value: label } });
    await this.deps.db.deleteFrom('kb_files').where('base', '=', base.id).where('path', '=', path).execute();
    return [...known].filter(([p, r]) => p !== path && r.label === label).map(([p]) => p);
  }

  /**
   * The whole folder moved, such as a backup that runs in another place: the same files under the same names, only their
   * paths are new. What was read stays; only files that changed meanwhile are read again.
   */
  private async followMoved(base: KnowledgeBase, files: readonly string[]): Promise<void> {
    const known = await this.manifest(base.id);
    const present = new Set(files);
    const gone = new Map([...known].filter(([p, r]) => r.label !== null && !present.has(p)).map(([p, r]) => [r.label, p]));
    for (const path of files) {
      const label = this.label(base, path);
      const old = known.has(path) ? undefined : gone.get(label);
      if (old === undefined) continue;
      gone.delete(label);
      await this.deps.db.updateTable('kb_files').set({ path }).where('base', '=', base.id).where('path', '=', old).execute();
    }
  }

  /** Spec 13 MEM-125: hash-incremental; files gone from disk lose their chunks. */
  sync(id: string): Promise<SyncCounts> {
    return this.locked(id, () => {
      this.syncing.add(id);
      return this.syncNow(id).finally(() => {
        this.syncing.delete(id);
        this.synced.add(id);
      });
    });
  }

  private async syncNow(id: string): Promise<SyncCounts> {
    const base = this.base(id);
    if (!base) throw new Error(`no knowledge base '${id}'`);
    const counts: SyncCounts = { added: 0, updated: 0, removed: 0, unchanged: 0, failed: 0 };
    const errors: string[] = [];
    const { files, missing } = this.files(base);
    await this.followMoved(base, files);
    const present = new Set(files);
    // Before anything is added: what goes may have the name of something that comes.
    const again = new Set<string>();
    for (const path of (await this.manifest(base.id)).keys()) {
      if (present.has(path)) continue;
      for (const other of await this.removeOne(base, path)) again.add(other);
      counts.removed++;
    }
    const known = await this.manifest(base.id);
    // Versions up to 1.0.0-rc.5 could lose everything that was stored when the folder moved, and still listed the files as read.
    const lost = known.size > 0 && (await this.deps.rag.store.count(base.collection)) === 0;
    for (const [path, row] of known) if (again.has(path) || (lost && row.chunks > 0)) known.set(path, { ...row, sha: '' });
    for (const path of files) {
      try {
        counts[await this.syncOne(base, path, known.get(path))]++;
      } catch (err) {
        counts.failed++;
        errors.push(`${this.label(base, path)}: ${describeError(err)}`);
      }
    }
    const problems = [...missing.map((m) => `source not found: ${m}`), ...errors];
    const problem = problems.length ? `${problems.length} problem(s) — ${problems[0]}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ''}` : undefined;
    if (problem) this.problems.set(base.id, problem);
    else this.problems.delete(base.id);
    this.deps.report?.(`knowledge:${base.id}`, problem);
    this.deps.logger.info('knowledge base synced', { base: base.id, ...counts });
    // Files indexed while the embedding model did not answer, or before there was one.
    await this.deps.rag.fill(base.collection, this.model(base));
    return counts;
  }

  /** Syncs every base, one after another; failures are reported per base, never thrown. */
  async syncAll(): Promise<Record<string, SyncCounts | { error: string }>> {
    const out: Record<string, SyncCounts | { error: string }> = {};
    for (const b of this.bases()) {
      try {
        out[b.id] = await this.sync(b.id);
      } catch (err) {
        out[b.id] = { error: describeError(err) };
        this.deps.report?.(`knowledge:${b.id}`, describeError(err));
      }
    }
    return out;
  }

  /**
   * After a config change: when the bases changed, stop watching, sync, watch again (spec 13
   * MEM-123). Runs in the background; returns when done (for tests).
   */
  async configure(): Promise<void> {
    const fp = JSON.stringify(this.bases());
    if (fp === this.fingerprint) return;
    this.fingerprint = fp;
    this.stopWatching();
    for (const id of [...this.problems.keys()]) if (!this.base(id)) this.deps.report?.(`knowledge:${id}`, undefined);
    await this.syncAll();
    this.startWatching();
  }

  /**
   * Watches bases with `watch: true` (spec 13 MEM-126), with Node's own recursive watcher;
   * changes are debounced 2 s per file; a deleted file loses its chunks at once.
   */
  startWatching(debounceMs = 2000): void {
    for (const base of this.bases().filter((b) => b.watch)) {
      const watchers: FSWatcher[] = [];
      for (const src of base.sources) {
        if (!existsSync(src)) continue;
        const isDir = statSync(src).isDirectory();
        const root = isDir ? src : dirname(src);
        try {
          const w = watch(root, { recursive: isDir }, (_event, name) => {
            if (!name) return;
            const full = join(root, name.toString());
            if (!isDir && full !== src) return;
            // Only below the source: documents usually live in the instance folder, itself called `.agento`.
            if (isDir && name.toString().split(sep).some((part) => SKIP_DIRS.has(part))) return;
            this.changed(base.id, full, debounceMs);
          });
          w.on('error', (err) => this.deps.report?.(`knowledge:${base.id}`, `stopped watching ${root}: ${describeError(err)}`));
          watchers.push(w);
        } catch (err) {
          this.deps.report?.(`knowledge:${base.id}`, `cannot watch ${root} (${describeError(err)}); files sync at start only`);
        }
      }
      this.watchers.set(base.id, watchers);
    }
  }

  private changed(baseId: string, path: string, debounceMs: number): void {
    const key = `${baseId}\u0000${path}`;
    clearTimeout(this.timers.get(key));
    const run = () => {
      this.timers.delete(key);
      const base = this.base(baseId);
      if (!base) return;
      void this.locked(baseId, async () => {
        const exists = existsSync(path) && statSync(path).isFile();
        const relevant = this.files(base).files.includes(path);
        const known = (await this.manifest(base.id)).get(path);
        if (exists && relevant) await this.syncOne(base, path, known);
        else if (known) {
          const rows = await this.manifest(base.id);
          for (const other of await this.removeOne(base, path)) if (existsSync(other)) await this.syncOne(base, other, { sha: '', label: rows.get(other)?.label ?? null });
        }
      }).catch((err: unknown) => this.deps.report?.(`knowledge:${baseId}`, `${this.label(base, path)}: ${describeError(err)}`));
    };
    // Deletions at once; edits settle first.
    if (!existsSync(path)) run();
    else this.timers.set(key, setTimeout(run, debounceMs));
  }

  stopWatching(): void {
    for (const ws of this.watchers.values()) for (const w of ws) w.close();
    this.watchers.clear();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  /** Waits for syncs and file changes in flight (tests, shutdown). */
  async idle(): Promise<void> {
    await Promise.all([...this.locks.values()]);
  }

  async status(): Promise<BaseStatus[]> {
    const out: BaseStatus[] = [];
    for (const b of this.bases()) {
      const rows = [...(await this.manifest(b.id)).values()];
      const last = rows.reduce((m, r) => Math.max(m, r.synced_at), 0);
      out.push({
        id: b.id, description: b.description, collection: b.collection, files: rows.length, chunks: rows.reduce((n, r) => n + r.chunks, 0),
        watching: this.watchers.has(b.id), syncing: this.syncing.has(b.id), ...(last ? { lastSyncedAt: last } : {}), ...(this.problems.has(b.id) ? { problem: this.problems.get(b.id) as string } : {}),
      });
    }
    return out;
  }

  /** The passages `find` finds, without its notices. */
  async search(query: string, opts: { bases?: string[]; topK?: number; signal?: AbortSignal } = {}): Promise<KnowledgeHit[]> {
    return (await this.find(query, opts)).hits;
  }

  /** Spec 13 MEM-128: each base with its own model; a failing base is skipped, reported and named in the notices. */
  async find(query: string, opts: { bases?: string[]; topK?: number; signal?: AbortSignal } = {}): Promise<{ hits: KnowledgeHit[]; notices: KnowledgeNotice[] }> {
    const topK = opts.topK ?? this.deps.settings().topK;
    const chosen = this.bases().filter((b) => !opts.bases || opts.bases.includes(b.id));
    const hits: KnowledgeHit[] = [];
    const notices: KnowledgeNotice[] = [];
    for (const b of chosen) {
      try {
        const model = this.model(b);
        for (const h of await this.deps.rag.search(b.collection, query, { topK, ...(model ? { model } : {}), ...(opts.signal ? { signal: opts.signal } : {}), onWordsOnly: () => notices.push({ base: b.id, kind: 'words_only' }) })) {
          hits.push({ ...h, base: b.id, ...(typeof h.meta.section === 'string' ? { section: h.meta.section } : {}) });
        }
        if (await this.indexing(b)) notices.push({ base: b.id, kind: 'indexing' });
        else if (this.problems.has(b.id)) notices.push({ base: b.id, kind: 'unread' });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        notices.push({ base: b.id, kind: 'failed' });
        this.deps.logger.warn('knowledge base search failed; skipped', { base: b.id, error: describeError(err) });
        this.deps.report?.(`knowledge:${b.id}`, `search failed: ${describeError(err)}`);
      }
    }
    return { hits: hits.sort((a, b) => b.score - a.score).slice(0, topK), notices };
  }

  /** Are there files this base has not read yet? Only looked up until its first sync is done and while one runs. */
  private async indexing(base: KnowledgeBase): Promise<boolean> {
    if (this.synced.has(base.id) && !this.syncing.has(base.id)) return false;
    const known = await this.manifest(base.id);
    return this.files(base).files.some((f) => !known.has(f));
  }

  /** Removes a base's indexed content (its collection and manifest). */
  async forgetBase(id: string): Promise<void> {
    const b = this.base(id);
    await this.deps.rag.store.drop(b?.collection ?? `kb_${id}`);
    await this.deps.db.deleteFrom('kb_files').where('base', '=', id).execute();
  }
}
