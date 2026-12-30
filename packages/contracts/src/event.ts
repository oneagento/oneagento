import { z } from 'zod';
import { ContentPart, Message, PendingKind, Usage } from './message.ts';
import { LedgerEntry } from './tool.ts';
import { LlmErrorKind } from './llm.ts';

export const EVENT_VERSION = 2;

export const SessionState = z.enum(['idle', 'running', 'suspended', 'closed']);
export type SessionState = z.infer<typeof SessionState>;

const payloads = {
  'session.state': z.object({ state: SessionState }),
  'session.closed': z.object({ reason: z.string().optional() }),
  'session.model_changed': z.object({ modelId: z.string().nullable() }),
  'session.tools_changed': z.object({ added: z.array(z.string()).default([]), removed: z.array(z.string()).default([]) }),
  /** `role`: the caller's role pins another agent, applied at turn start (spec 04 RT-122). */
  'session.agent_changed': z.object({ agent: z.string(), reason: z.enum(['escalation', 'de_escalation', 'operator', 'role']) }),

  'turn.started': z.object({ trigger: z.string(), trust: z.enum(['trusted', 'untrusted']) }),
  'turn.completed': z.object({
    messageId: z.string(),
    text: z.string(),
    usage: Usage,
    steps: z.number().int(),
    ledger: z.array(LedgerEntry).default([]),
    suspended: z.boolean().default(false),
  }),
  'turn.failed': z.object({ kind: LlmErrorKind.or(z.literal('internal')), message: z.string(), transient: z.boolean(), attempts: z.number().int() }),
  'turn.cancelled': z.object({
    reason: z.string().optional(),
    /** What had been written when it was stopped. It is stored as `messageId`, marked as stopped. */
    text: z.string().optional(),
    messageId: z.string().optional(),
  }),
  'turn.retry': z.object({ attempt: z.number().int(), delayMs: z.number(), kind: LlmErrorKind.or(z.literal('fallback')), detail: z.string().optional() }),
  'model.call': z.object({
    model: z.string(),
    roles: z.array(z.string()),
    contentChars: z.number().int(),
    tools: z.number().int(),
    durationMs: z.number(),
    usage: Usage.optional(),
    error: z.object({ kind: z.string(), message: z.string() }).optional(),
  }),

  'text.delta': z.object({ messageId: z.string(), text: z.string() }),
  'reasoning.delta': z.object({ messageId: z.string(), text: z.string() }),
  'message.saved': z.object({ message: Message }),

  'tool.call': z.object({ callId: z.string(), name: z.string(), args: z.unknown() }),
  'tool.result': z.object({ callId: z.string(), name: z.string(), status: z.enum(['ok', 'error', 'pending']), content: z.array(ContentPart) }),
  'tool.pending': z.object({ callId: z.string(), name: z.string(), kind: PendingKind, ref: z.string(), suspend: z.boolean() }),
  'tool.resumed': z.object({ callId: z.string(), name: z.string(), status: z.enum(['ok', 'error']), content: z.array(ContentPart).default([]) }),
  'tools.exposed': z.object({ names: z.array(z.string()), auto: z.boolean() }),
  'tool.progress': z.object({ callId: z.string(), name: z.string(), progress: z.number().optional(), total: z.number().optional(), message: z.string().optional() }),

  /**
   * `preview` is what the tool shows the approver; the rest is for compact prompts: `shortId` to type,
   * a one-line `summary`, the arguments cut to `argsPreview` with `argsHash` (sha256 of the full arguments), and `risk`.
   */
  'approval.requested': z.object({
    approvalId: z.string(), callId: z.string(), tool: z.string(), preview: z.unknown(), expiresAt: z.number().optional(),
    shortId: z.string().optional(), summary: z.string().optional(), argsPreview: z.string().optional(), argsHash: z.string().optional(),
    risk: z.enum(['low', 'mid', 'high']).optional(),
    /** The tool acts with an account of the person who asked, so only they can answer. */
    own: z.boolean().optional(),
    /** They have to connect that account first; doing so also allows this call. */
    connect: z.object({ service: z.string(), title: z.string() }).optional(),
  }),
  'approval.resolved': z.object({ approvalId: z.string(), decision: z.enum(['approve_once', 'approve_session', 'deny', 'expired']), by: z.string().optional() }),

  'compaction.started': z.object({ trigger: z.string(), tokensBefore: z.number(), modelId: z.string().optional() }),
  'compaction.completed': z.object({
    trigger: z.string().optional(), tokensBefore: z.number(), tokensAfter: z.number(), summaryMessageId: z.string(),
    /** Messages now covered by the summary instead of shown in full. */
    messagesRemoved: z.number().int().optional(),
    /** Old tool results shown as cleared. */
    toolResultsCleared: z.number().int().optional(),
    modelId: z.string().optional(), durationMs: z.number().optional(),
    /** One line for people: "Context compacted: ~A → ~B tokens." */
    content: z.string().optional(),
  }),
  'compaction.failed': z.object({ error: z.string(), trigger: z.string().optional(), tokensBefore: z.number().optional(), durationMs: z.number().optional() }),
  'compaction.skipped': z.object({ reason: z.string(), trigger: z.string().optional() }),

  'subagent.started': z.object({ childSessionId: z.string(), name: z.string(), task: z.string() }),
  /** `usage`: tokens the child spent on this job, charged to the parent (spec 04 D-08). */
  'subagent.finished': z.object({ childSessionId: z.string(), name: z.string(), ok: z.boolean(), steps: z.number().int(), usage: Usage.optional() }),
  'subagent.question': z.object({ childSessionId: z.string(), name: z.string(), question: z.string() }),

  'presence.changed': z.object({
    connections: z.number().int(),
    surfaces: z.array(z.string()),
    /** Who is watching: a connection id (or the channel a tab named itself), its surface, since when. */
    endpoints: z.array(z.object({ id: z.string(), surface: z.string(), since: z.number().int() })).default([]),
  }),

  /**
   * An alert for a person, on whatever they have open: sent to connections that asked for alerts,
   * whichever conversation they show. `sessionId` of the event is where it came from.
   */
  'notification.created': z.object({
    id: z.string(), userId: z.string(), source: z.string(), level: z.enum(['info', 'warning', 'critical']), text: z.string(),
    originSessionId: z.string().optional(), createdAt: z.number().int(),
  }),

  'mcp.sign_in': z.object({ client: z.string(), flowId: z.string(), url: z.string() }),
  'mcp.sign_in_failed': z.object({ client: z.string(), flowId: z.string(), error: z.string() }),
  'mcp.connected': z.object({ client: z.string(), flowId: z.string().optional(), tools: z.array(z.string()) }),
} as const;

export type EventType = keyof typeof payloads;

/** What each event means, for people who write clients. */
export const EVENT_DESCRIPTIONS: Record<EventType, string> = {
  'session.state': 'The conversation became idle, running, suspended (waiting for an approval, a timer or a sub-agent) or closed.',
  'session.closed': 'The conversation was closed.',
  'session.model_changed': 'Another model was chosen for this conversation; null = back to the agent\'s own.',
  'session.tools_changed': 'Tools were switched on or off for this conversation.',
  'session.agent_changed': 'Another agent took over the conversation.',
  'turn.started': 'The agent began to work on something.',
  'turn.completed': 'The agent finished; `text` is the whole answer. `suspended: true` means it is waiting and will go on by itself.',
  'turn.failed': 'The turn ended with an error. `transient`: trying again may help.',
  'turn.cancelled': 'Someone stopped the turn. `text` is the part of the answer that had been written, if any.',
  'turn.retry': 'A model call failed and is tried again, or with the next fallback model.',
  'model.call': 'One call to the model: what was sent, by role and size, and how it went.',
  'text.delta': 'The next piece of the answer.',
  'reasoning.delta': 'The next piece of the model\'s reasoning, for models that show it.',
  'message.saved': 'A message was stored: the final form of what the deltas streamed, a person\'s message or a tool result.',
  'tool.call': 'The agent calls a tool.',
  'tool.result': 'The tool answered.',
  'tool.pending': 'The tool waits for something (`kind`), for example an approval. `suspend`: the turn ends until then.',
  'tool.resumed': 'What the tool waited for arrived; this is its result.',
  'tools.exposed': 'With deferred tools: these are now shown to the model.',
  'tool.progress': 'A running tool says how far it is.',
  'approval.requested': 'A person must decide whether a tool may run.',
  'approval.resolved': 'The decision about it, or that it expired.',
  'compaction.started': 'Older messages are being summarized to make room.',
  'compaction.completed': 'The summary is in place.',
  'compaction.failed': 'Summarizing failed; the conversation goes on with its messages as they were.',
  'compaction.skipped': 'Summarizing was not needed or not possible now.',
  'subagent.started': 'The agent gave a task to a sub-agent, which has a conversation of its own.',
  'subagent.finished': 'The sub-agent reported back.',
  'subagent.question': 'The sub-agent needs an answer before it can go on.',
  'presence.changed': 'Someone started or stopped watching the conversation.',
  'notification.created': 'An alert was raised for you: show it, for example as a browser or phone notification.',
  'mcp.sign_in': 'An MCP server needs you to sign in: open `url` in a browser.',
  'mcp.sign_in_failed': 'The sign-in did not work.',
  'mcp.connected': 'The MCP server is connected, with these tools.',
};
export const EVENT_TYPES = Object.keys(payloads) as EventType[];
export type EventPayload<T extends EventType> = z.infer<(typeof payloads)[T]>;

/**
 * Streamed but never stored: deltas are folded into `message.saved`, and sign-in prompts only
 * matter to whoever is watching right now (a sign-in link must not outlive its flow in the log).
 */
export const EPHEMERAL_EVENTS: ReadonlySet<EventType> = new Set(['text.delta', 'reasoning.delta', 'mcp.sign_in', 'mcp.sign_in_failed', 'mcp.connected', 'presence.changed', 'tool.progress', 'notification.created']);

const envelope = {
  v: z.literal(EVENT_VERSION),
  id: z.string().min(1),
  seq: z.number().int().nonnegative(),
  sessionId: z.string().min(1),
  ts: z.number().int(),
  turnId: z.string().optional(),
  origin: z.object({ surface: z.string(), connectionId: z.string().optional() }).optional(),
};

const variants = EVENT_TYPES.map((type) => z.object({ ...envelope, type: z.literal(type), payload: payloads[type] }));

export const EngineEvent = z.discriminatedUnion('type', variants as unknown as [(typeof variants)[number], ...(typeof variants)[number][]]);

export type EngineEvent<T extends EventType = EventType> = {
  [K in T]: {
    v: typeof EVENT_VERSION;
    id: string;
    seq: number;
    sessionId: string;
    ts: number;
    type: K;
    payload: EventPayload<K>;
    turnId?: string;
    origin?: { surface: string; connectionId?: string };
  };
}[T];

export function payloadSchema<T extends EventType>(type: T): (typeof payloads)[T] {
  return payloads[type];
}
