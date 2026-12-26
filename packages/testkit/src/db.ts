import { randomBytes } from 'node:crypto';

/**
 * The database a test opens: in-memory SQLite, or a fresh schema in the Postgres that
 * `AGENTO_TEST_PG` names (for example `postgresql://agento@localhost/agento_test`), so the same
 * suites run on both. Each call is a new, empty database.
 */
export function testDsn(): string {
  const base = process.env.AGENTO_TEST_PG;
  if (!base) return 'sqlite::memory:';
  // t_<run>_…: the run drops its own schemas when it ends (tools/test/postgres-teardown.ts).
  const run = process.env.AGENTO_TEST_RUN ?? 'x';
  return `${base}${base.includes('?') ? '&' : '?'}schema=t_${run}_${randomBytes(6).toString('hex')}`;
}

export const testingPostgres = (): boolean => Boolean(process.env.AGENTO_TEST_PG);
