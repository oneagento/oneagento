# 02 — Kernel and plugin model

Status: **BUILT** (design; ADRs override it) · Principles: P1, P3, P11

The kernel is the composition root. It replaces `EngineFactory` (spec 08 §4.1), `main.py`'s
hand-ordered boot (spec 01 §4.6) and the per-subsystem singletons (`engine/current.py`).

## 1. Plugin contract

```ts
export interface AgentoPlugin<C = unknown> {
  name: string;                      // "@oneagento/channel-telegram"
  version: string;
  requires?: string[];               // other plugins (by name) that must load first
  configSchema?: ConfigFragment<C>;  // registered under a path, e.g. channels.telegram
  setup(ctx: PluginContext<C>): void | Promise<void>;   // register only — no I/O
}

export interface PluginContext<C> {
  config: ConfigHandle<C>;           // typed, live view of this plugin's section (§03)
  logger: Logger;                    // child logger { plugin: name }
  services: ServiceLocator;          // resolve core services (store, bus, gateway, …)
  register: Registries;              // see below
  diagnostics: DiagnosticsReporter;  // report degraded/ok per component (P3)
  lifecycle: { onStart(fn), onStop(fn), onConfigChange(paths, fn) };
}

export interface Registries {
  llmProvider(d: ProviderDescriptor): void;          // §06
  embeddingProvider(d: EmbeddingProviderDescriptor): void;
  vectorStore(name: string, f: VectorStoreFactory): void;
  toolProvider(p: ToolProvider): void;               // §05
  tool(t: ToolDefinition): void;                     // shorthand → "builtin" provider
  channel(a: ChannelAdapterFactory): void;           // §08
  trigger(t: TriggerSourceFactory): void;            // §12
  notifierSink(s: NotifierSinkFactory): void;
  authenticator(a: AuthenticatorFactory): void;      // §09
  secretStore(s: SecretStoreFactory): void;
  blobStore(b: BlobStoreFactory): void;
  reachability(r: ReachabilityProviderFactory): void; // ngrok, cloudflared, static URL
  kbLoader(l: KnowledgeLoader): void;                // pdf, docx, html…
  routes(r: RouteModule): void;                      // extra HTTP routes (scoped, §09)
  cliCommand(c: CliCommand): void;
  postureRule(r: PostureRule): void;
  migration(m: Migration): void;                     // plugin-owned tables
  profile(p: ProfileDefinition): void;               // contribute named profiles
}
```

**As built (P1-01):** instead of one fixed `Registries` interface, extension points are typed
kinds — the owning package exports `registryKind<T>('llm-provider')` and plugins call
`ctx.register(KIND, name, value)`. New extension points need no kernel change. The list
above is the set of kinds the core packages will define.

**Abilities:** a plugin that gives the agent something people can ask for also registers
`ABILITIES` (`ability`, from `@oneagento/engine`): a title, what it does, whether it is on, and how
the owner turns it on. The agent answers questions about itself from these (ADR 0039).

Rules:
- `setup()` only registers. All I/O happens in `onStart`, after config is resolved and the
  store is migrated. This makes registration order irrelevant and failures attributable.
- A plugin that throws in `setup` or `onStart` is marked **failed** in Diagnostics and its
  registrations are withdrawn; the process continues (P3). In `server` mode a plugin can be
  declared `critical: true` in config, which turns its failure into a non-zero exit.
- Plugins never import each other's internals; they resolve services by token.

## 2. Plugin discovery and loading

1. **Built-in set** compiled into the `agento` distribution (kernel, config, store, llm,
   engine, auth, tools-core, mcp, memory, triggers, server, channel-cli/telegram/discord,
   network).
2. **Instance plugins**: `<instance>/plugins/node_modules/*` installed by
   `agento plugin add <pkg>` (runs `npm i --prefix <instance>/plugins`). Docker `-full`
   image pre-installs them at `/opt/agento/plugins`.
3. **Enabled list**: `plugins:` config key (array of names + per-plugin `critical`). Config
   sections that belong to a plugin that is *not installed* produce a diagnostic
   `plugin.missing` with the install command — never a crash.

Loading: resolve → topological sort on `requires` → `setup()` each → freeze registries →
migrate store (core + plugin migrations) → `onStart()` in dependency order → mark ready.
Stop runs in reverse with one shared shutdown budget (default 8 s, spec 01 §10 note 3). Running turns are
cut at once and run again at the next start (04-engine §3), so a stop does not wait for models.
Drain hooks (`onDrain`) run first: child processes go before HTTP and the bots stop —
background shells and MCP servers (an MCP call cut off by this says OneAgento is shutting down).
Then live clients are told: the v2 and v1 WebSockets send a `server_shutdown` frame before the
1001 close, and event streams end with `event: server_shutdown` (spec 17 ISS-117).

## 3. Services and dependency injection

A minimal typed container (no decorators): `services.provide(TOKEN, factory, {scope})`,
`services.get(TOKEN)`. Scopes: `singleton` (process), `session` (per SessionActor), `turn`
(per turn — carried in `AsyncLocalStorage` as `TurnContext`, also passed explicitly to tools).

Core service tokens (each is an interface; the default implementation is a built-in
plugin):

| Token | Interface (owner doc) |
|---|---|
| `Config` | `ConfigService` (§03) |
| `Secrets` | `SecretResolver` over registered `SecretStore`s (§03, §09) |
| `Store` | repositories + `withTransaction` (§10) |
| `Blobs` | `BlobStore` (§10) |
| `Jobs` | `JobQueue` (§10, §12) |
| `Bus` | `EventBus` + `EventLog` (§04) |
| `Sessions` | `SessionHub` (§04) |
| `Ingress` | `Ingress` (§04) |
| `Llm` | `LlmGateway` + `ModelInfoService` (§06) |
| `Tools` | `ToolRegistry` + `ToolExecutionPipeline` (§05) |
| `Mcp` | `McpClientManager` (§11) |
| `Memory`, `Knowledge` | (§07) |
| `Auth` | `AuthService` (chain, roles, profiles, credentials) (§09) |
| `Identity` | `IdentityResolver` (§09) + `AgentIdentity` (§11) |
| `Triggers`, `Notifier` | (§12) |
| `Media` | `MediaService` (§10) |
| `Egress` | `EgressGuard` (§05) |
| `Diagnostics` | (§2.4 below) |
| `Telemetry` | `TRACER` (`Tracer.startSpan` → `Span`, kernel/telemetry.ts): no-op default that still passes W3C `traceparent` on; the engine opens `invoke_agent` / `chat <model>` / `execute_tool <name>` spans with `gen_ai.*` attributes, and MCP `_meta` / A2A message metadata carry the tool span's `traceparent`. The plugin `@oneagento/otel` provides a `TRACER` that exports them (spec 17 ISS-047). `METRICS` (kernel/metrics.ts) counts and times from the same spans and is read at `GET /metrics` (ADR 0032). |

## 4. Diagnostics (the "always starts" contract)

Every component reports `{component, status: ok|notice|degraded|failed|disabled, summary,
detail?, fix?: {kind: "config"|"env"|"install"|"auth", path?, hint}}`.

- `notice`: nothing is wrong, but something is left to set up (a fresh instance with no model). It
  keeps its fix, shows as `i` in the reports, and leaves the overall status `ok` (ISS-AC-02, #81).
- Aggregated into a `DiagnosticsSnapshot`, published as the `diagnostics.changed` event,
  exposed at `GET /health` (operator scope for detail, public liveness/readiness without
  detail), printed by `agento doctor` and the startup report.
- Readiness (`/health/ready`) = store migrated + engine accepting + all `critical`
  components ok. Liveness (`/health/live`) = event loop responsive.
- Degraded components are re-probed on config change of their paths and on a backoff
  timer, so fixing an API key in the UI turns the status green without restart.

Typical sources: LLM position unresolvable or unreachable, embedding model missing, MCP
client failed to connect, channel token missing, plugin missing, posture warnings, port
shifted (desktop mode), vector store dimension mismatch.

## 5. Lifecycle and run modes

| | `desktop` (default for `npx`/global install) | `server` (default in Docker, `AGENTO_MODE=server`) |
|---|---|---|
| Ports | auto-shift if busy, report new port | fixed; busy port → exit 2 |
| Logs | pretty to console + rotating file | JSON to stdout |
| CLI/TUI channel | on | off |
| First boot | interactive `init` offered if no config | non-interactive; admin token generated and written to `/data/state/admin-token`, printed once |
| Fatal start errors | report + continue degraded | exit codes: 0 clean, 1 config/usage (also a failed `task`), 2 fatal start, 130 SIGINT. Spec 17 ISS-118 asks for 0/1/2/3/4/5/75/130; the owner chose to keep the shorter table (#81, 2026-12-25) |
| Posture errors (exposed beyond loopback) | warn | refuse to start unless `security.accept_risks` lists them |

Boot order (all modes): parse argv → resolve instance root → load config layers → build
kernel → `setup` plugins → migrate → start platform services → start engine (recover
inbox, pending tool calls, leased jobs) → start surfaces and channels under the
`Supervisor` → mark ready → print connection info.

## 6. Supervisor

Everything long-running that talks to the outside world is a `ManagedService`
(`start/stop/health`, config paths it depends on): web server, public listener, MCP server,
each channel adapter, each trigger source, each MCP client connection, reachability
tunnel. The supervisor:

- starts enabled ones, restarts failed ones with exponential backoff (cap, jitter),
- reconciles on config change by comparing the hash of the service's config slice (not
  just `enabled`, spec 10 D-note 5),
- reports status to Diagnostics,
- stops everything within the shared shutdown budget.

This generalises the Python channel supervisor (spec 08 §4.10) to web/MCP/CLI as well
(spec 08 Q-9).
