# 07 — Memory and knowledge

Status: **BUILT** (design; ADRs override it) · Replaces: spec 13 structure · Answers decision **N5**.

## 1. Services

| Service | Responsibility |
|---|---|
| `MemoryService` | per-user/session/shared facts: save, reconcile, list, forget, search, auto-feed; **the single place** role memory mode, trust and scope are enforced (spec 13 note 6) |
| `KnowledgeService` | knowledge bases: sources, ingest, sync/watch, reindex, search with citations |
| `HistorySearch` | search over the session archive (FTS5 / Postgres FTS) |
| `EmbeddingGateway` | `LlmGateway.embed` with collection stamps (§06 §6) |
| `VectorStore` (plugin seam) | `sqlite-vec` default; `pgvector` with Postgres; `lancedb` optional |

## 2. One record model

```ts
interface MemoryRecord {
  id: string;                       // deterministic hash for idempotent re-ingest
  kind: 'fact' | 'note' | 'chunk' | 'summary';   // note: one conversation only (ADR 0043)
  text: string;
  owner: { userId?: UserId; sessionId?: SessionId; kbId?: string };
  visibility: 'private' | 'shared' | 'global';
  meta: Record<string, string | number | boolean>;
  createdAt: number; updatedAt: number;
  stamp?: { embeddingModel: string; dims: number };
}
```

The Python `jsonl`, `sqlite` and `rag` backends collapse into one store with a pluggable
**scorer**: `keyword` (BM25 via FTS5), `vector`, `hybrid` (spec 13 note 2). "No embedding
model configured" = keyword mode, not an error (owner principle: never pick a backend).

## 3. Retrieval

Hybrid scoring as specified in spec 13 (kept exactly; becomes a golden test):
candidates = top `k×4` from each of vector and BM25 → normalised weighted sum
(0.7 vector / 0.3 keyword) → recency decay (30-day half-life) → MMR (λ 0.7) →
near-duplicate drop (cosine ≥ 0.92) → top k. Filters use a typed AST (`eq/in/and/or/not`)
translated per store, with an in-memory reference evaluator for stores that lack native
filtering.

## 4. Policy (enforced in MemoryService)

| Role memory mode | read | write (tools, summarizer, extraction) |
|---|---|---|
| `private` | own + shared + global | own |
| `read_only` | own + shared + global | none (incl. summarizer — D-SUMMARY-MEMORY) |
| `none` | none | none |

Untrusted turns: no owner memory read, no writes (owner principle P16). Auto-feed runs in
`buildContext` and goes into `<turn_context>`, never into the system prompt.

## 5. Knowledge bases

```yaml
knowledge:
  - id: product_docs
    sources: [ { type: dir, path: ./docs, include: ["**/*.md"] }, { type: url, url: https://… } ]
    embedding: embed                      # model id; per-KB allowed
    chunker: { type: markdown, size: 800, overlap: 120 }   # validated: overlap < size (spec 13 defect)
    watch: true
```

Loaders and chunkers are plugin registries (`kbLoader`): text, markdown, code built in;
pdf/docx/html as optional packages. Ingest/sync/reindex run as JobQueue jobs with progress
in Diagnostics and HTTP (`/api/v2/knowledge/{id}` status/sync/reindex — spec 13 Q10).
Search returns citations `{kbId, source, chunkId, score, snippet}`.

## 6. Local embeddings (optional package)

`@oneagento/memory-local-embeddings`: transformers.js (`Xenova/all-MiniLM-L6-v2` default) in a
worker thread. Not in the slim image. A parity test compares vectors with the Python
default before existing collections are declared compatible; otherwise reindex.

## 7. Migration of existing data (if D-MIG = migrate)

`tools/python-export` dumps Chroma collections (`id, text, metadata, vector, stamp`) and the
lexical stores to JSONL; `agento migrate import` loads them. Fallback: import text + metadata
and reindex.
