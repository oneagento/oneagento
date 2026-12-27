import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testDsn } from '@oneagento/testkit';
import { ConversationStore, PendingCalls, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { Principal } from '@oneagento/contracts';

const DAY = 86_400_000;

let db: Db;
let now: number;
let store: ConversationStore;

beforeEach(() => {
  now = 10 * DAY + 3_600_000;
  db = openDb({ dsn: testDsn() });
  store = new ConversationStore(db, () => now);
});
afterEach(async () => {
  await db.destroy();
});

describe('the daily usage ledger (#86)', () => {
  beforeEach(async () => {
    expect((await migrate(db)).error).toBeUndefined();
  });

  // TST-0741
  it('counts a turn once, for the user it ran as or else the owner, and keeps it after the conversation is deleted', async () => {
    const s = await store.createSession({ ownerUserId: 'owner', agent: 'a' });
    const t1 = await store.startTurn({ sessionId: s.id, trigger: 'human', trust: 'trusted' });
    await store.completeTurn(t1.id, { status: 'ok', usage: { inputTokens: 30, outputTokens: 10 } });
    // Completing it again (a retry) adds nothing.
    await store.completeTurn(t1.id, { status: 'ok', usage: { inputTokens: 30, outputTokens: 10 } });
    const t2 = await store.startTurn({ sessionId: s.id, trigger: 'human', trust: 'trusted' });
    await store.completeTurn(t2.id, { status: 'error', usage: { inputTokens: 5, outputTokens: 0 }, userId: 'visitor' });
    expect(await store.tokensUsedSince('owner', 10 * DAY)).toBe(40);
    expect(await store.tokensUsedSince('visitor', 10 * DAY)).toBe(5);
    expect(await store.deleteSession(s.id)).toBe(true);
    expect(await store.tokensUsedSince('owner', 10 * DAY)).toBe(40);
    // `since` counts from the start of its UTC day; an earlier day is not today.
    expect(await store.tokensUsedSince('owner', 10 * DAY + 7_200_000)).toBe(40);
    expect(await store.tokensUsedSince('owner', 11 * DAY)).toBe(0);
    now += DAY;
    const s2 = await store.createSession({ ownerUserId: 'owner', agent: 'a' });
    const t3 = await store.startTurn({ sessionId: s2.id, trigger: 'human', trust: 'trusted' });
    await store.completeTurn(t3.id, { status: 'ok', usage: { inputTokens: 1, outputTokens: 1 } });
    expect(await store.tokensUsedSince('owner', 11 * DAY)).toBe(2);
    expect(await store.tokensUsedSince('owner', 10 * DAY)).toBe(42);
  });

  it('a sub-agent job keeps its token tally on the waiting call, only while it waits', async () => {
    const pending = new PendingCalls(db, () => now);
    const s = await store.createSession({ ownerUserId: 'owner', agent: 'a' });
    const principal = Principal.parse({ id: 'p', kind: 'operator', userId: 'owner', role: 'operator', scopes: ['*'], trust: 'trusted', memoryMode: 'private' });
    await pending.register({ sessionId: s.id, callId: 'c1', turnId: 't1', tool: 'spawn_agent', kind: 'child', ref: 'ses_child', suspend: true, principal, trust: 'trusted' });
    expect((await pending.byCall(s.id, 'c1'))?.usage).toBeUndefined();
    expect(await pending.addUsage(s.id, 'c1', { inputTokens: 100, outputTokens: 20 })).toBe(true);
    expect(await pending.addUsage(s.id, 'c1', { inputTokens: 1, outputTokens: 2 })).toBe(true);
    expect((await pending.waiting({ kind: 'child' }))[0]?.usage).toEqual({ inputTokens: 101, outputTokens: 22 });
    await pending.finish(s.id, 'c1', 'resolved');
    expect(await pending.addUsage(s.id, 'c1', { inputTokens: 5, outputTokens: 5 })).toBe(false);
  });
});

describe('upgrading to the usage ledger (#86)', () => {
  it("fills the ledger from the turns already stored, so an upgrade does not reset today's allowance", async () => {
    expect((await migrate(db, {}, { upTo: '0027_session_leases' })).error).toBeUndefined();
    await db.insertInto('users').values({ id: 'owner', display_name: null, created_at: now }).execute();
    await db.insertInto('sessions').values({
      id: 'ses_1', owner_user_id: 'owner', tenant_id: null, agent: 'a', kind: 'chat', parent_id: null, visibility: 'normal', state: 'idle',
      model_override: null, tool_selector: null, title: null, surface: null, participants: null, created_at: now, last_active_at: now,
    }).execute();
    const turn = (id: string, startedAt: number, usage: string | null) =>
      db.insertInto('turns').values({ id, session_id: 'ses_1', trigger: 'human', trust: 'trusted', status: 'ok', started_at: startedAt, completed_at: startedAt, usage, ledger: null, error: null }).execute();
    await turn('t1', now - 1000, JSON.stringify({ inputTokens: 70, outputTokens: 30 }));
    await turn('t2', now - 500, JSON.stringify({ inputTokens: 5, outputTokens: 5 }));
    await turn('t3', now - DAY, JSON.stringify({ inputTokens: 1000, outputTokens: 0 }));
    await turn('t4', now - 100, null);
    expect((await migrate(db)).error).toBeUndefined();
    expect(await store.tokensUsedSince('owner', 10 * DAY)).toBe(110);
    expect(await store.tokensUsedSince('owner', 9 * DAY)).toBe(1110);
  });
});
