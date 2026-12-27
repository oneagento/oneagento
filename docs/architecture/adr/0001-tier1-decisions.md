# ADR 0001 — Tier-1 decisions accepted

Date: 2026-11-12 · Status: **Accepted**

The decisions the design starts from. Changes are recorded here or in a later ADR.

| Id | Decision |
|---|---|
| N1 | Node 24 LTS (`engines >=22`), TypeScript `strict` + `noUncheckedIndexedAccess`, ESM only |
| N2 | Own ReAct loop over an own `LlmGateway`; Vercel AI SDK underneath; no LangChain/LangGraph |
| N3 | Layered config: YAML (+profiles, agent packs, env) is the baseline; runtime overlay is a stored delta with baseline-drift reset; `locks` |
| N4 | One database; Kysely; SQLite default; Postgres dialect in Phase 8 |
| N8 | npm package `agento`, scope `@oneagento/*`; images `agento`, `agento-full` |
| N9 | One-time Python data importer in Phase 8; `/api/v2` plus a v1 compatibility shim |
| N11 | Logical multi-user (userId on every row); `tenantId` reserved for later |

## Deviations from the drafted plan

| # | Change | Reason |
|---|---|---|
| 1 | **npm workspaces** instead of pnpm | nothing to install besides Node.js. |
| 2 | **`node:sqlite`** (built into Node ≥22.5) as the default SQLite driver behind the `SqlDriver` seam, instead of `better-sqlite3` | no native build step, smaller image, works on every platform Node supports. `better-sqlite3` stays possible behind the same seam if `sqlite-vec` loading or performance requires it (decided in P4-02). |
| 4 | LLM calls go through the AI SDK **provider layer** (`@ai-sdk/provider` `doStream`), not the high-level `ai` package | we own the agent loop, retries and fallback; the provider interface is small and stable, while `ai` (v7) changes fast and brings loop features we must not use. Provider packages (`@ai-sdk/*`) still plug in unchanged. |
| 5 | Own log sinks instead of pino | ~100 lines, no dependency; the `Logger` facade lets pino be added later if needed. |
