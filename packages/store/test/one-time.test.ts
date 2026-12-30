import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock, testDsn } from '@oneagento/testkit';
import { CredentialStore, OneTimeStore, migrate, openDb } from '../src/index.ts';
import type { Db } from '../src/index.ts';

let db: Db;
let clock: FakeClock;
beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(1_800_000_000_000);
});
afterEach(() => db.destroy());
const make = (key = 'k') => new OneTimeStore(db, () => new CredentialStore(db, () => key, () => clock.now()), () => clock.now());

describe('values that are good once', () => {
  it('gives the value to the first who has its secret, and to nobody after that', async () => {
    const store = make();
    const secret = await store.put('login_code', { who: 'mara' }, 60_000);
    expect(await store.take('login_attempt', secret)).toBeUndefined(); // a secret of one kind opens no other
    const got = await Promise.all(Array.from({ length: 8 }, () => store.take('login_code', secret)));
    expect(got.filter(Boolean)).toEqual([{ who: 'mara' }]);
  });

  it('ends in time, and keeps neither the secret nor the value readable', async () => {
    const store = make();
    const secret = await store.put('login_code', { who: 'mara' }, 60_000);
    const row = JSON.stringify(await db.selectFrom('one_time').selectAll().execute());
    expect(row).not.toContain(secret);
    expect(row).not.toContain('mara');
    clock.advance(60_001);
    expect(await store.take('login_code', secret)).toBeUndefined();
  });
});
