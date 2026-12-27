import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentSpec } from '@oneagento/contracts';
import type { EngineEvent, Session, SessionCommand } from '@oneagento/contracts';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, PendingCalls, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, operator, testDsn } from '@oneagento/testkit';
import { NEVER_GRANT, SubAgents, ToolRegistry, defineTool, subAgentTools } from '../src/index.ts';
import type { RegisteredTool, ToolContext } from '../src/index.ts';

let db: Db;
let clock: FakeClock;
let store: ConversationStore;
let pending: PendingCalls;
let parent: Session;
let submitted: [string, SessionCommand][];
let published: EngineEvent[];
let busy: Set<string>;
let settings: { defaultTimeoutMs: number; maxReportChars: number; maxRoundsPerJob: number };
/** What cancelling a child does; false = it is not running. */
let cancel: (id: string) => boolean;
let listener: ((e: EngineEvent) => void) | undefined;
let registry: ToolRegistry;
const spec = AgentSpec.parse({ id: 'assistant', subAgents: { allowed: true } });

function service(): SubAgents {
  const sub = new SubAgents({
    store, pending, agents: { get: () => spec, has: () => true },
    submit: async (sessionId, command) => void submitted.push([sessionId, command]),
    isBusy: (id) => busy.has(id), cancel: (id) => cancel(id),
    subscribeAll: (l) => { listener = l; return () => (listener = undefined); },
    publish: (e) => void published.push(e),
    clock, logger: silentLogger, settings: () => settings,
  });
  sub.start();
  return sub;
}

function ctx(tools: string[]): ToolContext {
  const permitted = new Map<string, RegisteredTool>(tools.map((n) => [n, registry.get(n) as RegisteredTool]));
  return { session: parent, turnId: 'trn_1', callId: 'call_1', principal: operator(), trust: 'trusted', signal: new AbortController().signal, logger: silentLogger, clock, inject: () => undefined, tools: permitted };
}

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(1_000_000);
  store = new ConversationStore(db, () => clock.now());
  pending = new PendingCalls(db, () => clock.now());
  parent = await store.createSession({ ownerUserId: 'owner', agent: 'assistant' });
  submitted = [];
  published = [];
  busy = new Set();
  settings = { defaultTimeoutMs: 60_000, maxReportChars: 8000, maxRoundsPerJob: 3 };
  cancel = () => false;
  registry = new ToolRegistry();
  for (const name of ['read_note', 'write_note']) {
    registry.add(defineTool({ name, description: name, input: z.object({}), meta: { group: 'notes', modes: ['r'], criticality: 'low', permission: 'auto' }, execute: () => 'ok' }));
  }
});
afterEach(async () => {
  await db.destroy();
});

const workerOf = async () => (await store.childSessions(parent.id))[0] as Session;

describe('workers (04 D-10, D-11)', () => {
  it('a busy worker is refused, and its next job keeps only the tools the parent still has', async () => {
    const sub = service();
    await sub.assign(ctx(['read_note', 'write_note']), { name: 'w', task: 'first job', names: ['read_note', 'write_note'] });
    const worker = await workerOf();
    expect(worker.toolSelector?.names).toEqual(['read_note', 'write_note', 'ask_parent']);

    busy.add(worker.id);
    await expect(sub.assign(ctx(['read_note', 'write_note']), { name: 'w', task: 'second job' })).rejects.toThrow("worker 'w' is still busy with its last job");
    busy.clear();

    // The parent lost write_note since: the worker loses it too, for this job and after.
    await sub.assign(ctx(['read_note']), { name: 'w', task: 'third job' });
    expect((await store.getSession(worker.id))?.toolSelector?.names).toEqual(['read_note', 'ask_parent']);
    sub.stop();
  });

  it('a worker is a stored conversation: after a restart the same name gets the same conversation and its history', async () => {
    const before = service();
    await before.assign(ctx(['read_note']), { name: 'w', task: 'remember the word heron', names: ['read_note'] });
    const worker = await workerOf();
    await store.appendMessage({ sessionId: worker.id, role: 'assistant', parts: [{ type: 'text', text: 'Noted: heron.' }], author: { kind: 'agent' } });
    before.stop();

    // A new process: a new store and service over the same database.
    store = new ConversationStore(db, () => clock.now());
    pending = new PendingCalls(db, () => clock.now());
    const after = service();
    await after.assign(ctx(['read_note']), { name: 'w', task: 'what was the word?' });
    expect(await store.childSessions(parent.id)).toHaveLength(1);
    const jobs = submitted.filter(([, c]) => c.t === 'trigger_fire').map(([id]) => id);
    expect(jobs).toEqual([worker.id, worker.id]);
    expect(JSON.stringify(await store.loadMessages(worker.id))).toContain('Noted: heron.');
    after.stop();
  });
});

describe("a child's tokens reach the parent (04 D-08)", () => {
  it('the tokens a sub-agent spent on its job go with its report to the parent, and on subagent.finished', async () => {
    const sub = service();
    const out = await sub.spawn(ctx(['read_note']), { task: 'count things', name: 'counter', names: ['read_note'] });
    const child = await workerOf();
    expect(typeof out === 'object' && out.pending?.ref).toBe(child.id);
    await pending.register({ sessionId: parent.id, callId: 'call_1', turnId: 'trn_1', tool: 'spawn_agent', kind: 'child', ref: child.id, suspend: true, principal: operator(), trust: 'trusted' });
    const done = (usage: { inputTokens: number; outputTokens: number }, suspended = false) =>
      ({ v: 2, id: 'evt', seq: 1, ts: 0, sessionId: child.id, type: 'turn.completed', payload: { messageId: 'm', text: '7 things', usage, steps: 1, ledger: [], suspended } }) as EngineEvent;
    // A child turn that waited on something (an approval) counts too.
    listener?.(done({ inputTokens: 100, outputTokens: 20 }, true));
    listener?.(done({ inputTokens: 300, outputTokens: 80 }));
    for (let i = 0; i < 100 && !submitted.some(([id, c]) => id === parent.id && c.t === 'tool_resume'); i++) await new Promise((r) => setTimeout(r, 5));
    const resume = submitted.find(([id, c]) => id === parent.id && c.t === 'tool_resume')?.[1];
    expect(resume).toMatchObject({ t: 'tool_resume', callId: 'call_1', usage: { inputTokens: 400, outputTokens: 100 } });
    const finished = published.find((e) => e.type === 'subagent.finished');
    expect(finished?.payload).toMatchObject({ name: 'counter', ok: true, usage: { inputTokens: 400, outputTokens: 100 } });
    sub.stop();
  });
});

describe('the tools a child gets', () => {
  const meta = (over: object) => ({ group: 'ops', modes: ['r'], criticality: 'low', permission: 'auto', ...over }) as never;
  const add = (name: string, over: object = {}) => registry.add(defineTool({ name, description: name, input: z.object({}), meta: meta(over), execute: () => 'ok' }));
  const held = (...names: string[]) => ctx(names).tools as ReadonlyMap<string, RegisteredTool>;
  const job = { delegation: false, worker: false };

  // TST-0247
  it('a tool the parent does not hold is an error that names it, never dropped without a word', () => {
    expect(() => service().grant(held('read_note'), { names: ['read_note', 'write_note'] }, job)).toThrow('cannot grant [write_note] — not held (permitted) in this session');
  });

  // TST-0248 TST-0249 TST-0252 TST-0253
  it('a filter picks only from what the parent may use; tools that ask first only when they are allowed', () => {
    add('delete_file', { modes: ['w'], permission: 'approval_required' });
    const sub = service();
    // write_note exists here, but this parent may not use it.
    expect(sub.grant(held('read_note', 'delete_file'), {}, job)).toEqual(['read_note']);
    expect(sub.grant(held('read_note', 'delete_file'), { names: ['delete_file'] }, job)).toEqual([]);
    expect(sub.grant(held('read_note', 'delete_file'), { allow_approvals: true }, job)).toEqual(['read_note', 'delete_file']);
    expect(sub.grant(held('read_note', 'write_note', 'delete_file'), { groups: ['notes'], allow_approvals: true }, job)).toEqual(['read_note', 'write_note']);
  });

  // TST-0250 TST-0251
  it('tools that widen a conversation, and starting further agents, are never handed on, not even by name', () => {
    const never = [...NEVER_GRANT, 'spawn_agent', 'assign_agent'];
    for (const name of never) add(name);
    const sub = service();
    expect(NEVER_GRANT).toEqual(expect.arrayContaining(['load_tools', 'toggle_tool', 'add_mcp_client_live', 'set_position_model', 'add_model_reference', 'escalate_tier']));
    for (const name of never) expect(sub.grant(held('read_note', name), { names: ['read_note', name], allow_approvals: true }, job)).toEqual(['read_note']);
    expect(sub.grant(held('read_note', ...never), { allow_approvals: true }, job)).toEqual(['read_note']);
  });
});

describe('how a job ends', () => {
  const PARENT_CALL = 'call_1';
  /** Starts a child, with the parent's call waiting for it as the turn loop records it. */
  async function started(sub: SubAgents, worker = false, extra: { timeout_s?: number } = {}): Promise<Session> {
    if (worker) await sub.assign(ctx(['read_note']), { name: 'researcher', task: 'look it up', names: ['read_note'], ...extra });
    else await sub.spawn(ctx(['read_note']), { name: 'researcher', task: 'look it up', names: ['read_note'], ...extra });
    const child = await workerOf();
    await waitFor(child);
    return child;
  }
  const waitFor = (child: Session) =>
    pending.register({ sessionId: parent.id, callId: PARENT_CALL, turnId: 'trn_1', tool: 'spawn_agent', kind: 'child', ref: child.id, suspend: true, principal: operator(), trust: 'trusted' });
  const ended = (child: Session, type: EngineEvent['type'], payload: object) => listener?.({ v: 2, id: 'evt', seq: 1, ts: 0, sessionId: child.id, type, payload } as EngineEvent);
  const answered = (text: string) => ({ messageId: 'm', text, usage: { inputTokens: 1, outputTokens: 1 }, steps: 2, ledger: [], suspended: false });
  /** The result the parent's call got, once it did. */
  async function report() {
    for (let i = 0; i < 200; i++) {
      const c = submitted.find(([id, x]) => id === parent.id && x.t === 'tool_resume')?.[1];
      if (c?.t === 'tool_resume') return { status: c.outcome.status, text: c.outcome.content.map((p) => (p.type === 'text' ? p.text : '')).join('') };
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('the parent heard nothing');
  }
  const closed = (child: Session) => submitted.some(([id, c]) => id === child.id && c.t === 'close');
  const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5)); expect(ok()).toBe(true); };

  // TST-0680
  it('spawn_agent takes null for everything optional, and reports back', async () => {
    const sub = service();
    const tool = subAgentTools(() => sub).find((t) => t.name === 'spawn_agent');
    const args = tool?.input.parse({ task: 'look it up', name: null, agent: null, timeout_s: null, names: null, groups: null, mode: null, max_criticality: null, allow_approvals: null });
    expect(await tool?.execute(args, ctx(['read_note']))).toMatchObject({ pending: { kind: 'child' } });
    const child = await workerOf();
    await waitFor(child);
    ended(child, 'turn.completed', answered('it is 42'));
    const r = await report();
    expect(r.status).toBe('ok');
    expect(r.text).toMatch(/finished[\s\S]*it is 42$/);
    sub.stop();
  });

  // TST-0255 TST-0260
  it('a report over the limit is cut, and says so; people see the start and the end', async () => {
    settings.maxReportChars = 100;
    const sub = service();
    const child = await started(sub);
    ended(child, 'turn.completed', answered('r'.repeat(500)));
    const r = await report();
    expect(r.status).toBe('ok');
    expect(r.text).toContain('[report truncated]');
    expect(r.text.endsWith(`\n\n${'r'.repeat(100)}\n…[truncated]`)).toBe(true);
    expect(published.map((e) => [e.type, e.payload])).toEqual([
      ['subagent.started', expect.objectContaining({ name: 'researcher', task: expect.stringContaining('look it up') })],
      ['subagent.finished', expect.objectContaining({ name: 'researcher', ok: true, steps: 2 })],
    ]);
    sub.stop();
  });

  // TST-0261
  it('a failed job is an error for the parent, and is shown as failed', async () => {
    const sub = service();
    ended(await started(sub), 'turn.failed', { kind: 'auth', message: 'the key was refused', transient: false, attempts: 1 });
    expect(await report()).toEqual({ status: 'error', text: "Sub-agent 'researcher' failed: the key was refused" });
    expect(published.at(-1)).toMatchObject({ type: 'subagent.finished', payload: { ok: false } });
    sub.stop();
  });

  // TST-0256
  it('a job past its time is stopped, and the parent is told after how long', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const stopped: string[] = [];
      cancel = (id) => Boolean(stopped.push(id));
      const sub = service();
      const child = await started(sub, false, { timeout_s: 20 });
      vi.advanceTimersByTime(19_999);
      expect(stopped).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(stopped).toEqual([child.id]);
      vi.useRealTimers();
      ended(child, 'turn.cancelled', {});
      expect(await report()).toEqual({ status: 'error', text: "Sub-agent 'researcher' timed out after 20 s." });
      sub.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('one that waits for an approval when its time is over is closed, so a late answer runs nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const sub = service();
      const child = await started(sub, false, { timeout_s: 20 });
      vi.advanceTimersByTime(20_000);
      vi.useRealTimers();
      expect((await report()).text).toBe("Sub-agent 'researcher' timed out after 20 s.");
      await until(() => closed(child));
      sub.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  /** The worker's turn ended with a question to its parent. */
  async function asks(child: Session, callId: string, question = 'Which city?') {
    await store.appendMessage({ sessionId: child.id, role: 'assistant', parts: [{ type: 'tool_call', callId, name: 'ask_parent', args: { question } }], author: { kind: 'agent' } });
    await store.appendMessage({ sessionId: child.id, role: 'tool', parts: [{ type: 'tool_result', callId, name: 'ask_parent', status: 'pending', content: [], pending: { kind: 'question', ref: question } }], author: { kind: 'engine' } });
    await pending.register({ sessionId: child.id, callId, turnId: 'trn_c', tool: 'ask_parent', kind: 'question', ref: question, suspend: true, principal: operator(), trust: 'trusted' });
  }

  // TST-0267
  it('a worker that asked nothing cannot be answered', async () => {
    const sub = service();
    await started(sub, true);
    await expect(sub.answer(ctx(['read_note']), 'researcher', 'Colombo')).rejects.toThrow("worker 'researcher' has no pending question");
    sub.stop();
  });

  // TST-0266
  it('an answer goes back as the result of the question, not as a message', async () => {
    const sub = service();
    const child = await started(sub, true);
    await asks(child, 'q1');
    await sub.answer(ctx(['read_note']), 'researcher', 'Colombo');
    expect(submitted.filter(([id]) => id === child.id).at(-1)?.[1]).toEqual({ t: 'tool_resume', callId: 'q1', outcome: { status: 'ok', content: [{ type: 'text', text: 'Colombo' }] } });
    sub.stop();
  });

  // TST-0268
  it('past the round limit the job ends without another turn, and the worker can take a new job', async () => {
    settings.maxRoundsPerJob = 1;
    const sub = service();
    const child = await started(sub, true);
    await asks(child, 'q1');
    await sub.answer(ctx(['read_note']), 'researcher', 'Colombo');
    await pending.finish(child.id, 'q1', 'resolved');
    await asks(child, 'q2', 'Which street?');
    const before = submitted.length;
    await expect(sub.answer(ctx(['read_note']), 'researcher', 'Main Street')).rejects.toThrow('round limit (1) reached without resolution');
    expect(submitted).toHaveLength(before);
    expect((await store.loadMessages(child.id)).at(-1)?.parts[0]).toMatchObject({ callId: 'q2', status: 'error' });
    expect(await sub.list(ctx([]))).toBe('- researcher: idle');
    await sub.assign(ctx(['read_note']), { name: 'researcher', task: 'something else' });
    expect(submitted.at(-1)?.[1]).toMatchObject({ t: 'trigger_fire' });
    sub.stop();
  });

  // TST-0269
  it('list_agents says who works, who waits for an answer, and what was reported last', async () => {
    const sub = service();
    expect(await sub.list(ctx([]))).toBe('No workers yet. Create one with assign_agent.');
    const child = await started(sub, true);
    busy.add(child.id);
    expect(await sub.list(ctx([]))).toBe('- researcher: working');
    busy.clear();
    await store.appendMessage({ sessionId: child.id, role: 'assistant', parts: [{ type: 'text', text: 'It rains.' }], author: { kind: 'agent' } });
    expect(await sub.list(ctx([]))).toBe('- researcher: idle — last report: It rains.');
    await asks(child, 'q1');
    expect(await sub.list(ctx([]))).toBe('- researcher: needs_input — asking: Which city?');
    sub.stop();
  });

  // TST-0270
  it('a closed worker is gone, and closing it again says so', async () => {
    const sub = service();
    const child = await started(sub, true);
    expect(await sub.close(ctx([]), 'researcher')).toBe("Worker 'researcher' closed.");
    expect(closed(child)).toBe(true);
    await store.updateSession(child.id, { state: 'closed' }); // what the close command does
    await expect(sub.close(ctx([]), 'researcher')).rejects.toThrow("no worker named 'researcher'");
    expect(await sub.list(ctx([]))).toBe('No workers yet. Create one with assign_agent.');
    sub.stop();
  });

  // TST-0273
  it('a conversation\'s children can be listed', async () => {
    const sub = service();
    const child = await started(sub);
    await store.createSession({ ownerUserId: 'owner', agent: 'assistant' });
    expect((await store.listSessions({ parentId: parent.id })).map((s) => s.id)).toEqual([child.id]);
    sub.stop();
  });
});
