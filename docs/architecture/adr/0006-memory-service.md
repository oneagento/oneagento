# ADR 0006 — Memory service (P4-03)

Date: 2026-11-27 · Status: **Accepted** (within the freedom granted in ADR 0001)

## Context

Python had three memory backends (JSONL, SQLite, RAG) with different scoring, ownership
checks repeated in each tool, the auto-feed and the summarizer, and gaps between them
(spec 13 D2, D8, D11–D13, D18, D20). Architecture 07 asks for one record model and one place
that enforces policy.

## Decisions

1. **One store, one collection.** Facts and conversation summaries are records of the `memory`
   collection in the retrieval engine (ADR 0005), tagged `kind`, `user_id`, `session_id`,
   `shared`. With an embedding model memory searches by meaning and words; without one, by
   words. The JSONL and SQLite lexical backends are not ported (parity waivers).
2. **`MemoryService` is the only place that decides.** Role memory mode (`private` reads and
   writes, `read_only` reads, `none` neither), trust (an untrusted turn gets no owner memory),
   ownership (one rule for list and forget) are checked there; tools, auto-feed and the
   summary hook only translate. There is no `scope: global` and no caller without a user.
3. **Word-only hits are scored by the share of query words they contain** (whole words), as
   Python's lexical memory did, because BM25 normalised as `bm25/(bm25+1)` is tiny in a small
   personal memory and would make `auto_feed.min_score` meaningless.
4. **Auto-feed goes into `<turn_context>`** of the stored user message (so later calls send the
   same bytes), each line marked `[fact]` or `[history]`; it fails open. While someone has at most
   `auto_feed.all_facts_up_to` facts (10), all of them go along (2026-12-25): neither words nor, reliably,
   vectors connect "which snack should I pack?" with "I am allergic to peanuts".
5. **Facts from summaries, off the turn's path.** After a compaction the summary is kept as a
   `history` record and the summarizer model (`positions.summarizer`, else the agent's) is
   asked for lasting facts, in the background, with the rules of whoever the turn ran for (a
   requested compaction carries the requester). Skipped entirely when the summarized part held
   outside content, so a web page or file can never become a "fact" about the user.
6. **Reconcile by meaning only.** A new fact whose vector similarity to one of the same user's
   facts is at least `facts.duplicate_threshold` (0.92) replaces it, keeping its creation time;
   identical text is left alone; shared words alone never replace. The LLM reconcile mode is
   not built yet (issue #25).
7. **History search** uses an FTS5 table over user and assistant text, kept in step by
   triggers (cascade deletes included), one user's messages only; queries are reduced to
   words, so FTS syntax cannot fail a search (D18 fixed: there is no "no user" case).
8. **Erasure:** `MemoryService.eraseUser()` removes everything stored for a user (D20).
