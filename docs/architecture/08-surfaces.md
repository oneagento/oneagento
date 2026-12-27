# 08 — Surfaces: HTTP API, WebSocket, channels, CLI/TUI

Status: **BUILT** (design; ADRs override it) · Principles: P6, P8, P9 · Replaces: spec 10 and spec 11 structure.

## 1. Application services (the only thing surfaces call)

`SessionService`, `ChatService` (→ Ingress), `ApprovalService`, `ConfigService`,
`RegistryService` (models, providers, MCP clients, workers, agents, KBs), `SchedulerService`,
`MediaService`, `AuthAdminService`, `DiagnosticsService`, `LogService`, `NetworkService`.
HTTP routes, WS frames, CLI subcommands, TUI slash commands, MCP control tools and agent
self-config tools are all thin adapters over these (spec 11 note 1).

## 2. HTTP

- **Fastify**, schema-first: every route has Zod request/response schemas, a `scope`
  (or `public: "<reason>"`), and an `owner` check where it touches a session.
  An `onRoute` hook refuses to start if a route lacks both (default deny at registration,
  spec 12 note 6).
- **Errors**: RFC 9457 `application/problem+json` everywhere.
- **Generated**: OpenAPI 3.1 (HTTP) and AsyncAPI (WS events) from the same schemas, plus a
  typed TS client for `agento-webui` / `agento-mobile`. Golden files become snapshots of the
  generated documents.
- **Resource model `/api/v2`** (decision D-API-COMPAT for v1 paths):

| Resource | Routes (summary) |
|---|---|
| health | `GET /health/live`, `/health/ready` (public), `GET /health` (operator detail) |
| sessions | `GET/POST /sessions`, `GET/PATCH/DELETE /sessions/{id}`, `POST /sessions/{id}/messages`, `/cancel`, `/compact`, `GET /sessions/{id}/messages`, `/events?since=`, `PUT /sessions/{id}/model`, `PATCH /sessions/{id}/tools` |
| approvals | `GET /approvals`, `POST /approvals/{id}` |
| config | `GET /config` (effective + provenance), `PATCH /config/{section}`, `POST /config/reset`, `GET /config/schema` |
| registries | `GET/POST/PATCH/DELETE /registries/{kind}/{id}` for providers, models, positions, mcp_clients, workers, agents, knowledge |
| secrets | `GET /secrets` (names only), `PUT/DELETE /secrets/{name}` (write-only) |
| scheduler | `/schedules`, `/jobs` |
| notifications | `/notifications`, `/heartbeat` |
| knowledge | `/knowledge/{id}` status/sync/reindex |
| auth admin | `/auth/api-keys`, `/auth/visitors`, `/auth/devices`, `/auth/link-codes` |
| media | `GET /media/{id}?sig=` (signed, short-lived; `nosniff`, safe content-type) |
| operations | `GET /operations/{id}` for long-running work (OAuth connect, reindex, rebuild) |
| logs | `/logs` (operator scope only) |

- **Two listeners**: *operator* (default `127.0.0.1`) and *public* (A2A, P2P handshake,
  `/.well-known/*`, `/oauth/*`, `/media`, `/webhooks/*`). Same process; can share a port with
  path prefixes or use a second port (decision D-LISTENERS). Tunnels expose only the public
  listener.
- **Middleware**: CORS allowlist + Host/Origin guard shared by REST, WS and MCP;
  `@fastify/rate-limit` keyed by principal (trusted-proxy aware); request ids; redaction of
  secret-bearing fields in logs.

Added by the owner's decisions of 2026-12-25 (#81):
- **Paging.** `GET /api/v2/sessions`, `/notifications` and `/security-events` answer `nextCursor`
  (null on the last page); pass it back as `cursor`. It is opaque. Without it nothing changes.
- **Restart.** `POST /api/v2/system/restart` needs full access (`*`) and `server.restart: exit`
  (default `disabled`). It answers 202, then `agento run` stops cleanly with exit code 0. The
  supervisor must start it again whatever the exit code: Docker `restart: unless-stopped`, systemd
  `Restart=always` (not `on-failure`), launchd `KeepAlive`. Any other command answers 409.
- **Network.** The operator routes are under `/api/v2/network/*` as well as v1. Peer-to-peer paths
  (`request`, `accept`, `self`, the socket) stay only under v1, which Python peers use.

## 3. WebSocket protocol `agento.v2`

- `GET /api/v2/ws` with subprotocol `agento.v2`; auth via header/cookie/first frame (no query
  token; Python's `?token=` deprecated per O6).
- Client frames: `subscribe{sessionId, since?}`, `unsubscribe`, `message{sessionId, content,
  idempotencyKey}`, `approve{approvalId, decision}`, `cancel{sessionId}`, `ping`,
  `ack{sessionId, seq}`.
- Server frames: `event` (the `EngineEvent` envelope, §04 §9), `snapshot`, `error`
  (problem object), `pong`.
- One connection can follow many sessions (sessions belong to users, not channels — owner
  principle P13). Delivery per connection; dedupe by event id.
- SSE alternative: `GET /api/v2/sessions/{sessionId}/stream` for simple clients.

## 4. Channel adapters

```ts
interface ChannelAdapter extends ManagedService {
  type: string;                                  // equals its config key (fixes spec 08 D-3)
  manifest: ChannelManifest;
  onInbound(handler: (raw) => InboundEnvelope);  // translate platform → envelope only
  deliver(target: DeliveryTarget, intents: RenderIntent[]): Promise<void>;
}
interface ChannelManifest {
  streaming: 'deltas' | 'edit_message' | 'final_only';
  maxMessageLength: number; markup: 'ansi' | 'markdown_v2' | 'discord_md' | 'html' | 'plain' | 'json';
  attachmentsIn: MediaKind[]; attachmentsOut: MediaKind[];
  typingIndicator: boolean; approvals: 'buttons' | 'text' | 'none';
  commands: boolean; multiConnection: boolean;
}
```

- A shared **Renderer** turns engine events into render intents (progress, text, attachment,
  approval prompt, status) and applies chunking/escaping per manifest — replacing four
  hand-written `send()` switches (spec 10 note 1). Typing indicators are throttled.
- A shared **CommandRouter** for text channels (`/new`, `/sessions`, `/model`, `/tools`,
  `/approve`, `/cancel`, `/continue`, `/link`, `/heartbeat`, `/rebuild`), each command
  requiring a scope (fixes commands bypassing auth, spec 10 note 4).
- Built-ins: `web` (the WS surface), `cli`, `telegram` (grammY, polling or webhook on the
  public listener), `discord` (discord.js), `mcp` (§11), `a2a` and `p2p` (§11).
- Session mapping per channel is config: `per_user` (default) or `per_chat` (spec 10 Q-1);
  bot sessions are rehydrated after restart (D2).
- Inbound media accepted per manifest with size/type limits; voice notes optionally
  transcribed by `tools-audio` if installed.

## 5. CLI and TUI

- `agento` command tree (spec 01 note 1): `run` (default), `init [--profile] [--agent-pack]`,
  `validate`, `doctor`, `config show|set|reset|migrate`, `secrets`, `models`, `mcp
  (serve-stdio|import)`, `plugin add|list|remove`, `memory|knowledge reindex|sync`,
  `auth (api-key|visitor|device)`, `identity`, `team`, `migrate import` (Python data), `task
  "<text>"` (one-shot, non-zero exit on failure).
- Subcommands that touch state talk to a running instance's admin API when one holds the
  instance lock, else operate on the store directly (spec 01 Q6). Single-instance lock on the
  data dir.
- **CLI channel**: plain line mode with streaming, approvals prompt, slash commands.
- **TUI** (P7-07, ADR 0026; optional `@oneagento/tui`, Ink): a client of the same WS/API (`agento tui [--connect URL]`),
  never a separate runtime (spec 01 note 6).
