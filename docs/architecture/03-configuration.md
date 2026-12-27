# 03 — Configuration: from fully pre-defined to fully runtime

Status: **BUILT** (design; ADRs override it) · Principles: P2, P3, P9 (YAML-only agents), P11 (boot vs runtime) ·
Replaces: spec 02 (system) and spec 03 (reference) structure. Answers decision **N3**.

## 1. Goals

1. **One template, any agent, YAML only.** A developer builds a domain chatbot, a server
   bot or a personal assistant by writing YAML — no code (owner principle P9).
2. **A dial from "locked" to "live".** The same keys can be frozen by the image author or
   changed at runtime by an operator, the web UI, or the agent itself — per key, per
   deployment.
3. **Every value explains itself**: effective value, which layer set it, who may change it,
   what a change requires (live / next turn / new session / restart).
4. **Never crash** on a bad value (P3): invalid values fall back with a diagnostic; only
   security-relevant fields fail closed.

## 2. Documents

Two document kinds, versioned (spec 17 §7.4):

```yaml
# agento.yaml — the deployment ("how it runs")
apiVersion: agento/v1
kind: Instance
profile: [public_chatbot]          # composable, applied in order
plugins: [ "@oneagento/channel-telegram" ]
providers: [...]                   # LLM/embedding connections (§06)
models: [...]
positions: { agent: primary, summarizer: fast }
agents:                            # where agent definitions come from
  default: support_bot
  packs: [ "./agents", "@acme/support-bot@^1" ]   # dirs or npm packages
channels: { web: {...}, telegram: { agent: support_bot, ... } }
auth: {...}  security: {...}  storage: {...}  schedules: [...]  heartbeat: {...}
locks: [ "security.**", "auth.**", "agents.**" ]   # see §5
```

```yaml
# agents/support_bot.agent.yaml — the persona ("what it is"), portable
apiVersion: agento/v1
kind: Agent
id: support_bot
extends: base_chat
description: Answers product questions from the docs
instruction_file: ./prompts/support.md
model: { position: agent }
tools: { groups: [knowledge, http_check], modes: [r], max_criticality: low }
knowledge: [product_docs]
memory: { mode: none }
trust: { default: untrusted }
budget: { max_steps: 8 }
```

- A single-file setup is allowed (`agents:` inline under `Instance`) for small agents.
- An **agent pack** = directory or npm package with `*.agent.yaml`, prompt files, skills,
  KB source definitions and a `pack.yaml` (name, version, `requires: plugins`,
  `requires: positions`). It runs in any deployment that satisfies its requirements;
  unmet requirements → diagnostic, agent disabled, rest of the app runs.

## 3. Layer stack

Effective config = ordered merge, lowest → highest:

| # | Layer | Source | Notes |
|---|---|---|---|
| L0 | **schema defaults** | code (Zod) | safe by default (loopback, risky features off) |
| L1 | **profiles** | `profile: [a, b]` → instance `profiles/*.yaml`, plugin-contributed, built-in (`personal`, `public_chatbot`, `server_bot`, `sandbox`, `team_node`) | composable; later wins |
| L2 | **agent packs** | `kind: Agent` docs | contribute only to `agents.catalog.*`, skills, KBs |
| L3 | **instance file** | `agento.yaml` (+ `include:` fragments) | version-controlled deployment |
| L4 | **environment** | `AGENTO__SECTION__KEY=…`, list items by id `AGENTO__MODELS__primary__MODEL=…`, `*_FILE` variants (Docker secrets) | applied as part of the "file side" baseline |
| L5 | **runtime overlay** | `config_overrides` table in the instance database (`DbOverlayStore`, SQLite or Postgres); in memory only while the database cannot be opened (`MemoryOverlayStore`). There is no overlay file (spec 01 #27) | written by API/UI/CLI/agent; every row has provenance |

Merge rules (kept from spec 02 §4.3/§4.8 where sound):
- Maps merge by key; **lists of identified items merge by `id`** (collections: providers,
  models, mcp_clients, workers, agents, knowledge bases, schedules, authenticators, roles);
  other lists replace whole.
- `./` paths resolve against the instance root, wherever they are written: in `agento.yaml`,
  an `include:` fragment or a profile (not against the declaring file; an accepted deviation
  from spec 17 ISS-073, which asks for the declaring file — one rule is easier to predict, and
  profiles are shared between instances). Each path-typed setting is resolved by the code that
  uses it; other strings (instructions, prompts) are never rewritten (spec 03 D12).
- **Overlay baseline rule** (kept): each overlay entry stores the L0–L4 value it was made
  against (`baseline`). If the file side later changes that key, the overlay entry is
  dropped (`reset_on_change: true`, default) — the image author's new value wins over a
  stale runtime tweak. A dropped entry is reported (info) on the load that drops it and
  deleted from the store, so it is not re-reported on every load (spec 02 D-17).
- Secrets never appear as values: `${secret:NAME}` references resolved by `SecretResolver`
  at use time (§6).
- `${VAR}` interpolation is **not** supported (decision D5 carried over); env overrides and
  secret refs cover the need.

## 4. Schema with per-key metadata

Every key is declared once (core or plugin `configSchema`), with metadata:

```ts
const telegram = section('channels.telegram', z.object({
  enabled: z.boolean().default(false).meta({ impact: 'live', mutableBy: 'operator' }),
  token:   secretRef().meta({ impact: 'live', mutableBy: 'operator', secret: true }),
  agent:   z.string().optional().meta({ impact: 'new_session', mutableBy: 'operator' }),
  allowed_users: z.array(z.string()).default([]).meta({ impact: 'live', mutableBy: 'operator',
           risk: 'open_access_if_all' }),
  mode:    z.enum(['polling', 'webhook']).default('polling').meta({ impact: 'live' }),
}));
```

| Meta | Values | Used by |
|---|---|---|
| `impact` | `live` · `next_turn` · `new_session` · `restart` | change classifier, UI banner, PATCH response |
| `mutableBy` | `none` · `operator` · `agent_with_approval` · `agent` | mutation policy (self-config tools, API) |
| `secret` | bool | redaction, write-only in API schema, stored as ref |
| `risk` | posture rule id | posture engine, `accept_risks` |
| `description`, `examples`, `deprecated` | docs | generated reference, did-you-mean errors |

Generated from the schema: JSON Schema (editor autocomplete), reference docs, API request
validation, UI forms, env-var map, impact rules, mutation policy. This removes the three
hand-kept tables that drifted in Python (spec 02 D-items, spec 03 note 1). Classification is
by **leaf path**, so a nested restart-only key cannot slip through as live (spec 02 defect).

**Boot keys** (P11): instance root, storage DSN and paths, secret store, signing keys, admin
token, bind host/port, CORS, plugin list. Declared `impact: restart`, never applied live; a
runtime change is stored as *pending restart* and shown as such.

## 5. The locked ↔ live dial

Three mechanisms combine:

1. **`mutableBy` metadata** (per key, default from schema).
2. **Locks** in the instance file or a profile: `locks: ["security.**", "agents.catalog.*.tools"]`
   → overlay writes refused for matching paths (`409 config_locked`), and the agent's
   self-config tools never see them as mutable. `locks: ["**"]` = fully pre-defined image.
3. **Role scopes** (`config:read`, `config:write`, `config:write:<section>`, `secrets:manage`).

Examples:

| Deployment | Configuration |
|---|---|
| Public support bot image | `profile: [public_chatbot]`, `locks: ["**"]`, env supplies keys |
| Server bot, operator-tunable | `profile: [server_bot]`, `locks: ["security.**", "auth.**"]` |
| Personal agent | `profile: [personal]`, no locks; agent self-config allowed for `models`, `mcp_clients` with approval |

## 6. Secrets

`SecretResolver` over a chain of `SecretStore` plugins: `env` → `file` (`*_FILE`, Docker
secrets) → instance `secrets.env` (0600, desktop) → OS keychain (optional) → Vault (plugin).
Each registry entry references its own secret name (fixes the shared-env-var collision,
spec 02). Literal secrets in API writes are moved into the secret store and replaced with a
ref; a literal secret in YAML (instance file or profile) is a config warning with the
`agento secrets set` command that fixes it. Loading never writes: it neither moves the secret
nor touches `secrets.env` (spec 03 D11). `secrets.env` is parsed once and re-read only when its
mtime or size changes (spec 02 D-22).

## 7. Loader pipeline

Staged, never throws, produces `{config, issues[]}` (spec 17 §7.4):

`readYaml(sourcemap)` → `deprecations` → `migrate(apiVersion / legacy Python shapes)` →
`applyProfiles` → `resolveAgentPacks` → `resolvePaths` → `envOverrides` → `mergeOverlay` →
`validate` (lenient; fail-closed for `security`/`auth` fields) → `crossRefs` (rule registry:
position → model exists, channel.agent → agent exists, kb → embedding model…) → `freeze`.

Issues carry file + line + column + did-you-mean and a one-line `fix` (ISS-072).
`agento validate [--strict] [--json]` runs the pipeline offline; `agento config show --source`
prints provenance; the startup report's `config` line names the sources (file, profiles,
includes, environment, runtime changes; ISS-081).

**Fail closed** (ISS-070, ISS-071, spec 02 D-14):
- An unreadable on/off switch (`enabled: "false"`, `enabled: 0`) turns its surface off and is
  an error, whatever the default — it is never read as true, and a default-on surface does not
  stay on.
- An unknown key inside a section that has an `enabled` switch turns that section off and is
  an error: `command_tools: {enabeld: false}` must not leave the shell on. The operator fixes
  the key to turn it back on.
- An unknown key whose did-you-mean is a `security` setting is an error; that setting keeps
  its (safe) default. Other unknown keys are warnings.
- Inside an `atomic` item (agent definitions) an invalid value drops the whole item rather than
  defaulting that value, because a default can be looser than what was written (spec 03 D22).

`config.schema.json` (one JSON Schema 2020-12 document, closed objects) is written by
`agento init` beside `config.reference.yaml`, and the starter `agento.yaml` names it in a
`yaml-language-server` modeline (ISS-076). Both are generated from the registered schemas;
agent entries are typed from `AgentSpec` (snake_case, no defaults so `extends` still inherits).

## 8. Runtime: ConfigService

```ts
interface ConfigService {
  snapshot(): ConfigSnapshot;                       // immutable, versioned
  get<T>(path: string): T;
  explain(path): { value; layer; source; mutableBy; impact; locked; pendingRestart? };
  patch(ops: PatchOp[], by: Actor): Promise<PatchResult>;  // validate → policy → lock → store → reload
  reset(paths?: string[]): Promise<PatchResult>;     // agento reset / POST /config/reset
  subscribe(pattern: string /* glob on leaf paths */, fn): Unsubscribe;
}
interface PatchResult { applied: Change[]; rejected: {path; reason}[]; impact: Impact; pendingRestart: string[] }
```

- Snapshots are immutable; a turn reads one snapshot for its whole duration.
- Change events are published per **leaf path** with glob subscription (fixes dotted-section
  patches never reaching the channel supervisor, spec 02).
- Overlay writes are transactional (DB) or atomic-rename + advisory lock (file store).
- Every overlay row: `{path, value|ref, baseline, actor{principalId, via: api|ui|agent|cli},
  reason?, createdAt}` → audit trail and "who changed this".

## 9. Mapping

| Spec | Here |
|---|---|
| 02 §4.1–4.2 instance root, locating files | §2, 14-deployment §instance root |
| 02 §4.3 precedence/layering, 4.8 merge | §3 |
| 02 §4.4 value parsing, 4.18 degradation exceptions | §7 validate, §1.4 |
| 02 §4.5 secrets | §6 |
| 02 §4.6 legacy migration | §7 migrate; Python's config.yaml (+ profile, run-time overlay, mcp_clients.json, secrets.env) → `agento migrate config` (ADR 0029) |
| 02 §4.7, 4.9 store lifecycle, mutations | §8 |
| 02 §4.10 impact, 4.11 mutation policy | §4, §5 |
| 02 §4.12 change events | §8 |
| 02 §4.13 registries | §3 collections, 06-llm §1 |
| 02 §4.14 env overrides | §3 L4 |
| 02 §4.15 generated schema | §4 |
| 02 §4.16 MCP import | `agento mcp import` (Claude Desktop / Cursor JSON → `mcp_clients`) |
| 02 §4.17 init & CLI helpers | 13-deployment §CLI |
| 03 key reference, catalog, profiles | §2, §4; profile contents re-expressed as profile YAML files (Phase 1 WP) |
