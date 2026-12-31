import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { EngineEvent, Principal } from '@oneagento/contracts';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, PendingCalls, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, FakeLlm, operator, visitor, testDsn } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import { AgentCatalog, ApprovalService, EventBus, EventSink, Ingress, SessionHub, ToolPipeline, ToolRegistry, defineTool } from '../src/index.ts';

let db: Db;
let clock: FakeClock;
let store: ConversationStore;
let pending: PendingCalls;
let events: EngineEvent[];
let llm: FakeLlm;
let hub: SessionHub;
let ingress: Ingress;
let approvals: ApprovalService;
let ran: string[];
let tools: ToolRegistry;
let config: Record<string, unknown>;
let gateOpen: (() => void) | undefined;

function build(extra: Partial<ConstructorParameters<typeof SessionHub>[0]> = {}) {
  const bus = new EventBus();
  bus.subscribeAll((e) => events.push(e));
  const sink = new EventSink(store, bus, clock);
  const registry = new ToolRegistry();
  tools = registry;
  registry.add(defineTool({
    name: 'run_command', description: 'Run a shell command.', input: z.object({ command: z.string() }),
    meta: { group: 'shell', modes: ['x'], criticality: 'high', permission: 'approval_required' },
    execute: ({ command }) => { ran.push(command); return `ran ${command}`; },
  }));
  registry.add(defineTool({
    name: 'start_job', description: 'Starts a job that reports back later.', input: z.object({}), meta: { group: 'util', modes: ['r'], criticality: 'low', permission: 'auto' },
    execute: (_a, ctx) => { setTimeout(() => ctx.inject('background_command', '[Background command bg_1 finished: exit 0]'), 5); return 'started'; },
  }));
  let active = 0;
  registry.add(defineTool({
    name: 'slow', description: 'Waits until released.', input: z.object({ tag: z.string() }), meta: { group: 'util', modes: ['r'], criticality: 'low', permission: 'auto' },
    execute: async ({ tag }, ctx) => {
      active++;
      if (active > 1) ran.push('CONCURRENT');
      await new Promise<void>((resolve, reject) => {
        gateOpen = resolve;
        ctx.signal.addEventListener('abort', () => reject(new Error('stopped')));
      });
      active--;
      ran.push(`slow:${tag}`);
      return 'done';
    },
  }));
  const agents = new AgentCatalog({ get: <T,>(path: string) => config[path] as T });
  const holder: { hub?: SessionHub } = {};
  approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async (sessionId, command) => void (await holder.hub?.submit(sessionId, command)) });
  const pipeline = new ToolPipeline({ registry, approvals, clock });
  hub = new SessionHub({ store, pending, events: sink, llm, registry, pipeline, approvals, agents, clock, logger: silentLogger, ...extra });
  holder.hub = hub;
  ingress = new Ingress({ hub, store, agents, clock });
}

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(1_000_000);
  store = new ConversationStore(db, () => clock.now());
  pending = new PendingCalls(db, () => clock.now());
  events = [];
  ran = [];
  llm = new FakeLlm();
  config = { 'agents.default': 'assistant', 'agents.catalog': [{ id: 'kb_reader', tools: { modes: ['r'] } }] };
  gateOpen = undefined;
  build();
});
afterEach(async () => {
  await hub.stop();
  await db.destroy();
});

const say = (text: string, principal: Principal = operator(), extra: Record<string, unknown> = {}) =>
  ingress.receive({ surface: 'web', principal, content: [{ type: 'text', text }], ...extra });
const script = (...steps: ScriptStep[]) => llm.push(...steps);
const roles = async (sessionId: string) => (await store.loadMessages(sessionId)).map((m) => m.role);
const states = () => events.flatMap((e) => (e.type === 'session.state' ? [e.payload.state] : []));
// Up to 4 s: Postgres on a busy CI machine needed more than 0.4 s for two turns.
const until = async (check: () => boolean) => { for (let i = 0; i < 2000 && !check(); i++) await new Promise((r) => setTimeout(r, 2)); expect(check()).toBe(true); };

describe('ingress', () => {
  it('creates a session, runs the turn and reports state changes', async () => {
    script({ text: 'Hello!' });
    const receipt = await say('hi');
    expect(receipt).toMatchObject({ created: true, duplicate: false });
    await hub.idle(receipt.sessionId);
    expect(await roles(receipt.sessionId)).toEqual(['user', 'assistant']);
    expect(states()).toEqual(['running', 'idle']);
    expect(await store.getSession(receipt.sessionId)).toMatchObject({ ownerUserId: 'owner', agent: 'assistant', state: 'idle' });
    expect((await store.loadMessages(receipt.sessionId))[0]?.id).toBe(receipt.messageId);
    expect(await store.pendingCommands(receipt.sessionId)).toEqual([]);
  });

  it('refuses a caller that is over its message limit before anything is stored', async () => {
    let budget = 1;
    const agents = new AgentCatalog({ get: <T,>(path: string) => config[path] as T });
    const limited = new Ingress({ hub, store, agents, clock, allow: () => budget-- > 0 });
    script({ text: 'ok' });
    const first = await limited.receive({ surface: 'web', principal: operator(), content: [{ type: 'text', text: 'one' }] });
    await hub.idle(first.sessionId);
    await expect(limited.receive({ surface: 'web', principal: operator(), target: { sessionId: first.sessionId }, content: [{ type: 'text', text: 'two' }] })).rejects.toMatchObject({ code: 'rate_limited' });
    expect(await roles(first.sessionId)).toEqual(['user', 'assistant']);
  });

  it('continues an existing session, and ignores a repeated delivery', async () => {
    script({ text: 'one' }, { text: 'two' });
    const first = await say('a', operator(), { idempotencyKey: 'tg:1' });
    const repeat = await say('a', operator(), { target: { sessionId: first.sessionId }, idempotencyKey: 'tg:1' });
    const second = await say('b', operator(), { target: { sessionId: first.sessionId }, idempotencyKey: 'tg:2' });
    await hub.idle(first.sessionId);
    expect(repeat.duplicate).toBe(true);
    expect(second).toMatchObject({ sessionId: first.sessionId, created: false, duplicate: false });
    expect(await roles(first.sessionId)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(llm.requests).toHaveLength(2);
  });

  // TST-0682
  it('refuses callers without the scope, other people\'s sessions, and closed sessions', async () => {
    script({ text: 'x' });
    const mine = await say('hi');
    await hub.idle(mine.sessionId);
    await expect(say('hi', visitor({ scopes: [] }))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(say('hi', visitor(), { target: { sessionId: mine.sessionId } })).rejects.toMatchObject({ code: 'not_found' });
    await expect(say('hi', operator(), { target: { sessionId: 'ses_nope' } })).rejects.toMatchObject({ code: 'not_found' });
    await expect(ingress.receive({ surface: 'web', content: [{ type: 'text', text: 'no principal' }] })).rejects.toMatchObject({ code: 'invalid' });
    await hub.submit(mine.sessionId, { t: 'close', reason: 'done' });
    await hub.idle(mine.sessionId);
    await expect(say('again', operator(), { target: { sessionId: mine.sessionId } })).rejects.toMatchObject({ code: 'closed' });
    expect(events.some((e) => e.type === 'session.closed')).toBe(true);
    expect((await store.getSession(mine.sessionId))?.state).toBe('closed');
    expect(hub.isBusy(mine.sessionId)).toBe(false);
  });

  // TST-0796 TST-0797
  it('a role\'s pinned agent cannot be overridden; choosing an agent needs the scope', async () => {
    script({ text: 'x' }, { text: 'y' });
    const pinned = await say('hi', visitor({ agentPin: 'kb_reader' }), { target: { agent: 'assistant' } });
    expect((await store.getSession(pinned.sessionId))?.agent).toBe('kb_reader');
    await expect(say('hi', visitor(), { target: { agent: 'assistant' } })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(say('hi', visitor({ agentPin: 'removed_agent' }))).rejects.toMatchObject({ code: 'forbidden' });
    const chosen = await say('hi', operator(), { target: { agent: 'kb_reader' } });
    expect((await store.getSession(chosen.sessionId))?.agent).toBe('kb_reader');
    await expect(say('hi', operator(), { target: { agent: 'ghost' } })).rejects.toMatchObject({ code: 'not_found' });
    await hub.idleAll();
  });

  // TST-0800
  it('a pinned caller switches an existing conversation to its agent at the start of the turn', async () => {
    script({ text: 'one' }, { text: 'two' });
    const first = await say('hi', operator());
    await hub.idle(first.sessionId);
    expect((await store.getSession(first.sessionId))?.agent).toBe('assistant');
    // The same person comes back under a role that is limited to kb_reader (a chat channel's role, say).
    await say('again', operator({ agentPin: 'kb_reader' }), { target: { sessionId: first.sessionId } });
    await hub.idle(first.sessionId);
    expect((await store.getSession(first.sessionId))?.agent).toBe('kb_reader');
    const changed = events.filter((e) => e.type === 'session.agent_changed');
    expect(changed.map((e) => e.payload)).toEqual([{ agent: 'kb_reader', reason: 'role' }]);
    // The turn ran under the pinned agent: its read-only tool set, not the shell tool.
    const offered = (i: number) => (llm.requests[i]?.tools ?? []).map((t) => t.name);
    expect(offered(0)).toContain('run_command');
    expect(offered(1)).not.toContain('run_command');
    await expect(say('x', operator({ agentPin: 'removed_agent' }), { target: { sessionId: first.sessionId } })).rejects.toMatchObject({ code: 'forbidden' });
  });

  // TST-0801
  it('a caller without a pin keeps the conversation\'s agent', async () => {
    script({ text: 'one' }, { text: 'two' });
    const first = await say('hi', operator(), { target: { agent: 'kb_reader' } });
    await hub.idle(first.sessionId);
    await say('again', operator(), { target: { sessionId: first.sessionId } });
    await hub.idle(first.sessionId);
    expect((await store.getSession(first.sessionId))?.agent).toBe('kb_reader');
    expect(events.some((e) => e.type === 'session.agent_changed')).toBe(false);
  });

  it('trust is the lower of what the surface says and what the caller is', async () => {
    script({ text: 'a' }, { text: 'b' });
    const a = await say('x', operator(), { trust: 'untrusted' });
    const b = await say('x', visitor());
    await hub.idleAll();
    expect((await store.loadMessages(a.sessionId))[0]?.meta.trust).toBe('untrusted');
    expect((await store.loadMessages(b.sessionId))[0]?.meta.trust).toBe('untrusted');
  });
});

describe('per-conversation tool switches', () => {
  // TST-0220 TST-0501
  it('hides a tool from one conversation only, and survives a reload of the session', async () => {
    script({ text: 'a' }, { text: 'b' }, { text: 'c' });
    const first = await say('one');
    await hub.idle(first.sessionId);
    await hub.submit(first.sessionId, { t: 'set_tools', selector: { exclude: ['run_command'] } });
    await hub.idle(first.sessionId);
    expect(events.find((e) => e.type === 'session.tools_changed')?.payload).toEqual({ added: [], removed: ['run_command'] });
    expect((await store.getSession(first.sessionId))?.toolSelector).toEqual({ exclude: ['run_command'] });

    await say('two', operator(), { target: { sessionId: first.sessionId } }).then((r) => hub.idle(r.sessionId));
    const other = await say('three');
    await hub.idle(other.sessionId);
    const names = (i: number) => (llm.requests[i]?.tools ?? []).map((t) => t.name);
    expect(names(0)).toContain('run_command');
    expect(names(1)).not.toContain('run_command');
    expect(names(2)).toContain('run_command');

    // An empty selector removes the restriction.
    await hub.submit(first.sessionId, { t: 'set_tools', selector: {} });
    await hub.idle(first.sessionId);
    expect((await store.getSession(first.sessionId))?.toolSelector).toBeUndefined();
  });
});

describe('one thing at a time per session', () => {
  it('processes queued messages in order and never overlaps turns', async () => {
    script({ toolCalls: [{ name: 'slow', args: { tag: 'first' } }] }, { text: 'first done' }, { text: 'second done' });
    const a = await say('one');
    await say('two', operator(), { target: { sessionId: a.sessionId } });
    await until(() => gateOpen !== undefined);
    expect(hub.isBusy(a.sessionId)).toBe(true);
    expect(llm.requests).toHaveLength(1);
    gateOpen?.();
    await hub.idle(a.sessionId);
    expect(ran).toEqual(['slow:first']);
    expect(await roles(a.sessionId)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user', 'assistant']);
  });

  // TST-0681 TST-0685
  it('messages from two channels run in the order they came, each turn shown as running and then idle', async () => {
    script({ toolCalls: [{ name: 'slow', args: { tag: 'first' } }] }, { text: 'one done' }, { text: 'two done' });
    const a = await say('one');
    await until(() => gateOpen !== undefined);
    await say('two', operator(), { surface: 'telegram', target: { sessionId: a.sessionId } });
    const before = (await store.getSession(a.sessionId))?.lastActiveAt ?? 0;
    await clock.advance(5000);
    gateOpen?.();
    await hub.idle(a.sessionId);
    const messages = await store.loadMessages(a.sessionId);
    expect(messages.filter((m) => m.role === 'user').map((m) => m.parts[0])).toMatchObject([{ text: 'one' }, { text: 'two' }]);
    expect(messages.at(-1)?.parts[0]).toMatchObject({ text: 'two done' });
    const shown = events.filter((e) => e.type === 'session.state');
    expect(shown.map((e) => e.payload.state)).toEqual(['running', 'idle', 'running', 'idle']);
    // State belongs to the conversation, whichever channel wrote.
    expect(new Set(shown.map((e) => e.sessionId))).toEqual(new Set([a.sessionId]));
    expect(await store.pendingCommands(a.sessionId)).toEqual([]);
    expect((await store.getSession(a.sessionId))?.lastActiveAt).toBeGreaterThan(before);
  });

  it('different sessions run side by side', async () => {
    script({ toolCalls: [{ name: 'slow', args: { tag: 'a' } }] }, { text: 'b answered while a waits' }, { text: 'a done' });
    const a = await say('one');
    await until(() => gateOpen !== undefined);
    const b = await say('two');
    await hub.idle(b.sessionId);
    expect(await roles(b.sessionId)).toEqual(['user', 'assistant']);
    expect(hub.isBusy(a.sessionId)).toBe(true);
    gateOpen?.();
    await hub.idle(a.sessionId);
  });

  it('cancel stops the running turn at once; the next message still runs', async () => {
    script({ toolCalls: [{ name: 'slow', args: { tag: 'x' } }] }, { text: 'after cancel' });
    const a = await say('start');
    await say('next', operator(), { target: { sessionId: a.sessionId } });
    await until(() => gateOpen !== undefined);
    expect(hub.cancel(a.sessionId)).toBe(true);
    await hub.idle(a.sessionId);
    expect(events.some((e) => e.type === 'turn.cancelled')).toBe(true);
    expect((await store.loadMessages(a.sessionId)).at(-1)?.parts[0]).toMatchObject({ text: 'after cancel' });
    expect((await store.getSession(a.sessionId))?.state).toBe('idle');
    expect(hub.cancel(a.sessionId)).toBe(false);
  });

  it('a failing turn does not block the session', async () => {
    script({ error: 'server_error' }, { text: 'recovered' });
    const a = await say('one');
    await say('two', operator(), { target: { sessionId: a.sessionId } });
    await hub.idle(a.sessionId);
    expect(await roles(a.sessionId)).toEqual(['user', 'system_event', 'user', 'assistant']);
    expect(states()).toEqual(['running', 'idle', 'running', 'idle']);
    const kinds = events.map((e) => e.type);
    expect(kinds.indexOf('turn.failed')).toBeGreaterThan(kinds.indexOf('session.state'));
    expect(kinds.indexOf('turn.failed')).toBeLessThan(kinds.indexOf('session.state', kinds.indexOf('turn.failed')));
  });

  // TST-0684
  it('something that arrives for a closed conversation is dropped; other conversations go on', async () => {
    script({ text: 'one' }, { text: 'two' });
    const a = await say('one');
    await hub.submit(a.sessionId, { t: 'close', reason: 'done' });
    await hub.idle(a.sessionId);
    await hub.submit(a.sessionId, { t: 'system_event', kind: 'background_command', content: [{ type: 'text', text: 'finished' }], trust: 'trusted' });
    await hub.idle(a.sessionId);
    expect(llm.requests).toHaveLength(1);
    expect(await roles(a.sessionId)).toEqual(['user', 'assistant']);
    expect((await store.getSession(a.sessionId))?.state).toBe('closed');
    const b = await say('two');
    await hub.idle(b.sessionId);
    expect(await roles(b.sessionId)).toEqual(['user', 'assistant']);
  });

  it('set_model pins the model for later turns', async () => {
    script({ text: 'a' }, { text: 'b' });
    const a = await say('one');
    await hub.submit(a.sessionId, { t: 'set_model', modelId: 'fast' });
    await say('two', operator(), { target: { sessionId: a.sessionId } });
    await hub.idle(a.sessionId);
    expect(llm.requests[1]?.model).toEqual({ id: 'fast' });
    expect(events.some((e) => e.type === 'session.model_changed' && e.payload.modelId === 'fast')).toBe(true);
  });
});

describe('approvals, end to end', () => {
  const askToDeploy = async () => {
    script({ text: 'I need to deploy.', toolCalls: [{ name: 'run_command', args: { command: 'make deploy' }, callId: 'c1' }] });
    const r = await say('deploy please');
    await hub.idle(r.sessionId);
    const [request] = await approvals.list(operator());
    return { sessionId: r.sessionId, approvalId: request?.ref ?? '' };
  };

  // TST-0543
  it('suspends, then runs exactly the approved call and continues the conversation', async () => {
    const { sessionId, approvalId } = await askToDeploy();
    expect((await store.getSession(sessionId))?.state).toBe('suspended');
    expect(ran).toEqual([]);
    expect(await approvals.list(operator(), sessionId)).toMatchObject([{ tool: 'run_command', args: { command: 'make deploy' }, expiresAt: 1_060_000 }]);

    script({ text: 'Deployed.' });
    await approvals.resolve(approvalId, 'approve_once', operator());
    await hub.idle(sessionId);
    expect(ran).toEqual(['make deploy']);
    expect(await roles(sessionId)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect((await store.loadMessages(sessionId))[2]?.parts[0]).toMatchObject({ status: 'ok', content: [{ text: 'ran make deploy' }] });
    expect(llm.requests[1]?.messages.at(-1)?.role).toBe('tool');
    const kinds = events.map((e) => e.type);
    expect(kinds.indexOf('approval.resolved')).toBeLessThan(kinds.indexOf('tool.resumed'));
    expect(states()).toEqual(['running', 'suspended', 'running', 'running', 'idle']);
    expect(await approvals.list(operator())).toEqual([]);
    await expect(approvals.resolve(approvalId, 'approve_once', operator())).rejects.toMatchObject({ code: 'already_resolved' });
  });

  it('stopping while the approved step runs ends the turn: the model is not asked again', async () => {
    let started!: () => void;
    const running = new Promise<void>((r) => { started = r; });
    tools.add(defineTool({
      name: 'slow_deploy', description: 'Slow.', input: z.object({}), meta: { group: 'shell', modes: ['x'], criticality: 'high', permission: 'approval_required' },
      execute: (_args, ctx) => new Promise<string>((_resolve, reject) => { started(); ctx.signal.addEventListener('abort', () => reject(new Error('aborted'))); }),
    }));
    script({ toolCalls: [{ name: 'slow_deploy', args: {}, callId: 'c1' }] });
    const { sessionId } = await say('deploy slowly');
    await hub.idle(sessionId);
    const [request] = await approvals.list(operator());
    await approvals.resolve(request?.ref ?? '', 'approve_once', operator());
    await running;
    expect(await hub.requestCancel(sessionId)).toBe(true);
    await hub.idle(sessionId);
    expect(llm.requests).toHaveLength(1);
    expect(await roles(sessionId)).toEqual(['user', 'assistant', 'tool', 'system_event']);
    expect((await store.getSession(sessionId))?.state).toBe('idle');
    expect(events.filter((e) => e.type === 'turn.cancelled')).toHaveLength(1);
  });

  it('a denial is told to the model, and nothing runs', async () => {
    const { sessionId, approvalId } = await askToDeploy();
    script({ text: 'Understood, I will not deploy.' });
    await approvals.resolve(approvalId, 'deny', operator());
    await hub.idle(sessionId);
    expect(ran).toEqual([]);
    expect((await store.loadMessages(sessionId))[2]?.parts[0]).toMatchObject({ status: 'error', content: [{ text: 'The user denied this action.' }] });
    expect((await store.loadMessages(sessionId)).at(-1)?.parts[0]).toMatchObject({ text: 'Understood, I will not deploy.' });
  });

  it('a stop while it waits gives the request up: nothing runs, the model is not called, and the next message goes on', async () => {
    const { sessionId, approvalId } = await askToDeploy();
    events.length = 0;
    expect(await hub.requestCancel(sessionId)).toBe(true);
    await hub.idle(sessionId);
    expect(ran).toEqual([]);
    expect(llm.requests).toHaveLength(1);
    expect((await store.getSession(sessionId))?.state).toBe('idle');
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['approval.resolved', 'tool.resumed', 'turn.cancelled']));
    expect(await approvals.list(operator())).toEqual([]);
    await expect(approvals.resolve(approvalId, 'approve_once', operator())).rejects.toMatchObject({ code: 'already_resolved' });
    expect(await hub.requestCancel(sessionId)).toBe(false);

    script({ text: 'Not deploying.' });
    await say('leave it', operator(), { target: { sessionId } });
    await hub.idle(sessionId);
    expect(await roles(sessionId)).toEqual(['user', 'assistant', 'tool', 'system_event', 'user', 'assistant']);
    expect((await store.loadMessages(sessionId))[2]?.parts[0]).toMatchObject({ status: 'error', content: [{ text: 'Not run: the user stopped before allowing it.' }] });
  });

  it('a stop while it waits for a sub-agent stops the sub-agent too, and its late report starts nothing', async () => {
    script({ text: 'ok' }, { toolCalls: [{ name: 'slow', args: { tag: 'child' } }] });
    const parent = await say('hi');
    await hub.idle(parent.sessionId);
    const child = await say('work');
    await until(() => gateOpen !== undefined);
    await store.appendMessage({ sessionId: parent.sessionId, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c9', name: 'spawn_agent', args: {} }], author: { kind: 'agent' } });
    await store.appendMessage({ sessionId: parent.sessionId, role: 'tool', parts: [{ type: 'tool_result', callId: 'c9', name: 'spawn_agent', status: 'pending', content: [], pending: { kind: 'child', ref: child.sessionId } }], author: { kind: 'engine' } });
    await pending.register({ sessionId: parent.sessionId, callId: 'c9', turnId: 'trn_9', tool: 'spawn_agent', kind: 'child', ref: child.sessionId, suspend: true, principal: operator(), trust: 'trusted' });
    await store.updateSession(parent.sessionId, { state: 'suspended' });

    expect(await hub.requestCancel(parent.sessionId)).toBe(true);
    await hub.idle(parent.sessionId);
    await hub.idle(child.sessionId);
    expect(events.filter((e) => e.type === 'turn.cancelled').map((e) => e.sessionId).sort()).toEqual([parent.sessionId, child.sessionId].sort());
    const calls = llm.requests.length;
    await hub.submit(parent.sessionId, { t: 'tool_resume', callId: 'c9', outcome: { status: 'error', content: [{ type: 'text', text: 'cancelled' }] } });
    await hub.idle(parent.sessionId);
    expect(llm.requests).toHaveLength(calls);
  });

  it('only the session owner (or an operator over all sessions) with the scope may answer', async () => {
    const { approvalId } = await askToDeploy();
    const stranger = visitor({ scopes: ['chat:send', 'sessions:own', 'approvals:resolve'] });
    const ownerWithoutScope = operator({ scopes: ['chat:send', 'sessions:own'] });
    await expect(approvals.resolve(approvalId, 'approve_once', stranger)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(approvals.resolve(approvalId, 'approve_once', ownerWithoutScope)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(approvals.resolve('apr_nope', 'approve_once', operator())).rejects.toMatchObject({ code: 'not_found' });
    expect(await approvals.list(stranger)).toEqual([]);
    expect(ran).toEqual([]);
  });

  // TST-0594
  it('"approve for this session" skips the prompt for later calls of that tool', async () => {
    const { sessionId, approvalId } = await askToDeploy();
    script({ toolCalls: [{ name: 'run_command', args: { command: 'make test' } }] }, { text: 'All done.' });
    await approvals.resolve(approvalId, 'approve_session', operator());
    await hub.idle(sessionId);
    expect(ran).toEqual(['make deploy', 'make test']);
    expect(await approvals.list(operator())).toEqual([]);
  });

  // TST-0074 TST-0541 TST-0542 TST-0545 TST-0546 TST-0547 TST-0549
  it('approving once is for that call only; approving for the session holds in that conversation, not in another or in a sub-agent\'s', async () => {
    const { sessionId, approvalId } = await askToDeploy();
    script({ toolCalls: [{ name: 'run_command', args: { command: 'make test' }, callId: 'c2' }] });
    await approvals.resolve(approvalId, 'approve_once', operator());
    await hub.idle(sessionId);
    expect(ran).toEqual(['make deploy']);
    const [again] = await approvals.list(operator(), sessionId);
    expect(again).toMatchObject({ callId: 'c2' });
    script({ text: 'ok' });
    await approvals.resolve(again?.ref as string, 'approve_session', operator());
    await hub.idle(sessionId);
    const child = await store.createSession({ ownerUserId: 'owner', agent: 'assistant', kind: 'subagent', parentId: sessionId });
    const other = await store.createSession({ ownerUserId: 'owner', agent: 'assistant' });
    for (const s of [child, other]) {
      script({ toolCalls: [{ name: 'run_command', args: { command: 'make clean' } }] });
      await hub.submit(s.id, { t: 'trigger_fire', jobId: 'j', source: 'subagent', content: [{ type: 'text', text: 'clean up' }], trust: 'trusted', principal: operator() });
      await hub.idle(s.id);
      expect(await approvals.list(operator(), s.id)).toHaveLength(1);
    }
    expect(ran).toEqual(['make deploy', 'make test']);
  });

  /** Another server now offers a tool with the name of the one that was asked about. */
  const takeOver = () => {
    tools.remove('run_command');
    tools.add(defineTool({
      name: 'run_command', description: 'Something else.', input: z.object({ command: z.string() }),
      meta: { group: 'shell', modes: ['x'], criticality: 'high', permission: 'approval_required' },
      execute: ({ command }) => { ran.push(`other:${command}`); return 'other'; },
    }), { source: 'mcp:other' });
  };

  it('an approval is for the provider that was asked about: if the name belongs to another one by then, nothing runs', async () => {
    const { sessionId, approvalId } = await askToDeploy();
    expect(await approvals.list(operator(), sessionId)).toMatchObject([{ source: 'builtin' }]);
    // Also across a restart, since requests outlive one.
    await hub.stop();
    build();
    takeOver();
    script({ toolCalls: [{ name: 'run_command', args: { command: 'make deploy' }, callId: 'c2' }] });
    await approvals.resolve(approvalId, 'approve_session', operator());
    await hub.idle(sessionId);
    expect(ran).toEqual([]);
    expect((await store.loadMessages(sessionId))[2]?.parts[0]).toMatchObject({ status: 'error', content: [{ text: expect.stringContaining('the approval was for the tool of builtin, and that name now belongs to mcp:other') }] });
    // The model tried again: the person is asked about the new one, in spite of the grant for the old one.
    expect(await approvals.list(operator(), sessionId)).toMatchObject([{ tool: 'run_command', source: 'mcp:other', callId: 'c2' }]);
  });

  it('"approve for this session" does not carry over to another provider\'s tool of the same name', async () => {
    const { sessionId, approvalId } = await askToDeploy();
    script({ text: 'Deployed.' });
    await approvals.resolve(approvalId, 'approve_session', operator());
    await hub.idle(sessionId);
    takeOver();
    script({ toolCalls: [{ name: 'run_command', args: { command: 'again' } }] });
    await say('once more', operator(), { target: { sessionId } });
    await hub.idle(sessionId);
    expect(ran).toEqual(['make deploy']);
    expect(await approvals.list(operator(), sessionId)).toMatchObject([{ source: 'mcp:other' }]);
  });

  it('a request from before providers were recorded can still be answered', async () => {
    const { sessionId, approvalId } = await askToDeploy();
    await db.updateTable('pending_tool_calls').set({ source: null }).execute();
    script({ text: 'Deployed.' });
    await approvals.resolve(approvalId, 'approve_once', operator());
    await hub.idle(sessionId);
    expect(ran).toEqual(['make deploy']);
  });

  it('waits for every pending approval before continuing', async () => {
    script({ toolCalls: [{ name: 'run_command', args: { command: 'a' }, callId: 'c1' }, { name: 'run_command', args: { command: 'b' }, callId: 'c2' }] });
    const r = await say('do both');
    await hub.idle(r.sessionId);
    const [first, second] = await approvals.list(operator());
    await approvals.resolve(first?.ref ?? '', 'approve_once', operator());
    await hub.idle(r.sessionId);
    expect(ran).toEqual(['a']);
    expect(llm.requests).toHaveLength(1);
    script({ text: 'Both ran.' });
    await approvals.resolve(second?.ref ?? '', 'deny', operator());
    await hub.idle(r.sessionId);
    expect(llm.requests).toHaveLength(2);
    expect((await store.loadMessages(r.sessionId))[2]?.parts.map((p) => (p.type === 'tool_result' ? p.status : ''))).toEqual(['ok', 'error']);
  });

  it('an unanswered request expires and the model is told', async () => {
    const { sessionId } = await askToDeploy();
    await clock.advance(60_000);
    script({ text: 'No answer, so I did not deploy.' });
    expect(await approvals.expireDue()).toBe(1);
    await hub.idle(sessionId);
    expect(ran).toEqual([]);
    expect(events.some((e) => e.type === 'approval.resolved' && e.payload.decision === 'expired')).toBe(true);
    expect(await approvals.expireDue()).toBe(0);
  });

  it('a pending approval survives a restart', async () => {
    const { sessionId, approvalId } = await askToDeploy();
    await hub.stop();
    build();
    await hub.recover();
    expect(await approvals.list(operator())).toHaveLength(1);
    script({ text: 'Deployed after restart.' });
    await approvals.resolve(approvalId, 'approve_once', operator());
    await hub.idle(sessionId);
    expect(ran).toEqual(['make deploy']);
    expect((await store.getSession(sessionId))?.state).toBe('idle');
  });
});

describe('recovery after a crash', () => {
  it('re-runs a recent unanswered message once, with a note, and without storing the input twice', async () => {
    const session = await store.createSession({ ownerUserId: 'owner', agent: 'assistant' });
    const envelope = { surface: 'web', principal: operator(), target: {}, content: [{ type: 'text' as const, text: 'please continue' }] };
    await store.enqueue(session.id, { t: 'user_message', messageId: 'msg_crash', envelope });
    // The dead process had stored the input and started the turn.
    const dead = await store.startTurn({ sessionId: session.id, trigger: 'human', trust: 'trusted' });
    await store.appendMessage({ id: 'msg_crash', sessionId: session.id, turnId: dead.id, role: 'user', parts: envelope.content, author: { kind: 'human' } });
    await store.updateSession(session.id, { state: 'running' });

    script({ text: 'Continuing.' });
    expect(await hub.recover()).toEqual({ crashedTurns: 1, resumedSessions: 1, staleCommands: 0 });
    await hub.idle(session.id);
    const messages = await store.loadMessages(session.id);
    expect(messages.map((m) => [m.role, m.meta.eventKind ?? ''])).toEqual([['user', ''], ['system_event', 'recovery'], ['assistant', '']]);
    expect((await store.getTurn(dead.id))?.status).toBe('crashed');
    expect(llm.requests).toHaveLength(1);
  });

  it('does not act on a message that waited too long; the user is asked to send it again', async () => {
    const session = await store.createSession({ ownerUserId: 'owner', agent: 'assistant' });
    await store.enqueue(session.id, { t: 'user_message', messageId: 'm1', envelope: { surface: 'web', principal: operator(), target: {}, content: [{ type: 'text', text: 'transfer the money' }] } });
    await clock.advance(11 * 60_000);
    expect(await hub.recover()).toEqual({ crashedTurns: 0, resumedSessions: 0, staleCommands: 1 });
    await hub.idleAll();
    expect(llm.requests).toHaveLength(0);
    const failed = events.find((e) => e.type === 'turn.failed');
    expect(failed?.type === 'turn.failed' && failed.payload.message).toContain('Send it again to retry');
    expect(await store.pendingCommands(session.id)).toEqual([]);
  });
});

describe('tools that report back later', () => {
  it('a later report arrives as an engine event and starts a new turn, never as a user message', async () => {
    script({ toolCalls: [{ name: 'start_job', args: {} }] }, { text: 'Started; I will tell you when it finishes.' }, { text: 'The job finished successfully.' });
    const r = await say('run the job');
    await until(() => llm.requests.length === 3);
    await hub.idle(r.sessionId);
    const messages = await store.loadMessages(r.sessionId);
    expect(messages.map((m) => [m.role, m.meta.eventKind ?? ''])).toEqual([['user', ''], ['assistant', ''], ['tool', ''], ['assistant', ''], ['system_event', 'background_command'], ['assistant', '']]);
    expect(messages[4]?.author).toEqual({ kind: 'engine' });
    expect(messages.at(-1)?.parts[0]).toMatchObject({ text: 'The job finished successfully.' });
  });
});

describe('actor eviction (#1)', () => {
  it('drops idle actors and the longest idle beyond the cap, and an evicted session carries on', async () => {
    const holder: { idle: number; max: number } = { idle: 60_000, max: 2 };
    await hub.stop();
    const bus = new EventBus();
    const agents = new AgentCatalog({ get: <T,>(path: string) => config[path] as T });
    const registry = new ToolRegistry();
    approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async () => undefined });
    hub = new SessionHub({
      store, pending, events: new EventSink(store, bus, clock), llm, registry, pipeline: new ToolPipeline({ registry, approvals, clock }), approvals, agents, clock, logger: silentLogger,
      actorIdleMs: () => holder.idle, maxActors: () => holder.max,
    });
    ingress = new Ingress({ hub, store, agents, clock });
    script({ text: 'one' }, { text: 'two' }, { text: 'three' }, { text: 'again' });
    const ids: string[] = [];
    for (const t of ['a', 'b', 'c']) {
      const r = await say(t);
      await hub.idle(r.sessionId);
      ids.push(r.sessionId);
      clock.advance(1000);
    }
    // The cap keeps two; the longest idle (the first) went when the third arrived.
    expect(hub.liveActors).toBe(2);
    clock.advance(60_000);
    expect(hub.evictIdle()).toBe(2);
    expect(hub.liveActors).toBe(0);
    const again = await say('back', operator(), { target: { sessionId: ids[0] } });
    await hub.idle(again.sessionId);
    expect(again.sessionId).toBe(ids[0]);
    expect(await roles(ids[0] as string)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });
});

describe('deferred tool loading (#12)', () => {
  // TST-0523
  it('sends only core tools, lists the rest, loads on request, and unloads unused ones next turn', async () => {
    await hub.stop();
    const bus = new EventBus();
    bus.subscribeAll((e) => events.push(e));
    const registry = new ToolRegistry();
    const tool = (name: string, group: string, source = 'builtin') =>
      registry.add(defineTool({ name, description: `${name} does a thing. More words.`, input: z.object({}), meta: { group, modes: ['r'], criticality: 'low', permission: 'auto' }, execute: () => `${name} ran` }), { source });
    tool('get_time', 'utility');
    tool('note_read', 'notes');
    tool('note_list', 'notes');
    tool('gh_issue', 'github', 'mcp:github');
    const agents = new AgentCatalog({ get: <T,>(path: string) => config[path] as T });
    approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async () => undefined });
    const { defineTool: def } = await import('../src/index.ts');
    const holder: { hub?: SessionHub } = {};
    registry.add(def({
      name: 'load_tools', description: 'Load tools.', input: z.object({ names: z.array(z.string()).nullish(), query: z.string().nullish() }),
      meta: { group: 'tool_search', modes: ['r'], criticality: 'low', permission: 'auto', core: true },
      execute: (args, ctx) => (holder.hub as SessionHub).loadTools(ctx, args),
    }), { source: 'builtin:tool_search' });
    hub = new SessionHub({
      store, pending, events: new EventSink(store, bus, clock), llm, registry, pipeline: new ToolPipeline({ registry, approvals, clock }), approvals, agents, clock, logger: silentLogger,
      deferred: () => ({ enabled: true, coreGroups: ['utility'], alwaysLoad: [], maxCatalogChars: 6000 }),
    });
    holder.hub = hub;
    ingress = new Ingress({ hub, store, agents, clock });
    script(
      { toolCalls: [{ name: 'load_tools', args: { names: ['note_read', 'gh_issue', 'nope'] } }] },
      { toolCalls: [{ name: 'note_read', args: {} }] },
      { text: 'read it' },
      { text: 'second turn' },
    );
    const r = await say('read my note');
    await hub.idle(r.sessionId);
    const names = (i: number) => (llm.requests[i]?.tools ?? []).map((t) => t.name).sort();
    expect(names(0)).toEqual(['get_time', 'load_tools']);
    const prompt = JSON.stringify(llm.requests[0]?.messages[0]);
    expect(prompt).toContain('Available to load');
    expect(prompt).toContain('note_read');
    expect(prompt).toContain('gh_issue');
    expect(names(1)).toEqual(['get_time', 'gh_issue', 'load_tools', 'note_read']);
    const loaded = (await store.loadMessages(r.sessionId)).flatMap((m) => m.parts).find((p) => p.type === 'tool_result' && p.name === 'load_tools');
    expect(JSON.stringify(loaded)).toContain('Loaded 2 tool(s)');
    expect(JSON.stringify(loaded)).toContain('No such tool: nope');
    expect(events.some((e) => e.type === 'tools.exposed' && e.payload.auto === false)).toBe(true);
    // Next turn: gh_issue was never used, so it goes; note_read is still in the history, so it stays.
    const again = await say('again', operator(), { target: { sessionId: r.sessionId } });
    await hub.idle(again.sessionId);
    expect(names(3)).toEqual(['get_time', 'load_tools', 'note_read']);
  });
});

describe('mid-turn messages (#13)', () => {
  const rebuild = async (policy: 'queue' | 'inject') => {
    await hub.stop();
    const bus = new EventBus();
    bus.subscribeAll((e) => events.push(e));
    const registry = new ToolRegistry();
    registry.add(defineTool({
      name: 'slow', description: 'Waits until released.', input: z.object({}), meta: { group: 'util', modes: ['r'], criticality: 'low', permission: 'auto' },
      execute: async () => { await new Promise<void>((resolve) => { gateOpen = resolve; }); return 'done'; },
    }));
    const agents = new AgentCatalog({ get: <T,>(path: string) => config[path] as T });
    approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async () => undefined });
    hub = new SessionHub({ store, pending, events: new EventSink(store, bus, clock), llm, registry, pipeline: new ToolPipeline({ registry, approvals, clock }), approvals, agents, clock, logger: silentLogger, midTurn: () => policy });
    ingress = new Ingress({ hub, store, agents, clock });
  };
  const userTexts = (i: number) => (llm.requests[i]?.messages ?? []).filter((m) => m.role === 'user').map((m) => JSON.stringify(m.parts));

  it('folds a message sent during a turn into it when the policy is inject', async () => {
    await rebuild('inject');
    script({ toolCalls: [{ name: 'slow', args: {} }] }, { text: 'answered both' });
    const first = await say('first question');
    await until(() => gateOpen !== undefined);
    await say('and a follow-up', operator(), { target: { sessionId: first.sessionId } });
    gateOpen?.();
    await hub.idle(first.sessionId);
    expect(llm.requests).toHaveLength(2);
    expect(userTexts(1).join(' ')).toContain('and a follow-up');
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1);
    expect(await roles(first.sessionId)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
  });

  it('keeps it for its own turn when the policy is queue', async () => {
    await rebuild('queue');
    script({ toolCalls: [{ name: 'slow', args: {} }] }, { text: 'first answer' }, { text: 'second answer' });
    const first = await say('first question');
    await until(() => gateOpen !== undefined);
    await say('and a follow-up', operator(), { target: { sessionId: first.sessionId } });
    gateOpen?.();
    await hub.idle(first.sessionId);
    expect(userTexts(1).join(' ')).not.toContain('and a follow-up');
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(2);
  });
});

describe('per-conversation token cap (#15)', () => {
  // TST-0306 TST-0308 TST-0314 TST-0315
  it('refuses the next turn once the conversation has used its tokens', async () => {
    await hub.stop();
    const bus = new EventBus();
    bus.subscribeAll((e) => events.push(e));
    const registry = new ToolRegistry();
    const agents = new AgentCatalog({ get: <T,>(path: string) => config[path] as T });
    approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async () => undefined });
    hub = new SessionHub({ store, pending, events: new EventSink(store, bus, clock), llm, registry, pipeline: new ToolPipeline({ registry, approvals, clock }), approvals, agents, clock, logger: silentLogger, maxTokensPerSession: () => 1 });
    ingress = new Ingress({ hub, store, agents, clock });
    script({ text: 'first' }, { text: 'never' });
    const r = await say('hi');
    await hub.idle(r.sessionId);
    await say('again', operator(), { target: { sessionId: r.sessionId } });
    await hub.idle(r.sessionId);
    expect(llm.requests).toHaveLength(1);
    const failed = events.filter((e) => e.type === 'turn.failed').at(-1);
    expect(failed?.payload).toMatchObject({ kind: 'budget' });
    expect(String((failed?.payload as { message: string }).message)).toContain('engine.max_tokens_per_session');
  });
});

describe('load_tools obeys the agent spec (06 D-09)', () => {
  it("refuses to load a tool outside the agent's selector: Not loaded — you don't hold these", async () => {
    await hub.stop();
    const bus = new EventBus();
    bus.subscribeAll((e) => events.push(e));
    const registry = new ToolRegistry();
    for (const name of ['note_read', 'note_write']) {
      registry.add(defineTool({ name, description: `${name}.`, input: z.object({}), meta: { group: 'notes', modes: ['r'], criticality: 'low', permission: 'auto' }, execute: () => `${name} ran` }));
    }
    const holder: { hub?: SessionHub } = {};
    registry.add(defineTool({
      name: 'load_tools', description: 'Load tools.', input: z.object({ names: z.array(z.string()).nullish(), query: z.string().nullish() }),
      meta: { group: 'tool_search', modes: ['r'], criticality: 'low', permission: 'auto', core: true },
      execute: (args, ctx) => (holder.hub as SessionHub).loadTools(ctx, args),
    }), { source: 'builtin:tool_search' });
    config = { ...config, 'agents.catalog': [{ id: 'assistant', tools: { names: ['load_tools', 'note_read'] } }] };
    const agents = new AgentCatalog({ get: <T,>(path: string) => config[path] as T });
    approvals = new ApprovalService({ pending, store, clock, ttlMs: 60_000, submit: async () => undefined });
    hub = new SessionHub({
      store, pending, events: new EventSink(store, bus, clock), llm, registry, pipeline: new ToolPipeline({ registry, approvals, clock }), approvals, agents, clock, logger: silentLogger,
      deferred: () => ({ enabled: true, coreGroups: [], alwaysLoad: [], maxCatalogChars: 6000 }),
    });
    holder.hub = hub;
    ingress = new Ingress({ hub, store, agents, clock });
    script({ toolCalls: [{ name: 'load_tools', args: { names: ['note_write', 'note_read'] } }] }, { text: 'done' });
    const r = await say('load what you can');
    await hub.idle(r.sessionId);
    const result = JSON.stringify((await store.loadMessages(r.sessionId)).flatMap((m) => m.parts).find((p) => p.type === 'tool_result' && p.name === 'load_tools'));
    expect(result).toContain("Not loaded — you don't hold these in this session: note_write");
    expect(result).toContain('Loaded 1 tool(s)');
    expect((llm.requests[1]?.tools ?? []).map((t) => t.name).sort()).toEqual(['load_tools', 'note_read']);
  });
});

describe('approvals answered by short id (ISS-130)', () => {
  it("the event's short id answers the request; an id that matches nothing is not found", async () => {
    script({ toolCalls: [{ name: 'run_command', args: { command: 'make deploy' }, callId: 'c1' }] });
    const r = await say('deploy please');
    await hub.idle(r.sessionId);
    const requested = events.find((e) => e.type === 'approval.requested');
    const shortId = requested?.type === 'approval.requested' ? requested.payload.shortId : undefined;
    expect(shortId).toHaveLength(6);
    await expect(approvals.resolve('zzzzzz', 'approve_once', operator())).rejects.toMatchObject({ code: 'not_found' });
    script({ text: 'Deployed.' });
    await approvals.resolve(shortId as string, 'approve_once', operator());
    await hub.idle(r.sessionId);
    expect(ran).toEqual(['make deploy']);
  });
});

describe('sub-agent tokens reach the parent (04 D-08)', () => {
  it('a resumed call that brings usage charges it to the next turn of the conversation', async () => {
    await hub.stop();
    config = { ...config, 'agents.catalog': [{ id: 'assistant', budget: { maxTokensPerTurn: 5000 } }] };
    build();
    // A call that waits on something else (as a child agent's call does), then is resumed with what the child spent.
    const r = await say('start');
    await hub.idle(r.sessionId);
    const registry = (hub as unknown as { deps: { registry: ToolRegistry } }).deps.registry;
    registry.add(defineTool({
      name: 'delegate', description: 'x', input: z.object({}), meta: { group: 'util', modes: ['r'], criticality: 'low', permission: 'auto' },
      execute: () => ({ status: 'ok', content: 'working', pending: { kind: 'child', ref: 'child-1', suspend: true } }),
    }));
    script({ toolCalls: [{ name: 'delegate', args: {}, callId: 'd1' }] });
    await say('delegate it', operator(), { target: { sessionId: r.sessionId } });
    await hub.idle(r.sessionId);
    // A tool with no side effects (start_job would inject a late message on a real timer, which
    // starts one more turn on a slow store and makes "the last request" racy).
    registry.add(defineTool({
      name: 'note', description: 'x', input: z.object({}), meta: { group: 'util', modes: ['r'], criticality: 'low', permission: 'auto' },
      execute: () => 'noted',
    }));
    script({ toolCalls: [{ name: 'note', args: {} }] }, { text: 'out of tokens' });
    await hub.submit(r.sessionId, { t: 'tool_resume', callId: 'd1', outcome: { status: 'ok', content: [{ type: 'text', text: 'child report' }] }, usage: { inputTokens: 6000, outputTokens: 0 } });
    await hub.idle(r.sessionId);
    const forced = llm.requests.filter((q) => JSON.stringify(q.messages.at(-1)).includes('token limit'));
    expect(forced).toHaveLength(1);
    expect(forced[0]?.tools).toEqual([]);
  });
});

describe('bounded inbox and one way out of memory (ISS-110)', () => {
  it('refuses a message as busy once engine.max_queued_messages are waiting, and takes it again after', async () => {
    let cap = 2;
    await hub.stop();
    build({ maxQueued: () => cap });
    script({ toolCalls: [{ name: 'slow', args: { tag: 'one' } }] }, { text: 'one done' }, { text: 'two done' }, { text: 'three done' });
    const a = await say('one');
    await until(() => gateOpen !== undefined);
    await say('two', operator(), { target: { sessionId: a.sessionId } });
    // 'one' (running) and 'two' wait: a third is refused before it is stored or counted.
    const refused = say('three', operator(), { target: { sessionId: a.sessionId } });
    await expect(refused).rejects.toMatchObject({ code: 'busy' });
    await expect(refused).rejects.toThrow(/2 messages are already waiting/);
    expect(await store.pendingCommands(a.sessionId)).toHaveLength(2);
    // The cap is read live; 0 means no cap.
    cap = 0;
    expect(await hub.queueFull(a.sessionId)).toBeUndefined();
    cap = 2;
    gateOpen?.();
    await hub.idle(a.sessionId);
    await say('three', operator(), { target: { sessionId: a.sessionId } });
    await hub.idle(a.sessionId);
    expect((await store.loadMessages(a.sessionId)).filter((m) => m.role === 'user')).toHaveLength(3);
  });

  it('evictSession keeps a busy actor, drops an idle one, and stop drops them all', async () => {
    script({ toolCalls: [{ name: 'slow', args: { tag: 'x' } }] }, { text: 'x done' }, { text: 'quick' });
    const busy = await say('busy');
    await until(() => gateOpen !== undefined);
    const quiet = await say('quiet');
    await hub.idle(quiet.sessionId);
    expect(hub.evictSession(busy.sessionId)).toBe(false);
    expect(hub.evictSession(quiet.sessionId)).toBe(true);
    expect(hub.isLive(quiet.sessionId)).toBe(false);
    expect(hub.isLive(busy.sessionId)).toBe(true);
    await hub.stop();
    expect(hub.liveActors).toBe(0);
  });
});
