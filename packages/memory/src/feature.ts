import { z } from 'zod';
import { CLOCK, CONFIG, meta } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { DIAGNOSTICS, registryKind, token } from '@oneagento/kernel';
import type { ServiceContainer } from '@oneagento/kernel';
import { LLM } from '@oneagento/llm';
import { DB, HOUSEKEEPERS, SqliteVectorStore } from '@oneagento/store';
import type { VectorStore } from '@oneagento/store';
import { RagEngine } from './rag.ts';
import { MEMORY_COLLECTION, MemoryService } from './service.ts';
import { KB_CHUNKERS, KB_LOADERS, KnowledgeService, markdownChunker, plainChunker, resolveSource, textLoader } from './knowledge.ts';
import type { KnowledgeBase } from './knowledge.ts';
import type { MemorySettings } from './service.ts';
import type { RagSettings } from './rag.ts';

/** Builds a vector store; plugins add kinds (sqlite-vec, pgvector, lancedb) with `ctx.register(VECTOR_STORES, kind, factory)`. */
export type VectorStoreFactory = (services: ServiceContainer) => VectorStore;
export const VECTOR_STORES = registryKind<VectorStoreFactory>('vector-store');

export const VECTOR_STORE = token<VectorStore>('vector-store');
export const RAG = token<RagEngine>('rag');
export const MEMORY = token<MemoryService>('memory');
export const KNOWLEDGE = token<KnowledgeService>('knowledge');

const Retrieval = z
  .object({
    mode: z.enum(['hybrid', 'vector', 'keyword']).default('hybrid').meta(meta({ description: '`hybrid` mixes meaning (vectors) and words (BM25); without an embedding model search is by words only.' })),
    vector_weight: z.number().min(0).default(0.7).meta(meta({ description: 'hybrid: how much meaning counts.' })),
    text_weight: z.number().min(0).default(0.3).meta(meta({ description: 'hybrid: how much matching words count.' })),
    candidate_multiplier: z.number().int().min(1).default(4).meta(meta({ description: 'Candidates fetched per result before ranking.' })),
    recency: z.object({
      enabled: z.boolean().default(false).meta(meta({ description: 'Let older conversation memories count less.' })),
      half_life_days: z.number().min(0.01).default(30).meta(meta({ description: 'After this many days a memory counts half.' })),
    }).prefault({}).meta(meta({ description: 'Older conversation memories count less: halved every half_life_days.' })),
    mmr: z.object({
      enabled: z.boolean().default(false).meta(meta({ description: 'Prefer varied results over near-copies.' })),
      lambda: z.number().min(0).max(1).default(0.7).meta(meta({ description: '1 = relevance only; lower = more variety.' })),
    }).prefault({}).meta(meta({ description: 'Prefer varied results over near-copies (1 = relevance only).' })),
  })
  .prefault({});

const KnowledgeBaseConfig = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, 'lowercase letters, digits, _ and -').meta(meta({ description: 'Name of the base; agents and knowledge_search refer to it.' })),
    description: z.string().default('').meta(meta({ description: 'Shown to the agent in the knowledge_search tool, so it knows when to look here.' })),
    sources: z.union([z.string().min(1), z.array(z.string().min(1))]).transform((v) => (Array.isArray(v) ? v : [v])).meta(meta({ description: 'Files and folders; relative paths start at the instance folder, ~ is home.' })),
    watch: z.boolean().default(false).meta(meta({ description: 'Re-index files as they change.' })),
    embedding_model: z.string().default('').meta(meta({ description: 'Embedding model id for this base; empty = the default one.' })),
    chunk_size: z.number().int().min(0).default(0).meta(meta({ description: '0 = memory.chunk_size.' })),
    chunk_overlap: z.number().int().min(-1).default(-1).meta(meta({ description: '-1 = memory.chunk_overlap.' })),
    extensions: z.array(z.string()).default([]).transform((xs) => xs.map((x) => (x.startsWith('.') ? x : `.${x}`).toLowerCase())).meta(meta({ description: 'Which files to index in folders; empty = common text and code types.' })),
    chunker: z.string().default('auto').meta(meta({ description: '`auto` (Markdown by heading, others as text), `markdown`, `text`, or one a plugin adds.' })),
    collection: z.string().regex(/^[A-Za-z0-9_.-]+$/).optional().meta(meta({ description: 'Name of its search collection (default kb_<id>). Each base needs its own.' })),
  })
  .superRefine((b, ctx) => {
    if (b.chunk_size > 0 && b.chunk_overlap >= b.chunk_size) ctx.addIssue({ code: 'custom', path: ['chunk_overlap'], message: `must be smaller than chunk_size (${b.chunk_size})` });
  });

export function registerMemorySchema(registry: Parameters<NonNullable<Feature['schema']>>[0]): void {
  registry.section(
    'knowledge',
    z
      .object({
        bases: z.array(KnowledgeBaseConfig).default([]).meta(meta({ description: 'Document sets the agent searches with knowledge_search, citing what it found.' })),
        top_k: z.number().int().min(1).max(20).default(5).meta(meta({ description: 'Passages a search returns.' })),
        max_file_mb: z.number().positive().default(10).meta(meta({ description: 'Larger files are skipped.' })),
      })
      .superRefine((k, ctx) => {
        const seen = new Set<string>();
        k.bases.forEach((b, i) => {
          if (seen.has(b.id)) ctx.addIssue({ code: 'custom', path: ['bases', i, 'id'], message: `id '${b.id}' is used twice` });
          seen.add(b.id);
        });
        // Each base needs its own collection, and `memory` is long-term memory's (spec 13 D16):
        // two bases in one collection would re-index over each other. The issue is always on an
        // explicit `collection:`, so dropping it falls back to the base's own `kb_<id>`.
        const owners = new Map<string, string>([[MEMORY_COLLECTION, 'long-term memory']]);
        for (const b of k.bases) if (!b.collection && !owners.has(`kb_${b.id}`)) owners.set(`kb_${b.id}`, `base '${b.id}'`);
        k.bases.forEach((b, i) => {
          if (!b.collection) return;
          const owner = owners.get(b.collection);
          if (owner && owner !== `base '${b.id}'`) ctx.addIssue({ code: 'custom', path: ['bases', i, 'collection'], message: `collection '${b.collection}' is already used by ${owner}` });
          else owners.set(b.collection, `base '${b.id}'`);
        });
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator' })),
  );
  registry.crossRef('knowledge-models', (config) => {
    const models = (config.models ?? []) as { id: string; kind?: string }[];
    const bases = ((config.knowledge ?? {}) as { bases?: { id: string; embedding_model?: string }[] }).bases ?? [];
    return bases.flatMap((b) => {
      if (!b.embedding_model) return [];
      const m = models.find((x) => x.id === b.embedding_model);
      if (!m) return [{ path: `knowledge.bases[${b.id}].embedding_model`, message: `model '${b.embedding_model}' is not registered under models:` }];
      if ((m.kind ?? 'chat') !== 'embedding') return [{ path: `knowledge.bases[${b.id}].embedding_model`, message: `model '${b.embedding_model}' is a ${m.kind ?? 'chat'} model, not kind: embedding` }];
      return [];
    });
  }, 'memory');
  registry.section(
    'memory',
    z
      .object({
        enabled: z.boolean().default(true).meta(meta({ description: 'Long-term memory: facts and conversation summaries, per user. Roles limit it with auth.roles.<role>.memory.' })),
        max_save_length: z.number().int().min(50).max(4000).default(500).meta(meta({ description: 'Longest fact kept, in characters.' })),
        auto_feed: z
          .object({
            top_k: z.number().int().min(0).max(20).default(3).meta(meta({ description: 'Memories offered to the agent with each message (0 = none).' })),
            min_score: z.number().min(0).max(1).default(0.3).meta(meta({ description: 'Memories that match less than this are not offered (0 to 1).' })),
            category: z.enum(['all', 'facts', 'history']).default('all').meta(meta({ description: 'Which memories are offered: `facts`, `history` (conversation summaries) or `all`.' })),
            all_facts_up_to: z.number().int().min(0).max(50).default(10).meta(meta({ description: 'While someone has at most this many facts, all are offered with each message, also those that do not match its words (0 = only matching ones).' })),
          })
          .prefault({}),
        facts: z
          .object({
            reconcile: z.enum(['similarity', 'llm', 'off']).default('similarity').meta(meta({ description: '`similarity`: a new fact that means nearly the same as a stored one replaces it. `llm`: the summarizer model decides (add, update, replace a contradicted fact, or keep); falls back to similarity if its answer is unusable. `off`: always add.' })),
            duplicate_threshold: z.number().min(0).max(1).default(0.92).meta(meta({ description: 'similarity: how alike two facts must be (0 to 1) for the new one to replace the old.' })),
            ask_first: z.boolean().default(false).meta(meta({ description: 'Ask the person before a lasting fact about them is saved. Facts are then not taken from conversation summaries either.' })),
          })
          .prefault({}),
        from_summaries: z
          .object({
            save_summary: z.boolean().default(true).meta(meta({ description: 'Keep each conversation summary as a searchable memory.' })),
            extract_facts: z.boolean().default(true).meta(meta({ description: 'Ask the summarizer model for lasting facts in each summary (never from outside content).' })),
          })
          .prefault({}),
        vector_store: z.string().default('sqlite').meta(meta({ impact: 'restart', description: 'Where vectors are kept: `sqlite` (in the instance database, SQLite or Postgres), or a kind a plugin adds.' })),
        pgvector: z.boolean().default(true).meta(meta({ impact: 'restart', description: 'With storage on Postgres and the pgvector extension: similarity search in the database (HNSW, approximate). false: exact search in the process.' })),
        chunk_size: z.number().int().min(50).max(20_000).default(500).meta(meta({ description: 'Characters per stored chunk of text.' })),
        chunk_overlap: z.number().int().min(0).default(50).meta(meta({ description: 'Characters repeated between neighbouring chunks; smaller than chunk_size.' })),
        retrieval: Retrieval,
      })
      .superRefine((m, ctx) => {
        if (m.chunk_overlap >= m.chunk_size) ctx.addIssue({ code: 'custom', path: ['chunk_overlap'], message: `must be smaller than chunk_size (${m.chunk_size})` });
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator' })),
  );
}

interface MemoryConfig {
  enabled: boolean;
  max_save_length: number;
  auto_feed: { top_k: number; min_score: number; category: 'all' | 'facts' | 'history'; all_facts_up_to: number };
  facts: { reconcile: 'similarity' | 'llm' | 'off'; duplicate_threshold: number; ask_first: boolean };
  from_summaries: { save_summary: boolean; extract_facts: boolean };
  vector_store: string;
  pgvector: boolean;
  chunk_size: number;
  chunk_overlap: number;
  retrieval: { mode: RagSettings['retrieval']['mode']; vector_weight: number; text_weight: number; candidate_multiplier: number; recency: { enabled: boolean; half_life_days: number }; mmr: { enabled: boolean; lambda: number } };
}

export function memorySettings(m: MemoryConfig): MemorySettings {
  return {
    enabled: m.enabled, maxSaveLength: m.max_save_length,
    autoFeed: { topK: m.auto_feed.top_k, minScore: m.auto_feed.min_score, category: m.auto_feed.category, allUpTo: m.auto_feed.all_facts_up_to },
    facts: { reconcile: m.facts.reconcile, duplicateThreshold: m.facts.duplicate_threshold, askFirst: m.facts.ask_first },
    fromSummaries: { saveSummary: m.from_summaries.save_summary, extractFacts: m.from_summaries.extract_facts },
  };
}

export function ragSettings(m: MemoryConfig): RagSettings {
  const r = m.retrieval;
  return {
    chunkSize: m.chunk_size, chunkOverlap: m.chunk_overlap,
    retrieval: {
      mode: r.mode, vectorWeight: r.vector_weight, textWeight: r.text_weight, candidateMultiplier: r.candidate_multiplier,
      recency: { enabled: r.recency.enabled, halfLifeDays: r.recency.half_life_days }, mmr: { enabled: r.mmr.enabled, lambda: r.mmr.lambda },
    },
  };
}

/**
 * Searchable text with vectors (spec 13 §4.7–4.10): the vector store, the retrieval engine
 * and their settings. Memory and knowledge bases build on `RAG`.
 */
interface KnowledgeConfig {
  bases: { id: string; description: string; sources: string[]; watch: boolean; embedding_model: string; chunk_size: number; chunk_overlap: number; extensions: string[]; chunker: string; collection?: string }[];
  top_k: number;
  max_file_mb: number;
}

export function knowledgeBases(k: KnowledgeConfig, baseDir: string): KnowledgeBase[] {
  return k.bases.map((b) => ({
    id: b.id, description: b.description, sources: b.sources.map((s) => resolveSource(s, baseDir)), watch: b.watch,
    ...(b.embedding_model ? { embeddingModel: b.embedding_model } : {}),
    chunkSize: b.chunk_size, chunkOverlap: b.chunk_overlap, extensions: b.extensions, chunker: b.chunker, collection: b.collection ?? `kb_${b.id}`,
  }));
}

export function memoryFeature(options: { baseDir?: string } = {}): Feature {
  return {
    name: 'memory',
    schema: registerMemorySchema,
    plugin: {
      name: 'memory',
      requires: ['llm'],
      setup(ctx) {
        const s = ctx.services;
        ctx.register(VECTOR_STORES, 'sqlite', (c) => new SqliteVectorStore(c.get(DB), () => c.get(CLOCK).now(), { pgvector: c.get(CONFIG).get<boolean>('memory.pgvector') !== false }));
        ctx.register(KB_LOADERS, 'text', textLoader);
        ctx.register(KB_CHUNKERS, 'text', plainChunker);
        ctx.register(KB_CHUNKERS, 'markdown', markdownChunker);
        const loaders = ctx.registry(KB_LOADERS);
        const chunkers = ctx.registry(KB_CHUNKERS);
        const stores = ctx.registry(VECTOR_STORES);
        s.provide(VECTOR_STORE, (c) => {
          const kind = c.get(CONFIG).get<string>('memory.vector_store');
          const factory = stores.get(kind);
          if (!factory) throw new Error(`no vector store of kind '${kind}' (known: ${stores.names().join(', ')})`);
          return factory(c);
        });
        s.provide(RAG, (c) => {
          const diagnostics = c.tryGet(DIAGNOSTICS);
          return new RagEngine({
            store: c.get(VECTOR_STORE), llm: c.get(LLM), clock: c.get(CLOCK), logger: ctx.logger,
            settings: () => ragSettings(c.get(CONFIG).get<MemoryConfig>('memory')),
            report: (component, problem) => {
              if (!diagnostics) return;
              if (problem) diagnostics.for(component).degraded(problem, { fix: { kind: 'config', path: 'models', hint: 'run `agento memory status`, then `agento memory reindex` (with the agent stopped) to re-embed with the configured model' } });
              else diagnostics.clear(component);
            },
          });
        });
        s.provide(MEMORY, (c) => {
          const config = c.get(CONFIG);
          return new MemoryService({
            rag: c.get(RAG), llm: c.get(LLM), clock: c.get(CLOCK), logger: ctx.logger,
            settings: () => memorySettings(config.get<MemoryConfig>('memory')),
            // Facts are pulled out by the summarizer's model when one is set, else the agent's.
            factModel: () => {
              const id = config.get<Record<string, string> | undefined>('positions')?.summarizer;
              return id ? { id } : { position: 'agent' };
            },
          });
        });
        s.provide(KNOWLEDGE, (c) => {
          const diagnostics = c.tryGet(DIAGNOSTICS);
          const baseDir = options.baseDir ?? process.cwd();
          return new KnowledgeService({
            rag: c.get(RAG), db: c.get(DB), logger: ctx.logger, now: () => c.get(CLOCK).now(), loaders, chunkers, baseDir,
            settings: () => {
              const k = c.get(CONFIG).get<KnowledgeConfig>('knowledge');
              return { bases: knowledgeBases(k, baseDir), topK: k.top_k, maxFileBytes: Math.round(k.max_file_mb * 1024 * 1024) };
            },
            report: (component, problem) => {
              if (!diagnostics) return;
              if (problem) diagnostics.for(component).degraded(problem, { fix: { kind: 'config', path: 'knowledge.bases', hint: 'check the base\'s sources and files' } });
              else diagnostics.clear(component);
            },
          });
        });
        // Bases sync in the background at start and whenever their configuration changes.
        // Erasure reaches memory: a user's records, a conversation's summaries.
        ctx.register(HOUSEKEEPERS, 'memory', {
          eraseUser: async (userId) => (s.has(DB) ? s.get(MEMORY).eraseUser(userId) : 0),
          eraseSession: async (sessionId) => (s.has(DB) ? s.get(MEMORY).eraseSession(sessionId) : 0),
        });
        ctx.onStart(() => {
          if (!s.has(DB)) return;
          const kb = s.get(KNOWLEDGE);
          const run = () => void kb.configure().catch((err: unknown) => ctx.logger.warn('knowledge sync failed', { error: String(err) }));
          run();
          s.get(CONFIG).subscribe('knowledge', run);
          // What was remembered while the embedding model did not answer, or before there was one.
          void s.get(RAG).fill(MEMORY_COLLECTION);
        });
        ctx.onStop(async () => {
          if (!s.has(DB)) return;
          s.get(KNOWLEDGE).stopWatching();
          await s.get(RAG).close();
        });
        ctx.onCheck(() => {
          if (!s.has(DB)) {
            ctx.diagnostics.failed('memory and knowledge need the database, which is unavailable');
            return;
          }
          const identity = s.get(LLM).embeddingIdentity();
          if (identity) ctx.diagnostics.ok(`search by meaning and words (embedding model '${identity.modelId}': ${identity.provider}/${identity.model})`);
          else ctx.diagnostics.ok('search by words only: add a model with kind: embedding to search by meaning');
        });
      },
    },
  };
}
