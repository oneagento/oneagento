# 09 — Security and identity

Status: **BUILT** (design; ADRs override it) · Principles: P6, owner P6 (secure defaults), P8 (external-first),
P16 (untrusted containment) · Keeps the Python model (spec 12 note 1) and fixes its gaps.

## 1. Model (kept)

```
credential ──► Authenticator chain ──► Identity ──► Principal ──► Role ──► Policy
                (ordered plugins)                     │           (scopes, agent pin,
                                                      │            memory mode, trust,
                                                      │            rate limit, budget)
                                                      └──► bundled in Profiles
```

```ts
interface Principal {
  id: string; kind: 'operator' | 'device' | 'api_key' | 'jwt' | 'visitor' | 'channel_user'
                  | 'peer_agent' | 'a2a_client' | 'system' | 'local';
  userId: UserId; tenantId?: string; role: string;
  scopes: Set<Scope>; trust: 'trusted' | 'untrusted';
  agentPin?: string; memoryMode: 'private' | 'read_only' | 'none';
  limits: { messagesPerMin?: number; tokensPerDay?: number };   // no cost limit: prices are not known per model (ISS-050)
  attributes: Record<string, string>;    // claims, platform refs
}
```

- **Authenticators** (plugins): `local` (loopback desktop), `operator_token`, `device_token`
  (pairing), `api_key`, `jwt` (`jose`, required `iss`/`aud`, JWKS), `visitor` (anonymous
  tokens with mint caps), `channel_allowlist` (Telegram/Discord ids), `ask_url` (ADR 0045), `login` (ADR 0046), `a2a_jwt`, `peer`
  (Ed25519 signed). No password storage (local accounts may come later behind the same
  interface).
- **Trust is derived**, default `untrusted` for `visitor`, `api_key`, `jwt`, `peer_agent`,
  `a2a_client` unless the role says `trust: trusted` (fixes spec 12 V19).
- **Every ingress supplies a Principal** — including MCP, A2A, P2P, Telegram, Discord, and
  triggers (`system` principal with the trigger source's trust) — and policy is applied once
  in Ingress (spec 12 note 2).
- **Tools see the Principal** (`ToolContext.principal`): self-config, approvals, file roots,
  memory authorise themselves (fixes V02/V04).
- **Tool servers (MCP) see the person too,** when `auth.mode` is `identity` (a token signed by the agent) or `forward` (a token
  the page sends with the message, kept in memory only); each person and conversation has a connection of its own (ADR 0047).
- **People connect their own accounts** (`oauth` with `per: user`): the key lands only with the person who began, is encrypted per person and
  service, and is used for calls of that person only. Steps with somebody's own account are confirmed by that person alone (ADR 0048).
- **A company can check messages** (`message_hooks`): before anything of a message is kept, and before anything of an answer is shown. A check that
  does not work refuses or allows as the operator chose; a mistake in the setting refuses. The agent cannot change it (ADR 0049).

## 2. Scopes

Kept from the Python list (spec 12 §4.x) and extended with `config:write:<section>`,
`approvals:resolve`, `sessions:tools`, `knowledge:manage`, `plugins:manage`. Ownership
(`sessions:own` vs `sessions:all`) is enforced in the repository layer by `userId`/`tenantId`
columns, not in handlers (spec 09 note 8) — fixes the session-list leaks (spec 11 note 3).

## 3. Profiles (data, composable)

`personal`, `public_chatbot`, `server_bot`, `sandbox`, `team_node` (+ instance/plugin
profiles). Each sets authenticators, roles, channel defaults, tool policy, memory mode,
retention and posture expectations. Contents are ported from spec 03 §7 into YAML files;
the shipped default instance file is **minimal and safe** (loopback, no open bots, no
self-config, `agent.debug` off) — fixes Critical ISS "shipped config is a personal
deployment".

## 4. Posture engine

Rule registry (plugins contribute rules). Each rule → `ok | warn | error` with a fix hint;
each finding carries its `surface` and `action` (`refuse` | `report`). Core rules (P8-04) add:
debug capture with non-operator callers, unpinned non-operator roles while self-config is on,
jwt without `issuer`/`audience` (warnings), a mixed HS/asymmetric `algorithms` list and two jwt
authenticators sharing a `user_prefix` (errors; the authenticator also refuses every token while
its list is mixed). `a2a.server.auto_approve` is an error on surface `a2a`: not honoured until
`a2a_auto_approve` is in `security.accept_risks`.
- Desktop mode: errors on the HTTP surface are warnings while the server listens only locally.
- Server mode / exposure beyond loopback: a surface with a posture **error** is refused
  (not the whole app) unless named in `security.accept_risks` (decision D1). This is the
  only exception to "never block on config".
- Every surface asks the same helper, `postureBlocking(services, surface)` (auth; #92): the
  HTTP listener before it starts, the chat-bot runner (`telegram`, `discord`) before it
  connects, A2A before it auto-approves. Chat bots and A2A reach the outside whatever
  `server.host` says, so they get no desktop exemption. Without the posture service a surface
  checks its own rule the same way, so it never fails open.

## 5. Credentials and secrets

One `CredentialRepository` (SQL tables: api_keys (hashed), devices, pairing codes, visitor
signing key ref, a2a clients/tokens, oauth connector tokens (encrypted at rest with a key
from the SecretStore), link codes). `SecretStore` chain per §03 §6. Token formats `ak_`,
`vt_`, `dvt_` kept for client compatibility unless D-TOKEN-FORMAT says otherwise.

## 6. Pairing, identity linking

- Device pairing protocol kept (spec 12 §4.12) with lockout and expiry; browsers sign in the same way (ADR 0041).
- `IdentityResolver`: `(surface, platformRef) → UserId` with link codes (`/link`) persisted in
  the DB (multi-instance-ready, spec 08 Q-6). Web/device principals resolve to linked users.
- No `single_user_mode` switch (ADR 0003 §1): each authenticator says which user a caller is;
  callers it does not name (the admin token, `local`, devices paired without a user) are the
  owner (`identity.default_user_id`), everyone else is their own user (spec 12 Q-01).

## 7. Network-facing security

- Host/Origin guard + CORS shared by REST, WS, MCP (MCP SDK DNS-rebinding protection on),
  before sign-in: a foreign Host answers 421, a foreign Origin 403 (WebSocket upgrades too).
  The `local` authenticator never trusts a request carrying another web origin's `Origin`
  (a page the server did not serve), even one CORS allows; it must sign in (P8-04).
  Nor one whose Host is not a loopback name: a website can point its own name at 127.0.0.1.
- Client address: the socket peer, unless it is in `server.trusted_proxies` (CIDRs, default
  empty); then X-Forwarded-For is read right to left past trusted hops. Per-address limits,
  visitor minting, P2P/DCR limits and the access log use it. 429s carry `Retry-After`.
- Every answer: `nosniff`, `no-store`, `Content-Security-Policy: default-src 'none';
  frame-ancestors 'none'`, `Referrer-Policy: no-referrer` (pages and media set their own CSP).
  HSTS is left to the TLS-terminating proxy (the server speaks plain HTTP).
- `server.docs_enabled: false` (public_chatbot) keeps `/api/v2/openapi.json` from callers who
  are not signed in.
- Public listener separation (§08 §2).
- A2A OAuth AS: narrow module with its own signing key, `iss`/`aud`, revocation, per-client
  task isolation (fixes BUG-5: any A2A client can read other clients' tasks), rate limits;
  `oidc-provider` evaluated in Phase 6 (D-A2A-AS).
- MCP client OAuth: SDK redirect/`finishAuth` flow keyed by `state`; one redirect URI used
  for boot and live connects (fixes V32).
- Egress guard for every model-supplied URL (§05 §5).

## 8. Audit and redaction

Security event log (auth failures, approvals, config changes, posture overrides, token
mint/revoke) in the DB; pino redaction paths generated from schema `secret` metadata;
tool args/results redacted by SecretResolver values; request capture never writes headers.
