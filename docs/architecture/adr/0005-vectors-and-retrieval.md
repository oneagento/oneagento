# ADR 0005 — Vector storage, embeddings and retrieval (P4-02)

Date: 2026-11-27 · Status: **Accepted** (within the freedom granted in ADR 0001)

## Context

Python kept vectors in an in-process Chroma database, a BM25 index in a separate SQLite
file (with "drift repair" when the two disagreed), and a separate embedding registry. There
is no in-process Chroma for Node. Architecture 07 names `sqlite-vec` as the default store
behind a `VectorStore` seam and asks for one record model where "no embedding model" means
keyword search, not an error.

## Decisions

1. **Default store: vectors as float32 blobs in the instance database, exact cosine in
   JavaScript.** Measured: ~40 ms to scan 50,000 vectors of 768 dimensions on a laptop.
   `sqlite-vec`'s default `vec0` table is also an exact scan, so it would buy little while
   adding a native binary per platform (Docker image, macOS signing). The `VectorStore`
   interface (`@oneagento/store`) and the `VECTOR_STORES` registry kind (`@oneagento/memory`) keep
   `sqlite-vec`, pgvector or LanceDB one plugin away for large knowledge bases.
   `memory.vector_store` picks the kind.
2. **Vectors and keyword index in one place and one transaction.** Items, their FTS5 entry
   and the collection stamp live in the same database (`vec_items`, `vec_fts`,
   `vec_collections`, migration 0012) and change together, so Python's keyword-index drift
   repair (MEM-094) is not needed.
3. **Filters are a typed AST** (`Where`: and/or/eq/ne/gt/gte/lt/lte/in/nin) with a reference
   evaluator (`matches`). The SQLite store translates it to SQL over the JSON metadata; a test
   pins that both agree, including comparisons on missing fields (always false).
4. **Embeddings live in the LLM gateway.** Embedding models are entries of the one `models`
   registry with `kind: embedding` (no separate `embedding_models` registry), chosen by id,
   `positions.embedding`, or the first embedding model. Parameters `dimensions`,
   `query_prefix`, `document_prefix`, `batch_size`. Transient failures are retried; there is
   never a fallback model (MEM-103).
5. **Retrieval formulas kept exactly** (MEM-079..086), pinned by a golden test: candidate
   pool `top_k × 4`, `vector = clamp(cosine, 0, 1)`, `text = bm25 / (bm25 + 1)`, fused
   `(0.7·vector + 0.3·text) / 1.0`, optional recency half-life and MMR. Architecture 07 also
   listed a near-duplicate drop at cosine 0.92; that belongs to fact reconcile (MEM-062,
   P4-03), not to every search, so it is not applied here.
6. **Stamps and the mismatch rule as in Python** (MEM-078): a collection written by another
   model reads as empty with a diagnostic (`rag_index:<collection>`) and refuses writes until
   `agento memory reindex`, which builds the new collection aside and swaps it in (record
   times kept). Without an embedding model, text is stored without vectors and searched by
   words; `memory status` says when a collection would gain from a reindex.
7. **Chunk ids stay compatible with Python.** The id hashes a Python-style `json.dumps(…,
   sort_keys=True)`, reproduced byte for byte and tested against Python's own output, so
   re-ingesting data that came from the Python version does not duplicate it.
8. **The chunker refuses `overlap ≥ size`** (it looped forever in Python, D10), both in the
   function and in config validation.

## Consequences

- Very large corpora (hundreds of thousands of chunks) want an indexed store plugin; the
  default is sized for personal memory and ordinary knowledge bases.
- Importing Python's Chroma data (decision D-MIG) can write straight into `vec_items` with the
  original ids and vectors.

## Addendum 2026-11-27 — no in-process embedder (P4-05 dropped, owner decision)

The planned `@oneagento/memory-local-embeddings` package (transformers.js on onnxruntime-node,
~300 MB of native binaries plus a model download) is not built. Local, offline embeddings come
from a local **Ollama** embedding model (for example `nomic-embed-text`: a `models[]` entry with
`provider: <an ollama provider>` and `kind: embedding`), which needs nothing new in this
repository. Where no Ollama runs, OpenRouter's free NVIDIA models work: checked live on
2026-11-27, `nvidia/nemotron-3.5-embed-1b:free` (2,048 dimensions) and
`nvidia/nemotron-3.5-embed-8b:free` (4,096); `nvidia/nemotron-3-embed-1b:free` is retired
(HTTP 410 since 2026-11-23). Parity TST-0920 and TST-0930 (the Python ONNX embedder) are
waived on this decision. `packages/cli/scripts/embed-check.ts` checks any provider's
embedding models.

## Addendum 2026-12-27 — when the embedding model does not answer

Before, a failing embedding model kept documents out of the index altogether and made searches come back empty, so the agent
told people that their documents did not cover a question.

1. **Text is always stored.** Without vectors for now; `RagEngine.fill` adds them at the next sync or start, and by itself
   after 1, 2, 4 … 15 minutes. It only updates records that still exist, so nothing deleted comes back. This also gives vectors
   to what was stored before an embedding model was configured.
2. **Search falls back to words**, also for a collection written by another model (this changes decision 6 for reading;
   writing to it is still refused until a reindex).
3. **A model that failed is left alone for 30 seconds**, and a query waits 20 seconds at most for its vector. When a batch
   fails, a short test text tells a model that is down from a text it refuses; only that text then stays without a vector.
4. **The agent is told.** `KnowledgeService.find` returns notices next to the hits: `words_only`, `indexing`, `unread`,
   `failed`. `knowledge_search` and `memory_search` put them in words, without the error text, which may reach a visitor.
