import { Principal as PrincipalSchema, minMemoryMode } from '@oneagento/contracts';
import type { AgentSpec, Clock, ContentPart, LlmGateway, Principal, Session, SessionCommand, SessionState, TrustLevel, ToolSelector } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import type { Logger, Metrics } from '@oneagento/kernel';
import type { ConversationStore, InboxItem, PendingCalls, SessionLeases } from '@oneagento/store';
import type { AgentCatalog } from './agents.ts';
import type { CompactResult, ContextManager } from './context.ts';
import type { NamedStage } from './stages.ts';
import type { ApprovalService } from './approvals.ts';
import type { EventSink } from './events.ts';
import { coreSet, describeLoad, exposeTools } from './exposure.ts';
import type { DeferredSettings, LoadRequest } from './exposure.ts';
import { INTERRUPTED, STOPPED_KIND, modelFor, runTurn, shorten, stoppedNote } from './loop.ts';
import type { TurnDeps, TurnOutcome } from './loop.ts';
import { forHooks, hookUser } from './message-hooks.ts';
import type { MessageHooks } from './message-hooks.ts';
import type { PageSecrets } from './page-secrets.ts';
import type { ToolPipeline } from './pipeline.ts';
import { computeToolView } from './tools.ts';
import type { ToolContext, ToolRegistry } from './tools.ts';

export interface HubDeps {
  store: ConversationStore;
  pending: PendingCalls;
  events: EventSink;
  llm: LlmGateway;
  registry: ToolRegistry;
  pipeline: ToolPipeline;
  approvals: ApprovalService;
  pageSecrets?: PageSecrets;
  hooks?: MessageHooks;
  agents: AgentCatalog;
  clock: Clock;
  logger: Logger;
  /** Commands older than this at boot are not re-run; the user is told to send again. Default 10 min. */
  staleAfterMs?: number;
  /** An actor with nothing to do for this long is dropped from memory (its session stays stored). Default 10 min. */
  actorIdleMs?: () => number;
  /** At most this many actors are kept in memory; the longest idle go first. Default 1000. */
  maxActors?: () => number;
  /** At most this many unprocessed commands wait in one session's inbox; a new message beyond it is refused as busy. 0 = no cap. */
  maxQueued?: () => number;
  /** Deferred tool loading (`tools.deferred`); off when absent. */
  deferred?: () => DeferredSettings;
  capabilities?: TurnDeps['capabilities'];
  abilities?: TurnDeps['abilities'];
  timezone?: TurnDeps['timezone'];
  onInstruction?: TurnDeps['onInstruction'];
  promptSections?: TurnDeps['promptSections'];
  /** `queue` (default): a message sent during a turn waits for it to end. `inject`: it joins the running turn between model calls. */
  midTurn?: () => 'queue' | 'inject';
  /** `engine.max_tokens_per_session`; 0 = no cap. */
  maxTokensPerSession?: () => number;
  /** Builds the model's view of a conversation and compacts it. */
  context?: ContextManager;
  /** Turn stages in run order. Default: compaction alone, when `context` is given. */
  stages?: () => readonly NamedStage[];
  /** Auto-feed: memories for a user message's `<turn_context>`. */
  recall?: TurnDeps['recall'];
  metrics?: Metrics;
  tracer?: TurnDeps['tracer'];
  /**
   * Several replicas on one database: a session's commands run on the replica holding its lease
   * (ADR 0030 step 4). Absent: this process runs every session it is given.
   */
  leases?: SessionLeases;
  /** How often held leases are renewed and other replicas' cancel requests read. Default 2 s. */
  leaseRenewMs?: number;
  /** How often sessions no replica holds are looked for (one that stopped left them). Default 15 s. */
  adoptEveryMs?: number;
}

/** How often a caller waiting on another replica's work looks again. */
const REMOTE_POLL_MS = 200;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/** What the model is told about a turn that was cut off. */
const noteCutOff = (deps: HubDeps, sessionId: string) =>
  deps.events.saveMessage({
    sessionId, role: 'system_event', author: { kind: 'engine' }, meta: { eventKind: 'recovery' },
    parts: [{ type: 'text', text: 'The service restarted while a turn was running. Tool calls from that turn may or may not have completed; check before repeating them.' }],
  });

/** Thrown out of a command the engine itself cut short: it stays in the inbox. */
class Interrupted extends Error {
  /** A turn had begun, so its tools may have run. */
  readonly begun: boolean;
  constructor(begun: boolean) {
    super('interrupted');
    this.begun = begun;
  }
}

/** The note a conversation gets when a turn was cut off (restart, or a replica that stopped). */
async function noteCrashed(deps: HubDeps, sessionId?: string): Promise<number> {
  const crashed = await deps.store.markCrashedTurns(sessionId);
  for (const id of new Set(crashed.map((c) => c.sessionId))) {
    await noteCutOff(deps, id);
    await deps.store.updateSession(id, { state: 'idle' });
  }
  return crashed.length;
}

/** The principal the engine itself acts as for a session's owner (triggers, recovery). */
export function systemPrincipal(session: Session, trust: TrustLevel = 'trusted'): Principal {
  return PrincipalSchema.parse({ id: `system:${session.ownerUserId}`, kind: 'system', userId: session.ownerUserId, role: 'system', scopes: [], trust, memoryMode: 'private' });
}

/**
 * Callers waiting for a command's result, by inbox item id. A result that comes before its
 * caller has registered (the actor can be quicker) is kept briefly for it.
 */
class Waiters<R> {
  private readonly waiting = new Map<string, (r: R) => void>();
  private readonly early = new Map<string, R>();

  wait(id: string): Promise<R> {
    const done = this.early.get(id);
    if (done !== undefined) {
      this.early.delete(id);
      return Promise.resolve(done);
    }
    return new Promise((resolve) => this.waiting.set(id, resolve));
  }

  settle(id: string, result: R): void {
    const w = this.waiting.get(id);
    if (w) {
      this.waiting.delete(id);
      w(result);
      return;
    }
    this.early.set(id, result);
    // Commands nobody waits for (queued another way) must not pile up.
    if (this.early.size > 100) this.early.delete(this.early.keys().next().value as string);
  }

  /** The caller got its result another way (from another replica). */
  forget(id: string): void {
    this.waiting.delete(id);
    this.early.delete(id);
  }
}

/** The agent's own memory ceiling (spec 13 D5): `memory.mode` can only take away from what the caller's role allows. */
const narrowMemory = (principal: Principal, spec: AgentSpec): Principal => ({ ...principal, memoryMode: minMemoryMode(principal.memoryMode, spec.memory.mode) });

const minTrust = (...levels: (TrustLevel | undefined)[]): TrustLevel => (levels.includes('untrusted') ? 'untrusted' : 'trusted');

/** What the model is told when a call it moved on from finishes (the full result is in the call's own result). */
export function resumedNotice(tool: string, outcome: { status: 'ok' | 'error'; content: ContentPart[] }): string {
  const text = outcome.content.map((p) => (p.type === 'text' ? p.text : '')).filter(Boolean).join('\n').trim();
  const brief = text.length > 1500 ? `${text.slice(0, 1500)}…` : text;
  const head = outcome.status === 'ok' ? `The earlier ${tool} call has finished.` : `The earlier ${tool} call failed.`;
  return brief ? `${head}\n${brief}` : head;
}

/**
 * One session's worker. Commands are taken from the session's stored inbox one at a time,
 * in arrival order, so nothing about a session ever runs concurrently with itself.
 */
class SessionActor {
  private readonly deps: HubDeps;
  readonly sessionId: string;
  private running?: Promise<void>;
  /** Someone called `wake` since the inbox was last read. */
  private woken = false;
  private abort?: AbortController;
  /** Tools shown to the model beyond the always-shown ones (deferred loading only). */
  exposure?: Set<string>;
  core?: Set<string>;
  private closed = false;
  /** The session lease was lost while working: stop after the current command. */
  private lost = false;
  /** Holds the session lease now (with leases). */
  holding = false;
  /** When the actor last finished work (clock time). */
  lastActiveAt: number;
  /** Sub-agent tokens reported since the last turn, charged to the next one (spec 04 D-08; in memory, like the timers). */
  private carried = 0;
  /** Tokens the page sent along, for as long as the command they came with is worked on. */
  private secrets?: Record<string, string>;

  private readonly inject: NonNullable<TurnDeps['inject']>;
  private readonly compactions: Waiters<CompactResult>;
  private readonly halted: () => boolean;
  private readonly stopOther: (sessionId: string) => Promise<boolean>;

  constructor(deps: HubDeps, sessionId: string, inject: NonNullable<TurnDeps['inject']>, compactions: Waiters<CompactResult>, halted: () => boolean, stopOther: (sessionId: string) => Promise<boolean>) {
    this.deps = deps;
    this.sessionId = sessionId;
    this.inject = inject;
    this.compactions = compactions;
    this.halted = halted;
    this.stopOther = stopOther;
    this.lastActiveAt = deps.clock.now();
  }

  /** Starts draining the inbox if it is not already being drained (and, with leases, this replica may). */
  wake(): Promise<void> {
    this.woken = true;
    this.running ??= this.work();
    return this.running;
  }

  /**
   * Runs until nobody has asked for more. A command stored after `run` saw an empty inbox wakes an
   * actor that still counts as running, so asking again and stopping happen in one step: nothing
   * can come between them and be left lying in the inbox.
   */
  private async work(): Promise<void> {
    try {
      do {
        this.woken = false;
        await this.run();
      } while (this.woken && !this.closed && !this.lost && !this.halted());
    } finally {
      this.running = undefined;
      this.lastActiveAt = this.deps.clock.now();
    }
  }

  idle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  get busy(): boolean {
    return this.running !== undefined;
  }

  /** Stops the turn in flight. Queued commands stay queued. */
  cancel(): boolean {
    if (!this.abort) return false;
    this.abort.abort();
    return true;
  }

  /** The engine is stopping: the turn in flight ends, and its command is run again at the next start. */
  interrupt(): void {
    this.abort?.abort(INTERRUPTED);
  }

  private get leaving(): boolean {
    return this.lost || this.halted();
  }

  /** Another replica has the session now: stop the turn, and take no further commands. */
  loseLease(): void {
    this.lost = true;
    this.interrupt();
  }

  /**
   * With leases: works through the inbox while holding the session's lease. A replica that could
   * not take the lease stored its command first, so the holder looks once more after letting go.
   */
  private async run(): Promise<void> {
    const { leases, logger } = this.deps;
    if (!leases) return this.drain();
    for (;;) {
      if (this.halted()) return;
      let mine: boolean;
      try {
        mine = await leases.claim(this.sessionId);
      } catch (err) {
        // The sweep for sessions nobody holds picks the commands up once the database answers again.
        logger.warn('could not take the session lease; its commands wait', { sessionId: this.sessionId, error: describeError(err) });
        return;
      }
      if (!mine) return;
      this.holding = true;
      this.lost = false;
      try {
        // A turn still marked running belongs to a replica that stopped: this one takes over.
        await noteCrashed(this.deps, this.sessionId);
        await this.drain();
      } finally {
        this.holding = false;
        await leases.release(this.sessionId).catch((err: unknown) => logger.warn('could not release the session lease; it expires', { sessionId: this.sessionId, error: describeError(err) }));
      }
      if (this.closed || this.lost || this.halted()) return;
      const [next] = await this.deps.store.pendingCommands(this.sessionId, 1);
      if (!next) return;
    }
  }

  private async drain(): Promise<void> {
    const { store, logger } = this.deps;
    while (!this.closed && !this.lost && !this.halted()) {
      const [item] = await store.pendingCommands(this.sessionId, 1);
      if (!item) break;
      let outcome: unknown;
      try {
        outcome = await this.handle(item);
      } catch (err) {
        if (err instanceof Interrupted) {
          // Whoever goes on (the next start, or the replica that has the conversation now) finds it in the inbox.
          if (err.begun && !this.lost) await noteCutOff(this.deps, this.sessionId).catch(() => undefined);
          return;
        }
        logger.error('session command failed', { sessionId: this.sessionId, command: item.command.t, error: describeError(err) });
        await this.deps.events
          .emit({ sessionId: this.sessionId, type: 'turn.failed', payload: { kind: 'internal', message: describeError(err), transient: false, attempts: 0 } })
          .catch(() => undefined);
        await this.setState('idle').catch(() => undefined);
      } finally {
        this.secrets = undefined;
      }
      // Marked done even on failure: a command that always fails must not block the session forever.
      await store.markProcessed(item.id, outcome);
    }
  }

  private async setState(state: SessionState): Promise<void> {
    await this.deps.store.updateSession(this.sessionId, { state, touch: true });
    await this.deps.events.emit({ sessionId: this.sessionId, type: 'session.state', payload: { state } });
  }

  private turnDeps(): TurnDeps {
    const { llm, store, events, registry, pipeline, pending, clock, logger, capabilities, abilities, timezone, onInstruction, promptSections, context, recall, tracer, hooks } = this.deps;
    return { llm, store, events, registry, pipeline, pending, clock, logger, capabilities, abilities, timezone, onInstruction, promptSections, context, recall, tracer, hooks, stages: () => this.stages(), inject: this.inject };
  }

  private readonly pageSecret = (name: string): string | undefined => this.secrets?.[name.toLowerCase()];

  private stages(): readonly NamedStage[] {
    if (this.deps.stages) return this.deps.stages();
    return this.deps.context ? [{ name: 'compaction', ...this.deps.context.stage() }] : [];
  }

  /**
   * With `engine.mid_turn: inject`: takes user messages waiting right behind the one being
   * answered — same user, same trust, nothing else queued in between — so the running turn
   * answers them too. They are marked done here, so they do not start turns of their own.
   */
  private arrivals(currentId: string, userId: string, trust: TrustLevel): (() => Promise<NonNullable<Parameters<typeof runTurn>[1]['input']>>) | undefined {
    if (this.deps.midTurn?.() !== 'inject') return undefined;
    return async () => {
      const out: NonNullable<Parameters<typeof runTurn>[1]['input']> = [];
      for (const next of await this.deps.store.pendingCommands(this.sessionId, 20)) {
        if (next.id === currentId) continue;
        const c = next.command;
        if (c.t !== 'user_message' || c.envelope.principal.userId !== userId || minTrust(c.envelope.trust, c.envelope.principal.trust) !== trust) break;
        const author = c.envelope.author ? { kind: c.envelope.author.kind, principalId: c.envelope.principal.id, ...(c.envelope.author.displayName ? { displayName: c.envelope.author.displayName } : {}) } : undefined;
        // The newest token of the person counts from here on.
        const secrets = this.deps.pageSecrets?.take(c.messageId, userId);
        if (secrets) this.secrets = { ...this.secrets, ...secrets };
        out.push({ id: c.messageId, role: 'user', parts: c.envelope.content, surface: c.envelope.surface, ...(author ? { author } : {}) });
        await this.deps.store.markProcessed(next.id);
      }
      return out;
    };
  }

  /**
   * A role pinned to an agent gets that agent at every turn, not only when the conversation
   * began: the same user may come back through a channel with a narrower role, and an earlier
   * escalation does not carry over to it (spec 04 RT-122, TST-0800). A turn with no pinned role
   * (a trigger acting for the owner, an unpinned role) keeps the conversation's agent (TST-0801).
   */
  private async rebind(session: Session, principal: Principal): Promise<Session> {
    const pin = principal.agentPin;
    if (!pin || session.agent === pin || !this.deps.agents.has(pin)) return session;
    await this.deps.store.updateSession(session.id, { agent: pin });
    this.exposure = undefined;
    await this.deps.events.emit({ sessionId: session.id, type: 'session.agent_changed', payload: { agent: pin, reason: 'role' } });
    return { ...session, agent: pin };
  }

  private async turn(given: Session, caller: Principal, trust: TrustLevel, trigger: string, input?: Parameters<typeof runTurn>[1]['input'], takeArrivals?: Parameters<typeof runTurn>[1]['takeArrivals'], origin?: Parameters<typeof runTurn>[1]['origin']): Promise<TurnOutcome> {
    if (this.leaving) throw new Interrupted(false);
    const session = await this.rebind(given, caller);
    const principal = narrowMemory(caller, this.deps.agents.get(session.agent));
    this.abort = new AbortController();
    await this.setState('running');
    try {
      const deferred = this.deps.deferred?.();
      if (deferred?.enabled) {
        this.core = coreSet(this.deps.registry, deferred, this.deps.agents.get(session.agent).tools.always);
        this.exposure ??= new Set(this.core);
        for (const name of this.core) this.exposure.add(name);
      } else {
        this.core = undefined;
        this.exposure = undefined;
      }
      const carriedTokens = this.carried;
      this.carried = 0;
      const outcome = await runTurn(this.turnDeps(), {
        session, spec: this.deps.agents.get(session.agent), principal, trust, trigger, input, signal: this.abort.signal, exposure: this.exposure, takeArrivals, origin, pageSecret: this.pageSecret,
        maxTokensPerSession: this.deps.maxTokensPerSession?.(), ...(carriedTokens ? { carriedTokens } : {}),
        ...(this.core && deferred ? { deferred: { core: this.core, maxCatalogChars: deferred.maxCatalogChars } } : {}),
      });
      await this.setState(outcome.status === 'suspended' ? 'suspended' : 'idle');
      if (outcome.status === 'cancelled' && this.leaving) throw new Interrupted(true);
      // After `done` (people already have the answer): stages such as compaction run here, inside the
      // actor, so the next turn starts lean and nothing else runs meanwhile.
      if (outcome.status === 'ok' || outcome.status === 'suspended') {
        const spec = this.deps.agents.get(session.agent);
        for (const stage of this.stages()) {
          if (!stage.afterTurn) continue;
          try {
            await stage.afterTurn({ session, spec, model: modelFor(session, spec).model, status: outcome.status, principal, trust });
          } catch (err) {
            this.deps.logger.warn('turn stage failed after the turn; skipped', { stage: stage.name, sessionId: session.id, error: describeError(err) });
          }
        }
      }
      return outcome;
    } finally {
      this.abort = undefined;
    }
  }

  /**
   * Whether what was last asked has had its end: an answer, a failure note, or a wait for something
   * else. A command can be run again after a crash although its turn had just finished; then there
   * is nothing left to do.
   */
  private async settled(): Promise<boolean> {
    const last = (await this.deps.store.recentMessages(this.sessionId, 5)).findLast((m) => m.meta.eventKind !== 'recovery');
    if (!last) return false;
    if (last.role === 'assistant') return !last.parts.some((p) => p.type === 'tool_call');
    if (last.role === 'tool') return last.parts.some((p) => p.type === 'tool_result' && p.status === 'pending');
    return last.meta.eventKind === 'error_note' || last.meta.eventKind === STOPPED_KIND;
  }

  /** A command run again whose input is stored already and dealt with. */
  private async alreadyDone(inputId: string): Promise<boolean> {
    return (await this.deps.store.getMessage(inputId)) !== undefined && (await this.settled());
  }

  /** After a pending result arrived: continue the conversation unless the turn is still waiting on another one. */
  private async continueIfReady(session: Session, principal: Principal, trust: TrustLevel): Promise<void> {
    const stillWaiting = (await this.deps.pending.waiting({ sessionId: session.id })).some((p) => p.suspend);
    if (stillWaiting) return;
    await this.turn(session, principal, trust, 'tool_resume');
  }

  private async resume(session: Session, callId: string, outcome: { status: 'ok' | 'error'; content: ContentPart[] }): Promise<boolean> {
    const updated = await this.deps.store.resolveToolResult(session.id, callId, outcome);
    if (!updated) return false;
    const { hooks } = this.deps;
    if (hooks && forHooks(session.kind)) {
      const { principal } = (await this.deps.pending.byCall(session.id, callId)) ?? { principal: systemPrincipal(session) };
      await hooks.queue(this.deps.store, updated, { agent: session.agent, ...(session.surface ? { surface: session.surface } : {}), user: hookUser(principal), resolved: callId });
      hooks.kick();
    }
    const part = updated.parts.find((p) => p.type === 'tool_result' && p.callId === callId);
    await this.deps.events.emit({
      sessionId: session.id, type: 'tool.resumed', turnId: updated.turnId,
      payload: { callId, name: part?.type === 'tool_result' ? part.name : 'unknown', status: outcome.status, content: shorten(outcome.content) },
    });
    return true;
  }

  /**
   * Gives up what the conversation waits for (an approval, a sub-agent). None of it runs, and the
   * model is not called. `turnId`: the turn that was stopped, when it is known.
   */
  private async stopWaiting(session: Session, turnId?: string): Promise<void> {
    const { pending, events } = this.deps;
    const waiting = (await pending.waiting({ sessionId: session.id })).filter((p) => p.suspend);
    for (const call of waiting) {
      await this.resume(session, call.callId, { status: 'error', content: [{ type: 'text', text: call.kind === 'approval' ? 'Not run: the user stopped before allowing it.' : 'The user stopped before this had finished.' }] });
      await pending.finish(session.id, call.callId, 'cancelled');
      if (call.kind === 'approval') await events.emit({ sessionId: session.id, type: 'approval.resolved', turnId: call.turnId, payload: { approvalId: call.ref, decision: 'deny' } });
      if (call.kind === 'child') await this.stopOther(call.ref);
    }
    const last = turnId ?? waiting.at(-1)?.turnId;
    const stopped = { sessionId: session.id, ...(last ? { turnId: last } : {}) };
    await events.saveMessage({ ...stoppedNote(), ...stopped });
    await this.setState('idle');
    await events.emit({ ...stopped, type: 'turn.cancelled', payload: {} });
  }

  /** Runs one command. Returns what a caller on another replica may wait for (compaction's result). */
  private async handle(item: InboxItem): Promise<unknown> {
    const { store, pending, events, approvals, logger } = this.deps;
    const session = await store.getSession(this.sessionId);
    const command: SessionCommand = item.command;
    if (!session || session.state === 'closed') {
      if (command.t !== 'compact') return undefined;
      const result: CompactResult = { status: 'noop', reason: 'the conversation is closed' };
      this.compactions.settle(item.id, result);
      return result;
    }

    switch (command.t) {
      case 'user_message': {
        const { envelope } = command;
        this.secrets = this.deps.pageSecrets?.take(command.messageId, envelope.principal.userId);
        if (await this.alreadyDone(command.messageId)) return;
        this.deps.metrics?.observe('agento_message_wait_seconds', 'From storing a message to starting its turn: mostly earlier turns of the same conversation.', Math.max(0, this.deps.clock.now() - item.receivedAt) / 1000);
        const trust = minTrust(envelope.trust, envelope.principal.trust);
        const author = envelope.author ? { kind: envelope.author.kind, principalId: envelope.principal.id, ...(envelope.author.displayName ? { displayName: envelope.author.displayName } : {}) } : undefined;
        await this.turn(session, envelope.principal, trust, 'human', [{ id: command.messageId, role: 'user', parts: envelope.content, surface: envelope.surface, ...(author ? { author } : {}) }], this.arrivals(item.id, envelope.principal.userId, trust), { surface: envelope.surface, ...(envelope.connectionId ? { connectionId: envelope.connectionId } : {}) });
        return;
      }

      case 'system_event':
        if (await this.alreadyDone(`${item.id}:in`)) return;
        await this.turn(session, systemPrincipal(session, command.trust), command.trust, 'system_event', [{ id: `${item.id}:in`, role: 'system_event', parts: command.content, eventKind: command.kind }]);
        return;

      case 'trigger_fire': {
        if (await this.alreadyDone(`${item.id}:in`)) return;
        // Never more trust than the trigger says, whoever it runs as.
        const trust = minTrust(command.trust, command.principal?.trust);
        await this.turn(session, command.principal ?? systemPrincipal(session, trust), trust, command.source, [{ id: `${item.id}:in`, role: 'system_event', parts: command.content, eventKind: 'trigger', withContext: true }]);
        return;
      }

      case 'tool_resume': {
        const call = await pending.byCall(session.id, command.callId);
        // Run again after a crash: the result is in, but the answer to it may still be missing.
        if (!(await this.resume(session, command.callId, command.outcome)) && (!call || (await this.settled()))) return;
        if (command.usage) this.carried += command.usage.inputTokens + command.usage.outputTokens;
        await pending.finish(session.id, command.callId, 'resolved');
        const principal = call?.principal ?? systemPrincipal(session);
        const trust = call?.trust ?? 'trusted';
        if (call && !call.suspend) {
          // The turn that made the call has already answered (architecture 04 §7): the result is
          // patched in place, and the model is told in a new turn, as an engine event — the newest
          // message must not be its own earlier reply.
          if ((await pending.waiting({ sessionId: session.id })).some((p) => p.suspend)) return;
          await this.turn(session, principal, trust, 'tool_resume', [{ id: `${item.id}:in`, role: 'system_event', parts: [{ type: 'text', text: resumedNotice(call.tool, command.outcome) }], eventKind: 'tool_resumed' }]);
          return;
        }
        await this.continueIfReady(session, principal, trust);
        return;
      }

      case 'approval_resolved': {
        const call = await pending.byRef(command.approvalId);
        if (!call || call.sessionId !== session.id) return;
        this.secrets = this.deps.pageSecrets?.take(command.approvalId, call.principal.userId);
        if (call.status !== 'waiting') {
          // Answered already. After a crash in the middle, what is missing is made up for: never by
          // running the tool again, since an approval is for one run.
          const lost = await this.resume(session, call.callId, { status: 'error', content: [{ type: 'text', text: `The service restarted while '${call.tool}' was running, so its result is unknown. It may have completed; check before repeating it.` }] });
          if (lost || !(await this.settled())) await this.continueIfReady(session, call.principal, call.trust);
          return;
        }
        let outcome: { status: 'ok' | 'error'; content: ContentPart[] };
        let stopped = false;
        if (command.decision === 'deny') {
          // A denial with a note is the person answering instead: the agent should take the note into account.
          const text = command.note ? `The user did not allow this action and replied: "${command.note}". Adjust your approach accordingly.` : call.account?.connect !== undefined ? `The person does not want to connect their ${call.account.connect} account now. Do not ask again unless they bring it up.` : 'The user denied this action.';
          outcome = { status: 'error', content: [{ type: 'text', text }] };
        }
        else if (command.decision === 'expired') outcome = { status: 'error', content: [{ type: 'text', text: call.account?.connect !== undefined ? `The person did not connect their ${call.account.connect} account in time, so the action was not run. They can ask for it again.` : 'Nobody answered the approval request in time, so the action was not run.' }] };
        else {
          if (command.decision === 'approve_session') {
            const source = call.source ?? this.deps.registry.get(call.tool)?.source;
            if (source) approvals.grantForSession(session.id, call.tool, source, call.account ? call.principal.userId : undefined);
          }
          // Used up before the tool runs, so a crash while it runs cannot run it a second time.
          await pending.finish(session.id, call.callId, 'resolved');
          const stop = (this.abort = new AbortController());
          await this.setState('running');
          try {
            // Runs exactly the arguments that were shown to the approver.
            const view = computeToolView(this.deps.registry, { spec: this.deps.agents.get(session.agent), trust: call.trust, principal: call.principal, sessionKind: session.kind, sessionId: session.id, sessionSelector: session.toolSelector });
            const ran = await this.deps.pipeline.run(
              { type: 'tool_call', callId: call.callId, name: call.tool, args: call.args },
              view,
              {
                session, turnId: call.turnId, principal: call.principal, trust: call.trust, signal: stop.signal, logger, clock: this.deps.clock, pageSecret: this.pageSecret,
                inject: (kind, text) => this.inject(session.id, kind, text, call.trust),
              },
              { approved: true, ...(call.source ? { approvedSource: call.source } : {}) },
            );
            outcome =
              ran.result.status === 'pending'
                ? { status: 'error', content: [{ type: 'text', text: `'${call.tool}' started something that finishes later, which is not supported after an approval yet.` }] }
                : { status: ran.result.status, content: ran.result.content };
            stopped = stop.signal.aborted && stop.signal.reason !== INTERRUPTED;
          } finally {
            this.abort = undefined;
          }
        }
        await pending.finish(session.id, call.callId, command.decision === 'expired' ? 'expired' : 'resolved');
        await events.emit({ sessionId: session.id, type: 'approval.resolved', turnId: call.turnId, payload: { approvalId: command.approvalId, decision: command.decision, ...(command.by ? { by: command.by } : {}) } });
        await this.resume(session, call.callId, outcome);
        if (stopped) await this.stopWaiting(session, call.turnId);
        else await this.continueIfReady(session, call.principal, call.trust);
        return;
      }

      case 'set_model':
        await store.updateSession(session.id, { modelOverride: command.modelId });
        await events.emit({ sessionId: session.id, type: 'session.model_changed', payload: { modelId: command.modelId } });
        return;

      case 'close':
        this.closed = true;
        approvals.forgetSession(session.id);
        await store.updateSession(session.id, { state: 'closed' });
        await events.emit({ sessionId: session.id, type: 'session.closed', payload: command.reason ? { reason: command.reason } : {} });
        return;

      case 'cancel':
        // A running turn is stopped at once (SessionHub.cancel); this is for one that waits for something.
        if (session.state === 'suspended') await this.stopWaiting(session);
        return;

      case 'set_tools': {
        const view = (selector: ToolSelector | undefined) =>
          new Set(computeToolView(this.deps.registry, { spec: this.deps.agents.get(session.agent), trust: 'trusted', sessionKind: session.kind, sessionId: session.id, sessionSelector: selector }).permitted.keys());
        const before = view(session.toolSelector);
        const empty = Object.values(command.selector).every((v) => v === undefined || (Array.isArray(v) && v.length === 0));
        await store.updateSession(session.id, { toolSelector: empty ? null : command.selector });
        const after = view(empty ? undefined : command.selector);
        await events.emit({ sessionId: session.id, type: 'session.tools_changed', payload: { added: [...after].filter((n) => !before.has(n)), removed: [...before].filter((n) => !after.has(n)) } });
        return;
      }

      case 'set_agent': {
        if (session.agent === command.agent) return;
        if (!this.deps.agents.has(command.agent)) {
          logger.warn('cannot switch to an agent that is not defined', { sessionId: session.id, agent: command.agent });
          return;
        }
        await store.updateSession(session.id, { agent: command.agent });
        // Tools loaded for the old agent may not exist for the new one; deferred loading starts again.
        this.exposure = undefined;
        await events.emit({ sessionId: session.id, type: 'session.agent_changed', payload: { agent: command.agent, reason: command.reason } });
        return;
      }

      case 'compact': {
        if (!this.deps.context) {
          const result: CompactResult = { status: 'noop', reason: 'compaction is not available' };
          this.compactions.settle(item.id, result);
          return result;
        }
        const spec = this.deps.agents.get(session.agent);
        const result = await this.deps.context
          .compact({
            session, spec, model: modelFor(session, spec).model, trigger: 'manual', force: true, ...(command.instructions ? { instructions: command.instructions } : {}),
            ...(command.principal ? { principal: narrowMemory(command.principal, spec), trust: command.principal.trust } : {}),
          })
          .catch((err: unknown): CompactResult => ({ status: 'failed', reason: describeError(err) }));
        this.compactions.settle(item.id, result);
        return result;
      }
    }
    return undefined;
  }
}

/** Owns the running sessions: routes commands to them, recovers after a restart, shuts down cleanly. */
export class SessionHub {
  private readonly deps: HubDeps;
  private readonly actors = new Map<string, SessionActor>();
  private readonly compactions = new Waiters<CompactResult>();
  private stopping = false;
  private sweeper?: NodeJS.Timeout;
  private renewer?: NodeJS.Timeout;
  private adopter?: NodeJS.Timeout;
  private renewing = false;
  private adopting = false;

  constructor(deps: HubDeps) {
    this.deps = deps;
    // Real time on purpose: eviction is housekeeping, not behaviour a test clock should drive.
    this.sweeper = setInterval(() => this.evictIdle(), 60_000);
    this.sweeper.unref();
    if (deps.leases) {
      this.renewer = setInterval(() => void this.renewLeases(), deps.leaseRenewMs ?? 2_000);
      this.renewer.unref();
      this.adopter = setInterval(() => void this.adoptOrphans().catch((err: unknown) => deps.logger.warn('could not look for sessions left by a stopped replica', { error: describeError(err) })), deps.adoptEveryMs ?? 15_000);
      this.adopter.unref();
    }
  }

  /** This replica's id when sessions are leased (several replicas), else undefined. */
  get replica(): string | undefined {
    return this.deps.leases?.replica;
  }

  /** Renews the leases of sessions working here, and stops turns other replicas asked to stop. */
  private async renewLeases(): Promise<void> {
    const leases = this.deps.leases;
    if (!leases || this.renewing) return;
    const held = [...this.actors.values()].filter((a) => a.holding);
    if (held.length === 0) return;
    this.renewing = true;
    try {
      const { lost, cancel } = await leases.renew(held.map((a) => a.sessionId));
      for (const id of lost) {
        this.deps.logger.warn('session lease lost: another replica may run this conversation now; its turn here is stopped', { sessionId: id });
        this.actors.get(id)?.loseLease();
      }
      for (const id of cancel) this.actors.get(id)?.cancel();
      if (cancel.length) await leases.clearCancel(cancel);
    } catch (err) {
      // Not renewed for the lease's length, a lease expires and another replica takes the conversation over.
      this.deps.logger.warn('could not renew session leases', { sessions: held.length, error: describeError(err) });
    } finally {
      this.renewing = false;
    }
  }

  /**
   * With leases: takes up sessions no replica holds that have commands waiting or a turn cut
   * off (left by a replica that stopped, or by this one's last run). Turns cut off get the
   * recovery note; commands too old to act on are reported back, as at boot.
   */
  private async adoptOrphans(): Promise<{ crashedTurns: number; resumedSessions: number; staleCommands: number }> {
    const leases = this.deps.leases;
    const out = { crashedTurns: 0, resumedSessions: 0, staleCommands: 0 };
    if (!leases || this.adopting || this.stopping) return out;
    this.adopting = true;
    try {
      for (const sessionId of await leases.orphans(1000)) {
        if (this.stopping) break;
        if (!(await leases.claim(sessionId))) continue;
        try {
          out.crashedTurns += await noteCrashed(this.deps, sessionId);
          const { stale, remaining } = await this.dropStale(sessionId);
          out.staleCommands += stale;
          if (remaining) out.resumedSessions++;
        } catch (err) {
          this.deps.logger.warn('could not recover a conversation left by a stopped replica; trying again later', { sessionId, error: describeError(err) });
          await leases.release(sessionId).catch(() => undefined);
          continue;
        }
        // Runs what is left and lets the lease go (also when nothing is).
        void this.actor(sessionId).wake();
      }
    } finally {
      this.adopting = false;
    }
    return out;
  }

  /** Commands older than `staleAfterMs` are marked done and, for user messages, reported back. */
  private async dropStale(sessionId: string): Promise<{ stale: number; remaining: number }> {
    const { store, events, clock } = this.deps;
    const staleAfter = this.deps.staleAfterMs ?? 10 * 60_000;
    const items = await store.pendingCommands(sessionId);
    const old = items.filter((i) => clock.now() - i.receivedAt > staleAfter);
    for (const item of old) {
      await store.markProcessed(item.id);
      if (item.command.t === 'user_message') {
        await events.emit({
          sessionId, type: 'turn.failed',
          payload: { kind: 'internal', message: 'This message was not answered because the service restarted. Send it again to retry.', transient: true, attempts: 0 },
        });
      }
    }
    return { stale: old.length, remaining: items.length - old.length };
  }

  /**
   * `load_tools`: adds tools to the session's exposure, only from those the session may use,
   * and announces what was loaded. Runs inside the session's own turn.
   */
  async loadTools(ctx: ToolContext, req: LoadRequest): Promise<string> {
    const { session } = ctx;
    const exposure = this.actors.get(session.id)?.exposure;
    if (!exposure) return 'load_tools is not needed here: deferred tool loading is off, so every tool you may use is already listed.';
    const permitted = ctx.tools ?? computeToolView(this.deps.registry, { spec: this.deps.agents.get(session.agent), trust: ctx.trust, principal: ctx.principal, sessionKind: session.kind, sessionId: session.id, sessionSelector: session.toolSelector }).permitted;
    const outcome = exposeTools(this.deps.registry, permitted, exposure, req);
    if (outcome.loaded.length) await this.deps.events.emit({ sessionId: session.id, type: 'tools.exposed', payload: { names: outcome.loaded.map((t) => t.name), auto: false } });
    return describeLoad(outcome);
  }

  /** What the session loaded beyond the tools always shown (deferred loading only), by name. */
  loadedTools(sessionId: string): string[] {
    const actor = this.actors.get(sessionId);
    return [...(actor?.exposure ?? [])].filter((n) => !actor?.core?.has(n)).sort();
  }

  /** How many sessions have an actor in memory right now. */
  get liveActors(): number {
    return this.actors.size;
  }

  /**
   * Drops actors that have had nothing to do for `actorIdleMs`, and the longest-idle ones
   * beyond `maxActors`. A session keeps everything in the store; its next command simply gets
   * a new actor. Busy actors are never dropped.
   */
  evictIdle(): number {
    const now = this.deps.clock.now();
    this.deps.pageSecrets?.prune();
    const idleMs = this.deps.actorIdleMs?.() ?? 10 * 60_000;
    const max = this.deps.maxActors?.() ?? 1000;
    let evicted = 0;
    for (const [id, a] of this.actors) {
      if (now - a.lastActiveAt >= idleMs && this.evictSession(id)) evicted++;
    }
    if (this.actors.size > max) {
      const idle = [...this.actors.entries()].filter(([, a]) => !a.busy).sort((x, y) => x[1].lastActiveAt - y[1].lastActiveAt);
      for (const [id] of idle.slice(0, this.actors.size - max)) if (this.evictSession(id)) evicted++;
    }
    return evicted;
  }

  /**
   * The one way an actor leaves memory: idle expiry, the cap and shutdown all
   * come here. A busy actor stays unless `force` (shutdown, after its turn was cancelled and settled).
   */
  evictSession(sessionId: string, force = false): boolean {
    const a = this.actors.get(sessionId);
    if (!a || (a.busy && !force)) return false;
    return this.actors.delete(sessionId);
  }

  /**
   * The inbox cap: the number of commands already waiting when the session
   * has reached `maxQueued`, else undefined. The inbox is the stored queue, so it is counted there.
   */
  async queueFull(sessionId: string): Promise<number | undefined> {
    const cap = this.deps.maxQueued?.() ?? 0;
    if (cap <= 0) return undefined;
    const waiting = (await this.deps.store.pendingCommands(sessionId, cap)).length;
    return waiting >= cap ? waiting : undefined;
  }

  private actor(sessionId: string): SessionActor {
    let a = this.actors.get(sessionId);
    if (!a) {
      const inject = (sid: string, kind: string, text: string, trust: TrustLevel) => {
        this.submit(sid, { t: 'system_event', kind, content: [{ type: 'text', text }], trust }).catch((err: unknown) =>
          this.deps.logger.warn('could not queue an engine event', { sessionId: sid, kind, error: describeError(err) }),
        );
      };
      this.actors.set(sessionId, (a = new SessionActor(this.deps, sessionId, inject, this.compactions, () => this.stopping, (id) => this.requestCancel(id))));
    }
    return a;
  }

  /** Stores the command first, then lets the session pick it up. Survives a crash in between. */
  async submit(sessionId: string, command: SessionCommand, idempotencyKey?: string): Promise<{ id: string; duplicate: boolean }> {
    const result = await this.deps.store.enqueue(sessionId, command, idempotencyKey);
    if (!result.duplicate && !this.stopping) {
      void this.actor(sessionId).wake();
      if (this.actors.size > (this.deps.maxActors?.() ?? 1000)) this.evictIdle();
    }
    return result;
  }

  /**
   * Compacts a conversation now, or right after its running turn (the command waits in the
   * session's inbox like any other). Resolves with the outcome.
   */
  async compact(sessionId: string, instructions?: string, principal?: Principal): Promise<CompactResult> {
    // A closed conversation's inbox is no longer drained: answer here instead of waiting forever.
    const session = await this.deps.store.getSession(sessionId);
    if (!session || session.state === 'closed') return { status: 'noop', reason: 'the conversation is closed' };
    const queued = await this.deps.store.enqueue(sessionId, { t: 'compact', ...(instructions ? { instructions } : {}), ...(principal ? { principal } : {}) });
    const result = this.compactions.wait(queued.id);
    if (!this.stopping) void this.actor(sessionId).wake();
    if (!this.deps.leases) return result;
    // Another replica may run it: its result is kept with the command.
    let settled = false;
    const here = result.then((r) => ((settled = true), r));
    const elsewhere = (async (): Promise<CompactResult> => {
      for (;;) {
        await pause(REMOTE_POLL_MS);
        if (settled) return here;
        const done = await this.deps.store.commandOutcome(queued.id);
        if (!done) return { status: 'noop', reason: 'the conversation is gone' };
        if (done.processed) {
          this.compactions.forget(queued.id);
          return (done.outcome as CompactResult | undefined) ?? { status: 'noop', reason: 'the conversation was compacted elsewhere' };
        }
      }
    })();
    return Promise.race([here, elsewhere]);
  }

  /** Stops the session's running turn right away, when it runs in this process. */
  cancel(sessionId: string): boolean {
    return this.actors.get(sessionId)?.cancel() ?? false;
  }

  /**
   * Stops what the session is doing, wherever it runs: a turn, or waiting for an approval or a
   * sub-agent. Another replica is asked through the session lease and stops its turn at its next
   * renewal (within `leaseRenewMs`). False: there was nothing to stop.
   */
  async requestCancel(sessionId: string): Promise<boolean> {
    if (this.cancel(sessionId)) return true;
    const state = (await this.deps.store.getSession(sessionId))?.state;
    if (state === 'suspended') {
      await this.submit(sessionId, { t: 'cancel' });
      return true;
    }
    const leases = this.deps.leases;
    if (!leases || state !== 'running') return false;
    const holder = await leases.holder(sessionId);
    if (!holder || holder === leases.replica) return false;
    return leases.requestCancel(sessionId);
  }

  /** Whether the conversation is in memory (used recently, or attached to). */
  isLive(sessionId: string): boolean {
    return this.actors.has(sessionId);
  }

  /** Another replica holds the session's lease (is running its commands) right now. */
  async heldElsewhere(sessionId: string): Promise<boolean> {
    const leases = this.deps.leases;
    if (!leases) return false;
    const holder = await leases.holder(sessionId);
    return holder !== undefined && holder !== leases.replica;
  }

  isBusy(sessionId: string): boolean {
    return this.actors.get(sessionId)?.busy ?? false;
  }

  /** Resolves when the session has nothing left to do, here or (with leases) on another replica. */
  async idle(sessionId: string): Promise<void> {
    await this.actors.get(sessionId)?.idle();
    const leases = this.deps.leases;
    if (!leases) return;
    while (!this.stopping) {
      const holder = await leases.holder(sessionId);
      if (holder === undefined || holder === leases.replica) {
        const local = this.actors.get(sessionId);
        if (local?.busy) {
          await local.idle();
          continue;
        }
        const [next] = await this.deps.store.pendingCommands(sessionId, 1);
        if (!next) return;
        const session = await this.deps.store.getSession(sessionId);
        if (!session || session.state === 'closed') return;
        // Waiting, and nobody runs it: run it here.
        if (holder === undefined) {
          await this.actor(sessionId).wake();
          continue;
        }
      }
      await pause(REMOTE_POLL_MS);
    }
  }

  async idleAll(): Promise<void> {
    await Promise.all([...this.actors.values()].map((a) => a.idle()));
  }

  /**
   * Run once at boot. Turns cut off by the last shutdown are marked crashed and their
   * sessions get a note; commands that were waiting are resumed if recent, or reported
   * back as unanswered if too old to act on safely.
   */
  async recover(): Promise<{ crashedTurns: number; resumedSessions: number; staleCommands: number }> {
    // Replicas: only sessions no replica holds. One another replica is running stays with it.
    if (this.deps.leases) return this.adoptOrphans();
    const crashedTurns = await noteCrashed(this.deps);
    let resumed = 0;
    let stale = 0;
    for (const waiting of await this.deps.store.sessionsWithPendingCommands()) {
      const r = await this.dropStale(waiting.sessionId);
      stale += r.stale;
      if (r.remaining) {
        resumed++;
        void this.actor(waiting.sessionId).wake();
      }
    }
    return { crashedTurns, resumedSessions: resumed, staleCommands: stale };
  }

  /** Stopping or stopped: nothing runs here any more. */
  get stopped(): boolean {
    return this.stopping;
  }

  /** Cancels running turns and waits for sessions to settle. Queued commands stay stored for the next start. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.sweeper);
    clearInterval(this.renewer);
    clearInterval(this.adopter);
    for (const a of this.actors.values()) a.interrupt();
    await this.idleAll();
    for (const id of [...this.actors.keys()]) this.evictSession(id, true);
    // So another replica (or this one's next start) takes the conversations up at once.
    await this.deps.leases?.releaseAll().catch((err: unknown) => this.deps.logger.warn('could not release session leases; they expire', { error: describeError(err) }));
  }
}
