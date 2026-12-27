import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { P2pStore } from '../src/index.ts';
import { testDsn } from '@oneagento/testkit';

let db: Db;
let store: P2pStore;
beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  expect((await migrate(db)).error).toBeUndefined();
  store = new P2pStore(db, () => 1_000);
});
afterEach(async () => {
  await db.destroy();
});

describe('P2P contacts', () => {
  it('recording the conversation keeps the address, and a new connection keeps the conversation (TST-1080, TST-1081)', async () => {
    await store.remember({ peerId: 'p1', peerUrl: 'https://p1.example', pubkey: 'k1', e2e: true });
    await store.setSession('p1', 'ses_1');
    expect(await store.contact('p1')).toMatchObject({ peerUrl: 'https://p1.example', sessionId: 'ses_1' });
    // Reconnecting from a new address, unsigned and without E2E: the session, key and E2E pin stay.
    await store.remember({ peerId: 'p1', peerUrl: 'https://p1-new.example', pubkey: null, e2e: false });
    expect(await store.contact('p1')).toMatchObject({ peerUrl: 'https://p1-new.example', sessionId: 'ses_1', pubkey: 'k1', e2e: true });
  });
});
