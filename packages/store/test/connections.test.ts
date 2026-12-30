import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock, testDsn } from '@oneagento/testkit';
import { ConnectionStore, CredentialStore, migrate, openDb } from '../src/index.ts';
import type { Db, StoredConnection } from '../src/index.ts';

let db: Db;
let clock: FakeClock;
let store: ConnectionStore;
beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(1_800_000_000_000);
  store = new ConnectionStore(db, () => new CredentialStore(db, () => 'k', () => clock.now()), () => clock.now());
});
afterEach(() => db.destroy());
const get = async (service: string, user: string) => (await store.get<{ key: string }>(service, user)) as StoredConnection<{ key: string }>;

describe('accounts of people at other services', () => {
  it('are encrypted, and a row that is moved to somebody else or another service opens nothing', async () => {
    await store.put('calendar', 'mara', { key: 'hush' });
    const row = await db.selectFrom('connections').selectAll().executeTakeFirstOrThrow();
    expect(JSON.stringify(row)).not.toContain('hush');
    await db.insertInto('connections').values({ ...row, user_id: 'eve' }).execute();
    await db.insertInto('connections').values({ ...row, service: 'mail' }).execute();
    expect(await store.get('calendar', 'eve')).toBeUndefined();
    expect(await store.get('mail', 'mara')).toBeUndefined();
    expect((await get('calendar', 'mara')).data).toEqual({ key: 'hush' });
  });

  it('one of many may renew; when it stops half way the next one may after a while', async () => {
    await store.put('calendar', 'mara', { key: 'a' });
    const c = await get('calendar', 'mara');
    expect((await Promise.all(Array.from({ length: 8 }, () => store.claim(c)))).filter(Boolean)).toHaveLength(1);
    clock.advance(30_001);
    expect(await store.claim(c)).toBe(true);
    expect(await store.renewed(c, { key: 'b' })).toBe(true);
    // Whoever still holds the earlier version gets no second renewal out of it.
    expect(await store.claim(c)).toBe(false);
    expect(await store.renewed(c, { key: 'late' })).toBe(false);
    expect((await get('calendar', 'mara')).data).toEqual({ key: 'b' });
  });

  it('a renewal that comes late never replaces a new connection', async () => {
    for (const between of [() => store.delete('calendar', 'mara'), () => Promise.resolve()]) {
      await store.put('calendar', 'mara', { key: 'first' });
      const c = await get('calendar', 'mara');
      clock.advance(1);
      await between();
      await store.put('calendar', 'mara', { key: 'second' });
      expect(await store.renewed(c, { key: 'late' })).toBe(false);
      expect(await store.delete('calendar', 'mara', c.version)).toBe(false);
      expect((await get('calendar', 'mara')).data).toEqual({ key: 'second' });
      clock.advance(1);
    }
  });

  it('lists what a person has and who has a service, page by page', async () => {
    for (const u of ['c', 'a', 'b']) await store.put('calendar', u, {});
    await store.put('mail', 'a', {});
    expect((await store.ofUser('a')).map((c) => c.service)).toEqual(['calendar', 'mail']);
    expect(await store.usersOf('calendar', '', 2)).toEqual(['a', 'b']);
    expect(await store.usersOf('calendar', 'b', 2)).toEqual(['c']);
  });
});
