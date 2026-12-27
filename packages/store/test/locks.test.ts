import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { MemoryLocks } from '@oneagento/kernel';
import { locksConformance, testDsn, testingPostgres } from '@oneagento/testkit';
import { PgAdvisoryLocks, openDb } from '../src/index.ts';

locksConformance('memory', () => new MemoryLocks(), { shared: false });

describe.skipIf(!testingPostgres())('Postgres advisory locks', () => {
  // One schema for the suite: every PgAdvisoryLocks made from it is a separate process to Postgres.
  const dsn = testDsn();
  locksConformance('postgres', () => new PgAdvisoryLocks(dsn), { shared: true });

  const admin = openDb({ dsn });
  afterAll(() => admin.destroy());

  it('instances on other schemas do not contend', async () => {
    const a = new PgAdvisoryLocks(dsn);
    const b = new PgAdvisoryLocks(testDsn());
    try {
      expect(await a.tryAcquire('heartbeat')).toBeDefined();
      expect(await b.tryAcquire('heartbeat')).toBeDefined();
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('a lock is marked lost when its connection is killed, and Postgres frees it', async () => {
    const a = new PgAdvisoryLocks(dsn, { checkMs: 50 });
    const b = new PgAdvisoryLocks(dsn);
    try {
      const held = await a.tryAcquire('killed');
      if (!held) throw new Error('not acquired');
      const { rows } = await sql<{ pid: number }>`SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND classid::int = hashtext(${`agento:locks:${new URL(dsn).searchParams.get('schema') ?? 'public'}`}) AND objid::int = hashtext('killed')`.execute(admin);
      expect(rows).toHaveLength(1);
      await sql`SELECT pg_terminate_backend(${rows[0]?.pid})`.execute(admin);
      await new Promise<void>((resolve) => (held.lost.aborted ? resolve() : held.lost.addEventListener('abort', () => resolve())));
      expect(held.lost.aborted).toBe(true);
      expect(await b.tryAcquire('killed')).toBeDefined();
      // The first process can ask again: it opens a new connection.
      expect(await a.tryAcquire('other')).toBeDefined();
    } finally {
      await a.close();
      await b.close();
    }
  });
});
