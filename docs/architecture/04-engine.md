# 04 — Engine: sessions, turns, agent loop, messages, events

Status: **BUILT** (design; ADRs override it) · Principles: P4, P5, P7, P8, P10 · Replaces: spec 04 (runtime), spec 08
(engine core) structure; keeps their behaviour unless a defect is listed.

## 1. Core domain model

### 1.1 Message model (owned, framework-free)

Replaces LangChain messages and `lc_json` (spec 04 §3.1, spec 09 §4.4).

```ts
type Role = 'system_prompt' | 'user' | 'assistant' | 'tool' | 'system_event';

interface Message {
  id: MessageId;                 // ULID, one id space with persisted rows
  sessionId: SessionId;
  turnId?: TurnId;
  seq: number;                   // monotonic per session
  role: Role;
  parts: Part[];
  author?: { kind: 'human' | 'agent' | 'engine'; principalId?: string; displayName?: string };
  meta: {
    eventKind?: 'summary' | 'state_snapshot' | 'context_overflow' | 'recovery'
              | 'trigger' | 'approval' | 'resume' | 'error_note' | string;
    model?: { id: string; provider: string; providerMessageId?: string };
    usage?: Usage;
    trust?: 'trusted' | 'untrusted';
    channelId?: string;          // origin channel
  };
  createdAt: number;             // epoch ms
}

type Part =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; callId: string; name: string; args: unknown }
  | { type: 'tool_result'; callId: string; name: string; status: 'ok' | 'error' | 'pending';
      content: Part[]; pending?: { kind: PendingKind; ref: string } }
  | { type: 'media'; mediaId: string; mime: string; kind: 'image' | 'audio' | 'video' | 'file';
      inline?: boolean }         // inline = model must see it (vision); else reference only
  | { type: 'data'; source: string; trust: 'untrusted'; json?: unknown; text?: string }; // P-untrusted
```

Rules (P5, owner role-hygiene rule):
- `user` only for real human input; `assistant` only for real model output.
- Engine-authored input (trigger prompt, approval outcome, recovery note, error note, summary)
  is `system_event` with an `eventKind`.
- An async outcome for a pending tool call **patches** that call's `tool_result` part
  (status `pending` → `ok|error`) and is recorded as a revision; no fabricated pairs.
- Untrusted external content (webhook payload, social post, peer message, fetched page) is a
  `data` part tagged with source and trust — never instructions.
- **Wire adapters** (per provider, in `llm`) turn this into the provider format: one leading
  system prompt; `system_event` → tagged user-role block (`<engine-event kind="…">`);
  `data` → fenced, labelled block; media → provider image/file parts; cache markers.
- Participant tagging (`[AgentName]: …`, spec 04 Q-10) moves to `author`; the wire adapter
  renders it.

### 1.2 Session

```ts
interface Session {
  id: SessionId; ownerUserId: UserId; tenantId?: string;
  agent: AgentSpecRef;          // which AgentSpec this session runs (see §2)
  kind: 'chat' | 'heartbeat' | 'trigger' | 'subagent' | 'peer' | 'incident';
  parentId?: SessionId;          // sub-agents, incidents
  visibility: 'normal' | 'private' | 'system';
  modelOverride?: ModelRef;      // per-session pin
  toolOverrides?: ToolSelectorPatch;
  state: 'idle' | 'running' | 'suspended' | 'closed';  // suspended = waiting on pending call(s)
  createdAt, lastActiveAt;
}
```

`Session` is persisted data. Runtime objects are separate and disposable:
`SessionRuntime` (bound AgentSpec, ToolView inputs, prompt cache key, MCP leases) and
`SessionActor` (inbox + executor). This is the split of the 2,249-line `AgentSession`
(spec 04 §10 note 1).

## 2. AgentSpec — the unit of "what the agent is"

AgentSpec is the centre of the domain↔personal spectrum (spec 03 §6, spec 04 Q-06). Every
field is **enforced** (spec 04 found most were parsed but ignored).

```ts
interface AgentSpec {
  id: string; extends?: string;               // catalog inheritance (kept)
  description?: string;
  prompt: { system: string | FileRef; append?: string[]; variables?: Record<string,string> };
  model: { position?: string; id?: string; fallback?: string[] };   // binds a model role
  tools: ToolSelector;                         // groups, names, modes(r/w/x), max_criticality, mcp clients
  skills?: string[] | 'all';
  knowledge?: string[] | 'all' | 'none';       // KB ids
  memory: { mode: 'private' | 'read_only' | 'none' };
  trust: { default: 'trusted' | 'untrusted'; untrustedToolSelector?: ToolSelector };
  budget: { maxSteps: number; maxTokensPerTurn?: number; maxToolCalls?: number; timeoutS?: number };
  compaction?: { instructions?: string; triggerPct?: number };
  subAgents?: { allowed: boolean; maxDepth: number; maxConcurrent: number; specs?: string[] };
  escalateTo?: string;                         // reversible escalation (spec 04 Q-09)
  approvals?: { policy: 'default' | 'strict' | 'auto_readonly'; approverScopes?: string[] };
}
```

As built (P8-04): `packages/engine/test/spec-fields.test.ts` fails when a field of the schema has
no reader. `trust.default: untrusted` caps every turn of the agent at untrusted; `budget.timeoutS`
is one deadline for the whole turn (it fails as a `budget` error, not a cancellation);
`budget.maxToolCalls` answers calls past it without running them and asks for a final answer, like
`maxSteps`; sub-agent tokens count against the parent's next turn and its conversation's cap
(ADR 0012 §7). Dropped as unread: `budget.maxCostPerDay` (prices are not known per model; token
budgets are the budgets) and `compaction.strategy` (there is one compaction) and `memory.scopes`
(no use for it). `memory.mode` narrows the caller's memory access while the agent works, for recall,
the memory tools and the facts kept from summaries; it never widens it (13 D5, #74). `prompt` and
`approvals` above were never built: the spec has `instruction`/`instructionFile`, and approvals
follow each tool's `permission`.

**Binding a session to a spec** — one function, precedence from spec 17 §7.4,
result stored on the session:
1. **role pin** (`role.agent`) — a security ceiling, nothing below can override it;
2. **sticky escalation** (`escalateTo` taken earlier in this session);
3. **trigger binding** (`schedules[].agent`, heartbeat spec, webhook trigger);
4. **channel binding** (`channels.telegram.agent: support_bot`);
5. **client choice** (`POST /api/v2/sessions {agent}`, MCP/A2A param) — honoured only if
   the principal's role lists it in `auth.roles.<r>.agents` (open question O2);
6. `default_agent`.

Escalation is reversible (`de-escalate` after N turns or on command — spec 04 Q-09).

**Agent packs**: a directory or npm package with `agent.yaml` (one or more specs, skills,
knowledge sources, prompt files, required plugins). This makes a domain agent portable
across deployments (§03).

## 3. Ingress

Single entry for all surfaces (spec 08 §4.3, spec 10 note 4, spec 12 note 2):

```ts
interface InboundEnvelope {
  surface: SurfaceId;            // 'web' | 'telegram' | 'mcp' | 'a2a' | 'p2p' | 'cli' | 'trigger' | …
  connectionId?: string;         // for reply routing
  principal: Principal;          // REQUIRED (P6); triggers use a system principal
  target: { sessionId?: SessionId; agent?: string; newSession?: boolean; platformRef?: string };
  content: Part[];               // text, media refs (already stored), data parts
  idempotencyKey?: string;       // platform message id etc.
  trust?: 'trusted' | 'untrusted';   // requested; final trust = min(requested, principal policy, source policy)
}
```

Pipeline: validate → **authorize** (scope `chat:send`, session ownership) → **rate limit &
budget** (per principal, per role) → **identity resolve** (platform user → `UserId`, linking)
→ **media intake** (store blobs, size/type limits) → **dedupe** (idempotency key) →
**session resolve/create** (spec binding §2) → **persist inbound** (durable inbox row) →
enqueue `UserMessage` command → ack with `{sessionId, messageId}`.

Persist-before-process gives crash safety: inbox rows without `processedAt` are replayed or
surfaced at boot (decision D-RECOVERY, §14).

A stop, a crash and a move to another replica all end the same way (#102, `engine/test/restart.test.ts`):
- The command whose turn was cut off stays in the inbox and is run again, after a `recovery` note that
  its tools may have run already. `turn.cancelled` then carries `reason: interrupted`; a turn a person
  cancels has no reason and stays cancelled.
- A command that is run again first looks whether its turn had ended, so nothing is answered twice.
- An approval is used up **before** its tool runs. If the process dies while it runs, the tool is not run
  again: its result is stored as unknown, and the model is told to check. Approved tools run at most once.
- `tools/load/shutdown.mjs` checks this on a real server with many turns running.

## 4. SessionHub and SessionActor

- `SessionHub` owns runtime lifecycle: get-or-load actor, idle eviction (TTL), max
  concurrent sessions per user and global (excluding drafts/sub-sessions — spec 08 Q-8),
  close, erase.
- **Lazy heavy resources**: a newly created session is a *draft* (no MCP leases, no prompt
  build) until its first command (spec 08 note 8).
- `SessionActor` = one durable inbox + one executor. **Every** input is a command:

```ts
type SessionCommand =
  | { t: 'user_message'; messageId; envelope }
  | { t: 'system_event'; kind; content: Part[]; trust }
  | { t: 'trigger_fire'; jobId; prompt: Part[]; trust; policy }
  | { t: 'tool_resume'; callId; outcome: ToolOutcome }        // approvals, sleep wake, bg cmd, child report, video job
  | { t: 'cancel'; reason }
  | { t: 'set_model' | 'set_tools' | 'rebuild' | 'compact'; … }
  | { t: 'close' };
```

- Ordering: FIFO per session; `cancel` is out-of-band (aborts the running turn's
  `AbortController`).
- **Mid-turn injection** (spec 04 Q-02): policy `queue` (default) or `inject_at_safe_point`
  — new `user_message`s are folded into the running loop between model calls.
- Concurrency across sessions is bounded by a global executor pool (default
  `min(32, cores*8)` concurrent turns) plus per-provider concurrency limits in the gateway.
- Multi-replica (P8-03, ADR 0030 step 4): on Postgres an actor runs only on the replica holding the
  session's lease (`session_leases`), held while it works through the inbox. Other replicas store
  commands in the shared inbox for the holder; cancel and compaction results cross via the lease
  row and the inbox.

## 5. Turn pipeline

A turn is created for each command that requires model work. Middleware chain (kept from
Python's `TurnRunner`, spec 04 §4.1, but explicit and pluggable):

| Order | Stage | Responsibility |
|---|---|---|
| 1 | `openTurn` | turn row (`running`), trace span, turn budget, `TurnContext` in ALS |
| 2 | `resolveTrust` | trust = min(principal, source, spec); pick ToolView variant |
| 3 | `expandSkills` | slash-skill expansion |
| 4 | `buildContext` | capabilities block (P4), memory auto-feed, KB hints, time, recovery notes |
| 5 | `appendInput` | persist input message(s) (`user` / `system_event` / `data`) |
| 6 | `reactLoop` | §6 |
| 7 | `closeTurn` | final message, usage, outcome ledger, turn `ok`, emit `turn.completed` |
| 8 | `postTurn` | schedule compaction (ContextManager), fact extraction (MemoryService) |
| err | `handleError` | classify `LlmError`, persist `system_event{error_note}`, turn `error`, emit |

Plugins may insert stages by name (`before: 'reactLoop'`).

**Cache-stable prompt layout** (owner principle, ADR-001 D5) — the PromptBuilder always
produces, in order:
1. tool schemas (stable order from provider priority);
2. system prompt = spec instruction + skills index + agent catalog — **no time, no channel,
   no per-turn data**; `{{vars}}` rendered once at load; hashed as `promptVersion`;
3. append-only history (compaction is the one planned rewrite);
4. newest input with a `<turn_context>` block: time, memory hits, origin channel, recovery and
   approval notes, capabilities drift.

A golden test pins prefix stability across turns.

**Outcome ledger** (P4; ties to owner's open "done-claims ledger" question): each turn
records tools called with status, files written, commands run with exit codes, pending
calls. Exposed in the `turn.completed` event, UI and job log. Engine-generated "facts" in
the next turn's capabilities block can reference it (e.g. "last build command exited 1").
Decision D-LEDGER.

## 6. ReAct loop (own implementation)

```
loop step = 1..spec.budget.maxSteps:
  view   = ToolView.compute(session, spec, principal, exposure)       // per call (no graph rebuild)
  ctx    = ContextManager.prepare(history, view, modelInfo)           // may compact in-loop
  result = LlmGateway.stream({position|model, messages: ctx, tools: view.schemas, signal})
           → emits text.delta, reasoning.delta, usage
  persist assistant message (parts: text + tool_calls)
  if no tool calls → break (final)
  results = ToolExecutionPipeline.runAll(calls, ctx)                  // parallel, ordered results
  persist tool_result parts
  if any result.status == 'pending' && result.suspend → session.state = suspended; end turn
  if injected user messages (policy) → append
end → if step limit reached: system_event{budget_exhausted}; final summary call without tools
```

Properties (fixes from spec 04/05):
- **Retry** is per model call inside the gateway (transient classes, `Retry-After`).
- **Fallback** to the next model only if the failed call produced **no output** (no tokens,
  no tool calls) — tools never run twice (spec 04 D-02, spec 05 AI-07). Fallback models get
  the *same* ToolView (AI-04).
- **Overflow**: `context_overflow` → `ContextManager.compact(aggressive)` → retry once.
- **Malformed tool call**: return a `tool_result{status:error}` with the validation message
  so the model can correct itself (spec 04 D-05).
- **Cancellation** via `AbortSignal` through gateway, tools (shell kill), MCP calls.
- **Streaming**: true token deltas (`text.delta`) to channels that support them.
- **Budget** checked per call: steps, tokens, cost (ModelInfoService pricing), wall clock.

## 7. Suspend / resume (pending tool calls)

One primitive for approvals, `sleep_wait`, `ask_parent`, background shell completion,
long provider jobs (video), human-in-the-loop questions (spec 06 note 4):

```ts
interface PendingToolCall {
  callId; sessionId; turnId; toolName; kind: 'approval' | 'sleep' | 'child' | 'bg_command'
       | 'provider_job' | 'question';
  ref: string; payload: unknown;          // e.g. approval request with full effect preview
  createdAt; expiresAt?; status: 'waiting' | 'resolved' | 'expired' | 'cancelled';
}
```

- Persisted (`pending_tool_calls` table); survives restart (spec 06 Q-1 → yes).
- Tool returns `{status:'pending', pending:{kind, ref}, suspend: boolean}`.
  - `suspend: true` → turn ends, session `suspended`; resume arrives as `tool_resume`
    command → the result part is patched → a new turn continues the loop.
  - `suspend: false` → turn continues; the result is patched later and a `system_event`
    informs the model (background command semantics).
- Inline short wait for approvals (Python: 15 s) is a configurable optimisation, default 0
  (pure suspend) in server mode, 15 s in desktop (decision D-APPROVAL-WAIT).
- Expiry handled by the JobQueue (§12).

## 8. Sub-agents

One primitive: **child session** (spec 04 Q-07). `spawn` (ephemeral, returns report) and
`assign` (persistent named worker) differ only by `persistent: boolean`.
- Child gets a ToolView ⊆ parent ToolView ∩ child spec selector (containment).
- Tokens/cost count into the parent turn's budget.
- Depth limit `spec.subAgents.maxDepth` (default 1, spec 04 Q-08).
- Child ↔ parent communication through `tool_resume` (child report answers the parent's
  pending call) and `ask_parent` (child suspends with `question`).
- Child events are emitted on the child session and mirrored as `subagent.*` summary events
  on the parent.
- Persistent workers survive restart (they are sessions) and are addressable by name
  within the parent.

## 9. Events

### 9.1 Envelope and union

```ts
interface EngineEvent<T extends EventType = EventType> {
  v: 2;
  id: EventId;                     // ULID
  seq: number;                     // per session, gap-free; assigned in the same tx as the state change
  sessionId: SessionId;
  ts: number;
  type: T;
  payload: EventPayload[T];
  turnId?: TurnId;
  origin?: { surface: SurfaceId; connectionId?: string };
}
```

Event types (one Zod union in `contracts`; replaces 25 ad-hoc Python types — spec 08 §4.6,
spec 11 note 4):

| Group | Types |
|---|---|
| session | `session.state` (idle/running/suspended/closed), `session.closed`, `session.model_changed`, `session.tools_changed`, `session.agent_changed` |
| turn | `turn.started`, `turn.completed` (final text, usage, outcome ledger), `turn.failed` (LlmError), `turn.cancelled`, `turn.retry`, `model.call` (one per model call: model, roles sent, characters, tool count, duration, usage or error — the job log's request step) |
| stream | `text.delta`, `reasoning.delta`, `message.saved` (full persisted message) |
| tools | `tool.call`, `tool.result`, `tool.pending`, `tool.resumed`, `tools.exposed` |
| approval | `approval.requested` (full effect preview), `approval.resolved` |
| context | `compaction.started/completed/failed/skipped` |
| subagent | `subagent.started`, `subagent.finished`, `subagent.question` |
| presence | `presence.changed` |
| system | `diagnostics.changed`, `config.changed`, `notification.created` (non-session stream) |

### 9.2 Delivery

- `EventBus` (in-process, interface allows Redis Streams/NATS) publishes to subscribers by
  `sessionId` (and `system` topic). Subscribe by session, deliver per connection — fixes the
  N-tab duplication and the wrong-listener-key bug (spec 10 D-01/D-02).
- `EventLog` persists every event except `text.delta`/`reasoning.delta` (they are folded into
  `message.saved`). Retention: per session count **and** age (decision D-RETENTION).
- Subscribe protocol: `subscribe(sessionId, sinceSeq?)` → if `sinceSeq` older than retention
  → `snapshot` (session state, last N messages, pending approvals) + `replay.truncated`;
  else replay from `sinceSeq`; then live. Clients dedupe by `id`.
- The event log row is written in the same transaction as the state change it describes
  (better-sqlite3 sync tx), so seq is gap-free; events for sessions without a row are
  impossible because sessions are created before events (fixes spec 08 D-1).

### 9.3 Event consumers

Channels (render), JobLogger/session log (JSONL sink — derived from the event stream, spec 04
Q-12), Telemetry, Notifier (selected events), MCP progress notifications, A2A task updates.

## 10. Housekeeping

`Housekeeping` service (JobQueue recurring jobs): idle session eviction, draft sweep,
retention pruning (events, messages per profile, media, logs), expired pending calls,
expired link codes/visitor tokens, orphaned blob GC. Each job reports to Diagnostics.

## 11. Mapping to spec requirements

| Spec section | Architecture section |
|---|---|
| 04 §4.0, §4.10 session lifecycle & actor | §1.2, §4 |
| 04 §4.1 turn entry & pipeline | §5 |
| 04 §4.2, §4.3 ReAct, errors/retry/fallback/overflow | §6 |
| 04 §4.4 prompt/context/system events | §1.1, §5 (buildContext), 06-llm §ContextManager |
| 04 §4.5 specs, catalog, escalation, role pinning | §2 |
| 04 §4.6 live tool/model mutation | §4 commands `set_model/set_tools`, 05-tools ToolView |
| 04 §4.7 compaction integration | §5 postTurn, §6 overflow, 06-llm |
| 04 §4.8 persistence, resume, crash recovery, async results | §3, §7, 10-persistence |
| 04 §4.9 sub-agents | §8 |
| 04 §4.11 logging artefacts | §9.3 |
| 08 §4.3 ingress, §4.4 identity | §3, 09-security IdentityResolver |
| 08 §4.5 registry, §4.6 bus, §4.7 event log, §4.8 presence | §4, §9 |
| 08 §4.10 channel supervisor | 02-kernel §6 |
| 08 §4.11 background loops | §10, 12-triggers |
| 08 §4.13–4.15 scheduler, resume/approvals, notifications | §7, 12-triggers |
