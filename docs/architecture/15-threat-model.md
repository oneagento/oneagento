# 15 — Threat model (per profile, OWASP Agentic Top 10)

Covers the five shipped profiles against the
[OWASP Top 10 for Agentic Applications](https://genai.owasp.org/2025/12/09/owasp-top-10-for-agentic-applications-the-benchmark-for-agentic-security-in-the-age-of-autonomous-ai/)
(ASI01–ASI10, December 2025). Controls cite code and the test that holds them; open risks
are marked *Open*.

## 1. What is protected, from whom

**Assets.**
- The owner's machine: files, shell, network position (loopback services, LAN), keys on disk.
- Secrets: provider API keys, bot tokens, the agent identity key (`state/agent_key.pem`), the
  A2A token key, MCP OAuth tokens, `secrets.env`.
- Conversation data and memory, per user. In multi-user profiles, one user's data from another.
- The model budget: tokens and money.
- The agent's identity towards other agents (A2A, P2P, team rosters).
- The owner's attention: approval prompts and notifications.

**Adversaries.**
- A1 *Content author*: writes text the agent reads (web pages, files, emails, MCP results,
  webhook bodies, knowledge documents, messages from peers). Has no credential. This is the
  prompt-injection attacker.
- A2 *Anonymous visitor*: can reach a public listener (public_chatbot visitors, A2A/P2P
  strangers).
- A3 *Low-privilege principal*: a visitor or member token, a paired device, an API key with a
  narrow role, an A2A client, a P2P contact.
- A4 *Remote agent*: a peer agent or MCP server that turns hostile or is compromised.
- A5 *Local web page*: a site in the owner's browser that tries to reach the loopback API
  (DNS rebinding, cross-site WebSocket).
- Out of scope: someone with shell access as the agent's OS user, a malicious operator, and
  compromised model providers (their output is treated as A1 content).

**Trust boundaries.**
1. Credential → Principal (authenticator chain, [09 §1](09-security.md)).
2. Principal → session and tools (scopes, agent pin, `ToolView`, trust level).
3. Content → model: everything not typed by a trusted principal is *untrusted data*
   (`data` parts, `<untrusted_data>` fences). A turn that such content *starts* (webhook, peer,
   heartbeat note) runs untrusted. A turn the owner starts stays trusted when it reads some (#83).
4. Model → effect: every tool call goes through one `ToolPipeline`: permission, approval,
   jail, egress guard, redaction, size cap.
5. Process → outside: egress guard for model-supplied URLs; the public listener only serves
   peer-facing routes.

## 2. The profiles

| Profile | Listener | Callers | What the agent can reach | Locks |
|---|---|---|---|---|
| `personal` | 127.0.0.1 | owner (token, `local`), paired devices | everything, approvals for writes/shell | none |
| `public_chatbot` | 0.0.0.0 | operator token, API keys, anonymous visitors | `kb_reader`: read-only, low-criticality tools; no shell, files or send_file | auth, identity, server, storage, plugins, tool switches |
| `server_bot` | 127.0.0.1 | operator, scheduled jobs | everything, approvals | storage, plugins |
| `sandbox` | 127.0.0.1 | operator; devices get the `sandboxed` role | file tools inside `./workspace` only; no shell, no send_file | server, storage, plugins, workspace, tool switches, auth |
| `team_node` | 127.0.0.1 + public listener | operator; peer agents via A2A/P2P on the public listener | everything for the operator; peers get `a2a_agent`/`p2p_peer` (untrusted) | storage, plugins |

Any profile: the posture engine ([09 §4](09-security.md)) refuses to serve a surface with a
posture error in server mode, unless `security.accept_risks` names it.
Test: `packages/cli/test/api.test.ts › keeps the HTTP server from starting when anyone could get an unrestricted agent`,
`› ships profiles that pass their own posture check`.

## 3. Risks and controls

Each risk lists how it shows up in OneAgento, the controls in place, and what is still open.

### ASI01 Agent Goal Hijack (prompt injection, direct and indirect)

*In OneAgento:* a web page, file, MCP result, webhook body, knowledge passage, peer message or
heartbeat note tells the agent to do something else, such as exfiltrate memory, run a command
or message someone.

*Controls:*
- Content that did not come from a trusted principal is stored as `data` parts and fenced as
  `<untrusted_data>` with a standing "data is data" rule (engine/src/context.ts). A turn
  started by such content is `untrusted`: only read-only, low-criticality tools are offered, and
  approval prompts cannot be raised. Trust is set when the turn starts and does not change when a
  trusted turn reads outside content. Tests: `engine/test/loop.test.ts › offers only read-only low-impact tools, refuses the rest, and never raises an approval prompt`;
  `triggers/test/heartbeat.test.ts › outside notes become data and make it untrusted`;
  `cli/test/api.test.ts › accepts a signed webhook once and runs the agent on it as untrusted data`.
- Trust is the lower of what the surface says and what the caller is
  (`engine/test/hub.test.ts › trust is the lower of what the surface says and what the caller is`).
- Engine content never poses as the user: role rules are enforced in the store
  (`store/test/conversation.test.ts › refuses messages that break role rules, and stores nothing`).
- Untrusted turns cannot switch the conversation to another agent: `escalate_tier` is not offered to them, because a
  switch would outlast the turn (ADR 0037 §5).
- A tool that opens a web address the model wrote asks first, unless the host is in `egress.auto_approve`, since an address can
  carry data out (ADR 0037 §17; `tools-core/test/egress.test.ts › asks about a site that is not listed, and sends nothing before the answer`;
  `tools-image/test/image.test.ts › asks before it opens a link to a site that is not listed`; #118, #120).
- Outside callers do not get the files of the shared workspace unless the agent's `trust.untrusted_tools` names them (ADR 0037 §16;
  `cli/test/a2a.test.ts › cannot have the workspace read to it, unless the agent allows that by name`).
- Untrusted turns get no memory (`memory/test/service.test.ts › none and untrusted turns neither`).

- Auto-fed memory and memory_search/history_search results are fenced as untrusted data
  (13 D17, closed in P8-04).

*Open:* there is no pluggable guardrail chain, no per-turn taint that suspends session grants,
and no MCP description pinning (ISS-018, #83). What a trusted turn can still send out without an
approval: a message to a connected P2P agent (`send_p2p_message`), and calls to MCP tools that say they only read.

### ASI02 Tool Misuse and Exploitation

*In OneAgento:* the agent is steered into using a legitimate tool harmfully: overwriting files,
running shell commands, fetching internal URLs, sending files out.

*Controls:*
- One choke point, `ToolPipeline.run`. It applies `approval_required` whatever the tool's own
  code does; unknown tools fail closed. Tests: `engine/test/loop.test.ts › suspends the turn on a call that needs approval, showing the approver the full effect`;
  `engine/test/hub.test.ts › suspends, then runs exactly the approved call`.
- The approver sees exactly what will run (the full content of a write), and exactly those
  arguments run (`tools-core/test/tools.test.ts › asks before overwriting, showing the new content, and runs exactly what was approved`).
- "No prompt needed" checks hold when the tool runs: a write or copy that skipped approval
  only creates files (`› a write or copy that skipped approval never replaces a file that appeared in the meantime`).
- Workspace jail with symlink resolution, for every file tool and for search
  (`› every file tool refuses paths outside the workspace, even after approval`;
  `› search and glob never follow a link out of the workspace`).
- The shell auto-approve list is strictly read-only. It refuses substitution, redirection,
  unsafe flags, paths outside the jail (attached short-flag values included) and
  path-qualified programs. git is not in the defaults, because repository config can name
  programs (`› auto-approves only plainly read-only commands that stay inside the workspace`).
  Shell expansions the check does not follow (`{a,b}`, `~user`, `.*`, zsh qualifiers) and flags that
  walk through links always ask. The real shells judge it in property tests (#103), which also check that no
  command that runs without asking writes a file (`› an auto-approved command writes nothing, inside or outside the workspace`).
- A search pattern the model wrote runs in a thread of its own with a time limit, so it cannot hold up the
  server (`tools-core/test/pattern.test.ts › a runaway pattern can be cancelled, and holds nothing up meanwhile`).
- Egress guard against private, loopback, link-local and CGNAT addresses, which connects to
  the address it checked (`tools-core/test/egress.test.ts › connects to the checked address, never resolving the name again`).
  Private IPv4 addresses inside NAT64 or 6to4 ones are refused too, and a redirect to another site gets
  none of the caller's headers and no data (`tools-core/test/egress.test.ts`, #104).
- Tool errors and outputs are masked and size-capped (`engine/test/loop.test.ts › masks secrets in a failing tool`).

- One contract test walks every `approval_required` tool in the real registry through every
  loop variant (chat, schedule, heartbeat, alert, inbound, A2A, P2P, sub-agent): nothing runs
  without a grant (`cli/test/engine-contracts.test.ts`, ISS-003, ISS-AC-03).
- Property tests of the jail and the shell parser (fast-check, `tools-core/test/properties.test.ts`,
  ISS-AC-04). They found and closed two symlink escapes.
- The self-config MCP URL passes the egress guard (ISS-027). New files and appends ask first by
  default (`file_ops_tools.ask_all_writes`).

*Open:* nothing known beyond the review (#75).

### ASI03 Identity and Privilege Abuse

*In OneAgento:* a low-privilege principal gains more power: mints a stronger key, answers
someone else's approval, reads another user's session, or rides the operator's identity
through the agent.

*Controls:*
- Scopes per role, and ownership enforced in the repository layer
  (`store/test/conversation.test.ts › ownership is checked in the store, not left to callers`).
- Delegation has a ceiling: API keys only for roles within the maker's scopes, trusted-user
  keys only from `*` (`cli/test/api.test.ts › makes API keys only for roles within what the maker holds`).
  Admin pairing needs `*` (`› keeps admin pairing for full operators`).
  Approvals only by the owner or `sessions:all` (`engine/test/hub.test.ts › only the session owner (or an operator over all sessions) with the scope may answer`).
- Config changes are checked leaf by leaf against locks and `mutableBy`. An agent can never
  set operator-only keys (credentials, auth, endpoints)
  (`config/test/config.test.ts › a change to a whole section obeys the locks and rules of every setting it changes`).
- A2A tasks are isolated per client (`cli/test/a2a.test.ts › SEC-V01: one caller cannot see or cancel another caller`).

- `workspace.per_user` gives every user but the owner their own folder (SEC-V04 / ISS-011).
- Self-config tools are offered only to callers holding `config:write`, and checked again when
  they run. Added MCP servers may name only secrets the operator set aside
  (`skills.self_config_secrets`) (SEC-V02 / ISS-006).
- JWTs without issuer or audience give posture warnings, and a mixed HS/asymmetric algorithm list
  is an error (SEC-V24 / ISS-023).
- Config paths and data that name `__proto__` are refused in every layer, so a role with
  `config:write` for one section cannot change shared JavaScript objects
  (`config/test/unsafe-keys.test.ts`, #100).

*Accepted:* a device paired as the owner works in the owner's own folder (owner decision, #94), so a
lost phone reaches those files until its pairing is revoked (`DELETE /api/v2/devices/<id>`).

### ASI04 Agentic Supply Chain Vulnerabilities

*In OneAgento:* npm dependencies, MCP servers (stdio commands, remote URLs), skills folders,
optional plugins, peer agents' cards.

*Controls:*
- Lockfile and `npm ci` in CI. Optional plugins live outside the slim image, and a missing
  plugin is reported, not fatal (`cli/test/plugins.test.ts › a missing or broken plugin is reported and the rest still start`).
- MCP tools are classified from annotations through policy packs. Anything not read-only on
  an untrusted server needs approval (`mcp/test/mcp.test.ts › needs approval for anything that is not read-only on an untrusted server`).
  Name clashes are skipped, never shadowed.
- MCP subprocesses get a scoped environment by default (`env_mode: scoped`).

- CI fails on high or critical npm advisories, and Dependabot runs weekly (SEC-V08 / ISS-013).
- Unpinned `npx`/`uvx` MCP commands give the posture warning `mcp_unpinned:<id>` (ISS-026).

- Each release build writes an SBOM and stops at a licence nobody looked at (`tools/release/sbom.mjs`). The Docker base is
  pinned by digest. The tests run without the internet in CI (`npm run test:offline`).

*Open:* no provenance yet; it comes with the release workflow (#78, P8-07).

### ASI05 Unexpected Code Execution

*In OneAgento:* the shell tool, git hooks and config drivers, MCP stdio commands added at
runtime, and files the agent writes and later runs.

*Controls:*
- Shell commands need approval unless strictly read-only (see ASI02). The deny list is a
  tripwire, not a boundary. Background tasks are killed at shutdown.
- git is no longer auto-approved, and the config migrator drops Python's git rules with a
  warning.
- Adding an MCP client is self-config: off by default, and every call is approved.
- `public_chatbot` and `sandbox` switch the shell off and lock that.

*Open:* no OS isolation; `sandbox` is a tool-restriction profile (stated in the profile).
Running inside a container is the recommended hardening for exposed deployments (P8-07
compose examples).

### ASI06 Memory and Context Poisoning

*In OneAgento:* an attacker gets text into long-term memory, the knowledge base or the
compaction summary, so later turns act on it.

*Controls:*
- Memory writes check the role's memory mode, and never take content from outside or from
  read-only roles (`memory/test/service.test.ts › but never from outside content or for read-only roles`).
- The summarizer fences outside content (`engine/test/context.test.ts › fences outside content for the summarizer`).
- Users are kept apart in memory and history search
  (`store/test/vectors.test.ts › across conversations, never another user`).
- Collections are stamped with their embedding model, so models are never mixed
  (`memory/test/rag.test.ts › stamps a collection with its model and refuses to mix another model in`).

- Auto-fed memory is fenced as untrusted (13 D17). A recall@k golden fixture guards retrieval
  quality (13 D15 / ISS-065).

*Open:* nothing known beyond ASI01's guardrail items (#83).

### ASI07 Insecure Inter-Agent Communication

*In OneAgento:* A2A (OAuth client credentials, JWT), P2P (Ed25519 identities, encrypted
WebSocket), team rosters, the MCP server endpoint, and sub-agents.

*Controls:*
- A2A tokens carry `aud`/`iss`, the client's status is checked on every use, and the token
  key is separate from the identity key
  (`cli/test/a2a-oauth.test.ts › only valid, unexpired tokens of this key for this base are accepted`;
  `› the token key is its own file (0600), separate from the published identity key (SEC-V16)`).
- Registration and accept callbacks are signed with the key the peer publishes, and pass the
  egress guard (`› SEC-V12/V13: the accept callback needs our registration there`;
  `› SEC-V15: approval callbacks pass the egress guard`).
- P2P refuses plaintext and unsigned requests, limits strangers, and serves only peer routes on
  the public listener (`cli/test/p2p.test.ts › refuses plaintext and unsigned requests by default`;
  `› limits strangers: requests per address per hour and waiting requests (D16)`).
- Inbound A2A and P2P roles are untrusted by default.

- Registration signatures bind the receiving server (14 D4). Accepts carry a `bound_signature`
  over client_id and secret next to Python's form, and `a2a.server.require_bound_signatures`
  makes it mandatory between Node agents (14 D2).
- Rosters have `expires_at`, a version high-water mark that survives restarts, and a replay
  cache (ISS-025). Dates parse safely (14 D23).
- P2P pending secrets are held in memory only (09 D12).
- A2A callers get a reference, not raw error text (ISS-031).

*Open:* no `jti` denylist, by decision: revoking a client takes effect at once and tokens live
one hour (SEC-V16 / ISS-015, ADR 0018). Strict bound signatures are off by default, for Python
peers.

### ASI08 Cascading Failures

*In OneAgento:* a hung tool, model or MCP server stalls sessions. Retries amplify load. One
replica's failure leaves others in a bad state. Runaway sub-agent trees.

*Controls:*
- Tool deadlines; a hung tool becomes an error result
  (`engine/test/loop.test.ts › a tool that throws or hangs becomes an error result`).
- The gateway retries with jittered backoff and never retries after output
  (`llm/test/gateway.test.ts › never retries or falls back after output was produced`).
- Step and token budgets per turn, a session cap, and a daily allowance per user checked
  before every model call (`engine/test/loop.test.ts › stops a long turn at the cap, before the next model call`).
  The allowance reads a usage ledger that outlives conversations, so deleting conversations
  does not give tokens back (#86; `engine/test/p8-04-followup.test.ts › use tokens, delete the conversation: the next turn is still refused at the daily cap`).
- A turn whose events cannot be stored (disk full, database locked) still finishes as an error
  instead of staying `running` (#87).
- Durable inbox with crash recovery. Session leases and singletons across replicas (ADR 0030).
- Live config changes are isolated per component, and the shutdown budget is bounded.
- A per-turn deadline (`budget.timeout_s`) and MCP health checks (`mcp.health_check_ms`)
  (ISS-043); a per-provider circuit breaker (`llm.circuit_breaker`, ISS-120); a bounded inbox
  (`engine.max_queued_messages`, ISS-110).

- An approval is used up before its tool runs, so a crash cannot make it run a second time
  (`engine/test/restart.test.ts`, #102).
- Chaos runs over a whole instance: with random provider and MCP failures every message ends exactly
  once, no call runs twice and nothing gated runs without a yes (`cli/test/chaos.test.ts`, #101).

*Open:* nothing known beyond the review (#75). Load, stop and soak tests are in `tools/load/` (P8-05).

### ASI09 Human-Agent Trust Exploitation

*In OneAgento:* approval fatigue, misleading approval previews, alerts raised by outside
content, and an agent claiming work it did not do.

*Controls:*
- Previews show the full effect (content and byte count) and run exactly what was approved.
- Untrusted input cannot raise approval prompts at all.
- Outside content cannot raise an alert
  (`cli/test/api.test.ts › keeps alerts to their user, and does not let outside content raise one`).
- The step limit makes the model say what is done and what remains.

- The approval event carries a short id, a summary, an argument preview and hash, and a risk
  level; the TUI answers it with one key (ISS-130).

*Open:* whether to keep a ledger of what the agent claims it did is an owner question.

### ASI10 Rogue Agents

*In OneAgento:* an agent that acts outside its mandate: self-modifies its config, spawns workers
with broader tools, schedules itself, or keeps acting after it should stop.

*Controls:*
- Self-config is off by default and every call is approved. Operator-only settings
  (credentials, auth, endpoints, the scheduler switch) are never agent-writable.
- Sub-agents get a subset of the parent's tools (`cli/test/api.test.ts › runs a one-task sub-agent with a subset of the tools`).
- Cancel stops the running turn at once (`engine/test/hub.test.ts › cancel stops the running turn at once`)
  and works across replicas.
- Every config change and token mint/revoke is in the security event log.
- Sub-agent tokens count against the parent's budget (04 D-08). AgentSpec `trust.default`,
  `budget.timeout_s` and `budget.max_tool_calls` are enforced, and the unenforced
  `maxCostPerDay` was removed (04 D-09). The per-job sub-agent token tally is kept on the
  parent's waiting call, so a restart does not lose it (#86).

*Open:* nothing known beyond the review (#75).

## 4. Residual risk per profile

Rating of what is left after the controls above. H = an open item is reachable by the
profile's own callers, M = reachable only with a misconfiguration or a further foothold,
L = not reachable in the profile's shape.

| Risk | personal | public_chatbot | server_bot | sandbox | team_node |
|---|---|---|---|---|---|
| ASI01 goal hijack | M (browsing, files) | L (read-only agent) | M (unattended jobs read outside content) | M | M (peer messages) |
| ASI02 tool misuse | M (owner approves) | L (no shell/files) | M (nobody watches approvals) | L | M |
| ASI03 privilege abuse | L (one user) | L (per-user folders with `workspace.per_user`) | L | L (per-user folders) | M (peer roles) |
| ASI04 supply chain | M | M | M | M | M |
| ASI05 code execution | M (approved shell) | L | M | L | M |
| ASI06 memory poisoning | M | L (`read_only` memory for visitors) | M | M | M |
| ASI07 inter-agent | L (off) | L (off) | L (off) | L | M (strict bound signatures off by default, for Python peers) |
| ASI08 cascading failure | L | M (public load) | M (24/7) | L | M |
| ASI09 trust exploitation | M | L | M | L | M |
| ASI10 rogue agent | L | L | M (schedules) | L | M |

**Notes per profile.**
- *personal*: the owner is the only principal. The main path is indirect injection through
  content the agent reads; approvals for writes and shell are the safety net. `local` trust
  for same-machine requests depends on the Host/Origin guard; a foreign Origin is refused
  (SEC-V11 / ISS-007).
- *public_chatbot*: the agent is pinned to `kb_reader`. Exposure is network-wide, so rate
  limits and budgets matter most. Behind a reverse proxy, list it in `server.trusted_proxies`
  so each visitor gets their own rate-limit bucket (SEC-V10 / ISS-012).
- *server_bot*: unattended. Approvals wait for a human, so a turn that needs one stalls rather
  than acting. Scheduled turns now count against the owner's daily allowance.
- *sandbox*: tool restriction, not OS isolation. Paired devices get their own folders
  (SEC-V04), but an approved shell command can still leave them.
- *team_node*: the highest residual risk. Turn on `a2a.server.require_bound_signatures` when
  every peer is a Node agent. Run it on a host where the agent's OS user has nothing else of value.
