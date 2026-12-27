import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentSpec } from '@oneagento/contracts';
import type { EngineEvent, EventType, Principal, Session, SessionCommand } from '@oneagento/contracts';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, PendingCalls, migrate, openDb } from '@oneagento/store';
import type { Db, NewEvent } from '@oneagento/store';
import { FakeClock, FakeLlm, operator, testDsn } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import { EventBus, EventSink, MemoryApprovalGate, SubAgents, ToolPipeline, ToolRegistry, defineTool, runTurn } from '../src/index.ts';
import type { RegisteredTool, ToolContext, TurnInput } from '../src/index.ts';

let db: Db;
let clock: FakeClock;
let store: ConversationStore;
let registry: ToolRegistry;

const DAY_START = 0;
const usage = () => ({ usage: () => ({ inputTokens: 300, outputTokens: 100 }) });

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(1_000_000);
  store = new ConversationStore(db, () => clock.now());
  registry = new ToolRegistry();
});
afterEach(async () => {
  await db.destroy();
});

function turn(session: Session, script: ScriptStep[], over: Partial<TurnInput> = {}, s: ConversationStore = store) {
  const llm = new FakeLlm(script, usage());
  const sink = new EventSink(s, new EventBus(), clock);
  const pipeline = new ToolPipeline({ registry, approvals: new MemoryApprovalGate(), clock });
  const outcome = runTurn(
    { llm, store: s, events: sink, registry, pipeline, clock, logger: silentLogger },
    { session, spec: AgentSpec.parse({ id: 'assistant' }), principal: operator(), trust: 'trusted', trigger: 'human', input: [{ role: 'user', parts: [{ type: 'text', text: 'hello' }] }], ...over },
  );
  return { llm, outcome };
}

describe('the daily allowance outlives deleted conversations (#86)', () => {
  const metered = (over: Partial<Principal> = {}) => operator({ userId: 'owner', role: 'member', limits: { tokensPerDay: 1000 }, ...over });

  it('use tokens, delete the conversation: the next turn is still refused at the daily cap', async () => {
    const principal = metered();
    for (let i = 0; i < 3; i++) {
      const s = await store.createSession({ ownerUserId: 'owner', agent: 'assistant' });
      expect((await turn(s, [{ text: 'answer' }], { principal }).outcome).status).toBe('ok');
      // The caller deletes each conversation to try to get its tokens back.
      expect(await store.deleteSession(s.id)).toBe(true);
    }
    expect(await store.tokensUsedSince('owner', DAY_START)).toBe(1200);
    const fresh = await store.createSession({ ownerUserId: 'owner', agent: 'assistant' });
    const { llm, outcome } = turn(fresh, [{ text: 'never' }], { principal });
    const refused = await outcome;
    expect(refused).toMatchObject({ status: 'error', error: { kind: 'budget' } });
    expect(refused.error?.message).toMatch(/allowance of 1000 tokens is used up/);
    expect(llm.requests).toHaveLength(0);
    // A new day renews it.
    clock.advance(86_400_000);
    expect((await turn(fresh, [{ text: 'next day' }], { principal }).outcome).status).toBe('ok');
  });

  it('a conversation deleted while its turn runs still has that turn counted', async () => {
    let doomed = '';
    registry.add(defineTool({
      name: 'delete_me', description: 'x', input: z.object({}), meta: { group: 'x', modes: ['w'], criticality: 'low', permission: 'auto', core: true },
      execute: async () => { await store.deleteSession(doomed); return 'gone'; },
    }));
    const s = await store.createSession({ ownerUserId: 'owner', agent: 'assistant' });
    doomed = s.id;
    const result = await turn(s, [{ toolCalls: [{ name: 'delete_me', args: {} }] }, { text: 'never' }], { principal: metered() }).outcome;
    expect(result.status).toBe('error');
    expect(await store.getSession(s.id)).toBeUndefined();
    expect(await store.tokensUsedSince('owner', DAY_START)).toBe(400);
  });

  it('tokens go to the principal the turn ran as, the one the cap is checked for, not the conversation owner', async () => {
    const s = await store.createSession({ ownerUserId: 'someone-else', agent: 'assistant' });
    expect((await turn(s, [{ text: 'answer' }], { principal: metered({ userId: 'runner' }) }).outcome).status).toBe('ok');
    expect(await store.tokensUsedSince('runner', DAY_START)).toBe(400);
    expect(await store.tokensUsedSince('someone-else', DAY_START)).toBe(0);
  });
});

/** A store whose event writes fail (disk full, database locked), from the `failFrom`-th call on. */
class FailingEvents extends ConversationStore {
  calls = 0;
  private readonly failFrom: number;
  constructor(db: Db, now: () => number, failFrom: number) {
    super(db, now);
    this.failFrom = failFrom;
  }
  override async appendEvent<T extends EventType>(input: NewEvent<T>): Promise<EngineEvent<T>> {
    if (++this.calls >= this.failFrom) throw new Error('SQLITE_FULL: database or disk is full');
    return super.appendEvent(input);
  }
}

describe('a turn whose events cannot be stored still finishes (#87)', () => {
  it('every event write fails: the turn row ends as an error, not running', async () => {
    const failing = new FailingEvents(db, () => clock.now(), 1);
    const s = await failing.createSession({ ownerUserId: 'owner', agent: 'assistant' });
    const result = await turn(s, [{ text: 'never stored' }], {}, failing).outcome;
    expect(result.status).toBe('error');
    expect(result.error?.message).toMatch(/disk is full/);
    expect(await store.getTurn(result.turnId)).toMatchObject({ status: 'error' });
    expect(await store.sessionsWithRunningTurns()).toEqual([]);
  });

  it('event writes fail after the model answered: the turn ends as an error and its tokens count', async () => {
    // turn.started stores; the model.call log and turn.completed do not.
    const failing = new FailingEvents(db, () => clock.now(), 2);
    const s = await failing.createSession({ ownerUserId: 'owner', agent: 'assistant' });
    const result = await turn(s, [{ text: 'answer' }], {}, failing).outcome;
    expect(result.status).toBe('error');
    expect(await store.getTurn(result.turnId)).toMatchObject({ status: 'error', usage: { inputTokens: 300, outputTokens: 100 } });
    expect(await store.tokensUsedSince('owner', DAY_START)).toBe(400);
  });
});

describe("a sub-agent job's token tally survives a restart (#86)", () => {
  let pending: PendingCalls;
  let submitted: [string, SessionCommand][];
  let published: EngineEvent[];
  let listener: ((e: EngineEvent) => void) | undefined;
  const spec = AgentSpec.parse({ id: 'assistant', subAgents: { allowed: true } });

  const service = () => {
    const sub = new SubAgents({
      store, pending, agents: { get: () => spec, has: () => true },
      submit: async (sessionId, command) => void submitted.push([sessionId, command]),
      isBusy: () => false, cancel: () => false,
      subscribeAll: (l) => { listener = l; return () => (listener = undefined); },
      publish: (e) => void published.push(e),
      clock, logger: silentLogger, settings: () => ({ defaultTimeoutMs: 60_000, maxReportChars: 8000, maxRoundsPerJob: 3 }),
    });
    sub.start();
    return sub;
  };
  const done = (childId: string, u: { inputTokens: number; outputTokens: number }, suspended: boolean) =>
    ({ v: 2, id: 'evt', seq: 1, ts: 0, sessionId: childId, type: 'turn.completed', payload: { messageId: 'm', text: '7 things', usage: u, steps: 1, ledger: [], suspended } }) as EngineEvent;
  const settle = async () => {
    for (let i = 0; i < 200 && !submitted.some(([, c]) => c.t === 'tool_resume'); i++) await new Promise((r) => setTimeout(r, 5));
  };

  beforeEach(() => {
    pending = new PendingCalls(db, () => clock.now());
    submitted = [];
    published = [];
    registry.add(defineTool({ name: 'read_note', description: 'x', input: z.object({}), meta: { group: 'notes', modes: ['r'], criticality: 'low', permission: 'auto' }, execute: () => 'ok' }));
  });

  it('tokens a child spent before a restart are reported to the parent with the rest', async () => {
    const parent = await store.createSession({ ownerUserId: 'owner', agent: 'assistant' });
    const ctx: ToolContext = {
      session: parent, turnId: 'trn_1', callId: 'call_1', principal: operator(), trust: 'trusted', signal: new AbortController().signal, logger: silentLogger, clock, inject: () => undefined,
      tools: new Map<string, RegisteredTool>([['read_note', registry.get('read_note') as RegisteredTool]]),
    };
    const before = service();
    await before.spawn(ctx, { task: 'count things', name: 'counter', names: ['read_note'] });
    const child = (await store.childSessions(parent.id))[0] as Session;
    await pending.register({ sessionId: parent.id, callId: 'call_1', turnId: 'trn_1', tool: 'spawn_agent', kind: 'child', ref: child.id, suspend: true, principal: operator(), trust: 'trusted' });
    // The child's first turn waits on an approval; then the process stops.
    listener?.(done(child.id, { inputTokens: 100, outputTokens: 20 }, true));
    for (let i = 0; i < 100 && !(await pending.byCall(parent.id, 'call_1'))?.usage; i++) await new Promise((r) => setTimeout(r, 5));
    expect((await pending.byCall(parent.id, 'call_1'))?.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
    before.stop();

    // A new process over the same database: the child's next turn finishes the job.
    store = new ConversationStore(db, () => clock.now());
    pending = new PendingCalls(db, () => clock.now());
    const after = service();
    listener?.(done(child.id, { inputTokens: 300, outputTokens: 80 }, false));
    await settle();
    expect(submitted.find(([id, c]) => id === parent.id && c.t === 'tool_resume')?.[1]).toMatchObject({ t: 'tool_resume', callId: 'call_1', usage: { inputTokens: 400, outputTokens: 100 } });
    expect(published.find((e) => e.type === 'subagent.finished')?.payload).toMatchObject({ name: 'counter', usage: { inputTokens: 400, outputTokens: 100 } });
    after.stop();
  });
});
