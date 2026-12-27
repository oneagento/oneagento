import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { operator, testDsn } from '@oneagento/testkit';
import { FakeClock } from '@oneagento/testkit';
import { ConversationStore, SessionNotFoundError, UsersRepo, migrate, openDb } from '../src/index.ts';
import type { Db } from '../src/index.ts';

let db: Db;
let clock: FakeClock;
let store: ConversationStore;

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  clock = new FakeClock(1_000_000);
  expect((await migrate(db)).error).toBeUndefined();
  store = new ConversationStore(db, () => clock.now());
});
afterEach(async () => {
  await db.destroy();
});

const text = (t: string) => [{ type: 'text' as const, text: t }];
const newSession = (owner = 'alice') => store.createSession({ ownerUserId: owner, agent: 'assistant' });

describe('sessions', () => {
  // TST-0739
  it('creates, updates and lists by owner, most recently active first', async () => {
    const a = await newSession('alice');
    await clock.advance(10);
    const b = await newSession('alice');
    await newSession('bob');
    await clock.advance(10);
    await store.updateSession(a.id, { state: 'running', modelOverride: 'fast', title: 'Trip plan', touch: true });

    const mine = await store.listSessions({ ownerUserId: 'alice' });
    expect(mine.map((s) => s.id)).toEqual([a.id, b.id]);
    expect(mine[0]).toMatchObject({ state: 'running', modelOverride: 'fast', title: 'Trip plan', kind: 'chat', visibility: 'normal' });
    await store.updateSession(a.id, { modelOverride: null });
    expect((await store.getSession(a.id))?.modelOverride).toBeUndefined();
  });

  it('ownership is checked in the store, not left to callers', async () => {
    const s = await newSession('alice');
    expect(await store.getOwnedSession(s.id, 'alice')).toBeDefined();
    expect(await store.getOwnedSession(s.id, 'bob')).toBeUndefined();
  });

  it('updating a missing session fails loudly', async () => {
    await expect(store.updateSession('nope', { state: 'idle' })).rejects.toThrow(SessionNotFoundError);
  });

  // TST-0272
  it('deleting a session removes everything it owns, including child sessions', async () => {
    const s = await newSession();
    const child = await store.createSession({ ownerUserId: 'alice', agent: 'worker', kind: 'subagent', parentId: s.id });
    const grandchild = await store.createSession({ ownerUserId: 'alice', agent: 'worker', kind: 'subagent', parentId: child.id });
    const other = await newSession();
    const m = await store.appendMessage({ sessionId: s.id, role: 'user', parts: text('hi') });
    await store.startTurn({ sessionId: s.id, trigger: 'human', trust: 'trusted' });
    await store.enqueue(s.id, { t: 'cancel' });
    await store.appendEvent({ sessionId: s.id, type: 'session.state', payload: { state: 'running' } });

    expect(await store.deleteSession(s.id)).toBe(true);
    expect(await store.getSession(child.id)).toBeUndefined();
    expect(await store.getSession(grandchild.id)).toBeUndefined();
    expect(await store.getSession(other.id)).toBeDefined();
    expect(await store.getMessage(m.id)).toBeUndefined();
    expect(await store.sessionsWithPendingCommands()).toEqual([]);
    expect((await store.eventsSince(s.id, 0)).events).toEqual([]);
  });

  it('erasing a user removes their sessions', async () => {
    const s = await newSession('alice');
    await new UsersRepo(db).erase('alice');
    expect(await store.getSession(s.id)).toBeUndefined();
  });
});

describe('messages', () => {
  // TST-0744
  it('assigns gap-free sequence numbers per session and returns them in order', async () => {
    const a = await newSession();
    const b = await newSession();
    await store.appendMessage({ sessionId: a.id, role: 'user', parts: text('one'), author: { kind: 'human' } });
    await store.appendMessage({ sessionId: b.id, role: 'user', parts: text('other session') });
    await store.appendMessage({ sessionId: a.id, role: 'assistant', parts: text('two'), meta: { model: { id: 'primary', provider: 'p' } } });
    const messages = await store.loadMessages(a.id);
    expect(messages.map((m) => [m.seq, m.role])).toEqual([[1, 'user'], [2, 'assistant']]);
    expect(messages[1]?.meta.model?.id).toBe('primary');
    expect((await store.loadMessages(a.id, { fromSeq: 2 })).length).toBe(1);
    expect((await store.recentMessages(a.id, 1))[0]?.seq).toBe(2);
  });

  it('refuses messages that break role rules, and stores nothing', async () => {
    const s = await newSession();
    await expect(store.appendMessage({ sessionId: s.id, role: 'user', author: { kind: 'engine' }, parts: text('wake up') })).rejects.toThrow();
    await expect(store.appendMessage({ sessionId: s.id, role: 'system_event', parts: text('no kind') })).rejects.toThrow();
    expect(await store.loadMessages(s.id)).toEqual([]);
  });

  it('patches a pending tool result in place and keeps the old content as a revision', async () => {
    const s = await newSession();
    await store.appendMessage({ sessionId: s.id, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c1', name: 'run_command', args: { command: 'make' } }] });
    const pending = await store.appendMessage({
      sessionId: s.id, role: 'tool',
      parts: [
        { type: 'tool_result', callId: 'c1', name: 'run_command', status: 'pending', content: [], pending: { kind: 'approval', ref: 'ap1' } },
        { type: 'tool_result', callId: 'c2', name: 'read_file', status: 'ok', content: text('data') },
      ],
    });
    expect(await store.pendingToolCalls(s.id)).toEqual(['c1']);

    const updated = await store.resolveToolResult(s.id, 'c1', { status: 'ok', content: text('build passed') });
    expect(updated?.id).toBe(pending.id);
    expect(updated?.seq).toBe(pending.seq);
    expect(updated?.parts[0]).toEqual({ type: 'tool_result', callId: 'c1', name: 'run_command', status: 'ok', content: text('build passed') });
    expect(updated?.parts[1]).toMatchObject({ callId: 'c2', status: 'ok' });
    expect(await store.revisionCount(pending.id)).toBe(1);
    expect(await store.pendingToolCalls(s.id)).toEqual([]);
    expect((await store.loadMessages(s.id)).length).toBe(2);

    // A second resolution, or one for an unknown call, changes nothing.
    expect(await store.resolveToolResult(s.id, 'c1', { status: 'error', content: text('late') })).toBeUndefined();
    expect(await store.resolveToolResult(s.id, 'ghost', { status: 'ok', content: [] })).toBeUndefined();
    expect(await store.revisionCount(pending.id)).toBe(1);
  });
});

describe('transactions', () => {
  it('a failure rolls back the message and its event together', async () => {
    const s = await newSession();
    await expect(
      store.transaction(async (tx) => {
        await tx.appendMessage({ sessionId: s.id, role: 'user', parts: text('lost') });
        await tx.appendEvent({ sessionId: s.id, type: 'session.state', payload: { state: 'running' } });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await store.loadMessages(s.id)).toEqual([]);
    expect((await store.eventsSince(s.id, 0)).events).toEqual([]);
    const m = await store.appendMessage({ sessionId: s.id, role: 'user', parts: text('kept') });
    expect(m.seq).toBe(1);
  });
});

describe('turns and crash recovery', () => {
  it('records the outcome of a turn', async () => {
    const s = await newSession();
    const turn = await store.startTurn({ sessionId: s.id, trigger: 'human', trust: 'trusted' });
    await clock.advance(500);
    await store.completeTurn(turn.id, { status: 'ok', usage: { inputTokens: 10, outputTokens: 4 }, ledger: [{ kind: 'command_run', detail: 'make', ok: false, exitCode: 2 }] });
    expect(await store.getTurn(turn.id)).toMatchObject({ status: 'ok', completedAt: clock.now(), usage: { inputTokens: 10, outputTokens: 4 }, ledger: [{ exitCode: 2 }] });
  });

  // TST-0743
  it('at boot, turns left running are marked crashed and their sessions freed', async () => {
    const s = await newSession();
    const done = await store.startTurn({ sessionId: s.id, trigger: 'human', trust: 'trusted' });
    await store.completeTurn(done.id, { status: 'ok' });
    const stuck = await store.startTurn({ sessionId: s.id, trigger: 'human', trust: 'trusted' });
    await store.updateSession(s.id, { state: 'running' });

    expect(await store.markCrashedTurns()).toEqual([{ turnId: stuck.id, sessionId: s.id }]);
    expect((await store.getTurn(stuck.id))?.status).toBe('crashed');
    expect((await store.getTurn(done.id))?.status).toBe('ok');
    expect((await store.getSession(s.id))?.state).toBe('idle');
    expect(await store.markCrashedTurns()).toEqual([]);
  });
});

describe('durable inbox', () => {
  const envelope = () => ({ surface: 'web', principal: operator(), target: {}, content: text('hello') });

  it('keeps commands in arrival order until they are marked processed', async () => {
    const s = await newSession();
    const first = await store.enqueue(s.id, { t: 'user_message', messageId: 'm1', envelope: envelope() });
    await clock.advance(5);
    const second = await store.enqueue(s.id, { t: 'tool_resume', callId: 'c1', outcome: { status: 'ok', content: text('done') } });
    expect((await store.pendingCommands(s.id)).map((c) => [c.id, c.command.t])).toEqual([[first.id, 'user_message'], [second.id, 'tool_resume']]);
    await store.markProcessed(first.id);
    expect((await store.pendingCommands(s.id)).map((c) => c.id)).toEqual([second.id]);
  });

  it('an idempotency key makes a repeated delivery a no-op', async () => {
    const s = await newSession();
    const other = await newSession();
    const a = await store.enqueue(s.id, { t: 'user_message', messageId: 'm1', envelope: envelope() }, 'telegram:991');
    const b = await store.enqueue(s.id, { t: 'user_message', messageId: 'm1', envelope: envelope() }, 'telegram:991');
    const c = await store.enqueue(other.id, { t: 'user_message', messageId: 'm1', envelope: envelope() }, 'telegram:991');
    expect(b).toEqual({ id: a.id, duplicate: true });
    expect(c.duplicate).toBe(false);
    await store.markProcessed(a.id);
    expect((await store.enqueue(s.id, { t: 'cancel' }, 'telegram:991')).duplicate).toBe(true);
  });

  it('lists sessions with unanswered commands for boot recovery, then prunes processed ones', async () => {
    const a = await newSession();
    const b = await newSession();
    const x = await store.enqueue(a.id, { t: 'cancel' });
    await clock.advance(100);
    await store.enqueue(b.id, { t: 'cancel' });
    await store.enqueue(b.id, { t: 'close' });
    expect(await store.sessionsWithPendingCommands()).toEqual([
      { sessionId: a.id, oldestReceivedAt: 1_000_000, count: 1 },
      { sessionId: b.id, oldestReceivedAt: 1_000_100, count: 2 },
    ]);
    await store.markProcessed(x.id);
    await clock.advance(1000);
    expect(await store.pruneInbox(clock.now())).toBe(1);
    expect((await store.sessionsWithPendingCommands()).map((s) => s.sessionId)).toEqual([b.id]);
  });

  it('rejects malformed commands', async () => {
    const s = await newSession();
    await expect(store.enqueue(s.id, { t: 'fly' } as never)).rejects.toThrow();
  });
});

describe('event log', () => {
  // TST-0733 TST-0735 TST-0736 TST-0747
  it('numbers events per session without gaps and replays from any point', async () => {
    const s = await newSession();
    const other = await newSession();
    const e1 = await store.appendEvent({ sessionId: s.id, type: 'session.state', payload: { state: 'running' }, origin: { surface: 'web', connectionId: 'tab1' } });
    await store.appendEvent({ sessionId: other.id, type: 'session.state', payload: { state: 'running' } });
    await store.appendEvent({ sessionId: s.id, type: 'tool.call', payload: { callId: 'c1', name: 'ls', args: {} }, turnId: 't1' });
    await store.appendEvent({ sessionId: s.id, type: 'session.state', payload: { state: 'idle' } });

    expect(e1).toMatchObject({ v: 2, seq: 1, type: 'session.state', origin: { surface: 'web', connectionId: 'tab1' } });
    const all = await store.eventsSince(s.id, 0);
    expect(all.events.map((e) => [e.seq, e.type])).toEqual([[1, 'session.state'], [2, 'tool.call'], [3, 'session.state']]);
    expect(all).toMatchObject({ truncated: false, lastSeq: 3 });
    expect((await store.eventsSince(s.id, 2)).events.map((e) => e.seq)).toEqual([3]);
    expect((await store.eventsSince(s.id, 3)).events).toEqual([]);
  });

  // TST-0734
  it('validates payloads and refuses stream-only events', async () => {
    const s = await newSession();
    await expect(store.appendEvent({ sessionId: s.id, type: 'session.state', payload: { state: 'flying' } as never })).rejects.toThrow();
    await expect(store.appendEvent({ sessionId: s.id, type: 'text.delta', payload: { messageId: 'm', text: 'x' } })).rejects.toThrow('streamed only');
    expect((await store.eventsSince(s.id, 0)).lastSeq).toBe(0);
  });

  // TST-0737 TST-0738
  it('after pruning, a client that is too far behind is told to take a snapshot', async () => {
    const s = await newSession();
    for (let i = 0; i < 10; i++) await store.appendEvent({ sessionId: s.id, type: 'session.state', payload: { state: i % 2 ? 'idle' : 'running' } });
    expect(await store.pruneEvents(s.id, { keep: 4 })).toBe(6);
    const behind = await store.eventsSince(s.id, 2);
    expect(behind.truncated).toBe(true);
    expect(behind.events.map((e) => e.seq)).toEqual([7, 8, 9, 10]);
    expect((await store.eventsSince(s.id, 6)).truncated).toBe(false);
    expect((await store.appendEvent({ sessionId: s.id, type: 'session.state', payload: { state: 'idle' } })).seq).toBe(11);
  });
});
