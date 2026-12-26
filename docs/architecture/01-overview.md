# 01 — Overview: goals, principles, system shape, technology

Status: **BUILT** (design of 2026-11-12; ADRs override it)

## 1. What we are building

**OneAgento** is one agent runtime that becomes *any* agent by configuration:

| Axis                    | One end                                                                                                                       | Other end                                                                                                           | How the architecture spans it                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Configuration** | Fully pre-defined: an image ships a locked `agent.yaml` + `agento.yaml`; nothing changes at runtime                       | Fully runtime: models, tools, MCP servers, agents, channels added live from the web UI, API, or by the agent itself | One layered config with per-key metadata (`impact`, `mutableBy`, `lock`) and provenance — §04   |
| **Agent kind**    | *Domain agent*: public chatbot, support bot, server bot — narrow tools, anonymous/JWT users, KB-grounded, untrusted inputs | *Personal agent*: one owner, shell + files + memory + bots, broad trust                                           | `AgentSpec` (what the agent is) × `Profile` (who may reach it, what they may do) — §04, §10     |
| **Deployment**    | `npx agento` / `npm i -g agento` on a laptop, TUI/CLI + web UI                                                            | One Docker image, headless, `/data` volume, env-configured, health probes                                         | Same artifact, two **run modes** (`desktop` / `server`) — §14                               |
| **Scale**         | Single process, SQLite file                                                                                                   | Several replicas, Postgres, Redis                                                                                   | Single process by default; every stateful seam (store, bus, limiter, locks) behind an interface — §14 |

The Python AgentO proved the feature set. Its specification
records ~1,550 requirements, 1,135 acceptance criteria, 115 consolidated
issues and several hundred per-area defects. The Node version keeps the
*behaviour* and *contracts* worth keeping and replaces the *structure*.

## 2. Architectural principles

These are binding. Each traces to an owner decision or a repeated spec finding.

| #   | Principle                                                                                                                                                                                                                                                                                                                                                                       | Source                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| P1  | **Lego, not wiring.** Every subsystem with a second plausible implementation is a plugin contract: LLM providers, embedding providers, vector stores, tools, tool providers, channels, triggers, notifier sinks, authenticators, secret stores, blob stores, reachability providers, memory scorers, KB loaders. Build one implementation; shape the seam for the second. | owner preference (pluggable-interface); spec 06/10/13/15 redesign notes |
| P2  | **Config is data, declared once.** Every key is declared in exactly one schema with type, default, validation, `secret`, `impact`, `mutableBy`, `description`. Docs, API validation, UI forms, env mapping and change impact are generated from it.                                                                                                               | spec 02/03 (three hand-kept tables drifted)                             |
| P3  | **Never crash on configuration.** Missing keys, unreachable backends, uninstalled plugins → *degraded subsystem* reported in Diagnostics (`/health`, logs, UI), fixable live. Only code bugs and explicitly `failFast` server-mode checks may stop the process.                                                                                                    | owner preference (graceful degradation); spec 01 "app always starts"    |
| P4  | **The engine enforces; prompts only advise.** Capabilities, tool availability, approvals, trust, budgets, task outcomes are computed and checked by code. Fix misbehaviour structurally.                                                                                                                                                                                  | owner feedback (fix-in-engine-not-prompts)                              |
| P5  | **Message roles are truthful.** `user` = real human input; `assistant` = real model output; engine information = `system_event`; async tool outcomes patch the pending tool result. Wire adapters translate per provider.                                                                                                                                           | owner rule (message-role hygiene)                                       |
| P6  | **Every ingress carries a Principal.** HTTP, WS, MCP, A2A, P2P, Telegram, Discord, CLI, triggers (system principal). Policy (scopes, trust, rate, budget, agent pin, memory mode) is applied once at the engine boundary and is visible to tools. Default deny. External-first identity; no password storage.                                                             | owner decision 2026-10-13; spec 12                                      |
| P7  | **One door per session.** Every input to a session is a typed command in the session actor's durable inbox. No side doors.                                                                                                                                                                                                                                                | spec 04/08                                                              |
| P8  | **One event contract.** A single versioned, schema-defined event union; every session event is sequenced and replayable; clients get snapshot + live stream.                                                                                                                                                                                                              | spec 08/10/11                                                           |
| P9  | **Schema-first surfaces.** HTTP, WS, MCP and tool schemas are Zod definitions; OpenAPI/AsyncAPI/JSON-Schema/typed client are generated, never hand-written.                                                                                                                                                                                                               | spec 11 (31 routes missing from openapi.yaml)                           |
| P10 | **Durable by default.** Inbound messages, pending tool calls, approvals, scheduled jobs and trigger events survive restart. At-least-once with idempotency keys where the Python system was at-most-once.                                                                                                                                                                 | spec 06/08/09/15                                                        |
| P11 | **Lean core, opt-in weight.** Native/heavy capabilities (WebRTC, local embeddings, OCR, audio, desktop capture, ffmpeg, social APIs) are separate packages, loaded only if installed and configured.                                                                                                                                                                      | spec 01/07 (915 MB venv)                                                |
| P12 | **Owned contracts at the edges of frameworks.** We define our own `LlmGateway`, message model, tool contract and store interfaces; third-party SDKs sit behind adapters so they can be swapped.                                                                                                                                                                         | spec 04/05/09 (LangChain `lc_json` lock-in)                           |

## 3. System context

```
  Humans                      Apps & agents                         Operators
  ───────                     ─────────────                         ─────────
  web UI / mobile ──┐         host app (JWT/API key) ──┐            agento CLI / TUI
  Telegram/Discord ─┤         MCP clients (Claude…) ───┤            web UI admin
  terminal (CLI) ───┤         A2A agents ──────────────┤                 │
                    │         P2P OneAgento peers ─────┤                 │
                    ▼                                  ▼                 ▼
          ┌───────────────────────────────────────────────────────────────────┐
          │                            OneAgento                              │
          │  Surfaces → Ingress(Principal) → SessionHub/actors → Turn engine  │
          │  Tools · LLM gateway · Memory/KB · Triggers · Notifier · Store    │
          └───────────────────────────────────────────────────────────────────┘
                    │                    │                     │
                    ▼                    ▼                     ▼
          LLM / embedding APIs    MCP servers, worker      SQLite file (default)
          (OpenAI, Anthropic,     agents, HTTP APIs        or Postgres; blob store;
          Gemini, Bedrock,        (egress-guarded)         vector store
          Ollama, OpenRouter…)
```

## 4. Logical architecture (layers)

```
┌──────────────────────────────────────────────────────────────────────────┐
│ SURFACES   http(api v2, compat v1) · ws(agento.v2) · mcp(/mcp, stdio)    │
│            a2a · p2p · telegram · discord · cli · tui        (adapters)  │
├──────────────────────────────────────────────────────────────────────────┤
│ INGRESS    normalize → authenticate(Principal) → rate/budget → identity  │
│            → media intake → route to session (AgentSpec binding)         │
├──────────────────────────────────────────────────────────────────────────┤
│ SESSIONS   SessionHub · SessionActor(durable inbox) · ConnectionHub      │
│            · Presence · EventBus/EventLog · Approval/Resume services     │
├──────────────────────────────────────────────────────────────────────────┤
│ TURN       pipeline(middleware) → ReAct loop → ToolExecutionPipeline     │
│ ENGINE     ContextManager(compaction) · PromptBuilder · Capabilities     │
├──────────────────────────────────────────────────────────────────────────┤
│ CAPABILITY LlmGateway · ToolRegistry/Providers · McpClientManager        │
│ SERVICES   MemoryService · KnowledgeService · TriggerDispatcher          │
│            · Notifier · MediaService · RemoteAgents · AgentIdentity      │
├──────────────────────────────────────────────────────────────────────────┤
│ PLATFORM   Kernel(plugins, DI) · ConfigService · SecretStore · Store     │
│            (repos, migrations) · BlobStore · VectorStore · JobQueue      │
│            · Logger · Diagnostics · Telemetry · Egress                   │
└──────────────────────────────────────────────────────────────────────────┘
```

Rules: a layer depends only on layers below it. Surfaces never touch sessions' internals —
they call application services (spec 11 found handlers reaching into private members).
Platform knows nothing about agents.

## 5. Process model

- **One Node process, one event loop.** HTTP, WS, MCP (mounted at `/mcp`), channels,
  triggers and the engine share it. No threads for I/O (removes the Python thread bridge,
  restart-thread loop and hard exit — spec 01/08).
- **Worker threads only for CPU work:** local embeddings, tokenisation of large payloads,
  image processing. Behind the `JobRunner` interface.
- **Child processes** for stdio MCP servers, worker agents and the shell tool.
- **Optional second listener** for the public surface (A2A, P2P handshake, OAuth, `/media`,
  webhooks) so a tunnel or reverse proxy exposes only that — §09.

## 6. Repository and package map

pnpm workspace, TypeScript strict, ESM only.

```
packages/
  kernel/        plugin host, DI container, lifecycle, Diagnostics, errors, logger facade
  config/        schema registry, layered loader, provenance, overlay, secrets resolver
  contracts/     shared Zod schemas: message model, events, AgentSpec, Principal, tool contract
  store/         Kysely schema, migrations, repositories, BlobStore, JobQueue (SQLite + Postgres)
  llm/           LlmGateway (AI SDK adapter), provider descriptors, ModelInfoService,
                 ContextManager, token counting
  engine/        Ingress, SessionHub, SessionActor, turn pipeline, ReAct loop, ToolView,
                 ToolExecutionPipeline, Approval/Resume, sub-agents, EventBus/EventLog
  auth/          authenticator chain, Principal, roles, profiles, posture, credentials
  tools-core/    shell, files, http_check, send_file, time, memory, scheduler, session
                 control, sub-agent, self-config tools
  mcp/           McpClientManager (pool, OAuth client), MCP server mount
  memory/        MemoryService, KnowledgeService, EmbeddingGateway, VectorStore seam,
                 sqlite-vec + FTS5 default implementation
  triggers/      JobQueue consumer, scheduler, heartbeat, sleep/resume, webhook, file-watch,
                 http-poll; Notifier + sinks
  server/        Fastify app: api v2, compat v1 shim, ws, /mcp mount, public listener
  channel-cli/   plain CLI channel
  channel-telegram/ channel-discord/
  network/       AgentIdentity, A2A server/client + OAuth AS, P2P (ws), reachability providers
  cli/           `agento` binary (run, init, doctor, migrate, …); bundles the default distro
optional (separately installable):
  network-webrtc/ memory-local-embeddings/ tools-image/ tools-imagegen/ tools-videogen/
  tools-audio/ tools-desktop/ triggers-social/ store-postgres/ bus-redis/ tui/
tools/
  python-export/ one-shot exporter for existing Python data (if decision D-MIG = migrate)
```

`agento` (npm) = `cli` + core packages + `server` + `channel-cli/telegram/discord` +
`memory` (keyword + remote embeddings). Everything in the *optional* list is installed with
`agento plugin add <name>` (an `npm i` into the instance's plugin dir) or baked into the
`-full` Docker image.

## 7. Technology choices

| Concern            | Choice                                                                                              | Why / alternative                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Runtime            | Node.js 24 LTS (`engines: >=22`)                                                                  | LTS; native `fetch`, `AbortSignal.any`, `node:test` fallback, stable ESM                                       |
| Language           | TypeScript strict, ESM                                                                              | type-safe contracts are the point of the rewrite                                                                     |
| Schemas            | Zod 4                                                                                               | one definition → validation, TS types, JSON Schema (tools), OpenAPI                                                 |
| HTTP/WS            | Fastify 5 + `@fastify/websocket`, `@fastify/rate-limit`, `@fastify/cors`, `@fastify/helmet` | route-level hooks give default-deny scopes; mature plugin set. Alt: Hono                                             |
| LLM                | Vercel AI SDK behind own `LlmGateway`                                                             | per-call middleware, abort, usage, cache control, custom `fetch` for capture. LangChain.js rejected (P12, spec 05) |
| Agent loop         | own ReAct loop                                                                                      | tools are a per-call filter; full control of persistence, retry, fallback, suspend (spec 04 Q-01)                    |
| MCP                | `@modelcontextprotocol/sdk`                                                                       | client (stdio/SSE/streamable HTTP, OAuth) + server                                                                   |
| A2A                | `@a2a-js/sdk`                                                                                     | standard; verify wire parity with Python peers (spec 14)                                                             |
| DB                 | Kysely + `better-sqlite3` (default) / `pg` (option)                                             | one schema, two dialects, versioned migrations                                                                       |
| Vectors            | `sqlite-vec` + FTS5 (default); pgvector; LanceDB plugin                                           | single-file story for CLI and Docker (spec 13)                                                                       |
| Local embeddings   | `@huggingface/transformers` in a worker (optional pkg)                                            | replaces Chroma's ONNX default                                                                                       |
| Tokens             | calibrated chars/4 estimate (no tokenizer; ADR 0004 §6): tool schemas counted, media by id         | spec 05                                                                                                              |
| Logging            | pino (+ redaction, child loggers)                                                                   | JSON in server mode, pretty in desktop                                                                               |
| Telemetry          | OpenTelemetry (optional), GenAI semantic conventions                                                |                                                                                                                      |
| CLI                | `commander`; TUI with Ink (later phase)                                                           |                                                                                                                      |
| Telegram / Discord | grammY / discord.js                                                                                 | webhook + long-poll (grammY)                                                                                         |
| JWT / crypto       | `jose`; `node:crypto` Ed25519                                                                   |                                                                                                                      |
| Scheduling         | own durable job table + `croner` (cron + IANA tz)                                                 | spec 15                                                                                                              |
| Shell              | `node:child_process` (spawn, process groups)                                                      |                                                                                                                      |
| Egress             | `undici` dispatcher with DNS pinning + deny-lists                                                 | spec 06 SSRF                                                                                                         |
| WebRTC             | `node-datachannel` (optional pkg)                                                                 | spec 14                                                                                                              |
| Tests              | Vitest; fake LLM provider; contract tests from Zod schemas                                          |                                                                                                                      |
| Build              | `tsdown`/`tsup`; Docker multi-stage on `node:24-slim`; optional SEA binary                    |                                                                                                                      |

Versions are pinned at bootstrap (Phase 0) to the then-current stable majors.

## 8. What changes vs. the Python system (summary)

| Python today                                                  | Node target                                                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| LangGraph ReAct graph, rebuilt when tools change              | own loop; `ToolView` computed per model call                                       |
| LangChain messages persisted as `lc_json`                   | owned `Message{parts[]}` model; adapters at the edge                               |
| `EngineFactory` god object, `AgentSession` 2,249 lines    | services in a DI container; session = state + runtime + actor                        |
| `config.yaml` → `runtime_config.json` becomes sole truth | layered config with provenance; overlay is a delta in the DB; locks                  |
| 7 SQLite files + JSON side files, no migrations               | one DB, versioned migrations, cascades, Postgres option                              |
| Chroma (Python-only embedded)                                 | sqlite-vec/FTS5 behind `VectorStore`                                               |
| retry/fallback around the whole turn                          | retry/fallback per model call; fallback only before output                           |
| approvals in memory, opt-in per tool body                     | `PendingToolCall` table; approval enforced in one pipeline for all tools incl. MCP |
| scheduler, heartbeat, sleep, notifications as separate loops  | one durable `JobQueue` + `Trigger` plugins                                       |
| events: 13 declared, 25 emitted, some unsequenced             | one versioned union, all sequenced, snapshot + replay                                |
| hand-written openapi.yaml, 147 routes, 4 error formats        | schema-first `/api/v2`, generated OpenAPI/AsyncAPI, RFC 9457 errors                |
| MCP server on a thread and a second port                      | `/mcp` on the main server; stdio via `agento mcp`                                |
| 915 MB venv with desktop/audio deps                           | lean core + optional plugin packages; slim and full images                           |
