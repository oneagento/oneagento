// Vitest global setup (P8-03): every test schema of this run is named t_<run>_…, and the run drops
// them when it ends, so a local Postgres used for many runs does not fill up with them.
import { randomBytes } from 'node:crypto';
import pg from 'pg';

export function setup(): () => Promise<void> {
  const run = randomBytes(4).toString('hex');
  process.env.AGENTO_TEST_RUN = run;
  return async () => {
    const dsn = process.env.AGENTO_TEST_PG;
    if (!dsn) return;
    const client = new pg.Client({ connectionString: dsn });
    try {
      await client.connect();
      const { rows } = await client.query<{ nspname: string }>("SELECT nspname FROM pg_namespace WHERE nspname LIKE $1", [`t\\_${run}\\_%`]);
      for (const { nspname } of rows) await client.query(`DROP SCHEMA IF EXISTS "${nspname}" CASCADE`);
    } catch {
      // Cleanup only: a server that went away leaves the schemas for the next run's owner.
    } finally {
      await client.end().catch(() => undefined);
    }
  };
}
