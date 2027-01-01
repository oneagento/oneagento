# ADR 0030 — Postgres and the scale seams (P8-03)

Date: 2026-12-21 · Status: **Accepted** (steps 1–4 built)

## Context

- **Decisions.** D-PG makes Postgres a first-class store, with the dialect and tests in Phase 8.
  D-BUS keeps the bus in-process behind an interface, with a Redis plugin later.
- **Architecture.**
  - 10 §1: one schema and per-dialect migrations where they differ (FTS5 vs tsvector).
  - 13 §5: Postgres store, Redis bus + limiter + locks (`@oneagento/bus-redis`), and session leases
    for actor ownership; v1 ships only the seams.
- **Spec.** 09 notes the risk that FTS ranking and snippet syntax differ between SQLite and
  Postgres. 17 ISS-028 and ISS-115: in-memory security state, and single-process assumptions,
  are wrong under replicas.

The store already used Kysely's async API everywhere. A survey found the SQLite-only SQL almost
entirely in `@oneagento/store`:
- two FTS5 migrations;
- the vector store's word search and metadata filter (`json_extract`);
- `INSERT OR REPLACE`;
- two-argument `max()`;
- `LIMIT -1`.

Other packages use portable Kysely.

## Step 1 — Postgres store (built)

1. **The DSN.**
   - `storage.dsn: postgres://user:${secret:PG_PASSWORD}@host:5432/db` selects Postgres (`pg`
     pool, Kysely's Postgres dialect). `${secret:…}` references are resolved at start, and the
     password is added to the log redactor.
   - `?schema=name` puts every table in that schema, created if needed.
   - `storage.pool_max` sizes the pool (default 10).
   - `dialectOf(db)` tells raw SQL which database it is talking to, and also works on a
     transaction handle.
   - Diagnostics say `store  Postgres; ready`.
2. **One set of migrations.** `PostgresSchemaPlugin` rewrites `CREATE`/`ALTER TABLE` as they are
   built:
   - `integer` → `bigint` (epoch milliseconds overflow 32 bits);
   - `blob` → `bytea`, `real` → `double precision`;
   - `autoIncrement` → an identity column.

   Only the two FTS migrations have a Postgres branch.
3. **Same rows on both.**
   - `int8`/`numeric` come back as numbers and `bytea` as `Uint8Array`.
   - Values bind as the SQLite adapter binds them (booleans 0/1, objects as JSON text).

   So repositories and their callers did not change.
4. **Word search.**
   - `vec_fts` and `messages_fts` are ordinary tables with a generated `tsvector` and a GIN index.
     So writes and deletes are the same SQL on both, and only the search differs.
   - `agento_fts(text)` uses the `simple` configuration (no stemming, like FTS5's `unicode61`).
     It removes accents with `unaccent` when the extension can be created; otherwise accents stay.
     (Step 2 fixed how it is created: see "Extensions" there, #69.)
   - One PL/pgSQL trigger keeps `messages_fts` in step, like SQLite's three triggers.
   - Message search uses `ts_rank` for order and `ts_headline` for the `[…]` snippet.
5. **The same BM25 numbers.**
   - Memory turns a keyword score into `bm25 / (bm25 + 1)` and compares it with thresholds such as
     `auto_feed.min_score`, so `ts_rank`'s scale (about 0.06) would have hidden keyword-only
     memory on Postgres.
   - The vector store therefore computes FTS5's own BM25 (k1 1.2, b 0.75, FTS5's IDF with its
     floor), with statistics over the whole table as FTS5 does. It uses a stored word count
     (`ntok`) and term counts from the `tsvector`. `ts_rank` only picks the candidates.
   - A test checks the store's score against the formula on both databases, to 9 decimal places.
6. **Metadata filters.** These are jsonb comparisons that follow `matches()`: an ordering needs
   both sides of one type, and booleans are compared as JSON.
7. **Concurrency SQLite hid.** Postgres runs transactions truly in parallel, which showed:
   - **Job leasing:** two replicas could take the same due job. It now uses
     `FOR UPDATE SKIP LOCKED`.
   - **Keyed enqueue:** a concurrent enqueue of the same `key` returns the live job, instead of
     failing on `jobs_live_key`.
   - **Alerts:** a second "continue" on an alert at the same moment returns the same incident
     conversation, instead of failing on its id. (Step 2 closed a remaining gap, where it could
     deliver the alert twice: #71.)
   - **Heartbeat archive:** the history conversation is created safely by two archives at once.
8. **Migrator speed.** Kysely's migrator read every column of every table in every schema before
   each step. That took 2 s per run on a server with many schemas. A scoped introspector lists
   only the current schema's tables, and a run now takes about 120 ms.
9. **Tests.**
   - `AGENTO_TEST_PG=<dsn>` makes `testDsn()` (testkit) give every test a fresh schema. All 28
     database-backed suites switched to it, and the whole suite passes on both databases
     (1083 tests).
   - CI has a `postgres` job: `pgvector/pgvector:pg17` as a service, running `npx vitest run`.
   - `loop.test`'s hanging-tool test now waits for the tool to start, rather than a fixed 10 ms.

**Live:** a scratch instance on Postgres. `doctor` reported `Postgres; migrated (26 applied)`.
`agento task` answered with a free model. The conversation, the turn and both indexed messages
were in Postgres, and the password appeared in no log.

## Step 2 — pgvector (built)

1. **Optional, found by itself.**
   - At every start, `migrate()` brings pgvector in when the server has it:
     - the extension, if this user may create it;
     - an `embedding` column on `vec_items`, filled from the blobs, 500 rows per statement;
     - an HNSW index for each dimension count in use.
   - This is not a numbered migration, so installing pgvector later works with a restart.
   - It is safe from several replicas at once (an advisory lock per schema).
   - The report says `ready`, `not_installed` or `not_allowed`. Doctor shows it as the `vectors`
     line. `not_allowed` comes with the statement a superuser should run.
2. **The blob stays the record.** Every vector is still written as its float32 blob. When the
   column exists, the same vector is also written to `embedding`. So `vectors()`, re-indexing
   and the exact search work unchanged, and `memory.pgvector: false` (restart) switches back to
   exact search in the process.
3. **One index per dimension count.** Collections may use different embedding models. Each
   dimension count `n` gets a partial expression index, as pgvector's docs advise:
   `((embedding::vector(n)) vector_cosine_ops) WHERE dims = n`.
   - Over 2,000 dimensions (pgvector's limit for `vector`) and up to 4,000, the index uses
     `halfvec(n)`, and the query orders by the same half-precision expression. The cosine
     reported is always the full-precision one.
   - Wider vectors (such as the 4,096 of the free NVIDIA 8b model) are searched in the database
     without an index. Doctor says so.
4. **The query.**
   - The cast and `dims = n` are written as literals, so the planner can match the partial
     index. Only rows with the query's dimension count can match (the blob search would compare
     vectors of different lengths).
   - `hnsw.ef_search` is raised to twice `topK` (at most 1,000). On pgvector 0.8+,
     `hnsw.iterative_scan = strict_order` keeps scanning when filters drop rows, so a narrow
     filter still fills `topK`.
   - All-zero vectors never match: pgvector's cosine index leaves them out, so the query
     excludes them on every plan. A zero query vector goes to the exact search.
5. **Building indexes.**
   - A new dimension count gets its index at its first write, while it is nearly empty.
     The importer writes through the store, so its index grows with the import.
   - At start, a missing index is built only when its dimension count has at most 5,000 rows.
     That takes seconds: 2,200 rows of 768 dimensions in 1.5 s, and 10,000 in 10 s, with the
     default 64 MB `maintenance_work_mem`.
   - A larger set (pgvector installed after a big import) is left to the operator. Doctor
     reports it as degraded and gives `DROP INDEX CONCURRENTLY IF EXISTS …; CREATE INDEX
     CONCURRENTLY …`. The search works unindexed in the meantime.
6. **Extensions (fix, #69).**
   - A failed `CREATE EXTENSION` aborted the migration's transaction: the error was caught, but
     the next statement failed. So a database user without CREATE on the database could not
     migrate at all. `tryPg()` now runs such statements under a savepoint.
   - Without a schema, an extension went into the current schema, which may be one instance's
     `?schema=`. Dropping that schema would then cascade to every instance. `createExtension()`
     now installs into `public` when it can.
   - An extension already living elsewhere is used where it is: every reference is qualified
     with its schema.

**Measured** (pgvector 1.0.0 in Colima, 4 CPUs; 50,000 vectors of 768 dimensions in 5
collections):
- The index build took 4 minutes.
- For one collection (10,000 rows), the planner chose the primary key and an exact sort in the
  database (87 ms) over HNSW (31 ms when forced). That is pgvector's cost model. It still
  avoids sending every vector to the process.
- Without the collection condition, it takes the index.
- Tests check that the store's exact query shape can use the index, for both `vector` and
  `halfvec` (plans read with the competing primary key dropped in a rolled-back transaction).

**Tests** (`pgvector.test.ts`; they run on any Postgres, and the pgvector ones only when the
server has it, as CI does):
- the same neighbours as the exact search, with and without filters;
- a narrow filter fills `topK`;
- backfill on restart, and rebuilding a missing index;
- doctor's statements run as given;
- halfvec at 2,048 dimensions, and no index at 4,096;
- replace, delete and rename keep the column in step;
- the savepoint.

The other runs:
- A role without CREATE on the database migrates (it failed before the fix).
- A role that may not create pgvector gets `not_allowed`. After a superuser installs it, a
  restart gives `ready` with the old vectors backfilled.
- Postgres 18 without pgvector gives `not_installed`.

**Live:**
- `doctor` on a scratch instance against the container showed `vectors pgvector`.
- Through the real app wiring, 200 vectors of 3,072 dimensions:
  - their halfvec index was built;
  - the nearest one came back at cosine 0.9988 in 7 ms;
  - `memory.pgvector: false` gave exact search.
- A run with a real embedding model was not possible that day. Both free OpenRouter embedding
  models answered "DEGRADED function cannot be invoked", and Ollama Cloud has no embedding
  models (#70).

## Step 3 — Shared events, rate limits and locks (built)

1. **The seams (`@oneagento/kernel`, `@oneagento/engine`).**
   - `RateLimiter`: `allow` and `blocked` (key, limit, now, window), now async. Every caller
     awaits it: messages, HTTP requests per address, visitor tokens, pairing attempts, and A2A
     registrations (one-hour window).
   - `Locks`: `tryAcquire(name)` returns a `HeldLock` or undefined. It never waits, and throws
     when the backend cannot be reached.
     - A `HeldLock` has `release()` and a `lost` signal. `lost` fires when the lock can no
       longer be vouched for; work under it must stop.
     - A process asking again for a lock it holds gets undefined.
   - `BusTransport`: `send(event)` and `listen(receive)`. `EventBus.connect(transport)` sends
     what this process publishes, and delivers what others publish.
   - Tokens: `RATE_LIMITER`, `LOCKS` (kernel) and `BUS_TRANSPORT` (engine). The app provides
     the defaults and a plugin may replace them. Consumers resolve them lazily
     (`sharedLimiter(services)`), so a replacement made in a later plugin's setup is used.
2. **Which listeners get remote events.**
   - Per-session subscribers (SSE stream, v1 socket) always get them.
   - `subscribeAll` gets only this process's own events unless it asks for
     `{ remote: true }`.
     - Remote: the WebSocket server, which shows any conversation to its clients, and the
       `session.closed` clean-ups (shell sessions, the A2A client), which are idempotent.
     - Local only (the default): listeners that act on events, such as channel replies, alerts,
       logs, sub-agent waits and P2P. Otherwise every replica would act on each event.
3. **Defaults.**
   - Rate limits and events: in memory.
   - Locks:
     - on SQLite, in memory, since one process per instance folder is already enforced by the
       instance lock;
     - on Postgres, `PgAdvisoryLocks`.
   - `PgAdvisoryLocks`:
     - session advisory locks on one connection of their own (`application_name=agento-locks`),
       outside the pool, opened at the first `tryAcquire`;
     - the key is `(hashtext('agento:locks:<schema>'), hashtext(name))`, so instances on other
       schemas do not contend;
     - a lost connection or a failed check (every 10 s while locks are held) marks every lock
       lost. Postgres frees them when the backend goes.
   - Doctor and the startup report have a `coordination` line, e.g. `events and rate limits in
     this process; locks in Postgres`.
4. **`@oneagento/bus-redis`** (optional plugin, `plugins/bus-redis`, client `@redis/client` 6).
   - Settings:
     - `redis.url` may hold `${secret:…}`, and its password goes to the redactor;
     - `redis.prefix` starts every key and channel;
     - `redis.events`, `redis.rate_limits` and `redis.locks` choose what is shared (all on);
     - `redis.lock_ttl_seconds` (default 30).
     - Changes apply on restart.
   - Rate limits: one Lua script on a sorted set per key and window. It drops old hits, counts,
     and records when the attempt fits, so `allow` is atomic across replicas.
   - Locks:
     - `SET NX PX` with a random token, renewed at a third of the TTL by a compare-and-expire
       script;
     - release is compare-and-delete;
     - a refused renewal, or none confirmed before the TTL, fires `lost`;
     - one Redis server only (no Redlock).
   - Events: pub/sub on `<prefix>:events`, each message `{o: origin, e: event}`. A process
     drops its own messages.
     - Delivery is at most once, to replicas connected now. Stored events stay in the database,
       so a client that missed some catches up by `seq`, as after a reconnect.
     - Pub/sub, not streams: replay is the database's job.
   - When Redis is unreachable:
     - Commands fail fast (no offline queue, 2 s per command). The client reconnects with
       backoff of up to 5 s, and node-redis resubscribes.
     - Rate limits fall back to counting in this process.
     - Events not sent are counted.
     - Locks throw.
     - The plugin's health line turns degraded, with a log line at most once a minute. It
       clears when Redis is back.
     - Start waits at most 3 s for Redis, then carries on degraded. When Redis is up, start
       returns only once the replica is subscribed, so an event published right after is not
       missed (CI caught this race; it never showed locally).
   - Clocks: limit windows use each replica's clock, so replicas need NTP.
5. **Tests.**
   - Shared suites in `@oneagento/testkit`: `rateLimiterConformance` and `locksConformance`. They
     run on memory, Postgres advisory locks and Redis.
   - Postgres: other schemas do not contend; a killed lock connection marks the lock lost, and
     another process gets it.
   - Redis:
     - a lock taken over is lost at the next renewal;
     - a crashed holder's lock frees after the TTL;
     - two buses share events once, per-session and remote only;
     - with Redis down, limits count locally, events are counted as dropped, and locks throw.
   - App level (`packages/cli/test/bus-redis.test.ts`):
     - the defaults and their doctor line;
     - the plugin without a URL, or with a missing secret;
     - Redis down at start;
     - two replicas sharing events, limits and locks; stopping one frees its locks.
   - CI's `postgres` job has a `redis:7-alpine` service, and `AGENTO_TEST_REDIS` runs the
     Redis suites there.
   - Each test run now drops its Postgres schemas when it ends (`tools/test/postgres-teardown.ts`;
     names `t_<run>_…`). 2,314 left over from local runs had made a 64 MB `/dev/shm` container
     run out of shared memory and segfault.
6. **Live** (2026-12-23): two `agento run --mode server` processes on one Postgres schema, and
   `redis:7-alpine` in Colima.
   - The stream on replica 2 showed replica 1's turn and `session.closed`.
   - A limit of 6 per minute per address held across both (200 ×6, then 429 ×2).
   - Stopping Redis left both serving and degraded. Starting it again restored sharing with no
     restart, and so did starting the replicas before Redis.
7. **Still per replica** (#72): MCP OAuth flows, running A2A tasks, long-running operations,
   presence lists and v1 socket counts. Until there is shared state for them, several replicas
   need sticky routing for those, or must keep them on one replica.

## Step 4 — session leases and singletons (built)

1. **Leases** (migration `0027_session_leases`):
   - table `session_leases(session_id, owner, expires_at, cancel_at)`, with `SessionLeaseStore`
     in `@oneagento/store` behind the `SessionLeases` interface;
   - the engine uses it on Postgres, and none on SQLite (one process per instance folder);
   - `SESSION_LEASES` lets a plugin provide another;
   - the owner is the replica id `newReplicaId()`: host, pid and a random part.
2. **A lease is held only while working.**
   - An actor claims the session's lease before it works through the inbox, and releases it when
     the inbox is empty.
   - `claim` is one upsert that succeeds only when the lease is free, expired or already ours.
   - The hub renews the leases of working actors every 2 s (`leaseRenewMs`; lease length 30 s).
3. **Forwarding is the durable inbox.**
   - Every replica stores a command first (as before), then tries to claim.
   - When another replica holds the lease, the command waits in the inbox, and the holder runs
     it: after letting go, the holder looks at the inbox once more and claims again if anything
     is there.
   - Because the store comes before the claim, and the release before the second look, no
     command is stranded. No RPC between replicas was needed. The spec's "seam only in v1" is
     exceeded: forwarding works.
4. **What crosses replicas, and how:**
   - **`idle(id)`** waits for the local actor, then polls (every 200 ms) while another replica
     holds the lease or commands wait. A waiting session that nobody holds is run here.
   - **Cancel.** `requestCancel(id)` stops a local turn, or sets `cancel_at` on the holder's
     lease. The holder reads it at its next renewal (within 2 s). The HTTP, WebSocket, compat
     and chat `/stop` routes use it; `cancel(id)` stays local.
   - **Compaction** results are stored with the command (`inbox.outcome`). A caller on another
     replica polls for them.
   - **`Engine.ask`** listens to remote events, so an answer produced elsewhere is seen with Redis.
     Without Redis it falls back to the stored last message, as before.
5. **Losing and adopting.**
   - **Lost.** A renewal that no longer finds the lease (it expired, or the database was
     unreachable for 30 s) cancels the turn here and takes no further commands.
   - **Adopted.** Every 15 s (`adoptEveryMs`), and at boot instead of the global recovery, a
     replica takes sessions that have waiting commands or a turn marked running, and no live
     lease. Each one gets the usual recovery: the cut-off turn marked crashed with the note,
     commands older than `engine.recover_within_minutes` reported back, and the rest run. So the
     message that was cut off runs again once, as after a restart.
   - **On claim.** Every claim also marks that session's leftover running turns crashed.
   - **Boot.** Boot recovery leaves alone a session that another replica is running.
   - **Stop.** Stopping releases every lease at once. After a crash, the sessions wait up to
     30 s + 15 s.
   - The actor's drain loop now also ends when the hub is stopping, so queued commands stay for
     the next start (as `stop()` always said).
6. **Singletons** (`Singleton` in `@oneagento/kernel`, on `LOCKS`).
   - The replica holding the named lock runs the work. The others are `standby` and try every
     10 s. A lost lock stops the work.
   - Locks that cannot be reached mean standby, with the reason in diagnostics: correctness over
     availability, since two bots would answer twice.
   - Used for:
     - `heartbeat` (it sweeps interrupted check-ins again when it takes over);
     - `housekeeping`;
     - `inbound-sources` (polled sources only; webhooks work on any replica);
     - `channel:<type>` in the shared channel runner (Telegram, Discord).
   - Not needed for:
     - the scheduler: occurrences are claimed by compare-and-set, and jobs are leased with
       `FOR UPDATE SKIP LOCKED`;
     - notifier retries and approval expiry: job-based or idempotent.
   - Diagnostics:
     - the standby replica says `on standby: another replica runs …`;
     - a switched-off bot still says `off`;
     - taking over logs `<name>: taken over; it runs on this replica now`.
   - The empty-conversation sweep also spares sessions another replica holds.
7. **Channel hosts listen to remote events.** The bot runs on one replica, and its
   conversations may run on any, so an answer produced elsewhere still reaches the chat. This is
   the one acting listener that is remote, and it is safe because it is a singleton.
8. **`@oneagento/bus-redis` connects at first use.** Plugins that take a lock while starting (the
   heartbeat, the bots) start before it. They used to get "The client is closed" and wait 10 s on
   standby. The app test caught this. Now a lock asked for first opens the connection
   (memoized, at most 3 s).
9. **Doctor:** `coordination` adds `session leases in Postgres`.
10. **Tests:**
    - lease store on SQLite and Postgres, including racing claims (exactly one of eight wins);
    - two hubs on one database (`engine/test/leases.test.ts`): a message stored on one replica
      runs on the holder; cross-replica cancel and compaction; a lost lease; takeover after
      expiry with the recovery note; stop releases;
    - `Singleton`: handover, a lost lock, an unreachable backend, a start that fails;
    - app level (`cli/test/replicas.test.ts`, Postgres, plus Redis when set): one replica runs
      the Discord bot and the heartbeat; a Discord conversation goes on from the other replica,
      and its answer reaches Discord through Redis; the other takes the bot over when the first
      stops.
11. **Live** (2026-12-23): two `agento run --mode server` processes, Postgres, Redis and a fake
    model.
    - A message sent to r2 during r1's slow turn ran on r1.
    - A cancel on r2 stopped r1's turn in 1.3 s.
    - After `kill -9` of r1, r2 had recovered and answered the conversation in 37 s.
    - A graceful stop handed over the heartbeat, housekeeping, sources and bots within 10 s.
12. **Still per replica:** see #73:
    - the Telegram webhook on a standby replica;
    - heartbeat "check now";
    - the P2P node;
    - local `isBusy`/`isLive` views;
    - the clock-skew dependency.

    #72 still covers MCP OAuth flows, A2A tasks, operations and presence.

13. **Several agents in one database (2026-12-31):** `storage.prefix` names the schema of an agent's tables, and is the default of
    `redis.prefix`. It is a schema rather than a prefix in each table name: every statement, index and lock follows the
    `search_path`, a role can be limited to it, and `pg_dump --schema` takes one agent. `?schema=` in the address goes on working. A
    prefix that is not valid stops the database from opening; falling back to none would mix two agents. Two
    agents without a prefix cannot be told from two copies of one, so `doctor` only says where the tables are.
14. **Settings of all copies (2027-01-01):** runtime changes live in `config_overrides`. Each copy on Postgres reads the table every 2 s and
    takes over what is different; requests with a `config:` scope read it first and answer after the write, so a page behind a load
    balancer does not jump back. Polling a table of a few rows was preferred to `LISTEN`, which needs a connection of its own and does not
    pass every pooler, and to the event bus, which needs Redis and may lose messages. A change a copy cannot use, because its own file says
    something else, is skipped there and not deleted. Two people who change the same list in the same moment: the later one wins. Files and
    stored secrets stay per copy.

## Consequences

- One codebase and one schema run on SQLite or Postgres. Every change to SQL must keep both
  suites green: CI runs both.
- Raw SQL that differs per database branches on `dialectOf`. New raw SQL should prefer
  portable forms: `ON CONFLICT`, `TRUE`/`FALSE`, `CASE`.
- A new `subscribeAll` listener that acts on events (sends, notifies, writes) stays local; one
  that only shows events to people, or cleans up idempotently, passes `{ remote: true }`. So does
  a listener inside a `Singleton` (the channel hosts), since only one replica runs it.
- New background work that must run once goes in a `Singleton`. Work that runs per conversation
  goes through the hub (leased). Polled work can instead claim rows atomically, as the scheduler
  and job queue do.
- Replicas need synchronised clocks (NTP): lease expiry and rate-limit windows compare
  wall-clock times from different processes.
- Check-then-insert code can race on Postgres. The races the suite found are fixed; new code
  should insert and handle the conflict.
