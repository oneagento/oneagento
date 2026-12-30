import { createHash } from 'node:crypto';
import { LlmError, newId, toolCallsOf } from '@oneagento/contracts';
import type {
  AgentSpec, ChatResult, Clock, ContentPart, LedgerEntry, LlmGateway, Message, ModelRef, Part, Principal, Session, ToolCallPart, ToolResultPart, ToolSelector, TrustLevel, Usage,
} from '@oneagento/contracts';
import { NOOP_TRACER, describeError } from '@oneagento/kernel';
import type { Logger, Span, Tracer } from '@oneagento/kernel';
import { repairToolPairing } from '@oneagento/llm';
import type { ConversationStore, NewEvent, NewMessage, PendingCalls } from '@oneagento/store';
import type { ContextManager } from './context.ts';
import type { EventSink } from './events.ts';
import type { NamedStage } from './stages.ts';
import { removedKeyNote } from './pasted-keys.ts';
import type { PipelineOutcome, ToolPipeline } from './pipeline.ts';
import { LOAD_TOOLS, catalogBlock, collectExposure } from './exposure.ts';
import { ABOUT_MYSELF } from './abilities.ts';
import type { AbilityView } from './abilities.ts';
import { capabilitiesBlock, instructionProblem, participantsBlock, renderTurnContext } from './prompt.ts';
import { computeToolView } from './tools.ts';
import type { ToolContext, ToolRegistry } from './tools.ts';
import { forHooks, hookUser } from './message-hooks.ts';
import type { Checked, MessageHooks } from './message-hooks.ts';

export interface TurnDeps {
  llm: LlmGateway;
  store: ConversationStore;
  events: EventSink;
  registry: ToolRegistry;
  pipeline: ToolPipeline;
  /** Where waiting tool calls are recorded so they can be resumed, also after a restart. */
  pending?: PendingCalls;
  /** Queues an engine event for a session; used by tools that report back later. */
  inject?: (sessionId: string, kind: string, text: string, trust: TrustLevel) => void;
  clock: Clock;
  logger: Logger;
  /** Facts about this instance for the capabilities block: where file tools reach, which workers are configured. */
  capabilities?: () => { fileRoots?: string[]; workersConfigured?: string[] };
  /** What the agent is told about its own abilities (`abilitiesInBrief`), in conversations with a person. */
  abilities?: (view: AbilityView) => Promise<string[]>;
  /** The timezone of the person the agent works for. Without it the model is told UTC only. */
  timezone?: () => string;
  /** What an agent's instruction gets wrong about this instance (tools nobody installed), or undefined when it is right. */
  onInstruction?: (agent: string, problem: string | undefined) => void;
  /** Builds what the model sees of the conversation. Without it the whole conversation is sent. */
  context?: ContextManager;
  /** Turn stages, in order (compaction is one); see stages.ts. */
  stages?: () => readonly NamedStage[];
  /** Plugin prompt sections for this session's surface (PROMPT_SECTIONS), after the agent's instruction. */
  promptSections?: (session: Session) => readonly string[];
  /** Memories for this message, for its `<turn_context>` (auto-feed). Absent or undefined = none. */
  recall?: (input: { session: Session; principal: Principal; trust: TrustLevel; text: string; notesOnly?: boolean }) => Promise<string | undefined>;
  /** Spans for the turn and each model call. Default: none recorded. */
  tracer?: Tracer;
  /** Checks answers before people see them, and copies what is stored (MESSAGE_HOOKS). */
  hooks?: MessageHooks;
}

export interface TurnInput {
  session: Session;
  spec: AgentSpec;
  principal: Principal;
  trust: TrustLevel;
  /** What started the turn: human, trigger, tool_resume, system_event… */
  trigger: string;
  /** New input to append before the first model call. Absent when resuming after a tool result. */
  input?: { id?: string; role: 'user' | 'system_event'; parts: ContentPart[]; eventKind?: string; author?: Message['author']; surface?: string; withContext?: boolean }[];
  signal?: AbortSignal;
  /** Tool names shown to the model beyond core tools (deferred loading). */
  exposure?: Set<string>;
  /** Tokens (in + out) this conversation may use in total; the turn is refused once reached. 0/absent = no cap. */
  maxTokensPerSession?: number;
  /** Messages from the same caller that arrived during the turn, to fold in between model calls. */
  takeArrivals?: () => Promise<NonNullable<TurnInput['input']>>;
  /** With deferred loading: the always-shown set, and the size limit of the catalog of the rest. */
  deferred?: { core: ReadonlySet<string>; maxCatalogChars: number };
  /** Tokens already spent for this turn elsewhere (sub-agent jobs it waited on); they count against `maxTokensPerTurn` (spec 04 D-08). */
  carriedTokens?: number;
  /**
   * Where the input that started this turn came from. Every event of the turn carries it, so a
   * reply goes back where the message was sent even when one conversation is open on several
   * surfaces (spec 04 §3.9, TST-0081).
   */
  origin?: { surface: string; connectionId?: string };
  /** Tokens the page sent along, for the tools of this turn. */
  pageSecret?: ToolContext['pageSecret'];
}

/**
 * The abort reason when the engine itself cuts a turn (it stops, or another replica takes the
 * conversation over). Nobody asked for that, so the command stays in the inbox and is run again.
 */
export const INTERRUPTED = Symbol('interrupted');

export const STOPPED_KIND = 'stopped';

/** What the model is told where someone stopped it, so that it neither goes on by itself nor wonders about the gap. */
export const stoppedNote = (): Pick<NewMessage, 'role' | 'author' | 'meta' | 'parts'> => ({
  role: 'system_event', author: { kind: 'engine' }, meta: { eventKind: STOPPED_KIND },
  parts: [{ type: 'text', text: 'You were stopped here, before you had finished. Do not take this up again unless you are asked to.' }],
});

export interface TurnOutcome {
  turnId: string;
  status: 'ok' | 'error' | 'cancelled' | 'suspended';
  text: string;
  steps: number;
  usage: Usage;
  ledger: LedgerEntry[];
  error?: LlmError;
}

const DEFAULT_INSTRUCTION = 'You are a helpful assistant. Use the available tools when they help, and say so plainly when something did not work.';
const EVENT_TEXT_LIMIT = 4000;

export function modelFor(session: Session, spec: AgentSpec): { model: ModelRef; fallback?: ModelRef[] } {
  const model: ModelRef = session.modelOverride ? { id: session.modelOverride } : spec.model.id ? { id: spec.model.id } : { position: spec.model.position ?? 'agent' };
  return { model, ...(spec.model.fallback.length ? { fallback: spec.model.fallback.map((id) => ({ id })) } : {}) };
}

/** Characters of everything readable in what is sent: text, data, tool results and tool-call arguments. */
export function contentChars(messages: readonly Message[]): number {
  let n = 0;
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === 'text') n += p.text.length;
      else if (p.type === 'data') n += p.text?.length ?? JSON.stringify(p.json ?? null).length;
      else if (p.type === 'tool_call') n += JSON.stringify(p.args ?? {}).length;
      else if (p.type === 'tool_result') for (const c of p.content) n += c.type === 'text' ? c.text.length : c.type === 'data' ? (c.text?.length ?? JSON.stringify(c.json ?? null).length) : 0;
    }
  }
  return n;
}

/** A conversation and the sub-agent conversations under it, any depth: their tokens share one budget (spec 04 D-08). */
async function withSubAgents(store: ConversationStore, sessionId: string): Promise<string[]> {
  const ids = [sessionId];
  for (let i = 0; i < ids.length && ids.length < 1000; i++) {
    for (const child of await store.childSessions(ids[i] as string)) if (child.kind === 'subagent') ids.push(child.id);
  }
  return ids;
}

const ARGS_PREVIEW_CHARS = 300;

/**
 * The compact parts of an approval prompt: an id short enough to type, one line saying
 * what will run, the arguments cut short with a hash of the full text, and the tool's risk.
 */
export function approvalSummary(approvalId: string, call: ToolCallPart, risk: 'low' | 'mid' | 'high' | undefined) {
  const args = JSON.stringify(call.args ?? {});
  const first = call.args && typeof call.args === 'object' ? Object.values(call.args as Record<string, unknown>).find((v) => typeof v === 'string') : undefined;
  const line = (typeof first === 'string' ? first : args).replace(/\s+/g, ' ').trim();
  return {
    shortId: approvalId.slice(-6),
    summary: `${call.name}: ${line.length > 80 ? `${line.slice(0, 80)}…` : line}`,
    argsPreview: args.length > ARGS_PREVIEW_CHARS ? `${args.slice(0, ARGS_PREVIEW_CHARS)}…` : args,
    argsHash: createHash('sha256').update(args).digest('hex'),
    ...(risk ? { risk } : {}),
  };
}

/**
 * Results, approvals and waiting calls are found by call id, so an id may name one call per
 * conversation. Some providers count from `call_0` in every answer: a repeated id gets a new one
 * here, before anything is stored. The model sees the same new id on the call and its result.
 */
async function ownIds(store: ConversationStore, sessionId: string, calls: ToolCallPart[], clock: Clock): Promise<ToolCallPart[]> {
  const used = await store.usedCallIds(sessionId, calls.map((c) => c.callId));
  return calls.map((c) => {
    const callId = !c.callId || used.has(c.callId) ? newId('call', clock.now()) : c.callId;
    used.add(callId);
    return callId === c.callId ? c : { ...c, callId };
  });
}

function emptyAnswer(reason: ChatResult['finishReason']): LlmError {
  if (reason === 'length') return new LlmError('bad_request', 'the model used up its output limit before it answered; raise params.max_output_tokens for it, or lower params.reasoning');
  if (reason === 'content_filter') return new LlmError('bad_request', "the provider's content filter blocked the answer");
  return new LlmError('server_error', 'the model returned an empty answer');
}

export function shorten(parts: ContentPart[]): ContentPart[] {
  return parts.map((p) => (p.type === 'text' && p.text.length > EVENT_TEXT_LIMIT ? { ...p, text: `${p.text.slice(0, EVENT_TEXT_LIMIT)}…` } : p));
}

/**
 * Runs one turn: call the model, run the tools it asks for, repeat until it answers.
 *
 * Every message is saved as it appears, so a crash loses at most the call in flight. The
 * tool set is recomputed before each model call. A tool that is waiting on something
 * (approval, a timer, a child agent) suspends the turn; it continues when the result arrives.
 */
export async function runTurn(deps: TurnDeps, given: TurnInput): Promise<TurnOutcome> {
  const { store, clock } = deps;
  const events = given.origin ? deps.events.withOrigin(given.origin) : deps.events;
  const { session, spec } = given;
  // The agent's own trust ceiling (spec 03 D6): an agent marked untrusted never runs a turn with more.
  const input: TurnInput = spec.trust.default === 'untrusted' ? { ...given, trust: 'untrusted' } : given;
  const cancelled = input.signal ?? new AbortController().signal;
  // `budget.timeoutS`: one deadline for the whole turn; tools and model calls see it through the signal.
  const deadline = new AbortController();
  const ended = new AbortController();
  const timeoutS = spec.budget.timeoutS;
  if (timeoutS) clock.sleep(timeoutS * 1000, ended.signal).then(() => deadline.abort(), () => undefined);
  const signal = timeoutS ? AbortSignal.any([cancelled, deadline.signal]) : cancelled;
  const view = (exposure?: ReadonlySet<string>, skillSelector?: ToolSelector) =>
    computeToolView(deps.registry, { spec, trust: input.trust, principal: input.principal, sessionKind: session.kind, sessionId: session.id, sessionSelector: session.toolSelector, skillSelector, exposure });
  // What a stage narrows the tools to for the next call (the active skill's allowed-tools).
  const narrowing = async (): Promise<ToolSelector | undefined> => {
    const stages = (deps.stages?.() ?? []).filter((s) => s.toolSelector);
    if (!stages.length) return undefined;
    const recent = await store.recentMessages(session.id, 50);
    const since = recent.slice(Math.max(0, recent.findLastIndex((m) => m.role === 'user')));
    for (const stage of stages) {
      try {
        const selector = await stage.toolSelector?.({ session, spec, messages: since });
        if (selector) return selector;
      } catch (err) {
        deps.logger.warn('turn stage failed; skipped', { stage: stage.name, sessionId: session.id, error: describeError(err) });
      }
    }
    return undefined;
  };
  const exposure = input.exposure;
  const turn = await store.startTurn({ sessionId: session.id, trigger: input.trigger, trust: input.trust });
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const ledger: LedgerEntry[] = [];
  let steps = 0;
  let toolCalls = 0;
  let text = '';
  /** The answer being written now, until it is stored. */
  let partial: { id: string; text: string } | undefined;

  const surface = given.origin?.surface ?? session.surface;
  const about = { agent: spec.id, ...(surface ? { surface } : {}), user: hookUser(input.principal) };
  const hooks = forHooks(session.kind, input.trigger === 'human') ? deps.hooks : undefined;
  const save = async (m: Omit<NewMessage, 'sessionId' | 'turnId'>) => {
    const saved = await events.saveMessage({ ...m, sessionId: session.id, turnId: turn.id }, hooks && ((tx, message) => hooks.queue(tx, message, about)));
    hooks?.kick();
    return saved;
  };
  /** Whether answers wait for a check, so that nothing of them may be shown while they are written. */
  const held = () => hooks?.checks('before_answer', spec.id) ?? false;
  const check = (id: string, answer: string, stop?: AbortSignal): Promise<Checked> =>
    hooks && answer.trim() && held() ? hooks.check('before_answer', { id, sessionId: session.id, ...about, from: 'assistant', text: answer }, stop) : Promise.resolve({ status: 'ok', text: answer, replaced: false });
  const tracer = deps.tracer ?? NOOP_TRACER;
  const span = tracer.startSpan(`invoke_agent ${spec.id}`, { attributes: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': spec.id, 'gen_ai.conversation.id': session.id, 'agento.turn.trigger': input.trigger } });
  const finish = async (status: TurnOutcome['status'], error?: LlmError): Promise<TurnOutcome> => {
    ended.abort();
    span.set({ 'agento.turn.status': status, 'gen_ai.usage.input_tokens': usage.inputTokens, 'gen_ai.usage.output_tokens': usage.outputTokens });
    span.end(error);
    // The tokens go to the daily ledger of the user the turn ran as, who is also the one checked against the cap.
    await store.completeTurn(turn.id, { status, usage, ledger, userId: input.principal.userId, ...(error ? { error: error.message } : {}) });
    return { turnId: turn.id, status, text, steps, usage, ledger, ...(error ? { error } : {}) };
  };
  // How a failed or cancelled turn ends: the event if it can be stored, the turn row always.
  const tryEmit = async (event: NewEvent): Promise<void> => {
    try {
      await events.emit(event);
    } catch (err) {
      deps.logger.error('could not store a turn event; the turn is still finished', { sessionId: session.id, turnId: turn.id, type: event.type, error: describeError(err) });
    }
  };

  try {
    await events.emit({ sessionId: session.id, type: 'turn.started', payload: { trigger: input.trigger, trust: input.trust }, turnId: turn.id });
    // Budgets are checked before every model call, with what this turn has used so far, so a long
    // turn stops at the cap and turns started by triggers (schedules, heartbeat, sub-agents) count too.
    const sessionCap = input.maxTokensPerSession && input.maxTokensPerSession > 0 ? input.maxTokensPerSession : 0;
    const dailyCap = input.principal.limits.tokensPerDay ?? 0;
    let sessionBefore = 0;
    if (sessionCap) for (const u of (await store.usageTotals(await withSubAgents(store, session.id))).values()) sessionBefore += u.inputTokens + u.outputTokens;
    const dayStart = clock.now() - (clock.now() % 86_400_000);
    const todayBefore = dailyCap > 0 ? await store.tokensUsedSince(input.principal.userId, dayStart) : 0;
    const checkBudgets = () => {
      const thisTurn = usage.inputTokens + usage.outputTokens;
      if (sessionCap && sessionBefore + thisTurn >= sessionCap) {
        throw new LlmError('budget', `This conversation has used ${sessionBefore + thisTurn} tokens, at or over its budget of ${sessionCap} (engine.max_tokens_per_session). Start a new conversation.`);
      }
      if (dailyCap > 0 && todayBefore + thisTurn >= dailyCap) {
        throw new LlmError('budget', `Today's allowance of ${dailyCap} tokens is used up; it renews at 00:00 UTC.`);
      }
    };
    checkBudgets();
    const storeInput = async (items: NonNullable<TurnInput['input']>) => {
      for (const item of items) {
        // A command re-run after a crash must not store its input twice.
        if (item.id && (await store.getMessage(item.id))) continue;
        // Per-turn facts travel with the input (stored, so later calls send the same bytes), never in the system prompt.
        // An engine event says nothing that memory could be searched for; the notes of the conversation hold there too.
        const memory = deps.recall
          ? await deps.recall({ session, principal: input.principal, trust: input.trust, notesOnly: item.role !== 'user', text: item.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n') }).catch(() => undefined)
          : undefined;
        const note = item.role === 'user' ? removedKeyNote(item.parts) : undefined;
        const turnContext = item.role === 'user' || item.withContext || memory ? renderTurnContext({ now: clock.now(), ...(deps.timezone ? { timezone: deps.timezone() } : {}), surface: item.surface, ...(memory ? { memory } : {}), ...(note ? { note } : {}) }) : undefined;
        await save(
          item.role === 'user'
            ? { id: item.id, role: 'user', parts: item.parts, author: item.author ?? { kind: 'human', principalId: input.principal.id }, meta: { trust: input.trust, ...(turnContext ? { turnContext } : {}) } }
            : { id: item.id, role: 'system_event', parts: item.parts, author: { kind: 'engine' }, meta: { eventKind: item.eventKind ?? input.trigger, trust: input.trust, ...(turnContext ? { turnContext } : {}) } },
        );
      }
    };
    await storeInput(input.input ?? []);
    // Right after a start, MCP servers may still be connecting: wait a little, or the model would not know their tools.
    await deps.registry.settled(clock, signal);

    let instruction = spec.instruction ?? DEFAULT_INSTRUCTION;
    if (session.kind !== 'heartbeat') deps.onInstruction?.(spec.id, instructionProblem(spec.id, instruction, deps.registry));
    for (const section of deps.promptSections?.(session) ?? []) instruction = `${instruction}\n\n${section}`;
    if (session.participants?.length) instruction = `${instruction}\n\n${participantsBlock(session.participants)}`;
    const usable = view().permitted;
    // An agent that cannot load tools is shown all of its tools (computeToolView), so there is nothing to list.
    const loadable = usable.has(LOAD_TOOLS) ? exposure : undefined;
    const abilities = session.kind === 'chat' && usable.has(ABOUT_MYSELF) ? await deps.abilities?.({ session, principal: input.principal, spec }) : undefined;
    const capabilities = capabilitiesBlock({
      instruction, permitted: usable,
      exposure: loadable, registry: deps.registry, ...(deps.capabilities?.() ?? {}), ...(abilities ? { abilities } : {}),
    });
    if (exposure && input.deferred) {
      // Tools loaded in earlier turns go again unless the history still refers to them; the rest are listed to load.
      // What the model still sees decides which tools stay loaded; summarized messages no longer count.
      const seen = deps.context ? await deps.context.window(session, undefined) : await store.loadMessages(session.id);
      const dropped = collectExposure(exposure, input.deferred.core, seen);
      if (dropped.length) deps.logger.debug('unloaded tools not used in the conversation', { sessionId: session.id, dropped });
      const catalog = loadable ? catalogBlock([...usable.values()].filter((t) => !t.meta.core && !loadable.has(t.name)), input.deferred.maxCatalogChars) : '';
      if (catalog) instruction = `${instruction}\n\n${catalog}`;
    }
    instruction = `${instruction}\n\n${capabilities}`;
    const system: Message = {
      id: `${session.id}:system`, sessionId: session.id, seq: 0, role: 'system_prompt', meta: {}, createdAt: session.createdAt,
      parts: [{ type: 'text', text: instruction }],
    };
    const maxSteps = spec.budget.maxSteps;
    let forceAnswer = false;

    for (;;) {
      if (signal.aborted) throw new LlmError('cancelled', 'the turn was cancelled');
      if (steps > 0) checkBudgets();
      // Messages that arrived while this turn ran join it here, between model calls (engine.mid_turn: inject).
      if (steps > 0 && input.takeArrivals) {
        const arrived = await input.takeArrivals();
        if (arrived.length) {
          await storeInput(arrived);
          forceAnswer = false;
        }
      }
      steps++;
      const callView = view(exposure, await narrowing());
      const tools = forceAnswer ? [] : callView.schemas;
      const { model, fallback } = modelFor(session, spec);
      const windowFor = async () => {
        let messages = deps.context ? await deps.context.windowFor(session, spec, system) : [system, ...(await store.loadMessages(session.id))];
        const callCtx = { session, spec, model, system, tools, principal: input.principal, trust: input.trust, turnId: turn.id, signal };
        for (const stage of deps.stages?.() ?? []) {
          if (!stage.beforeModelCall) continue;
          try {
            messages = await stage.beforeModelCall(messages, callCtx);
          } catch (err) {
            if (signal.aborted) throw err;
            deps.logger.warn('turn stage failed; skipped', { stage: stage.name, sessionId: session.id, error: describeError(err) });
          }
        }
        // Always last: whatever the stages did, every tool call keeps its result.
        return repairToolPairing(messages).messages;
      };
      const messageId = newId('msg', clock.now());
      let sent: Message[] = [];
      const call = async (history: Message[]) => {
        sent = history;
        const started = clock.now();
        // A log line: when it cannot be stored, the answer (and the tokens it cost) still count.
        const logCall = (extra: { model: string; usage?: Usage; error?: { kind: string; message: string } }) =>
          tryEmit({
            sessionId: session.id, type: 'model.call', turnId: turn.id,
            payload: { roles: history.map((m) => m.role), contentChars: contentChars(history), tools: tools.length, durationMs: clock.now() - started, ...extra },
          });
        const requested = 'id' in model ? model.id : `position:${model.position}`;
        const callSpan = tracer.startSpan(`chat ${requested}`, { parent: span.traceparent, attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': requested, 'gen_ai.conversation.id': session.id } });
        try {
          const result = await stream(history, callSpan);
          callSpan.set({ 'gen_ai.response.model': result.model.id, 'gen_ai.provider.name': result.model.provider, 'gen_ai.usage.input_tokens': result.usage.inputTokens, 'gen_ai.usage.output_tokens': result.usage.outputTokens });
          callSpan.end();
          await logCall({ model: result.model.id, usage: result.usage });
          return result;
        } catch (err) {
          callSpan.end(err);
          await logCall({ model: requested, error: { kind: err instanceof LlmError ? err.kind : 'internal', message: describeError(err).slice(0, 500) } });
          throw err;
        }
      };
      const stream = async (history: Message[], callSpan: Span) => {
        const asked = performance.now();
        let first = true;
        partial = { id: messageId, text: '' };
        const hidden = held();
        const stream = deps.llm.stream({ model, ...(fallback ? { fallback } : {}), messages: history, tools, signal, telemetry: { sessionId: session.id, turnId: turn.id, purpose: 'agent' } });
        for await (const chunk of stream) {
          if (first && chunk.type !== 'retry' && chunk.type !== 'fallback') {
            first = false;
            callSpan.set({ 'agento.first_output_ms': performance.now() - asked });
          }
          if (chunk.type === 'retry' || chunk.type === 'fallback') partial = { id: messageId, text: '' };
          if (chunk.type === 'text_delta') {
            partial.text += chunk.text;
            if (!hidden) events.stream(session.id, 'text.delta', { messageId, text: chunk.text }, turn.id);
          }
          else if (chunk.type === 'reasoning_delta') {
            if (!hidden) events.stream(session.id, 'reasoning.delta', { messageId, text: chunk.text }, turn.id);
          }
          else if (chunk.type === 'retry') {
            await events.emit({ sessionId: session.id, type: 'turn.retry', payload: { attempt: chunk.attempt, delayMs: chunk.delayMs, kind: chunk.error }, turnId: turn.id });
          } else if (chunk.type === 'fallback') {
            await events.emit({ sessionId: session.id, type: 'turn.retry', payload: { attempt: 0, delayMs: 0, kind: 'fallback', detail: `${chunk.from} → ${chunk.to}` }, turnId: turn.id });
          }
        }
        return stream.result;
      };
      let result;
      try {
        result = await call(await windowFor());
      } catch (err) {
        // Too long for the model after all (the window was unknown or estimated low): compact hard, then try once more.
        if (!(err instanceof LlmError) || err.kind !== 'context_overflow' || !deps.context || signal.aborted) throw err;
        const compacted = await deps.context.compact({ session, spec, model, trigger: 'overflow', force: true, system, tools, turnId: turn.id, signal });
        if (compacted.status !== 'completed') throw err;
        result = await call(await windowFor());
      }
      // Teaches the context manager how far its estimate is from what the provider counts.
      deps.context?.calibrate(model, deps.context.estimate(sent, tools), result.usage.inputTokens, session.id);
      usage.inputTokens += result.usage.inputTokens;
      usage.outputTokens += result.usage.outputTokens;
      if (result.usage.cachedInputTokens) usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + result.usage.cachedInputTokens;

      // A first call that brings neither words nor work leaves whoever asked with silence: say what
      // happened instead. After tools have run, an empty last word is a model that has nothing to add.
      if (steps === 1 && !result.text.trim() && !result.toolCalls.length) throw emptyAnswer(result.finishReason);

      const calls = forceAnswer ? [] : await ownIds(store, session.id, result.toolCalls, clock);
      const checked = await check(messageId, result.text, signal);
      // Words beside tool calls are left out when they may not be shown; an answer has to say something.
      const answer = checked.status === 'ok' ? checked.text : calls.length ? '' : checked.instead;
      const hook = checked.status !== 'ok' ? ('refused' as const) : checked.replaced ? ('replaced' as const) : undefined;
      const parts: Part[] = [...(answer ? [{ type: 'text' as const, text: answer }] : []), ...calls];
      const assistant = await save({ id: messageId, role: 'assistant', parts, author: { kind: 'agent' }, meta: { model: result.model, usage: result.usage, ...(hook ? { hook } : {}) } });
      partial = undefined;
      text = answer;
      if (toolCallsOf(assistant).length === 0) break;

      // Run the calls together; results keep the order the model asked in.
      for (const call of calls) await events.emit({ sessionId: session.id, type: 'tool.call', payload: { callId: call.callId, name: call.name, args: call.args }, turnId: turn.id });
      const ctx = {
        session, turnId: turn.id, principal: input.principal, trust: input.trust, signal, logger: deps.logger, clock, tools: callView.permitted, traceparent: span.traceparent,
        ...(input.pageSecret ? { pageSecret: input.pageSecret } : {}),
        inject: (kind: string, text: string) => deps.inject?.(session.id, kind, text, input.trust),
        reportProgress: (callId: string, name: string, update: { progress?: number; total?: number; message?: string }) =>
          events.stream(session.id, 'tool.progress', { callId, name, ...update }, turn.id),
      };
      // A separate tool-call limit: calls past it are answered without running.
      const maxCalls = spec.budget.maxToolCalls;
      const room = maxCalls === undefined ? calls.length : Math.max(0, maxCalls - toolCalls);
      toolCalls += Math.min(calls.length, room);
      const outcomes = await Promise.all(
        calls.map((call: ToolCallPart, i) =>
          i >= room
            ? Promise.resolve<PipelineOutcome>({ result: { status: 'error', content: [{ type: 'text', text: `Not run: this turn has reached its limit of ${maxCalls} tool calls (budget.max_tool_calls).` }] }, autoExposed: false })
            : deps.pipeline.run(call, callView, ctx).catch(
            (err: unknown): PipelineOutcome => ({
              result: { status: 'error', content: [{ type: 'text', text: `'${call.name}' failed: ${describeError(err)}` }] },
              autoExposed: false,
            }),
          ),
        ),
      );

      const results: ToolResultPart[] = [];
      const newlyExposed: string[] = [];
      let suspend = false;
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i] as ToolCallPart;
        const outcome = outcomes[i] as PipelineOutcome;
        const r = outcome.result;
        results.push({ type: 'tool_result', callId: call.callId, name: call.name, status: r.status, content: r.content, ...(r.pending ? { pending: { kind: r.pending.kind, ref: r.pending.ref } } : {}) });
        if (r.ledger) ledger.push(...r.ledger);
        if (outcome.autoExposed && exposure && !exposure.has(call.name)) {
          exposure.add(call.name);
          newlyExposed.push(call.name);
        }
        if (r.pending) {
          await deps.pending?.register({
            sessionId: session.id, callId: call.callId, turnId: turn.id, tool: call.name, kind: r.pending.kind, ref: r.pending.ref, suspend: r.pending.suspend,
            principal: input.principal, trust: input.trust, ...(r.pending.expiresAt ? { expiresAt: r.pending.expiresAt } : {}),
          });
          if (r.pending.suspend) suspend = true;
        }
      }
      await save({ role: 'tool', parts: results, author: { kind: 'engine' } });

      for (let i = 0; i < calls.length; i++) {
        const call = calls[i] as ToolCallPart;
        const outcome = outcomes[i] as PipelineOutcome;
        const r = outcome.result;
        await events.emit({ sessionId: session.id, type: 'tool.result', payload: { callId: call.callId, name: call.name, status: r.status, content: shorten(r.content) }, turnId: turn.id });
        if (r.pending) {
          await events.emit({ sessionId: session.id, type: 'tool.pending', payload: { callId: call.callId, name: call.name, kind: r.pending.kind, ref: r.pending.ref, suspend: r.pending.suspend }, turnId: turn.id });
        }
        if (outcome.approval) {
          await events.emit({
            sessionId: session.id, type: 'approval.requested', turnId: turn.id,
            payload: {
              approvalId: outcome.approval.approvalId, callId: call.callId, tool: call.name, preview: outcome.approval.preview, ...(outcome.approval.expiresAt ? { expiresAt: outcome.approval.expiresAt } : {}),
              ...(outcome.approval.own ? { own: true } : {}), ...(outcome.approval.connect ? { connect: outcome.approval.connect } : {}),
              ...approvalSummary(outcome.approval.approvalId, call, callView.permitted.get(call.name)?.meta.criticality),
            },
          });
        }
      }
      if (newlyExposed.length) await events.emit({ sessionId: session.id, type: 'tools.exposed', payload: { names: newlyExposed, auto: true }, turnId: turn.id });

      if (suspend) {
        await events.emit({ sessionId: session.id, type: 'turn.completed', turnId: turn.id, payload: { messageId: assistant.id, text, usage, steps, ledger, suspended: true } });
        return await finish('suspended');
      }

      const overTokens = spec.budget.maxTokensPerTurn !== undefined && (input.carriedTokens ?? 0) + usage.inputTokens + usage.outputTokens >= spec.budget.maxTokensPerTurn;
      const overCalls = maxCalls !== undefined && toolCalls >= maxCalls;
      if (steps >= maxSteps || overTokens || overCalls) {
        // Out of budget with work still open: tell the model, and take one last answer without tools.
        await save({
          role: 'system_event', author: { kind: 'engine' }, meta: { eventKind: 'budget_exhausted' },
          parts: [{ type: 'text', text: `This turn has reached its ${overTokens ? 'token' : overCalls ? 'tool-call' : 'step'} limit. Do not call more tools. Tell the user what was done and what remains.` }],
        });
        forceAnswer = true;
      }
    }

    const last = (await store.recentMessages(session.id, 1))[0];
    await events.emit({ sessionId: session.id, type: 'turn.completed', turnId: turn.id, payload: { messageId: last?.id ?? '', text, usage, steps, ledger, suspended: false } });
    return await finish('ok');
  } catch (caught) {
    // The deadline, not a person, stopped it: a failure with its reason, not a cancellation.
    const raw = deadline.signal.aborted && !cancelled.aborted
      ? new LlmError('budget', `This turn ran longer than its limit of ${timeoutS} s (budget.timeout_s) and was stopped.`)
      : caught;
    const error = raw instanceof LlmError ? raw : new LlmError('unknown', describeError(raw), { cause: raw });
    if (error.kind === 'cancelled' || cancelled.aborted) {
      if (cancelled.reason === INTERRUPTED) {
        // The engine stops, nobody asked for this: the command runs again from its beginning.
        await tryEmit({ sessionId: session.id, type: 'turn.cancelled', payload: { reason: 'interrupted' }, turnId: turn.id });
        return await finish('cancelled');
      }
      // What people saw being written stays, and the model is told why it ends there.
      const seen = partial?.text.trim() ? await check(partial.id, partial.text) : undefined;
      const kept = partial && seen?.status === 'ok'
        ? await save({ id: partial.id, role: 'assistant', parts: [{ type: 'text', text: seen.text }], author: { kind: 'agent' }, meta: { stopped: true, ...(seen.replaced ? { hook: 'replaced' as const } : {}) } }).catch(() => undefined)
        : undefined;
      await save(stoppedNote()).catch(() => undefined);
      await tryEmit({ sessionId: session.id, type: 'turn.cancelled', payload: kept && seen?.status === 'ok' ? { text: seen.text, messageId: kept.id } : {}, turnId: turn.id });
      return await finish('cancelled');
    }
    if (!(raw instanceof LlmError)) deps.logger.error('turn failed unexpectedly', { sessionId: session.id, turnId: turn.id, error: describeError(raw) });
    // Recorded as an engine event, never as something the assistant said.
    await save({ role: 'system_event', author: { kind: 'engine' }, meta: { eventKind: 'error_note' }, parts: [{ type: 'text', text: `The previous turn failed (${error.kind}): ${error.message}` }] }).catch(() => undefined);
    await tryEmit({
      sessionId: session.id, type: 'turn.failed', turnId: turn.id,
      payload: { kind: raw instanceof LlmError ? error.kind : 'internal', message: error.message, transient: error.transient, attempts: steps },
    });
    return await finish('error', error);
  }
}
