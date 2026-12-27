import { z } from 'zod';
import { selectorAllows } from '@oneagento/contracts';
import type { AgentSpec, Clock, ContentPart, EngineEvent, EventPayload, EventType, Session, SessionCommand } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { ConversationStore, PendingCalls } from '@oneagento/store';
import { defineTool } from './tools.ts';
import type { RegisteredTool, ToolContext, ToolDefinition, ToolOutput } from './tools.ts';

/** Never handed to a child (RT-900): tools that widen what a session can do or load more tools. */
export const NEVER_GRANT = ['load_tools', 'toggle_tool', 'add_mcp_client_live', 'set_position_model', 'add_model_reference', 'escalate_tier', 'summarize_session'];
/** Delegation tools: a child gets them only when another level is allowed (spec.subAgents.maxDepth). */
const DELEGATION = ['spawn_agent', 'assign_agent', 'answer_agent', 'list_agents', 'close_agent'];

export interface SubAgentSettings {
  defaultTimeoutMs: number;
  maxReportChars: number;
  maxRoundsPerJob: number;
}

export interface SubAgentDeps {
  store: ConversationStore;
  pending: PendingCalls;
  agents: { get(id: string): AgentSpec; has(id: string): boolean };
  submit(sessionId: string, command: SessionCommand, idempotencyKey?: string): Promise<unknown>;
  isBusy(sessionId: string): boolean;
  cancel(sessionId: string): boolean;
  subscribeAll(listener: (e: EngineEvent) => void): () => void;
  publish(e: EngineEvent): void;
  clock: Clock;
  logger: Logger;
  settings: () => SubAgentSettings;
}

export interface GrantRequest {
  names?: string[] | null;
  groups?: string[] | null;
  mode?: 'r' | 'w' | 'rw' | null;
  max_criticality?: 'low' | 'mid' | 'high' | null;
  allow_approvals?: boolean | null;
}

/** A refusal the parent agent reads. */
export class SubAgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubAgentError';
  }
}

const TITLE = 'Sub-agent: ';
const nameOf = (s: Session) => (s.title?.startsWith(TITLE) ? s.title.slice(TITLE.length) : s.id);
const surfaceOf = (parentId: string) => `subagent:${parentId}`;

/**
 * Sub-agents (spec 04 §4.9, architecture 04 §8): one primitive, the child conversation (kind
 * `subagent`, `parentId` set). `spawn_agent` runs one task and reports; `assign_agent` keeps a
 * named worker that can ask the parent questions (`ask_parent`). The parent's call waits as a
 * `child` pending result and its turn resumes when the child's turn ends, so both survive a
 * restart. A child's tools are a subset of what the parent may use, re-checked on every job.
 */
export class SubAgents {
  private readonly deps: SubAgentDeps;
  private readonly timers = new Map<string, { timer: NodeJS.Timeout; ms: number }>();
  private readonly timedOut = new Set<string>();
  private readonly rounds = new Map<string, number>();
  /** One child's turn endings are handled in order, so a job's tally is complete before it is reported. */
  private readonly settling = new Map<string, Promise<void>>();
  private unsubscribe?: () => void;

  constructor(deps: SubAgentDeps) {
    this.deps = deps;
  }

  start(): void {
    this.unsubscribe = this.deps.subscribeAll((e) => {
      // Cut by a restart: the child goes on with the same work after it, so there is nothing to report yet.
      if (e.type === 'turn.cancelled' && e.payload.reason === 'interrupted') return;
      if (e.type === 'turn.completed' || e.type === 'turn.failed' || e.type === 'turn.cancelled') {
        const run = () => this.childSettled(e).catch((err: unknown) => this.deps.logger.warn('sub-agent result could not reach its parent', { child: e.sessionId, error: describeError(err) }));
        const next = (this.settling.get(e.sessionId) ?? Promise.resolve()).then(run);
        this.settling.set(e.sessionId, next);
        void next.then(() => { if (this.settling.get(e.sessionId) === next) this.settling.delete(e.sessionId); });
      }
    });
  }

  stop(): void {
    this.unsubscribe?.();
    for (const t of this.timers.values()) clearTimeout(t.timer);
    this.timers.clear();
  }

  /**
   * Adds a child's turn to what its current job has cost (spec 04 D-08). The tally is kept on the
   * parent's waiting call, so a job cut off by a restart still reports what it spent.
   */
  private async count(child: Session, e: EngineEvent): Promise<void> {
    const u = (e.payload as EventPayload<'turn.completed'>).usage;
    if (!u || u.inputTokens + u.outputTokens <= 0) return;
    const call = (await this.deps.pending.waiting({ sessionId: child.parentId as string, kind: 'child' })).find((c) => c.ref === child.id);
    if (call) await this.deps.pending.addUsage(call.sessionId, call.callId, u);
  }

  private async emit<T extends EventType>(sessionId: string, type: T, payload: EventPayload<T>): Promise<void> {
    this.deps.publish(await this.deps.store.appendEvent({ sessionId, type, payload } as never));
  }

  private async depthOf(session: Session): Promise<number> {
    let depth = 0;
    let s: Session | undefined = session;
    while (s?.parentId && depth < 20) {
      depth++;
      s = await this.deps.store.getSession(s.parentId);
    }
    return depth;
  }

  /** The child's tools (RT-900): from the parent's permitted set only; a name it lacks fails. */
  grant(parent: ReadonlyMap<string, RegisteredTool>, req: GrantRequest, opts: { delegation: boolean; worker: boolean }): string[] {
    const blocked = new Set([...NEVER_GRANT, ...(opts.delegation ? [] : DELEGATION)]);
    let names: string[];
    if (req.names?.length) {
      const missing = req.names.filter((n) => !parent.has(n));
      if (missing.length) throw new SubAgentError(`cannot grant [${missing.join(', ')}] — not held (permitted) in this session`);
      names = [...new Set(req.names)];
    } else {
      const modes = req.mode === 'r' ? (['r'] as const) : req.mode === 'w' ? (['w'] as const) : undefined;
      const selector = { ...(req.groups?.length ? { groups: req.groups } : {}), ...(modes ? { modes: [...modes] } : {}), ...(req.max_criticality ? { maxCriticality: req.max_criticality } : {}) };
      names = [...parent.values()].filter((t) => selectorAllows(selector, t.name, t.meta)).map((t) => t.name);
    }
    names = names.filter((n) => !blocked.has(n) && (req.allow_approvals || parent.get(n)?.meta.permission !== 'approval_required'));
    return opts.worker ? [...names, 'ask_parent'] : names;
  }

  private async openChild(ctx: ToolContext, name: string, agent: string | undefined, tools: string[]): Promise<Session> {
    const parentSpec = this.deps.agents.get(ctx.session.agent);
    let childAgent = ctx.session.agent;
    if (agent) {
      const allowed = parentSpec.subAgents.specs;
      if (allowed && !allowed.includes(agent)) throw new SubAgentError(`agent '${agent}' is not one this agent may start (subAgents.specs: ${allowed.join(', ') || 'none'})`);
      if (!this.deps.agents.has(agent)) throw new SubAgentError(`no agent named '${agent}'`);
      childAgent = agent;
    }
    const child = await this.deps.store.createSession({ ownerUserId: ctx.session.ownerUserId, agent: childAgent, kind: 'subagent', parentId: ctx.session.id, title: `${TITLE}${name}` });
    await this.deps.store.updateSession(child.id, { toolSelector: { names: tools } });
    return (await this.deps.store.getSession(child.id)) as Session;
  }

  private async checkLimits(ctx: ToolContext): Promise<{ delegation: boolean }> {
    const spec = this.deps.agents.get(ctx.session.agent);
    if (!spec.subAgents.allowed) throw new SubAgentError(`agent '${ctx.session.agent}' may not start sub-agents (subAgents.allowed is false)`);
    const depth = await this.depthOf(ctx.session);
    if (depth >= spec.subAgents.maxDepth) throw new SubAgentError(`sub-agents may not start further sub-agents here (depth limit ${spec.subAgents.maxDepth})`);
    const running = (await this.deps.pending.waiting({ sessionId: ctx.session.id, kind: 'child' })).length;
    if (running >= spec.subAgents.maxConcurrent) throw new SubAgentError(`${running} sub-agent(s) are already working for this conversation (limit ${spec.subAgents.maxConcurrent})`);
    return { delegation: depth + 1 < spec.subAgents.maxDepth };
  }

  /** Hands a job to a child and arms its time limit; the parent's call waits for the result. */
  private async run(ctx: ToolContext, child: Session, name: string, text: string, timeoutMs: number): Promise<ToolOutput> {
    await this.deps.submit(child.id, { t: 'trigger_fire', jobId: `sub:${name}`, source: 'subagent', content: [{ type: 'text', text }], trust: ctx.trust, principal: ctx.principal });
    this.arm(child.id, timeoutMs);
    await this.emit(ctx.session.id, 'subagent.started', { childSessionId: child.id, name, task: text.slice(0, 2000) });
    return { status: 'ok', content: `Sub-agent '${name}' is working on it (conversation ${child.id}).`, pending: { kind: 'child', ref: child.id, suspend: true } };
  }

  private arm(childId: string, ms: number): void {
    clearTimeout(this.timers.get(childId)?.timer);
    const timer = setTimeout(() => {
      this.timedOut.add(childId);
      if (!this.deps.cancel(childId)) {
        // Not running (waiting on an approval, say): its waiting calls are given up.
        void this.giveUp(childId, `timed out after ${Math.round(ms / 1000)} s`);
      }
    }, ms);
    timer.unref();
    this.timers.set(childId, { timer, ms });
  }

  private async giveUp(childId: string, why: string): Promise<void> {
    this.timedOut.delete(childId);
    this.timers.delete(childId);
    const child = await this.deps.store.getSession(childId);
    if (!child?.parentId) return;
    await this.resumeParent(child, { status: 'error', content: [{ type: 'text', text: `Sub-agent '${nameOf(child)}' ${why}.` }] }, false, 0);
    // Its parent has moved on: an approval answered later must not run anything for it.
    await this.closeUnlessWorker(child);
  }

  /** A one-task sub-agent is done; a worker stays for its next job. */
  private async closeUnlessWorker(child: Session): Promise<void> {
    if (await this.deps.store.boundSession(surfaceOf(child.parentId as string), child.ownerUserId, nameOf(child))) return;
    await this.deps.submit(child.id, { t: 'close', reason: 'task finished' });
  }

  /** `spawn_agent` (RT-910..912): one task, a report, then the child is closed (its transcript stays). */
  async spawn(ctx: ToolContext, req: GrantRequest & { task: string; name?: string | null; agent?: string | null; timeout_s?: number | null }): Promise<ToolOutput> {
    const limits = await this.checkLimits(ctx);
    const name = (req.name || 'subagent').trim();
    const tools = this.grant(ctx.tools ?? new Map(), req, { delegation: limits.delegation, worker: false });
    const child = await this.openChild(ctx, name, req.agent ?? undefined, tools);
    const text = [
      `[Task from the agent that started you — you are sub-agent '${name}']`,
      'You were started to complete exactly one task and report back. You cannot see the conversation that started you: everything you need is below.',
      'Use your tools as needed, then answer with the result first and supporting detail only where it matters.',
      '',
      req.task,
    ].join('\n');
    return this.run(ctx, child, name, text, (req.timeout_s || 0) > 0 ? (req.timeout_s as number) * 1000 : this.deps.settings().defaultTimeoutMs);
  }

  private async worker(ctx: ToolContext, name: string): Promise<Session | undefined> {
    const s = await this.deps.store.boundSession(surfaceOf(ctx.session.id), ctx.session.ownerUserId, name);
    return s && s.state !== 'closed' ? s : undefined;
  }

  private async question(childId: string): Promise<{ callId: string; question: string } | undefined> {
    const call = (await this.deps.pending.waiting({ sessionId: childId, kind: 'question' }))[0];
    if (!call) return undefined;
    return { callId: call.callId, question: call.ref };
  }

  /** `assign_agent` (RT-920..922): a named worker that keeps its history between jobs. */
  async assign(ctx: ToolContext, req: GrantRequest & { name: string; task: string; agent?: string | null; timeout_s?: number | null }): Promise<ToolOutput> {
    const limits = await this.checkLimits(ctx);
    let child = await this.worker(ctx, req.name);
    if (child) {
      const q = await this.question(child.id);
      if (q) throw new SubAgentError(`worker '${req.name}' is waiting on an answer to: '${q.question}' — call answer_agent instead`);
      if (this.deps.isBusy(child.id)) throw new SubAgentError(`worker '${req.name}' is still busy with its last job`);
      // Re-checked against what the parent may use now: a tool the parent lost is gone for the worker too.
      const now = ctx.tools ?? new Map();
      const kept = (child.toolSelector?.names ?? []).filter((n) => n === 'ask_parent' || now.has(n));
      await this.deps.store.updateSession(child.id, { toolSelector: { names: kept } });
    } else {
      const tools = this.grant(ctx.tools ?? new Map(), req, { delegation: limits.delegation, worker: true });
      child = await this.openChild(ctx, req.name, req.agent ?? undefined, tools);
      await this.deps.store.bindSession(surfaceOf(ctx.session.id), ctx.session.ownerUserId, req.name, child.id);
    }
    this.rounds.set(child.id, 0);
    const text = [
      `[Job from the agent you work for — you are worker '${req.name}']`,
      'You keep your earlier jobs in this conversation. If you need something only that agent knows, call ask_parent with one clear question and end your reply; you will be resumed with the answer.',
      'When done, answer with the result first.',
      '',
      req.task,
    ].join('\n');
    return this.run(ctx, child, req.name, text, (req.timeout_s || 0) > 0 ? (req.timeout_s as number) * 1000 : this.deps.settings().defaultTimeoutMs);
  }

  /** `answer_agent` (RT-924): resumes the worker's `ask_parent` call; the parent waits for its next result. */
  async answer(ctx: ToolContext, name: string, answer: string): Promise<ToolOutput> {
    const child = await this.worker(ctx, name);
    if (!child) throw new SubAgentError(`no worker named '${name}'`);
    const q = await this.question(child.id);
    if (!q) throw new SubAgentError(`worker '${name}' has no pending question`);
    const rounds = (this.rounds.get(child.id) ?? 0) + 1;
    this.rounds.set(child.id, rounds);
    const max = this.deps.settings().maxRoundsPerJob;
    if (rounds > max) {
      await this.endQuestion(child, q.callId);
      throw new SubAgentError(`round limit (${max}) reached without resolution — the worker is not being given another turn; close it or assign a new job`);
    }
    await this.deps.submit(child.id, { t: 'tool_resume', callId: q.callId, outcome: { status: 'ok', content: [{ type: 'text', text: answer }] } });
    this.arm(child.id, this.timers.get(child.id)?.ms ?? this.deps.settings().defaultTimeoutMs);
    return { status: 'ok', content: `Answer sent to worker '${name}'.`, pending: { kind: 'child', ref: child.id, suspend: true } };
  }

  /** The job ends with its question unanswered: the worker runs no turn, and can take a new job. */
  private async endQuestion(child: Session, callId: string): Promise<void> {
    const content: ContentPart[] = [{ type: 'text', text: 'No answer: this job used up its questions and has ended. Wait for the next job.' }];
    await this.deps.store.resolveToolResult(child.id, callId, { status: 'error', content });
    await this.deps.pending.finish(child.id, callId, 'resolved');
    await this.deps.store.updateSession(child.id, { state: 'idle' });
    await this.emit(child.id, 'tool.resumed', { callId, name: 'ask_parent', status: 'error', content });
  }

  /** `close_agent` (RT-925): its transcript stays (until the parent conversation is deleted); the name can be reused. */
  async close(ctx: ToolContext, name: string): Promise<string> {
    const child = await this.worker(ctx, name);
    if (!child) throw new SubAgentError(`no worker named '${name}'`);
    await this.deps.submit(child.id, { t: 'close', reason: 'closed by its parent' });
    clearTimeout(this.timers.get(child.id)?.timer);
    return `Worker '${name}' closed.`;
  }

  async list(ctx: ToolContext): Promise<string> {
    const bound = await this.deps.store.bindings(surfaceOf(ctx.session.id), ctx.session.ownerUserId);
    const live = bound.filter((b) => b.session.state !== 'closed');
    if (!live.length) return 'No workers yet. Create one with assign_agent.';
    const lines: string[] = [];
    for (const { key, session } of live) {
      const q = await this.question(session.id);
      if (q) lines.push(`- ${key}: needs_input — asking: ${q.question}`);
      else if (this.deps.isBusy(session.id)) lines.push(`- ${key}: working`);
      else {
        const last = (await this.deps.store.recentMessages(session.id, 1))[0];
        const report = last?.role === 'assistant' ? last.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('').trim() : '';
        lines.push(`- ${key}: idle${report ? ` — last report: ${report.slice(0, 200)}${report.length > 200 ? '…' : ''}` : ''}`);
      }
    }
    return lines.join('\n');
  }

  /** A child's turn ended: report to the parent's waiting call (or relay its question). */
  private async childSettled(e: EngineEvent): Promise<void> {
    const child = await this.deps.store.getSession(e.sessionId);
    if (!child || child.kind !== 'subagent' || !child.parentId) return;
    if (e.type === 'turn.completed') await this.count(child, e);
    const name = nameOf(child);
    const steps = e.type === 'turn.completed' ? (e.payload as EventPayload<'turn.completed'>).steps : 0;
    if (e.type === 'turn.completed' && (e.payload as EventPayload<'turn.completed'>).suspended) {
      const q = await this.question(child.id);
      // Suspended on something else (an approval in the child): the parent keeps waiting.
      if (!q) return;
      clearTimeout(this.timers.get(child.id)?.timer);
      await this.emit(child.parentId, 'subagent.question', { childSessionId: child.id, name, question: q.question });
      await this.resumeParent(child, { status: 'ok', content: [{ type: 'text', text: `Worker '${name}' is asking: ${q.question}\nCall answer_agent('${name}', <your answer>) to continue.` }] }, true, steps);
      return;
    }
    const limitMs = this.timers.get(child.id)?.ms ?? this.deps.settings().defaultTimeoutMs;
    clearTimeout(this.timers.get(child.id)?.timer);
    this.timers.delete(child.id);
    let outcome: { status: 'ok' | 'error'; content: ContentPart[] };
    if (e.type === 'turn.completed') {
      const max = this.deps.settings().maxReportChars;
      let report = (e.payload as EventPayload<'turn.completed'>).text.trim() || '(no report — the sub-agent produced no final text)';
      const cut = report.length > max;
      if (cut) report = `${report.slice(0, max)}\n…[truncated]`;
      outcome = { status: 'ok', content: [{ type: 'text', text: `Sub-agent '${name}' finished (${steps} step(s)).${cut ? ' [report truncated]' : ''}\n\n${report}` }] };
    } else if (e.type === 'turn.failed') {
      outcome = { status: 'error', content: [{ type: 'text', text: `Sub-agent '${name}' failed: ${(e.payload as EventPayload<'turn.failed'>).message}` }] };
    } else {
      const why = this.timedOut.delete(child.id) ? `timed out after ${Math.round(limitMs / 1000)} s` : 'was stopped';
      outcome = { status: 'error', content: [{ type: 'text', text: `Sub-agent '${name}' ${why}.` }] };
    }
    await this.resumeParent(child, outcome, outcome.status === 'ok', steps);
    await this.closeUnlessWorker(child);
  }

  private async resumeParent(child: Session, outcome: { status: 'ok' | 'error'; content: ContentPart[] }, ok: boolean, steps: number): Promise<void> {
    const parentId = child.parentId as string;
    const call = (await this.deps.pending.waiting({ sessionId: parentId, kind: 'child' })).find((c) => c.ref === child.id);
    if (!call) return;
    // What the child spent goes to the parent's next turn (its maxTokensPerTurn) and is shown on subagent.finished (spec 04 D-08).
    const usage = call.usage;
    if (!outcome.content.some((p) => p.type === 'text' && p.text.includes('is asking:'))) await this.emit(parentId, 'subagent.finished', { childSessionId: child.id, name: nameOf(child), ok, steps, ...(usage ? { usage } : {}) });
    await this.deps.submit(parentId, { t: 'tool_resume', callId: call.callId, outcome, ...(usage ? { usage } : {}) });
  }
}

const grantFields = {
  names: z.array(z.string()).nullish().describe('Exactly these tools (each must be one you can use). Takes precedence over the filters.'),
  groups: z.array(z.string()).nullish().describe('Only tools of these groups.'),
  mode: z.enum(['r', 'w', 'rw']).nullish().describe('r = tools that only read; w = only write; rw = both.'),
  max_criticality: z.enum(['low', 'mid', 'high']).nullish(),
  allow_approvals: z.boolean().nullish().describe('Also give tools that ask a person first (their approval requests appear in the sub-agent\'s conversation).'),
};

async function answer(run: () => Promise<ToolOutput | string>, tool: string): Promise<ToolOutput> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof SubAgentError) return { status: 'error', content: `${tool} failed: ${err.message}` };
    throw err;
  }
}

/** The delegation tools (spec 07 §4.9, TCAT-120..125); offered to agents with `subAgents.allowed`. */
export function subAgentTools(sub: () => SubAgents | undefined): ToolDefinition[] {
  const svc = () => {
    const s = sub();
    if (!s) throw new SubAgentError('sub-agents are unavailable on this instance');
    return s;
  };
  const allowed = (spec: AgentSpec) => spec.subAgents.allowed;
  return [
    defineTool({
      name: 'spawn_agent',
      description:
        'Start a sub-agent for one self-contained task and get its report. It cannot see this conversation: put everything it needs in `task`. ' +
        'It can use only tools you can use (narrow them with names/groups/mode). Good for research or work that would clutter this conversation.',
      input: z.object({ task: z.string().min(1).max(20_000), name: z.string().max(60).nullish(), agent: z.string().nullish().describe('Another agent to run it (if allowed).'), timeout_s: z.number().int().min(10).max(3600).nullish(), ...grantFields }),
      meta: { group: 'subagents', modes: ['r', 'w'], criticality: 'high', permission: 'auto' },
      when: allowed,
      timeoutMs: 30_000,
      execute: (input, ctx) => answer(() => svc().spawn(ctx, input), 'spawn_agent'),
    }) as ToolDefinition,
    defineTool({
      name: 'assign_agent',
      description:
        'Give a job to a named worker (created on first use with the tools you grant; later calls reuse it and its history). ' +
        'A worker may ask you a question instead of finishing: answer with answer_agent.',
      input: z.object({ name: z.string().min(1).max(60).regex(/^[A-Za-z0-9 _.-]+$/), task: z.string().min(1).max(20_000), agent: z.string().nullish(), timeout_s: z.number().int().min(10).max(3600).nullish(), ...grantFields }),
      meta: { group: 'subagents', modes: ['r', 'w'], criticality: 'high', permission: 'auto' },
      when: allowed,
      timeoutMs: 30_000,
      execute: (input, ctx) => answer(() => svc().assign(ctx, input), 'assign_agent'),
    }) as ToolDefinition,
    defineTool({
      name: 'answer_agent',
      description: 'Answer the question a worker asked; it continues its job and you get its next result.',
      input: z.object({ name: z.string().min(1), answer: z.string().min(1).max(20_000) }),
      meta: { group: 'subagents', modes: ['w'], criticality: 'mid', permission: 'auto' },
      when: allowed,
      execute: ({ name, answer: text }, ctx) => answer(() => svc().answer(ctx, name, text), 'answer_agent'),
    }) as ToolDefinition,
    defineTool({
      name: 'list_agents',
      description: 'List your workers and what each is doing.',
      input: z.object({}),
      meta: { group: 'subagents', modes: ['r'], criticality: 'low', permission: 'auto', idempotent: true },
      when: allowed,
      execute: (_i, ctx) => answer(() => svc().list(ctx), 'list_agents'),
    }) as ToolDefinition,
    defineTool({
      name: 'close_agent',
      description: 'Close a worker you no longer need (its transcript is kept; the name can be reused).',
      input: z.object({ name: z.string().min(1) }),
      meta: { group: 'subagents', modes: ['w'], criticality: 'mid', permission: 'auto' },
      when: allowed,
      execute: ({ name }, ctx) => answer(() => svc().close(ctx, name), 'close_agent'),
    }) as ToolDefinition,
    defineTool({
      name: 'ask_parent',
      description: 'Ask the agent that gave you this job one clear question, then end your reply; you will be resumed with the answer.',
      input: z.object({ question: z.string().min(1).max(4000) }),
      meta: { group: 'subagents', modes: ['w'], criticality: 'low', permission: 'auto', sessionKinds: ['subagent'] },
      execute: ({ question }) => ({ status: 'ok', content: 'Question relayed. End your reply now — you will be resumed with the answer.', pending: { kind: 'question', ref: question.trim(), suspend: true } }),
    }) as ToolDefinition,
  ];
}
