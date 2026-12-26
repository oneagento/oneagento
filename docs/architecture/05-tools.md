# 05 — Tools: contract, providers, policy, approvals, built-ins

Status: **BUILT** (design; ADRs override it) · Principles: P1, P4, P6, P10 · Replaces: spec 06 (framework), spec 07
(catalog) structure.

## 1. Tool contract

```ts
interface ToolDefinition<A = unknown> {
  name: string;                         // unique in a ToolView; MCP tools may be namespaced (D-TOOL-NS)
  description: string;
  input: ZodType<A>;                    // → JSON Schema for the model
  meta: ToolMeta;
  approvalPolicy?(args: A, ctx: ToolContext): 'skip' | 'ask' | 'deny';   // e.g. shell auto_approve allowlist
  preview?(args: A, ctx: ToolContext): Promise<EffectPreview>;           // full effect shown to approver
  execute(args: A, ctx: ToolContext): Promise<ToolResult>;
}

interface ToolMeta {
  group: string;                        // 'file_ops' | 'shell' | 'mcp:github' | …
  modes: ('r' | 'w' | 'x' | 'net')[];   // read / write / execute / network
  criticality: 'low' | 'mid' | 'high';
  permission: 'auto' | 'approval_required' | 'never';
  core?: boolean;                       // always exposed (never deferred)
  sessionKinds?: Session['kind'][];     // where the tool may appear
  idempotent?: boolean;                 // safe for at-least-once resume
}

interface ToolResult {
  status: 'ok' | 'error' | 'pending';
  content: Part[];                      // what the model sees
  artifacts?: MediaRef[];               // stored via MediaService, delivered to channels
  pending?: { kind: PendingKind; ref: string; suspend: boolean; expiresAt?: number };
  ledger?: LedgerEntry[];               // files written, commands run (outcome ledger)
}

interface ToolContext {
  session: SessionInfo; turnId: TurnId; principal: Principal;   // tools see who is calling (P6)
  trust: 'trusted' | 'untrusted';
  jail: Jail;                          // single filesystem policy (§5)
  egress: EgressGuard;                 // outbound HTTP for model-supplied URLs
  media: MediaService; memory: MemoryService; config: ConfigView; logger: Logger;
  signal: AbortSignal;
  emit(e: ToolProgress): void;         // progress → tool.call/tool.result events
  suspend(kind, ref, opts): ToolResult;  // helper producing a pending result
}
```

No error-string sniffing: status is explicit. A tool that did not do what it was asked returns
`failure(reason)`; finding nothing is an answer (ADR 0037 §11). MCP results are mapped via `isError` plus a
classifier only for MCP text content (spec 06 §4.10).

## 2. Tool providers and assembly

The 27 hard-coded assembly phases (spec 06 §4.1) become a registry of providers:

```ts
interface ToolProvider {
  id: string;                    // 'builtin:shell', 'mcp', 'workers', 'skills', 'a2a', 'subagents', 'memory', …
  priority: number;              // stable order → prompt-cache stability
  configPaths: string[];         // reload when these change
  enabled(cfg: ConfigView, kind: Session['kind']): boolean;
  load(ctx: ProviderContext): Promise<ToolDefinition[]>;
}
```

`ToolRegistry` holds the union. **ToolView** is computed per model call:

```
ToolView = registry
  ∩ enabled(config)                    // config-level toggles
  ∩ spec.tools selector                 // AgentSpec
  ∩ role/principal policy               // scopes, trust (untrusted selector)
  ∩ session overrides                   // per-session enable/disable
  ∩ sessionKind filter
  → permitted set   (ONE function: permitted(session, principal) — fixes spec 06 D-08/D-09)
  ∩ exposure state                      // deferred loading: core + loaded via load_tools
  → exposed set (schemas sent to the model)
```

The permission/exposure split is kept (spec 06 note 5). `load_tools` exposes permitted
tools on demand; calling a permitted-but-unexposed tool auto-exposes it (kept). A turn that
may not use `load_tools` (a sub-agent, an agent with its own list of names) is shown every
permitted tool, and an agent's `tools.always` are always shown to it (ADR 0037 §10).
`ToolSelector` gets a real `and()` combinator.

## 3. Tool execution pipeline

All tools, including MCP and worker tools, go through one pipeline (fixes spec 06 D-21):

1. **Validate** args (Zod) → on failure `error` result with message (model self-corrects).
2. **Permission** check against the permitted set (guards hallucinated names).
3. **Auto-expose** if permitted but not exposed.
4. **Approval**: `meta.permission` + `approvalPolicy(args)` + session/role grants →
   `skip | ask | deny`. `ask` → create `PendingToolCall{kind:'approval'}` with
   `preview()` (full effect: diff for writes, full command for shell) → result `pending`.
5. **Execute** with `ToolContext`, timeout, abort.
6. **Normalise** outcome; store artifacts; redact secrets from content.
7. **Audit**: ledger, telemetry span, `tool.result` event.

Parallel tool calls run concurrently with a per-turn limit; results are appended in call
order.

Approval rules:
- Approver must hold scope `approvals:resolve` **and** own the session (or `sessions:all`)
  — fixes spec 11 ownership gap.
- Approval payload is immutable: the approved call executes exactly the previewed args;
  re-calls are new approvals (fixes spec 07 "write_file content swap").
- Grants: `once | session | always(tool, argsPattern)`. **Pending requests are persisted
  and survive restart; `session` grants are memory-only and reset on restart** (owner
  principle P14). `always` grants are operator config (`tool_policy.grants`), not runtime
  state.
- Approvals can be answered from any channel with an `approvals` capability (web buttons,
  Telegram/Discord inline buttons, CLI prompt, API) — spec 10 Q-5.
- MCP default (D-MCP-GATE): each `mcp_clients[]` entry has `trust: untrusted | reviewed`
  plus optional **policy packs** (YAML metas for known servers). Untrusted → write/exec
  tools require approval.

## 4. Built-in tool packages

| Package | Tools (spec 07 / spec 06 App. A) | Notes |
|---|---|---|
| `tools-core` (shipped) | shell (`run_command`, `get_command_output`, `kill_command`, `list_commands`, `monitor_command`); file ops (read/write/edit/list/glob/grep/move/delete…); `send_file`; `http_check`; `get_current_time`; memory (`memory_search/save/list/forget`); scheduler (`schedule_task`, `list/cancel/edit_scheduled_task`, `mark_task_done` with ownership check); session control (no `sleep_wait`, ADR 0037 §12; `escalate_tier`, `summarize_session`, `notify_user`); sub-agents (`spawn_agent`, `assign_agent`, `answer_agent`, `close_agent`, `list_agents`, `ask_parent`); self-config (`get/set config`, `add_mcp_client_live`, model refs…); `load_tools`; `knowledge_search`; `history_search` | self-config tools authorise against the principal's scopes and key `mutableBy` metadata (§03) |
| `tools-image` (optional) | `read_image`, `save_image`, OCR (`tesseract.js`) | |
| `tools-imagegen` (optional) | image generation via media-gen providers | |
| `tools-videogen` (optional) | video generation as **provider_job** pending calls (no 10-min turn) | needs ffmpeg |
| `tools-audio` (optional) | transcribe, TTS via configured speech providers (no keyless Google) | |
| `tools-desktop` (optional, never in Docker) | `screenshot`, `record_audio`, `play_audio`, `speak` | |
| `network` | `a2a_*`, `p2p_message`, `list_agents` remote | §11 |

Exact names, args, results and error strings follow spec 07 §4 unless a decision changes
them; user-visible strings are kept verbatim where tests assert them (spec 16 Q6).
Renamed: Python's `glob_files_tool` is `glob_files` (spec 07 D8); `agento migrate-config`
rewrites the old name in tool selectors (`TOOL_RENAMES`). A hand-written selector that still
names it matches `glob_files` (`TOOL_ALIASES` in contracts) and gets a config warning (#91).

## 5. Shared safety services

- **Jail** (one filesystem policy for every tool — spec 07 D1/D2): roots (`workspace`
  default), read-only roots, deny globs; `resolve(path, {cwd})` with symlink resolution;
  relative paths resolve against the shell's persisted cwd if inside the jail, else the first
  root (D-JAIL-REL). Per-user workspace directories (fixes spec 12 V04, ISS-011), as built:
  `workspace.per_user: true` gives every user other than the owner (`identity.default_user_id`)
  a jail rooted at `<first root>/users/<user>` (`WorkspaceJails`, user ids that are not plain
  names are hashed), used by the file tools, the shell's working directory and auto-approval
  path check, `send_file`, `save_attachment` and the plugin tools through
  `WORKSPACE.jail(principal)`. Engine turns acting for a user carry that user's id. The owner
  keeps the whole workspace, also from a device paired under the owner's user id (owner decision, #94). On in the `sandbox` and `public_chatbot` profiles; `personal`
  shares one folder. The shell itself is not OS-isolated: a command that asks first can still
  `cd` out, which is why public profiles switch the shell off.
- **Output caps** (spec 07 D6): `read_file` returns at most `file_ops_tools.max_read_chars`
  (40 000) per call, cut at a line, and `list_directory` at most
  `file_ops_tools.max_list_entries` (500) entries; both name the `offset` to continue from.
- **Shell**: process groups, kill tree, timeouts, output caps, scoped env (allowlist + secrets
  never inherited), background task registry as an engine service (per session, observable
  via API, killed on session close; survive restart = D-SHELL-PERSIST). As built (spec 07
  D24): tasks live in memory only and their logs in a temp folder that `killAll()` removes at
  shutdown; after a restart they are simply gone (no `lost` marker or system event yet).
  Foreground output is captured in memory up to 5M characters (D19), then cut in the middle
  to `command_tools.max_output_chars`.
- **EgressGuard**: undici dispatcher; resolve DNS once and pin; block private/link-local/
  metadata ranges unless allowlisted (`egress.allow_hosts`: names, addresses or CIDR ranges); per-tool allowlists; size/time caps. Used by
  `http_check`, fetchers, KB URL loaders, webhooks out.
- **Secret redaction**: known secret values (SecretResolver) masked in tool results, logs and
  events.

## 6. Skills

- Format aligned with Anthropic Agent Skills: `SKILL.md` with YAML frontmatter
  (`name`, `description`, optional `allowed-tools`, `agents`), plus resources folder.
- Sources: instance `skills/`, agent packs, plugins. Paths resolve against the instance root
  (D-SKILLS-ROOT). Watched for live reload.
- Exposure: name+description in the prompt; full body loaded by the `skill` tool or slash
  expansion (kept: spec 06 §4.12).
- As built (P8-04, ISS-042/062): a skill loaded since the user's latest message (by `load_skill`
  or `s/<name>`) is active for the rest of that request; its `allowed-tools` narrow the turn's
  tools through the skills stage's `toolSelector` (spec ∧ untrusted ∧ session ∧ skill), with
  Claude Code names mapped (Bash → run_command, Read → read_file, Grep → search_files, …) and
  `load_skill` kept. `always_inject` skills do not narrow. Frontmatter that breaks the Agent
  Skills rules (name format, folder match, description length) is logged and still loaded.
  `AGENTS.md` is not read (not planned).

## 7. MCP and worker tools

Provided by `McpClientManager` (§11): one connection per **config hash** with single-flight
connect, health, reconnect with backoff, OAuth, sharing scope `process | user | session`
per client (D-POOL-SCOPE). Worker agents are MCP clients with `kind: worker` and appear in
capabilities as workers. Tool names: raw by default with collision detection; optional
`namespace: true` per client (D-TOOL-NS).
