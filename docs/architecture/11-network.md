# 11 — MCP, A2A, P2P: agents talking to agents

Status: **BUILT** (design; ADRs override it) · Replaces: spec 14 structure · Answers decisions **D8/N6**, **N10**.

## 1. One identity

`AgentIdentity` service: one Ed25519 key per instance (canonical path decided by D-KEY;
import merges the two Python key locations), `agentId`, sign/verify, JWKS publication,
safety numbers. Used by P2P handshakes, A2A tokens, dynamic client registration, rosters.

## 2. MCP client — McpClientManager

- Transports: stdio, SSE, streamable HTTP (`@modelcontextprotocol/sdk`).
- Connection per config hash; single-flight connect; health checks; reconnect with backoff
  and circuit breaker; per-client sharing scope (`process | user | session`); scoped
  environment for stdio children (no inherited secrets).
- OAuth: SDK auth provider + flow registry keyed by `state`; tokens in CredentialRepository;
  progress as an `operations` resource + event.
- Worker agents = MCP clients with `kind: worker`.
- Live add/remove does not reconnect other clients.
- When a server fails (`packages/mcp/test/chaos.test.ts`): a call it was running ends with an error that
  names the server, and is not repeated, since it may have taken effect. Its tools go away until it is
  back. A hung call ends at `call_timeout_ms`; output that is not JSON-RPC is ignored.
- `notifications/tools/list_changed` is followed: the list is read again and passes the same policy and
  name rules as at the start.
- A shutdown ends connections still being made at once, so no server process is left behind.

## 3. MCP server

- Mounted at `/mcp` on the operator listener (streamable HTTP; same auth chain; DNS-rebinding
  protection) and `agento mcp serve-stdio` for desktop clients. No second port, no thread.
- Tools exposed (kept from spec 14 §4.2): `orchestrate_task`, `create_session`, `chat`,
  `list_sessions`, `get_session_history`, `list_agents`, `get_status`, `close_session`, with
  progress notifications from the event stream (`none | summary | full`).
- Errors: MCP `isError` results (decision D-MCP-ERR; Python returned `Error:` strings).
- Built on `engine.ask(target, content, opts)` — the shared bridge (subscribe → send → drain
  until `turn.completed`/`turn.failed`) also used by A2A and the CLI `task` command.

## 4. A2A

- Server: agent card generated from the AgentSpec (skills, auth schemes) at
  `/.well-known/agent-card.json` on the public listener; JSON-RPC + streaming; task ↔ turn
  mapping: `working`, `input-required` ↔ approval/question pending call, `canceled` ↔ real
  cancel, `rejected` ↔ trust/budget refusal; tasks persisted and **isolated per client**.
- OAuth2 AS (client credentials + DCR with signed software statements), §09 §7.
- Client tools: `a2a_send`, `a2a_list_agents` via `@a2a-js/sdk`.
- Interop with Python peers: card JSON casing and protocol version fixed by D-A2A-WIRE;
  contract tests against recorded Python fixtures.

## 5. P2P network (plugin, if D8 keeps it)

`@oneagento/network-p2p`: handshake over the public listener (request/accept with Ed25519
signatures, signed team rosters), WebSocket peer channel, frame protocol with an explicit
`v` field (accepts Python v1 frames), per-peer threads, untrusted-by-default peer turns,
auto-reply limit configurable. WebRTC transport in the optional plugin `@oneagento/network-webrtc`
(`node-datachannel`), which provides `P2P_RTC` to `@oneagento/p2p`; connection codes, signalled
offers and pasted invites are in `@oneagento/p2p` (ADR 0027). Reachability providers as plugins: ngrok (`@ngrok/ngrok`), Cloudflare
Tunnel, Tailscale Funnel, static public URL.

## 6. Unified "remote agent" view

`RemoteAgents` service lists reachable agents across MCP workers, A2A agents and P2P peers
with one trust/role resolution (§09 Principal kinds `a2a_client`, `peer_agent`), so the
capabilities block and `list_agents` show one consistent picture.
