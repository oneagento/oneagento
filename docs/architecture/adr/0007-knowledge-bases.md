# ADR 0007 — Knowledge bases (P4-04)

Date: 2026-11-27 · Status: **Accepted** (within the freedom granted in ADR 0001)

## Decisions

1. **Config stays close to Python** (`knowledge.bases[]` with `id`, `description`, `sources`,
   `watch`, `embedding_model`, `chunk_size`, `chunk_overlap`, `extensions`, plus `chunker`),
   sources being file and folder paths. Architecture 07's typed sources (`{type: url}`) are not
   built: no caller yet; a URL loader can come as a source type later without changing
   existing configs.
2. **Same store as memory.** Each base is the collection `kb_<id>` in the retrieval engine
   (ADR 0005), with its own embedding model and stamp; the file manifest is a table of the
   instance database (`kb_files`), not a separate file.
3. **Loaders and chunkers are registries** (`KB_LOADERS`, `KB_CHUNKERS`). Built in: a text
   loader for common text and code types, the spec's text chunker, and a Markdown chunker by
   heading that records the section path (spec 13 D14). PDF, DOCX and HTML loaders are plugins.
4. **Watching uses Node's own recursive `fs.watch`** (no chokidar dependency): edits are
   debounced 2 s per file, deletions apply at once. Where watching fails, the base says so in
   diagnostics and still syncs at start and on config change.
5. **Syncs never fail anything.** Per-file problems and missing sources are counted and shown
   as `knowledge:<id>` diagnostics; a base that fails to search is skipped.
6. **Passages are outside data.** `knowledge_search` returns them as untrusted data parts
   (fenced for the model) with the instruction to cite `[n]`; documents can inform an answer
   but are never read as instructions (spec 13 D17).
7. **Operator surfaces over HTTP**: status (with `syncing`), sync as an operation, and a search
   that shows what the agent would find. The routes are always present and answer 503 without
   the memory feature, so the API document does not depend on which features run.
