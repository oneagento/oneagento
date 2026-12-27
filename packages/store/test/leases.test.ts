import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testDsn } from '@oneagento/testkit';
import { ConversationStore, SessionLeaseStore, migrate, openDb } from '../src/index.ts';
import type { Db } from '../src/index.ts';

// SQLite, or Postgres when AGENTO_TEST_PG is set: the same SQL runs on both.
let db: Db;
let now: number;
let store: ConversationStore;
const lease = (replica: string, ttlMs = 1000) => new SessionLeaseStore(db, { replica, ttlMs, now: () => now });

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  now = 1_000_000;
  store = new ConversationStore(db, () => now);
});
afterEach(() => db.destroy());

describe('session leases', () => {
  it('one replica holds a session at a time; its holder renews it', async () => {
    const a = lease('a');
    const b = lease('b');
    expect(await a.claim('s1')).toBe(true);
    expect(await b.claim('s1')).toBe(false);
    expect(await a.claim('s1')).toBe(true);
    expect(await b.claim('s2')).toBe(true);
    expect(await a.holder('s1')).toBe('a');
    expect(await a.holder('s2')).toBe('b');
    expect(await a.holder('s3')).toBeUndefined();
  });

  it('a lease not renewed expires and another replica takes it; the old holder learns it is lost', async () => {
    const a = lease('a');
    const b = lease('b');
    await a.claim('s1');
    now += 999;
    expect(await a.renew(['s1'])).toEqual({ lost: [], cancel: [] });
    now += 1001;
    expect(await a.holder('s1')).toBeUndefined();
    // Not renewed once expired, even before anyone else takes it.
    expect(await a.renew(['s1'])).toEqual({ lost: ['s1'], cancel: [] });
    expect(await b.claim('s1')).toBe(true);
    expect(await a.renew(['s1'])).toEqual({ lost: ['s1'], cancel: [] });
  });

  it('release frees a session at once; only the holder can release it', async () => {
    const a = lease('a');
    const b = lease('b');
    await a.claim('s1');
    await a.claim('s2');
    await b.release('s1');
    expect(await a.holder('s1')).toBe('a');
    await a.release('s1');
    expect(await b.claim('s1')).toBe(true);
    await a.releaseAll();
    expect(await a.holder('s2')).toBeUndefined();
    expect(await a.holder('s1')).toBe('b');
  });

  it('a cancel request reaches the holder at its next renewal, until cleared; a new holder starts clean', async () => {
    const a = lease('a');
    const b = lease('b');
    expect(await b.requestCancel('s1')).toBe(false);
    await a.claim('s1');
    expect(await b.requestCancel('s1')).toBe(true);
    expect(await a.renew(['s1'])).toEqual({ lost: [], cancel: ['s1'] });
    expect(await a.renew(['s1'])).toEqual({ lost: [], cancel: ['s1'] });
    await a.clearCancel(['s1']);
    expect(await a.renew(['s1'])).toEqual({ lost: [], cancel: [] });
    await b.requestCancel('s1');
    now += 5000;
    expect(await b.claim('s1')).toBe(true);
    expect(await b.renew(['s1'])).toEqual({ lost: [], cancel: [] });
  });

  it('racing claims: exactly one replica wins', async () => {
    const all = Array.from({ length: 8 }, (_, i) => lease(`r${i}`));
    const won = await Promise.all(all.map((l) => l.claim('contested')));
    expect(won.filter(Boolean)).toHaveLength(1);
  });

  it('orphans: sessions with waiting commands or a running turn that no live lease covers', async () => {
    const a = lease('a');
    const waiting = await store.createSession({ ownerUserId: 'u', agent: 'x' });
    const cut = await store.createSession({ ownerUserId: 'u', agent: 'x' });
    const held = await store.createSession({ ownerUserId: 'u', agent: 'x' });
    const quiet = await store.createSession({ ownerUserId: 'u', agent: 'x' });
    await store.enqueue(waiting.id, { t: 'close' });
    await store.startTurn({ sessionId: cut.id, trigger: 'human', trust: 'trusted' });
    await store.enqueue(held.id, { t: 'close' });
    await a.claim(held.id);
    void quiet;
    expect((await a.orphans()).sort()).toEqual([waiting.id, cut.id].sort());
    now += 2000;
    expect((await a.orphans()).sort()).toEqual([waiting.id, cut.id, held.id].sort());
  });
});

describe('inbox outcomes and per-session crash marking', () => {
  it('keeps what a command produced for a caller on another replica', async () => {
    const s = await store.createSession({ ownerUserId: 'u', agent: 'x' });
    const { id } = await store.enqueue(s.id, { t: 'compact' });
    expect(await store.commandOutcome(id)).toEqual({ processed: false });
    await store.markProcessed(id, { status: 'completed', tokensAfter: 10 });
    expect(await store.commandOutcome(id)).toEqual({ processed: true, outcome: { status: 'completed', tokensAfter: 10 } });
    expect(await store.commandOutcome('cmd_gone')).toBeUndefined();
  });

  it('marks only the given session’s running turns crashed', async () => {
    const one = await store.createSession({ ownerUserId: 'u', agent: 'x' });
    const two = await store.createSession({ ownerUserId: 'u', agent: 'x' });
    const t1 = await store.startTurn({ sessionId: one.id, trigger: 'human', trust: 'trusted' });
    const t2 = await store.startTurn({ sessionId: two.id, trigger: 'human', trust: 'trusted' });
    expect((await store.sessionsWithRunningTurns()).sort()).toEqual([one.id, two.id].sort());
    expect(await store.markCrashedTurns(one.id)).toEqual([{ turnId: t1.id, sessionId: one.id }]);
    expect((await store.getTurn(t1.id))?.status).toBe('crashed');
    expect((await store.getTurn(t2.id))?.status).toBe('running');
  });
});
