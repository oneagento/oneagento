import { z } from 'zod';
import { ToolMeta, andSelectors } from '@oneagento/contracts';
import type { LedgerEntry } from '@oneagento/contracts';
import type { AgentSpec, Clock, ContentPart, PendingKind, Principal, Session, SessionKind, ToolSchema, ToolSelector, TrustLevel } from '@oneagento/contracts';
import { registryKind } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import { LOAD_TOOLS } from './exposure.ts';

/** What a tool receives besides its arguments. Tools never reach for globals. */
export interface ToolContext {
  session: Session;
  turnId: string;
  callId: string;
  /** Who this turn runs for; tools that change settings or touch files authorise against it. */
  principal: Principal;
  trust: TrustLevel;
  signal: AbortSignal;
  logger: Logger;
  clock: Clock;
  /**
   * Tells the session something later, as an engine event that starts a new turn — for
   * example "the background build finished". Never appears as a user message.
   */
  inject(kind: string, text: string): void;
  /** The tools this turn may call (what a sub-agent's grant is taken from). */
  tools?: ReadonlyMap<string, RegisteredTool>;
  /** Reports how far a long call is; shown live, never stored. */
  progress?(update: { progress?: number; total?: number; message?: string }): void;
  /**
   * True when a person approved this call (or a grant covered it). A tool whose approval policy
   * skipped the prompt because of a check (say, "the file does not exist yet") re-checks at run
   * time when this is not set, so the state cannot change in between (spec 07 D5).
   */
  approved?: boolean;
  /**
   * A token the page sent along with the message this turn answers, by the name of its header (`PageSecrets`; the name must
   * have been asked for). For one system only: never put it into a result, a log or the database. Undefined in
   * sub-agents, in scheduled work, and once the turn has waited for something.
   */
  pageSecret?(name: string): string | undefined;
  /** W3C trace context of this call, for tools that reach another service (MCP `_meta`, A2A metadata). */
  traceparent?: string;
}

/** A tool may return plain text, or a structured outcome. */
export type ToolOutput =
  | string
  | {
      status?: 'ok' | 'error';
      content?: string | ContentPart[];
      /** The real result arrives later; `suspend` ends the turn until it does. */
      pending?: { kind: PendingKind; ref: string; suspend: boolean; expiresAt?: number };
      ledger?: z.input<typeof LedgerEntry>[];
    };

/** The tool did not do what it was asked: the model reads why, and the call counts as failed. */
export const failure = (content: string): ToolOutput => ({ status: 'error', content });

/**
 * The tool acts with an account of the person who asks: their calendar, their orders. So they are the one to
 * confirm its steps, also when they are a customer from outside, and nobody else can do it for them.
 */
export interface ToolAccount {
  /** Id of the other service, the same for all tools that use the same account. */
  service: string;
  /** Its name for people. */
  title: string;
  /** False: this person has to connect their account first, and the call waits for that. Left out: there is nothing to connect. */
  connected?(principal: Principal): Promise<boolean>;
}

export interface ToolDefinition<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  input: S;
  /** JSON Schema sent to the model. Default: derived from `input`. Tools from MCP servers bring their own. */
  parameters?: Record<string, unknown>;
  meta: z.input<typeof ToolMeta>;
  /** Default 120 s. */
  timeoutMs?: number;
  /** Per-call decision that overrides `meta.permission`, e.g. a shell allowlist. */
  approvalPolicy?(args: z.infer<S>, ctx: ToolContext): 'skip' | 'ask' | 'deny';
  /** What the approver is shown: the full effect of the call. Defaults to the arguments. */
  preview?(args: z.infer<S>, ctx: ToolContext): unknown;
  execute(args: z.infer<S>, ctx: ToolContext): Promise<ToolOutput> | ToolOutput;
  /** Offered only to agents this returns true for (e.g. only agents that can escalate). */
  when?(spec: AgentSpec, view: ToolWhenView): boolean;
  account?: ToolAccount;
}

/** Who asks. With `kind` and `userId`, tools can tell the owner from callers outside. */
export type Caller = Pick<Principal, 'scopes'> & Partial<Pick<Principal, 'kind' | 'userId'>>;

/** What a tool's `when` may look at. `principal` is set when the caller is known (a turn, a run). */
export interface ToolWhenView {
  trust: TrustLevel;
  sessionId?: string;
  principal?: Caller;
}

export interface RegisteredTool {
  name: string;
  description: string;
  input: z.ZodType;
  parameters: Record<string, unknown>;
  meta: ToolMeta;
  timeoutMs: number;
  approvalPolicy?: (args: unknown, ctx: ToolContext) => 'skip' | 'ask' | 'deny';
  preview?: (args: unknown, ctx: ToolContext) => unknown;
  execute: (args: unknown, ctx: ToolContext) => Promise<ToolOutput> | ToolOutput;
  /** Who provided it: `builtin`, `mcp:github`, `plugin:x`. */
  source: string;
  priority: number;
  when?(spec: AgentSpec, view: ToolWhenView): boolean;
  account?: ToolAccount;
}

export function defineTool<S extends z.ZodType>(def: ToolDefinition<S>): ToolDefinition<S> {
  return def;
}

/** Supplies tools from somewhere (built-ins, an MCP server, skills). Lower priority sorts first. */
export interface ToolProvider {
  id: string;
  priority: number;
  load(): Promise<ToolDefinition[]> | ToolDefinition[];
}

export const TOOL_PROVIDERS = registryKind<ToolProvider>('tool-provider');

function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest.type === 'object' ? rest : { type: 'object', properties: {}, ...rest };
}

/**
 * Every tool the instance knows. Order is stable (priority, then name) so the tool list
 * sent to the model does not reshuffle between calls, which keeps provider caches warm.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly listeners = new Set<() => void>();
  private readonly arriving = new Set<{ promise: Promise<unknown>; until: number }>();

  add(def: ToolDefinition, opts: { source?: string; priority?: number } = {}): void {
    const source = opts.source ?? 'builtin';
    const existing = this.tools.get(def.name);
    if (existing && existing.source !== source) throw new Error(`tool '${def.name}' is already provided by '${existing.source}'`);
    this.tools.set(def.name, {
      name: def.name,
      description: def.description,
      input: def.input,
      parameters: def.parameters ?? jsonSchemaOf(def.input),
      meta: ToolMeta.parse(def.meta),
      timeoutMs: def.timeoutMs ?? 120_000,
      approvalPolicy: def.approvalPolicy as RegisteredTool['approvalPolicy'],
      preview: def.preview as RegisteredTool['preview'],
      execute: def.execute as RegisteredTool['execute'],
      ...(def.when ? { when: def.when } : {}),
      ...(def.account ? { account: def.account } : {}),
      source,
      priority: opts.priority ?? 100,
    });
    this.notify();
  }

  /** Replaces everything from one source with a fresh set (e.g. after an MCP reconnect). */
  async loadProvider(provider: ToolProvider): Promise<number> {
    const defs = await provider.load();
    this.removeSource(provider.id, false);
    for (const d of defs) this.add(d, { source: provider.id, priority: provider.priority });
    return defs.length;
  }

  removeSource(source: string, notify = true): number {
    let n = 0;
    for (const [name, t] of this.tools) {
      if (t.source === source) {
        this.tools.delete(name);
        n++;
      }
    }
    if (n && notify) this.notify();
    return n;
  }

  remove(name: string): void {
    if (this.tools.delete(name)) this.notify();
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  list(): RegisteredTool[] {
    return [...this.tools.values()].sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * Tools are on their way (an MCP server is connecting for the first time): turns that start
   * before `until` wait for `promise`, so the model is not told that they do not exist.
   */
  expect(promise: Promise<unknown>, until: number): void {
    const entry = { promise, until };
    this.arriving.add(entry);
    const done = () => void this.arriving.delete(entry);
    promise.then(done, done);
  }

  /** Waits for expected tools, each no longer than its own limit. Returns at once when none are. */
  async settled(clock: Clock, signal?: AbortSignal): Promise<void> {
    const waits = [...this.arriving].filter((a) => a.until > clock.now());
    if (!waits.length) return;
    const over = new AbortController();
    const stop = signal ? AbortSignal.any([signal, over.signal]) : over.signal;
    await Promise.all(waits.map((a) => Promise.race([a.promise, clock.sleep(a.until - clock.now(), stop)]).catch(() => undefined)));
    over.abort();
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }
}

/** What untrusted input may reach when an agent does not say otherwise: read-only, low impact. */
export const DEFAULT_UNTRUSTED_TOOLS: ToolSelector = { modes: ['r'], maxCriticality: 'low' };

export interface ToolViewInput {
  spec: AgentSpec;
  trust: TrustLevel;
  sessionKind: SessionKind;
  /** The conversation, when there is one (tools offered per conversation, e.g. self-config switched on for it). */
  sessionId?: string;
  /** Extra restriction for this session (operator toggles, sub-agent containment). */
  sessionSelector?: ToolSelector;
  /** The active skill's `allowed-tools`: only these, while the skill is in use. */
  skillSelector?: ToolSelector;
  /**
   * Deferred loading: when set, only core tools and these names are shown to the model. Without
   * `load_tools` (a sub-agent, an agent with its own list of names) nothing could be loaded, so
   * then every permitted tool is shown.
   */
  exposure?: ReadonlySet<string>;
  /** Who the turn runs for; tools may be offered only to callers with a scope (self-config: `config:write`). */
  principal?: Caller;
}

export interface ToolView {
  /** Tools this turn may call. */
  permitted: ReadonlyMap<string, RegisteredTool>;
  /** Tools whose schemas are sent to the model. */
  exposed: RegisteredTool[];
  schemas: ToolSchema[];
}

/**
 * The single answer to "which tools may this turn use" (spec ∧ untrusted ∧ session ∧ active skill).
 * It feeds tool binding, the deferred catalog and sub-agent grants. Computed for every model call, so
 * a change to config, the agent spec or trust takes effect at once and there is no cached
 * tool set to rebuild.
 */
export function computeToolView(registry: ToolRegistry, input: ToolViewInput): ToolView {
  const selectors: ToolSelector[] = [input.spec.tools];
  if (input.trust === 'untrusted') selectors.push(input.spec.trust.untrustedTools ?? DEFAULT_UNTRUSTED_TOOLS);
  if (input.sessionSelector) selectors.push(input.sessionSelector);
  if (input.skillSelector) selectors.push(input.skillSelector);
  const allowed = andSelectors(...selectors);

  const permitted = new Map<string, RegisteredTool>();
  for (const tool of registry.list()) {
    if (tool.meta.permission === 'never') continue;
    if (tool.meta.sessionKinds && !tool.meta.sessionKinds.includes(input.sessionKind)) continue;
    if (tool.when && !tool.when(input.spec, { trust: input.trust, ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.principal ? { principal: input.principal } : {}) })) continue;
    if (allowed(tool.name, tool.meta)) permitted.set(tool.name, tool);
  }
  const deferred = permitted.has(LOAD_TOOLS) ? input.exposure : undefined;
  const exposed = [...permitted.values()].filter((t) => !deferred || t.meta.core || deferred.has(t.name));
  return { permitted, exposed, schemas: exposed.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) };
}
