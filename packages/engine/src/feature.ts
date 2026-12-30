import { isAbsolute, resolve } from 'node:path';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { AUTH, AUTH_SERVICES, OUTBOUND, isOwnToken } from '@oneagento/auth';
import { CLOCK, CONFIG, REDACTOR, meta, ownerTimezone, wallClock } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { EPHEMERAL_EVENTS, newId } from '@oneagento/contracts';
import { LOAD_TOOLS } from './exposure.ts';
import type { EngineEvent } from '@oneagento/contracts';
import { DIAGNOSTICS, LOCKS, METRICS, Singleton, TRACER, describeError, meteredTracer, newReplicaId, ownerOnly } from '@oneagento/kernel';
import { token } from '@oneagento/kernel';
import { LLM, MODEL_INFO } from '@oneagento/llm';
import { MEMORY } from '@oneagento/memory';
import type { AgentSpec, ModelRef, Session, TrustLevel } from '@oneagento/contracts';
import { CONVERSATIONS, DB, JOBS, MEDIA, PENDING_CALLS, SECURITY_EVENTS, SessionLeaseStore, dialectOf } from '@oneagento/store';
import type { ConversationStore, SessionLeases } from '@oneagento/store';
import { AgentCatalog, leftOutByConfig, registerAgentsSchema } from './agents.ts';
import { SubAgents, subAgentTools } from './subagents.ts';
import { Housekeeping } from './housekeeping.ts';
import { HOUSEKEEPERS } from '@oneagento/store';
import type { RetentionSettings } from '@oneagento/store';
import { ApprovalError, ApprovalService } from './approvals.ts';
import { ContextManager } from './context.ts';
import { ABILITIES, abilitiesInBrief, aboutMyselfTool } from './abilities.ts';
import { PROMPT_SECTIONS, TURN_STAGES, orderStages, promptSectionsFor } from './stages.ts';
import type { CompactionSettings } from './context.ts';
import { EventBus, EventSink } from './events.ts';
import type { BusTransport } from './events.ts';
import { SessionHub } from './hub.ts';
import { Ingress } from './ingress.ts';
import { MESSAGE_HOOKS, MessageHooks, hookMistake, hookUser, registerMessageHooksSchema, settingsHooks } from './message-hooks.ts';
import type { NamedMessageHook } from './message-hooks.ts';
import { PageSecrets } from './page-secrets.ts';
import type { Receipt, SendOptions } from './ingress.ts';
import { ToolPipeline } from './pipeline.ts';
import { ToolRegistry, defineTool } from './tools.ts';

export const TOOLS = token<ToolRegistry>('tools');
export const EVENT_BUS = token<EventBus>('event-bus');
/** Carries events to other replicas (`@oneagento/bus-redis`). Not provided: events stay in this process. */
export const BUS_TRANSPORT = token<BusTransport>('bus-transport');
export const AGENTS = token<AgentCatalog>('agents');
export const APPROVALS = token<ApprovalService>('approvals');
export const HUB = token<SessionHub>('session-hub');
/** Tokens that pages send along with messages, for tools. A plugin asks for a name with `want`. */
export const PAGE_SECRETS = token<PageSecrets>('page-secrets');
export const MESSAGE_CHECKS = token<MessageHooks>('message-checks');
/**
 * Which replica runs each session (ADR 0030 step 4). On Postgres the engine uses the
 * `session_leases` table; on SQLite (one process per instance) there are none.
 */
export const SESSION_LEASES = token<SessionLeases>('session-leases');
export const INGRESS = token<Ingress>('ingress');
export const ENGINE = token<Engine>('engine');
export const CONTEXT = token<ContextManager>('context');
export const SUBAGENTS = token<SubAgents>('subagents');
export const HOUSEKEEPING = token<Housekeeping>('housekeeping');

const CompactionOverride = z.object({
  enabled: z.boolean().optional().describe('Instead of compaction.enabled.'),
  trigger_percent: z.number().min(10).max(95).optional().describe('Instead of compaction.trigger_percent.'),
  tail_percent: z.number().min(5).max(60).optional().describe('Instead of compaction.tail_percent.'),
  instructions: z.string().optional().describe('Added to compaction.instructions.'),
});

interface CompactionConfig {
  enabled: boolean; trigger_percent: number; tail_percent: number; clear_tool_results_over_chars: number; instructions: string;
  failure_backoff: boolean; summary_max_words: number; hooks: string[]; by_kind: Record<string, z.infer<typeof CompactionOverride>>;
  by_channel?: Record<string, z.infer<typeof CompactionOverride>>;
}

/**
 * Global settings, then the override for the channel the conversation started on, then the session
 * kind's, then the agent's own (spec 05 LLM-171, RT-704; spec 10 CH-160). Instructions add up.
 */
export function compactionSettings(c: CompactionConfig, session: Session, spec: AgentSpec): CompactionSettings {
  const channel = (session.surface && c.by_channel?.[session.surface]) || {};
  const kind = c.by_kind[session.kind] ?? {};
  return {
    enabled: kind.enabled ?? channel.enabled ?? c.enabled,
    triggerPct: spec.compaction?.triggerPct ?? (kind.trigger_percent ?? channel.trigger_percent ?? c.trigger_percent) / 100,
    tailPct: (kind.tail_percent ?? channel.tail_percent ?? c.tail_percent) / 100,
    clearToolResultsOver: c.clear_tool_results_over_chars,
    instructions: [spec.compaction?.instructions, kind.instructions, channel.instructions, c.instructions].filter((i): i is string => !!i?.trim()),
    failureBackoff: c.failure_backoff,
    summaryMaxWords: c.summary_max_words,
    hooks: c.hooks,
  };
}

export interface Reply {
  sessionId: string;
  status: 'ok' | 'error' | 'cancelled' | 'suspended';
  /** The assistant's final text, or the failure message. */
  text: string;
  /** Files the reply carries for the person (made or fetched by tools), in order. */
  files?: ReplyFile[];
}

export interface ReplyFile {
  mediaId: string;
  filename: string;
  mime: string;
  size?: number;
}

/** Files for the person in what happened during a reply: media in tool results, not model-only ones. */
export function replyFiles(events: readonly EngineEvent[]): ReplyFile[] {
  const out: ReplyFile[] = [];
  for (const e of events) {
    if (e.type !== 'tool.result' && e.type !== 'tool.resumed') continue;
    for (const p of e.payload.content) {
      if (p.type !== 'media' || p.deliver === false || out.some((f) => f.mediaId === p.mediaId)) continue;
      out.push({ mediaId: p.mediaId, filename: p.filename ?? p.mediaId, mime: p.mime, ...(p.size !== undefined ? { size: p.size } : {}) });
    }
  }
  return out;
}

/** The small surface other packages use to talk to the agent. */
export class Engine {
  private readonly ingress: Ingress;
  private readonly hub: SessionHub;
  private readonly bus: EventBus;
  private readonly store: ConversationStore;

  private readonly waitingOnAgents?: (sessionId: string) => Promise<boolean>;

  /**
   * `waitingOnAgents`: whether everything a suspended turn waits for is a sub-agent (which
   * finishes by itself), so `ask` keeps waiting for the real answer instead of returning.
   */
  constructor(deps: { ingress: Ingress; hub: SessionHub; bus: EventBus; store: ConversationStore; waitingOnAgents?: (sessionId: string) => Promise<boolean> }) {
    this.ingress = deps.ingress;
    this.hub = deps.hub;
    this.bus = deps.bus;
    this.store = deps.store;
    if (deps.waitingOnAgents) this.waitingOnAgents = deps.waitingOnAgents;
  }

  send(envelope: unknown, opts?: SendOptions): Promise<Receipt> {
    return this.ingress.receive(envelope, opts);
  }

  /**
   * Sends a message and waits for the session to settle. `onEvent` receives the session's
   * events as they happen (text deltas, tool calls), for callers that want to show progress.
   */
  async ask(envelope: unknown, onEvent?: (event: EngineEvent) => void, opts?: SendOptions): Promise<Reply> {
    let sessionId: string | undefined;
    const early: EngineEvent[] = [];
    const seen: EngineEvent[] = [];
    const handle = (e: EngineEvent) => {
      seen.push(e);
      onEvent?.(e);
    };
    // Remote too: with several replicas, the session may run on another one.
    const unsubscribe = this.bus.subscribeAll((e) => {
      if (sessionId === undefined) early.push(e);
      else if (e.sessionId === sessionId) handle(e);
    }, { remote: true });
    try {
      const receipt = await this.ingress.receive(envelope, opts);
      sessionId = receipt.sessionId;
      for (const e of early) if (e.sessionId === sessionId) handle(e);
      await this.hub.idle(sessionId);
      const isEnd = (e: EngineEvent) => e.type === 'turn.completed' || e.type === 'turn.failed' || e.type === 'turn.cancelled';
      // Suspended only on sub-agents: their reports resume the turn, so wait for that (up to an hour).
      const deadline = Date.now() + 3_600_000;
      for (;;) {
        const count = seen.length;
        const last = seen.findLast(isEnd);
        // Once the engine stops, no report arrives any more: the turn goes on at the next start, for nobody who waits here.
        if (this.hub.stopped || !(last?.type === 'turn.completed' && last.payload.suspended && this.waitingOnAgents && (await this.waitingOnAgents(sessionId)) && Date.now() < deadline)) break;
        await new Promise<void>((resolve) => {
          const check = setInterval(() => {
            if (seen.slice(count).some(isEnd) || this.hub.stopped || Date.now() >= deadline) {
              clearInterval(check);
              resolve();
            }
          }, 50);
        });
        await this.hub.idle(sessionId);
      }
      const end = seen.findLast(isEnd);
      const files = replyFiles(seen);
      if (end?.type === 'turn.completed') return { sessionId, status: end.payload.suspended ? 'suspended' : 'ok', text: end.payload.text, ...(files.length ? { files } : {}) };
      if (end?.type === 'turn.failed') return { sessionId, status: 'error', text: end.payload.message };
      if (end?.type === 'turn.cancelled') return { sessionId, status: 'cancelled', text: '' };
      const last = (await this.store.recentMessages(sessionId, 1))[0];
      return { sessionId, status: 'ok', text: last?.role === 'assistant' ? last.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('') : '' };
    } finally {
      unsubscribe();
    }
  }
}

const currentTimeTool = (timezone: () => string) => defineTool({
  name: 'get_current_time',
  description: 'Get the current date and time, in the user\'s timezone and in UTC.',
  input: z.object({}),
  meta: { group: 'utility', modes: ['r'], criticality: 'low', permission: 'auto', core: true, idempotent: true },
  execute: (_args, ctx) => {
    const now = ctx.clock.now();
    const zone = timezone();
    const local = wallClock(now, zone);
    return `Local : ${local.weekday} ${local.date} ${local.time}:${local.seconds} (${zone}, UTC${local.offset})\nUTC   : ${new Date(now).toISOString()}`;
  },
});

const nullable = <T extends z.ZodType>(t: T) => t.nullish();

const SUMMARIZE_SESSION = 'summarize_session';

/** `summarize_session` (spec 07): asks for a compaction right after this turn. */
function summarizeSessionTool(context: () => ContextManager) {
  return defineTool({
    name: SUMMARIZE_SESSION,
    description: 'Ask for this conversation to be compacted right after your current turn: older messages are replaced by a summary so there is room to keep working. Use it before a long task, or when the conversation has drifted. Say what the summary must keep in `instructions`.',
    input: z.object({ instructions: nullable(z.string().max(2000)) }),
    meta: { group: 'session', modes: ['r'], criticality: 'low', permission: 'auto', idempotent: true },
    execute: (args, ctx) => {
      const r = context().request(ctx.session.id, args.instructions ?? undefined, 'tool');
      return r.replaced ? 'Compaction requested (it replaces an earlier request); it runs after this turn.' : 'Compaction requested; it runs after this turn.';
    },
  });
}

function loadToolsTool(hub: () => SessionHub) {
  return defineTool({
    name: LOAD_TOOLS,
    description: 'Load more tools into this conversation, by name, by group, or by searching names and descriptions. Loaded tools can be called right away, in this turn.',
    input: z.object({
      query: nullable(z.string()), names: nullable(z.array(z.string())), groups: nullable(z.array(z.string())),
      mode: nullable(z.enum(['r', 'w', 'x'])), max_criticality: nullable(z.enum(['low', 'mid', 'high'])), limit: nullable(z.number().int().min(1).max(50)),
    }),
    meta: { group: 'tool_search', modes: ['r'], criticality: 'low', permission: 'auto', core: true, idempotent: true },
    execute: (args, ctx) => hub().loadTools(ctx, args),
  });
}

/**
 * Why an escalation is refused, or undefined when it may go ahead (spec 04 RT-505, REF-121).
 * Asked twice: when deciding about approval and when running.
 */
function escalationProblem(agents: AgentCatalog, ctx: { principal: { role: string; agentPin?: string }; session: { agent: string }; trust: TrustLevel }): string | undefined {
  // The switch stays, also for the owner's own later turns: outside content must not cause it.
  if (ctx.trust === 'untrusted') return 'escalation is not available while working on outside content';
  if (ctx.principal.agentPin) return `escalation is not available — role '${ctx.principal.role}' is pinned to its agent`;
  const target = agents.get(ctx.session.agent).escalateTo;
  if (!target) return 'no escalation path configured for this session';
  if (!agents.has(target)) return `escalate_to target '${target}' is not defined in agents.catalog`;
  return undefined;
}

/** A target that may do high-risk things (or is not capped at all) needs a person to agree. */
const escalationNeedsApproval = (agents: AgentCatalog, agent: string) => {
  const cap = agents.get(agents.get(agent).escalateTo ?? '').tools.maxCriticality;
  return cap === undefined || cap === 'high';
};

function escalateTool(agents: () => AgentCatalog, hub: () => SessionHub) {
  return defineTool({
    name: 'escalate_tier',
    description: 'Ask to switch this conversation to a more capable agent (the one your settings name in escalate_to) when the task needs tools you do not have. Takes effect from the next turn and stays.',
    input: z.object({ reason: z.string().max(500).nullish() }),
    // Read-only and low-risk on purpose: restricted agents must be able to ask. Whether a person
    // has to agree is decided per call (approvalPolicy) from what the target agent may do.
    meta: { group: 'session', modes: ['r'], criticality: 'low', permission: 'approval_required' },
    when: (spec, { trust }) => trust !== 'untrusted' && Boolean(spec.escalateTo),
    approvalPolicy: (_args, ctx) => (escalationProblem(agents(), ctx) ? 'skip' : escalationNeedsApproval(agents(), ctx.session.agent) ? 'ask' : 'skip'),
    preview: ({ reason }, ctx) => ({ from: ctx.session.agent, to: agents().get(ctx.session.agent).escalateTo, reason: reason ?? '' }),
    async execute(_args, ctx) {
      const problem = escalationProblem(agents(), ctx);
      if (problem) return { status: 'error', content: problem };
      const target = agents().get(ctx.session.agent).escalateTo as string;
      // Queued behind this turn, so it applies at the next turn start, never in the middle of this one.
      await hub().submit(ctx.session.id, { t: 'set_agent', agent: target, reason: 'escalation' });
      return `Escalation to '${target}' is staged: from the next turn this conversation runs as '${target}', with its tools. Finish this turn with what you have.`;
    },
  });
}

export interface EngineFeatureOptions {
  /** The instance folder: relative workspace roots are shown to the agent resolved against it. */
  baseDir?: string;
  /** Folder for one JSON-lines log per conversation (every stored event). Unset = no session logs. */
  sessionLogDir?: string;
  /** How often approval requests are checked for expiry. Default 30 s. */
  housekeepingMs?: number;
}

export function engineFeature(options: EngineFeatureOptions = {}): Feature {
  return {
    name: 'engine',
    schema(registry) {
      registerAgentsSchema(registry);
      registerMessageHooksSchema(registry);
      registry.section(
        'retention',
        z
          .object({
            conversation_days: z.number().int().min(0).default(0).meta(meta({ description: 'Conversations not used for this many days are erased with their files and logs (0 = kept). Profiles set it, e.g. public_chatbot 30.' })),
            conversation_kinds: z.array(z.enum(['chat', 'trigger', 'subagent', 'incident', 'peer', 'heartbeat'])).default(['chat', 'trigger', 'incident']).meta(meta({ description: 'Which kinds conversation_days applies to (the heartbeat archive has heartbeat.archive_days).' })),
            empty_conversation_minutes: z.number().int().min(0).default(60).meta(meta({ description: 'Conversations with no message, not in use, are removed after this (0 = never).' })),
            events: z
              .object({
                keep: z.number().int().min(100).default(5000).meta(meta({ description: 'Newest events kept per conversation (for live replay).' })),
                days: z.number().int().min(1).default(30).meta(meta({ description: 'Older events are removed.' })),
              })
              .prefault({}),
            inbox_days: z.number().int().min(1).default(7).meta(meta({ description: 'Handled inbox entries (delivery records) kept this long.' })),
            jobs_days: z.number().int().min(1).default(7).meta(meta({ description: 'Finished background jobs kept this long.' })),
            notifications_days: z.number().int().min(0).default(90).meta(meta({ description: 'Alerts kept this long (0 = kept).' })),
            schedules_days: z.number().int().min(0).default(90).meta(meta({ description: 'Finished or cancelled scheduled tasks kept this long (0 = kept).' })),
            sweep_interval_minutes: z.number().int().min(1).default(60).meta(meta({ description: 'How often old data is looked for and removed.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'live', mutableBy: 'operator', description: 'How long data is kept. Files: media.retention_days; log files: logging.file.retention_days.' })),
      );
      registry.section(
        'sub_agents',
        z
          .object({
            default_timeout_s: z.number().int().min(10).max(3600).default(300).meta(meta({ description: 'A sub-agent job still running after this is stopped (spawn_agent / assign_agent timeout_s overrides).' })),
            max_report_chars: z.number().int().min(500).default(8000).meta(meta({ description: 'Longer reports are cut.' })),
            max_rounds_per_job: z.number().int().min(1).max(20).default(3).meta(meta({ description: 'Questions a worker may ask per job before it is given up.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'live', mutableBy: 'operator', description: 'Which agents may start sub-agents is each agent\'s subAgents (allowed, maxDepth, maxConcurrent, specs).' })),
      );
      registry.section(
        'engine',
        z
          .object({
            approval_ttl_minutes: z.number().positive().default(24 * 60).meta(meta({ description: 'How long an approval request waits before it expires.' })),
            recover_within_minutes: z.number().positive().default(10).meta(meta({ description: 'After a restart, unanswered messages newer than this are run; older ones are reported back.' })),
            max_tokens_per_session: z.number().int().min(0).default(0).meta(meta({ impact: 'live', description: 'Model tokens one conversation may use in total; further turns are refused. 0 = no cap. Per-user daily allowances are auth.roles.<role>.tokens_per_day.' })),
            mid_turn: z.enum(['queue', 'inject']).default('queue').meta(meta({ impact: 'live', description: '`queue`: a message sent while the agent works waits for the turn to end. `inject`: it joins the running turn between model calls, so the agent can take it into account at once.' })),
            actor_idle_seconds: z.number().int().positive().default(600).meta(meta({ description: 'A conversation with nothing to do for this long is dropped from memory; it stays stored and picks up again on its next message.' })),
            max_live_actors: z.number().int().positive().default(1000).meta(meta({ description: 'At most this many conversations are kept in memory; the longest idle are dropped first.' })),
            max_queued_messages: z.number().int().min(0).default(100).meta(meta({ impact: 'live', description: 'At most this many messages wait unanswered in one conversation; a further one is refused as busy until it catches up. 0 = no cap.' })),
            max_tool_result_chars: z.number().int().positive().default(50_000).meta(meta({ description: 'Longer tool results are cut before the model sees them.' })),
            mask_pasted_keys: z.boolean().default(true).meta(meta({ impact: 'live', description: 'Remove API keys, bot tokens and private keys of known formats from messages before they are stored, logged or sent to a model. Passwords have no format and are not recognised.' })),
            session_log: z.boolean().default(true).meta(meta({ impact: 'live', description: 'Write a log file per conversation under logs/sessions.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'restart', mutableBy: 'operator' })),
      );
      registry.section(
        'compaction',
        z
          .object({
            enabled: z.boolean().default(true).meta(meta({ description: 'Keep conversations inside the model\'s context window by summarizing older messages.' })),
            trigger_percent: z.number().min(10).max(95).default(75).meta(meta({ description: 'Compact when a request would use more than this share of the model\'s window.' })),
            tail_percent: z.number().min(5).max(60).default(20).meta(meta({ description: 'Share of the window kept as recent messages, shown in full, after compacting.' })),
            clear_tool_results_over_chars: z.number().int().min(0).default(2000).meta(meta({ description: 'Before summarizing, old tool results longer than this are shown as cleared (the agent can run the tool again). 0 = never.' })),
            instructions: z.string().default('').meta(meta({ description: 'What summaries must keep. Agents add their own with compaction.instructions.' })),
            failure_backoff: z.boolean().default(true).meta(meta({ description: 'After the summarizer fails, skip 1, 3, 7… automatic attempts (at most 32).' })),
            summary_max_words: z.number().int().min(100).max(4000).default(600).meta(meta({ description: 'Length asked for a summary.' })),
            hooks: z.array(z.string()).default(['state_snapshot']).meta(meta({ description: 'Sections added after a summary, rebuilt from live state: `state_snapshot` (loaded tools, waiting tool calls, agent).' })),
            agent_tool: z.boolean().default(false).meta(meta({ description: 'Give the agent the summarize_session tool, to ask for a compaction after its turn.' })),
            by_kind: z.record(z.string(), CompactionOverride).default({}).meta(meta({ description: 'Overrides per conversation kind (chat, heartbeat, trigger, subagent, …).' })),
            by_channel: z.record(z.string(), CompactionOverride).default({}).meta(meta({ description: 'Overrides per channel a conversation started on (web, api, cli, mcp, telegram, discord, scheduler). A kind override wins over a channel one.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'live', mutableBy: 'operator' })),
      );
      registry.section(
        'tools',
        z
          .object({
            deferred: z
              .object({
                enabled: z.boolean().default(false).meta(meta({ description: 'Send only a core set of tools to the model and list the rest for it to load with load_tools. Saves prompt space when many tools are connected (MCP servers).' })),
                core_groups: z.array(z.string()).default(['memory', 'knowledge', 'utility', 'skills']).meta(meta({ description: 'Tool groups always sent.' })),
                always_load: z.array(z.string()).default([]).meta(meta({ description: 'Tools always sent, by name. Tools of MCP servers are loaded when needed; one that an agent names in tools.always is always sent to that agent.' })),
                max_catalog_chars: z.number().int().min(500).default(6000).meta(meta({ description: 'Size limit of the list of loadable tools in the prompt.' })),
              })
              .prefault({}),
          })
          .prefault({})
          .meta(meta({ impact: 'next_turn', mutableBy: 'operator' })),
      );
    },
    plugin: {
      name: 'engine',
      requires: ['llm'],
      setup(ctx) {
        const s = ctx.services;
        // Compaction is the first turn stage; plugins add theirs to the same registry.
        ctx.register(TURN_STAGES, 'compaction', {
          order: 100,
          beforeModelCall: (messages, call) => s.get(CONTEXT).stage().beforeModelCall?.(messages, call) ?? messages,
          afterTurn: (after) => s.get(CONTEXT).stage().afterTurn?.(after),
        });
        const stages = ctx.registry(TURN_STAGES);
        const promptSectionRegistry = ctx.registry(PROMPT_SECTIONS);
        const abilities = ctx.registry(ABILITIES);
        ctx.register(ABILITIES, 'sub-agents', {
          title: 'Helper agents', about: 'you hand parts of a task to other agents and use their reports.', tools: ['spawn_agent', 'assign_agent'],
          state: ({ spec }) => ({ on: spec.subAgents.allowed, ...(spec.subAgents.allowed && spec.subAgents.specs?.length ? { detail: `You may start: ${spec.subAgents.specs.join(', ')}.` } : {}) }),
          setup: 'under agents.catalog, give the agent sub_agents: { allowed: true, specs: [<ids of other agents in the catalog>] }.',
        });
        s.provide(TOOLS, () => {
          const registry = new ToolRegistry();
          registry.add(currentTimeTool(() => ownerTimezone(s.get(CONFIG))));
          registry.add(aboutMyselfTool({
            abilities: () => abilities.entries(),
            components: () => s.tryGet(DIAGNOSTICS)?.snapshot().components ?? [],
            specOf: (id) => s.get(AGENTS).get(id),
            modelOf: (spec) => {
              const llm = s.tryGet(LLM) as Partial<{ modelIdFor(position: string): string | undefined }> | undefined;
              const id = spec.model.id ?? llm?.modelIdFor?.(spec.model.position ?? 'agent');
              return (s.get(CONFIG).get<{ id: string; model?: string }[] | undefined>('models') ?? []).find((m) => m.id === id)?.model ?? id;
            },
            ...(options.baseDir ? { settingsFile: join(options.baseDir, 'agento.yaml') } : {}),
          }));
          registry.add(escalateTool(() => s.get(AGENTS), () => s.get(HUB)), { source: 'builtin:session' });
          for (const t of subAgentTools(() => s.tryGet(SUBAGENTS))) registry.add(t, { source: 'builtin:subagents', priority: 20 });
          return registry;
        });
        s.provide(EVENT_BUS, (c) => {
          const bus = new EventBus();
          const transport = c.tryGet(BUS_TRANSPORT);
          if (transport) ctx.onStop(bus.connect(transport));
          return bus;
        });
        s.provide(AGENTS, (c) => new AgentCatalog(c.get(CONFIG), { ...(options.baseDir ? { baseDir: options.baseDir } : {}) }));
        s.provide(PAGE_SECRETS, (c) => new PageSecrets({
          now: () => c.get(CLOCK).now(), ours: (v) => isOwnToken(v, c.has(AUTH_SERVICES) ? c.get(AUTH_SERVICES).adminToken() : undefined),
        }));
        const hookRegistry = ctx.registry(MESSAGE_HOOKS);
        ctx.register(MESSAGE_HOOKS, 'settings', () => settingsHooks(s.get(CONFIG).get<Parameters<typeof settingsHooks>[0]>('message_hooks'), () => s.get(OUTBOUND)) as NamedMessageHook[]);
        s.provide(MESSAGE_CHECKS, (c) => new MessageHooks({
          entries: () => hookRegistry.entries(), mistake: () => hookMistake(c.get(CONFIG).issues()), jobs: () => c.tryGet(JOBS), store: () => c.get(CONVERSATIONS), clock: c.get(CLOCK), logger: ctx.logger,
          report: (name, problem) => {
            const diagnostics = c.tryGet(DIAGNOSTICS);
            if (problem) diagnostics?.for(`message-hook:${name}`).degraded(problem, { fix: { kind: 'config', path: 'message_hooks', hint: 'check that the address runs, answers in time and knows the secret' } });
            else diagnostics?.clear(`message-hook:${name}`);
          },
          refused: (name, when, m) => {
            const { user, ...what } = m;
            c.tryGet(SECURITY_EVENTS)?.append('message.refused', { hook: name, when, ...what }, user.id).catch((err: unknown) => ctx.logger.warn('a refused message could not be recorded', { error: describeError(err) }));
          },
        }));
        ctx.register(HOUSEKEEPERS, 'message_hooks', {
          eraseSession: async (id, reason) => (await s.get(MESSAGE_CHECKS).housekeeper.eraseSession?.(id, reason)) ?? 0,
          eraseUser: async (id) => (await s.get(MESSAGE_CHECKS).housekeeper.eraseUser?.(id)) ?? 0,
          sweep: async (now, settings) => (await s.get(MESSAGE_CHECKS).housekeeper.sweep?.(now, settings)) ?? 0,
        });
        s.provide(APPROVALS, (c) =>
          new ApprovalService({
            pending: c.get(PENDING_CALLS), store: c.get(CONVERSATIONS), clock: c.get(CLOCK),
            ttlMs: Number(c.get(CONFIG).get('engine.approval_ttl_minutes')) * 60_000,
            submit: async (sessionId, command) => void (await c.get(HUB).submit(sessionId, command)),
            connected: async (call) => (await c.get(TOOLS).get(call.tool)?.account?.connected?.(call.principal)) ?? true,
            checkNote: async (note, call, by) => {
              const hooks = c.get(MESSAGE_CHECKS);
              const session = await c.get(CONVERSATIONS).getSession(call.sessionId);
              if (!session) return note;
              const checked = await hooks.check('before_store', { id: newId('msg', c.get(CLOCK).now()), sessionId: session.id, agent: session.agent, ...(session.surface ? { surface: session.surface } : {}), user: hookUser(by), from: 'user', text: note });
              if (checked.status === 'refused') throw new ApprovalError('refused', checked.reason ?? 'these words were not accepted');
              if (checked.status === 'unavailable') throw new ApprovalError('unavailable', 'messages cannot be checked at the moment; answer without a note, or try again later');
              return checked.text;
            },
            keepSecrets: (approvalId, userId, values) => c.get(PAGE_SECRETS).keep(approvalId, userId, values),
          }),
        );
        // Postgres may be shared by several replicas: sessions are leased. SQLite is one process.
        let defaultLeases: SessionLeases | undefined;
        const leasesOf = (c: typeof s): SessionLeases | undefined => {
          const given = c.tryGet(SESSION_LEASES);
          if (given) return given;
          if (!defaultLeases && c.has(DB) && dialectOf(c.get(DB)) === 'postgres') defaultLeases = new SessionLeaseStore(c.get(DB), { replica: newReplicaId() });
          return defaultLeases;
        };
        const sinkOf = (c: typeof s) => {
          const redactor = c.tryGet(REDACTOR);
          return new EventSink(c.get(CONVERSATIONS), c.get(EVENT_BUS), c.get(CLOCK), redactor ? (t) => redactor.text(t) : undefined);
        };
        s.provide(CONTEXT, (c) => {
          const config = c.get(CONFIG);
          const llm = c.get(LLM);
          const diagnostics = c.tryGet(DIAGNOSTICS);
          // Any gateway works here; without a position lookup only explicit model ids have a known budget.
          const lookup = (llm as Partial<{ modelIdFor(position: string): string | undefined }>).modelIdFor?.bind(llm);
          const idOf = (ref: ModelRef) => ('id' in ref ? ref.id : lookup?.(ref.position));
          const context = new ContextManager({
            store: c.get(CONVERSATIONS), events: sinkOf(c), llm, clock: c.get(CLOCK), logger: ctx.logger,
            settings: (session, spec) => compactionSettings(config.get<CompactionConfig>('compaction'), session, spec),
            budgetOf: (ref) => {
              const id = idOf(ref);
              return id && c.has(MODEL_INFO) ? c.get(MODEL_INFO).resolve(id).effectiveBudget : undefined;
            },
            // Summaries use positions.summarizer when it is set, else the conversation's own model.
            summarizer: () => {
              const id = config.get<Record<string, string> | undefined>('positions')?.summarizer;
              return id ? { id } : undefined;
            },
            // Memory keeps each summary and pulls lasting facts out of it, in the background.
            onSummary: ({ session, principal, trust, summary, containsUntrusted }) => {
              const memory = c.tryGet(MEMORY);
              if (!memory || !principal) return;
              const caller = { userId: principal.userId, sessionId: session.id, mode: principal.memoryMode, trust: trust ?? principal.trust };
              void memory.fromSummary(caller, summary, { containsUntrusted }).catch((err: unknown) => ctx.logger.warn('memory could not keep a summary', { sessionId: session.id, error: describeError(err) }));
            },
            report: (problem) => {
              if (!diagnostics) return;
              if (problem) diagnostics.for('summarizer').degraded(problem, { fix: { kind: 'config', path: 'positions.summarizer', hint: 'check the summarizer model, or set positions.summarizer to a model that works' } });
              else diagnostics.clear('summarizer');
            },
          });
          context.addHook('state_snapshot', async (session) => {
            const sections = [];
            const loaded = c.get(HUB).loadedTools(session.id);
            if (loaded.length) sections.push({ title: 'Loaded tools', lines: [loaded.join(', ')] });
            const now = c.get(CLOCK).now();
            const age = (at: number) => {
              const sec = Math.max(0, Math.round((now - at) / 1000));
              return sec < 120 ? `${sec}s ago` : sec < 7200 ? `${Math.round(sec / 60)}m ago` : `${Math.round(sec / 3600)}h ago`;
            };
            const waiting = await c.get(PENDING_CALLS).waiting({ sessionId: session.id });
            if (waiting.length) {
              sections.push({
                title: 'Waiting tool calls',
                lines: waiting.map((w) => (w.kind === 'approval' ? `${w.tool} (approval ${w.ref}, requested ${age(w.createdAt)})` : `${w.tool} is waiting (${w.kind} ${w.ref}, since ${age(w.createdAt)})`)),
              });
            }
            const defaultAgent = c.get(AGENTS).defaultId;
            if (session.agent !== defaultAgent) sections.push({ title: 'Agent', lines: [`this conversation runs as agent '${session.agent}'`] });
            return sections;
          });
          return context;
        });
        s.provide(HUB, (c) => {
          const clock = c.get(CLOCK);
          const store = c.get(CONVERSATIONS);
          const config = c.get(CONFIG);
          const redactor = c.tryGet(REDACTOR);
          const registry = c.get(TOOLS);
          const approvals = c.get(APPROVALS);
          const metrics = c.tryGet(METRICS);
          const diagnostics = c.tryGet(DIAGNOSTICS);
          const tracer = metrics ? meteredTracer(metrics, c.tryGet(TRACER)) : c.tryGet(TRACER);
          return new SessionHub({
            metrics, pageSecrets: c.get(PAGE_SECRETS), hooks: c.get(MESSAGE_CHECKS),
            store, pending: c.get(PENDING_CALLS), events: sinkOf(c), llm: c.get(LLM), registry, approvals, context: c.get(CONTEXT), stages: () => orderStages(stages.entries()),
            promptSections: (session) => promptSectionsFor(promptSectionRegistry.entries(), session.surface),
            // Auto-feed (spec 13 MEM-140): the memory service decides who may be given what.
            recall: async ({ session, principal, trust, text, notesOnly }) => {
              const caller = { userId: principal.userId, sessionId: session.id, mode: principal.memoryMode, trust };
              return notesOnly ? c.tryGet(MEMORY)?.recallNotes(caller) : c.tryGet(MEMORY)?.recall(caller, text);
            },
            pipeline: new ToolPipeline({ registry, approvals, clock, redact: redactor ? (t) => redactor.text(t) : undefined, maxResultChars: Number(config.get('engine.max_tool_result_chars')), tracer }),
            tracer,
            agents: c.get(AGENTS), clock, logger: ctx.logger, staleAfterMs: Number(config.get('engine.recover_within_minutes')) * 60_000,
            actorIdleMs: () => Number(config.get('engine.actor_idle_seconds')) * 1000,
            midTurn: () => config.get<'queue' | 'inject'>('engine.mid_turn'),
            maxTokensPerSession: () => config.get<number>('engine.max_tokens_per_session'),
            timezone: () => ownerTimezone(c.get(CONFIG)),
            abilities: (view) => abilitiesInBrief(abilities.entries(), view),
            capabilities: () => ({
              fileRoots: (config.get<string[] | undefined>('workspace.roots') ?? []).map((r) => (options.baseDir && !isAbsolute(r) ? resolve(options.baseDir, r) : r)),
              workersConfigured: (config.get<{ id: string; kind?: string; enabled?: boolean }[] | undefined>('mcp.clients') ?? []).filter((m) => m.kind === 'worker' && m.enabled !== false).map((m) => m.id),
            }),
            // A notice, not a fault: the agent is told what it really has.
            onInstruction: (agent, problem) => {
              if (problem) diagnostics?.for(`prompt:${agent}`).notice(problem, { fix: { kind: 'config', path: `agents.catalog[${agent}].instruction`, hint: 'name only tools that are installed, or install what is missing' } });
              else diagnostics?.clear(`prompt:${agent}`);
            },
            deferred: () => ({
              enabled: config.get<boolean>('tools.deferred.enabled'), coreGroups: config.get<string[]>('tools.deferred.core_groups'),
              alwaysLoad: config.get<string[]>('tools.deferred.always_load'), maxCatalogChars: config.get<number>('tools.deferred.max_catalog_chars'),
            }),
            maxActors: () => Number(config.get('engine.max_live_actors')),
            maxQueued: () => Number(config.get('engine.max_queued_messages')),
            ...((leases) => (leases ? { leases } : {}))(leasesOf(c)),
          });
        });
        s.provide(SUBAGENTS, (c) => {
          const hub = c.get(HUB);
          const bus = c.get(EVENT_BUS);
          const config = c.get(CONFIG);
          return new SubAgents({
            store: c.get(CONVERSATIONS), pending: c.get(PENDING_CALLS), agents: c.get(AGENTS), clock: c.get(CLOCK), logger: ctx.logger,
            submit: (id, command, key) => hub.submit(id, command, key), isBusy: (id) => hub.isBusy(id), cancel: (id) => hub.cancel(id),
            subscribeAll: (l) => bus.subscribeAll(l), publish: (e) => bus.publish(e),
            settings: () => {
              const k = config.get<{ default_timeout_s: number; max_report_chars: number; max_rounds_per_job: number }>('sub_agents');
              return { defaultTimeoutMs: k.default_timeout_s * 1000, maxReportChars: k.max_report_chars, maxRoundsPerJob: k.max_rounds_per_job };
            },
          });
        });
        const housekeepers = ctx.registry(HOUSEKEEPERS);
        s.provide(HOUSEKEEPING, (c) => {
          const hub = c.get(HUB);
          const config = c.get(CONFIG);
          return new Housekeeping({
            store: c.get(CONVERSATIONS), ...(c.has(JOBS) ? { jobs: c.get(JOBS) } : {}), media: () => c.tryGet(MEDIA),
            submit: (id, command) => hub.submit(id, command), idle: (id) => hub.idle(id), cancel: (id) => hub.cancel(id),
            isLive: async (id) => hub.isLive(id) || (await hub.heldElsewhere(id)),
            housekeepers: () => housekeepers.entries().map((e) => ({ name: e.name, value: e.value })),
            ...(options.sessionLogDir ? { sessionLogDir: options.sessionLogDir } : {}), clock: c.get(CLOCK), logger: ctx.logger,
            settings: (): RetentionSettings => {
              const r = config.get<{ conversation_days: number; conversation_kinds: RetentionSettings['conversationKinds']; empty_conversation_minutes: number; events: { keep: number; days: number }; inbox_days: number; jobs_days: number; notifications_days: number; schedules_days: number; sweep_interval_minutes: number }>('retention');
              return {
                conversationDays: r.conversation_days, conversationKinds: r.conversation_kinds, emptyConversationMinutes: r.empty_conversation_minutes, events: r.events,
                inboxDays: r.inbox_days, jobsDays: r.jobs_days, notificationsDays: r.notifications_days, schedulesDays: r.schedules_days, sweepIntervalMs: r.sweep_interval_minutes * 60_000,
              };
            },
          });
        });
        s.provide(INGRESS, (c) => new Ingress({ hub: c.get(HUB), store: c.get(CONVERSATIONS), agents: c.get(AGENTS), clock: c.get(CLOCK), allow: c.has(AUTH) ? (p) => c.get(AUTH).allowMessage(p) : undefined,
          mediaOwner: async (id) => (c.has(MEDIA) ? (await c.get(MEDIA).get(id))?.ownerUserId : undefined),
          refused: (reason) => c.tryGet(METRICS)?.count('agento_messages_refused_total', 'Messages not taken, by reason (rate_limited, budget_exceeded, busy, …).', { reason }),
          maskKeys: () => c.get(CONFIG).get<boolean>('engine.mask_pasted_keys'), pageSecrets: c.get(PAGE_SECRETS), hooks: c.get(MESSAGE_CHECKS),
          dropFile: async (id, userId) => {
            const media = c.tryGet(MEDIA);
            // Only what came with this message: not a file of an earlier one, nor somebody else's.
            if (media && (await media.get(id))?.ownerUserId === userId && !(await c.get(CONVERSATIONS).usesMedia(userId, id))) await media.remove(id);
          },
        }));
        s.provide(ENGINE, (c) => new Engine({
          ingress: c.get(INGRESS), hub: c.get(HUB), bus: c.get(EVENT_BUS), store: c.get(CONVERSATIONS),
          waitingOnAgents: async (id) => {
            const waiting = (await c.get(PENDING_CALLS).waiting({ sessionId: id })).filter((p) => p.suspend);
            return waiting.length > 0 && waiting.every((p) => p.kind === 'child');
          },
        }));

        const check = () => {
          const mistake = hookMistake(s.get(CONFIG).issues());
          const hooks = s.tryGet(DIAGNOSTICS);
          if (mistake) hooks?.for('message-hooks').failed(`no message is taken: ${mistake}`, { fix: { kind: 'config', path: 'message_hooks', hint: 'correct the entry in agento.yaml; until then messages would pass unchecked' } });
          else hooks?.clear('message-hooks');
          if (!s.has(CONVERSATIONS)) {
            ctx.diagnostics.failed('conversations cannot be stored: the database is unavailable');
            return;
          }
          // An agent the config left out is reported by the config; the engine only refers to it.
          const problems = s.get(AGENTS).problems(leftOutByConfig(s.get(CONFIG).issues()));
          if (problems.length === 0) ctx.diagnostics.ok(`${s.get(AGENTS).ids().length} agent(s); default '${s.get(AGENTS).defaultId}'`);
          else ctx.diagnostics.degraded(`${problems.length} agent definition problem(s)`, { detail: problems.map((p) => `${p.path}: ${p.message}`).join('\n'), fix: { kind: 'config', path: 'agents', hint: 'fix the listed agents in agento.yaml' } });
        };
        ctx.onCheck(check);
        // `load_tools` exists only while deferred loading is on.
        const syncLoadTools = () => {
          const registry = s.get(TOOLS);
          const on = s.get(CONFIG).get<boolean>('tools.deferred.enabled');
          if (on && !registry.get(LOAD_TOOLS)) registry.add(loadToolsTool(() => s.get(HUB)), { source: 'builtin:tool_search', priority: 5 });
          if (!on && registry.get(LOAD_TOOLS)) registry.removeSource('builtin:tool_search');
        };
        // `summarize_session` exists only while compaction.agent_tool is on.
        const syncSummarize = () => {
          const registry = s.get(TOOLS);
          const on = s.get(CONFIG).get<boolean>('compaction.agent_tool') && s.get(CONFIG).get<boolean>('compaction.enabled');
          if (on && !registry.get(SUMMARIZE_SESSION)) registry.add(summarizeSessionTool(() => s.get(CONTEXT)), { source: 'builtin:compaction', priority: 5 });
          if (!on && registry.get(SUMMARIZE_SESSION)) registry.removeSource('builtin:compaction');
        };
        ctx.onStart(() => {
          syncLoadTools();
          syncSummarize();
          s.get(CONFIG).subscribe('tools.deferred', syncLoadTools);
          s.get(CONFIG).subscribe('compaction', syncSummarize);
        });
        let housekeeping: Singleton | undefined;
        ctx.onStart(async () => {
          // Listening before recovery, so a child turn that ends during it still reaches its parent.
          s.get(SUBAGENTS).start();
          // Several replicas: one sweeps (ADR 0030 step 4), so they do not delete the same rows at once.
          housekeeping = new Singleton({
            name: 'housekeeping', locks: () => s.tryGet(LOCKS), logger: ctx.logger,
            start: () => s.get(HOUSEKEEPING).start(), stop: () => s.get(HOUSEKEEPING).stop(),
          });
          await housekeeping.begin();
          s.get(CONFIG).subscribe('agents', check);
          s.get(CONFIG).subscribe('message_hooks', check);
          s.get(MESSAGE_CHECKS).start();
          const report = await s.get(HUB).recover();
          if (report.crashedTurns || report.resumedSessions || report.staleCommands) ctx.logger.info('recovered after restart', { ...report });
        });
        let timer: NodeJS.Timeout | undefined;
        let stopLog: (() => void) | undefined;
        ctx.onStart(() => {
          // Housekeeping: approval requests nobody answered expire, and the agent is told.
          timer = setInterval(() => {
            s.get(APPROVALS).expireDue().catch((err: unknown) => ctx.logger.warn('approval expiry check failed', { error: describeError(err) }));
          }, options.housekeepingMs ?? 30_000);
          timer.unref();

          const dir = options.sessionLogDir;
          if (!dir) return;
          mkdirSync(dir, { recursive: true, mode: 0o700 }); // owner-only
          ownerOnly(dir, 0o700);
          const redactor = s.tryGet(REDACTOR);
          stopLog = s.get(EVENT_BUS).subscribeAll((e) => {
            if (EPHEMERAL_EVENTS.has(e.type) || !s.get(CONFIG).get<boolean>('engine.session_log')) return;
            try {
              const line = JSON.stringify({ time: new Date(e.ts).toISOString(), seq: e.seq, type: e.type, ...(e.turnId ? { turnId: e.turnId } : {}), payload: e.payload });
              appendFileSync(join(dir, `${e.sessionId}.jsonl`), `${redactor ? redactor.text(line) : line}\n`, { mode: 0o600 });
            } catch (err) {
              ctx.logger.warn('could not write the session log', { sessionId: e.sessionId, error: describeError(err) });
            }
          });
        });
        ctx.onStop(async () => {
          s.tryGet(SUBAGENTS)?.stop();
          await housekeeping?.end();
          s.tryGet(HOUSEKEEPING)?.stop();
          if (timer) clearInterval(timer);
          stopLog?.();
          if (s.has(CONVERSATIONS)) await s.get(HUB).stop();
          await s.tryGet(MESSAGE_CHECKS)?.stop();
        });
      },
    },
  };
}
