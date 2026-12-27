# ADR 0002 — MCP package placement and configuration shape

Date: 2026-11-17 · Status: **Accepted** (within the freedom granted in ADR 0001)

## Context

`docs/architecture/01-overview.md` put `packages/mcp` at layer 2, below the engine. Building
the MCP client (P3-08) showed that the package needs the engine's tool registry (MCP tools are
engine tools), the auth package's posture-rule extension point, and the server's route
extension point (client status now; the `/mcp` endpoint in P3-09 also needs `ENGINE`).

## Decisions

1. **`@oneagento/mcp` is a layer-4 feature package**, beside `tools-core` and `server`. It may
   depend on `server` (listed in `tools/layer-check` as an allowed same-layer edge); `server`
   must never depend on `mcp`. The engine stays unaware of MCP: it only sees tools.
2. **One list for MCP servers and worker agents: `mcp.clients[]`**, with `kind: mcp | worker`.
   Python's separate `worker_agents[]` and `mcp_clients[]` map onto it (the Phase 8 importer
   converts them). Entries are addressed by `id` (`mcp.clients[github]`), like every other
   list in the config.
3. **Python's `security.mcp_subprocess_env_mode` becomes `mcp.env_mode`** (default `scoped`).
   In scoped mode the folder that holds the node binary is appended to `PATH`, replacing
   Python's "resolve a bare command next to the interpreter" rule (spec 14 NET-005).
4. **Reconnect with backoff** (architecture 11 §2) instead of Python's "no automatic
   reconnect" (spec 14 NET-018). While a server is down its tools are withdrawn.
5. **Tool policy from MCP annotations** (D-MCP-GATE). Defaults follow the MCP specification
   (a tool writes, is destructive and reaches the outside world unless it says otherwise).
   `trust: untrusted` (default) means non-read-only tools need approval, read-only tools are
   rated `mid` (so untrusted callers do not get them by default), and results reach the model
   as outside data. `trust: reviewed` takes the hints at face value. Per-tool `tools:`
   overrides in config replace both.
6. **Name clashes are skipped and reported** (D-TOOL-NS), never shadowed as in Python
   (spec 14 NET-013); `namespace: true` prefixes a server's tool names with `<id>__`.
7. **Secret references may be embedded in a value** (`Authorization: Bearer ${secret:TOKEN}`),
   for MCP `env` and `headers` and for diagnostics and redaction everywhere.

## Consequences

`docs/architecture/01-overview.md` §4 layer table is superseded for `mcp` by this ADR.

## Amendment (2026-11-18): OAuth sign-in to remote MCP servers (P3-08)

8. **`mcp.clients[].auth: {mode: none|oauth, client_id?, client_secret?, scope?}`** replaces
   Python's flat `auth_mode` / `oauth_client_id` / `oauth_client_secret`. `client_secret` is a
   secret key, so a literal is moved to the secret store (closes spec 03 D16 / spec 02 D-08).
   OAuth on a stdio entry is a config error.
9. **Tokens live in the database, encrypted** (AES-256-GCM, row kind/name bound as associated
   data) in a generic `credentials` table, under a key the instance generates on first use and
   keeps in the secret store (`AGENTO_CREDENTIALS_KEY`). Python kept plaintext JSON files
   (spec 12 SEC-087). The same store is meant for A2A peer credentials in Phase 6.
10. **A server that needs a sign-in waits instead of retrying.** Without a person present the
    provider never registers a client or opens a browser; the connection reports
    `sign_in_required` (a degraded health component with a fix hint) and is reopened when a
    sign-in finishes. Python failed it like an unreachable server (SEC-088).
11. **One flow mechanism, two ways to watch it.** `POST /api/v2/mcp/clients/{id}/sign-in` and
    the v1 add routes start a flow; `/oauth/flows/{id}` is polled (settings page) and, for a
    flow started from a conversation, ephemeral events `mcp.sign_in`, `mcp.sign_in_failed`,
    `mcp.connected` reach that conversation (v1: `tool_oauth_authorize_url`,
    `tool_oauth_error`, `tools_added`). Flows expire after `mcp.oauth.flow_ttl_seconds`
    (fixes spec 11 D20), a newer flow for the same server cancels an older one, and a state is
    accepted once. The callback page escapes everything and runs under a CSP that allows only
    its own close script (spec 17 ISS-022).
12. **Removing a server forgets its sign-in**, unless the MCP config currently has problems
    (so a broken file edit cannot wipe stored tokens).
13. **A configured client id wins over a stored registration** (recorded in the Phase 6 sweep,
    2026-12-15; parity TST-0986/0987). When `auth.client_id` is set, the SDK is given that
    client, even if an earlier sign-in registered another one. The stored registration is not
    overwritten, so removing `client_id` brings it back. Python kept the stored client in that
    case, which silently ignored an operator who changed `client_id` on purpose. The cost is one
    new sign-in after such a change: tokens issued to the old client cannot be refreshed with
    the new one, and the server reports `sign_in_required` (item 10) until someone signs in.
