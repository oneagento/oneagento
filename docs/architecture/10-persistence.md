# 10 — Persistence, blobs, jobs

Status: **BUILT** (design; ADRs override it) · Principles: P10 · Replaces: spec 09 structure · Answers decision **N4**.

## 1. One database, versioned migrations

- Kysely query builder; dialects: `better-sqlite3` (default; WAL; one file
  `<instance>/data/agento.db`) and `pg` (option, `storage.dsn`). Same schema definition,
  per-dialect migration files where they differ (FTS5 vs tsvector, sqlite-vec vs pgvector).
  As built (ADR 0030): Node's built-in `node:sqlite` and `pg`; one migration set with a schema
  plugin for Postgres types; FTS as tsvector tables with FTS5-equal BM25 scores.
- Migrations table, forward-only, run at boot before any service starts; plugins contribute
  their own migrations (namespaced).
- `PRAGMA foreign_keys=ON` on every connection; `ON DELETE CASCADE` for session-owned rows.
- Timestamps: INTEGER epoch milliseconds everywhere (spec 09 note 9).
- Replaces 7 SQLite files + JSON side files (spec 09 §6.6). Credentials live in the same DB
  (decision N4 — Python plan kept them separate; one DB simplifies backup; encryption at
  rest for token columns).

## 2. Tables (logical)

| Aggregate | Tables |
|---|---|
| identity | `users`, `identities(surface, platform_ref → user_id)`, `link_codes` |
| sessions | `sessions`, `session_channels` (attachments), `session_leases` (multi-replica, later) |
| conversation | `messages(id, session_id, turn_id, seq, role, parts JSON, meta JSON, created_at)`, `message_revisions` (patched tool results), `messages_fts` |
| turns | `turns(id, session_id, trigger_kind, trust, status, started_at, completed_at, usage JSON, ledger JSON)` |
| inbox | `inbox(id, session_id, command JSON, idempotency_key, received_at, processed_at)` |
| events | `events(id, session_id, seq, type, payload JSON, ts)` (retention by count+age) |
| context | `compaction_state(session_id, summary_msg_id, kept_from_seq, facts JSON)` |
| tools | `pending_tool_calls`, `shell_tasks` (if D-SHELL-PERSIST) |
| jobs | `jobs(id, kind, key, run_at, recurrence, tz, payload, status, lease_until, attempts, last_error, idempotency_key)` |
| triggers/notify | `notifications`, `notification_deliveries(notification_id, sink, status, error)`, `heartbeat_notes` |
| config | `config_overrides(path, value, baseline, actor, created_at)` |
| auth | `api_keys`, `devices`, `pairing_codes`, `a2a_clients`, `a2a_tokens`, `oauth_tokens`, `security_events` |
| network | `peers`, `contacts`, `rosters` |
| media | `media(id, owner_user_id, session_id, mime, size, sha256, blob_key, created_at, expires_at)` |
| models | `model_limits` |
| usage | `usage_daily(user_id, day, input_tokens, output_tokens, turns)`: the daily usage ledger (#86). No foreign keys, so deleting a conversation never gives its tokens back. |
| memory | `memory_records`, `memory_fts`, vectors (`vec0` virtual table or pgvector), `kb_sources`, `kb_manifest` |

## 3. Repositories

Per-aggregate repositories with narrow interfaces (no 57-method god interface; the Python
`engine/repos` wrappers are dropped — spec 09 note 7). Every query that a caller can reach is
scoped by `userId`/`tenantId` inside the repository. `withTransaction(fn)` for unit-of-work;
turn rows, message rows and their events are written in one transaction.

`completeTurn` adds the turn's tokens to `usage_daily` in the same transaction (#86). The tokens
go to the user the turn ran as (`runTurn` passes the principal's user; compaction turns go to the
conversation's owner). They are added once: completing a finished turn again adds nothing, and a
turn whose conversation was deleted while it ran still counts. `tokensUsedSince(user, since)`
reads this ledger from the UTC day of `since`. That is the per-user daily allowance
(`auth.roles.<role>.tokens_per_day`), checked at ingress and before every model call. Migration
0028 fills it from the turns already stored. `engine.max_tokens_per_session` still sums the
conversation's own turns. A sub-agent job's token tally is kept on the parent's waiting `child`
call (`pending_tool_calls.used_input_tokens/used_output_tokens`).

## 4. BlobStore

Interface `put/get/delete/stat/signedUrl`; `local` (default `<instance>/data/media`) and
`s3` (plugin). MediaService enforces size limits, per-user quotas (`media.quota_mb_per_user`, received files only), allowed types, retention,
deletion on session erase, safe `Content-Type` + `X-Content-Type-Options: nosniff` +
`Content-Disposition` for non-image types (fixes stored-XSS risk, spec 09 note 4).

## 5. JobQueue

Lease-based durable queue in the main DB: `pending → leased → done | failed | dead`, lease
expiry, bounded retries with backoff, idempotency keys, fire times on a grid. Consumers:
TriggerDispatcher (schedules, heartbeat, sleep wakes, approval expiry), KnowledgeService
(ingest/reindex), Housekeeping (retention, sweeps), MediaService (GC). At-least-once;
handlers must be idempotent or record "may have run" (decision D-DELIVERY).

## 6. Retention and erasure

Retention policy per profile (`retention: {messages, events, media, logs, heartbeat}`);
`eraseSession(id)` and `eraseUser(id)` delete rows, blobs, logs, memory records — required for
public-chatbot deployments (spec 09 note 6).

## 7. Backups

`agento backup` (SQLite online backup API + media tarball) and `agento restore`; Postgres
deployments use their own tooling.

## 8. Python data import (if D-MIG = migrate)

`agento migrate import --from <python instance root>`: reads `engine.db` (converts `lc_json`
to `Message.parts`, normalises timestamps), legacy `sessions.db`, scheduler/auth/pairing DBs,
memory stores (via `tools/python-export` for Chroma), media files, `config.yaml` +
`runtime_overlay.json` → `agento.yaml` + overrides, single agent key (canonical path decision
D-KEY). Dry-run report first. Built in P8-01: see ADR 0028 (config files are P8-02).
