import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { DatabaseSync, backup } from 'node:sqlite';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isPostgresDsn } from '@oneagento/store';
import type { InstancePaths } from './instance.ts';

export interface BackupResult {
  target: string;
  /** Where the database copy went, or why it was not copied. */
  database: { copied: true; file: string } | { copied: false; reason: string };
  files: number;
}

/** What a backup leaves out: logs, the lock and the running process's address; the database is copied apart. */
const SKIP = ['logs', join('state', 'instance.lock'), join('state', 'instance.flock'), join('state', 'server.json')];

/**
 * `agento backup <dir>`: a copy of the instance folder that is itself an instance
 * folder, so `agento --home <dir>` runs it and restoring is copying it back while stopped.
 * The SQLite database goes through SQLite's online backup, so it is consistent even while the
 * agent runs. Keys and `secrets.env` are copied with owner-only modes: guard the backup.
 */
export async function backupInstance(paths: InstancePaths, dsn: string, target: string, prefix = ''): Promise<BackupResult> {
  if (existsSync(target) && readdirSync(target).length) throw new Error(`${target} is not empty; choose a new folder`);
  if (`${resolve(target)}${sep}`.startsWith(`${paths.root}${sep}`)) throw new Error('the backup folder cannot be inside the instance folder');
  mkdirSync(target, { recursive: true, mode: 0o700 });
  chmodSync(target, 0o700);

  const dbFile = !isPostgresDsn(dsn) && dsn.startsWith('sqlite:') && dsn !== 'sqlite::memory:'
    ? (isAbsolute(dsn.slice(7)) ? dsn.slice(7) : resolve(paths.root, dsn.slice(7)))
    : undefined;
  const isDbFile = (file: string) => dbFile !== undefined && (file === dbFile || file === `${dbFile}-wal` || file === `${dbFile}-shm`);

  let files = 0;
  cpSync(paths.root, target, {
    recursive: true,
    preserveTimestamps: true,
    filter: (src) => {
      const rel = relative(paths.root, src);
      if (SKIP.some((s) => rel === s || rel.startsWith(`${s}${sep}`)) || isDbFile(src)) return false;
      if (statSync(src).isFile()) files++;
      return true;
    },
  });

  let database: BackupResult['database'];
  if (isPostgresDsn(dsn)) database = { copied: false, reason: `the database is Postgres: back it up with pg_dump${prefix ? ` (only this agent: --schema=${prefix})` : ''}` };
  else if (!dbFile) database = { copied: false, reason: 'the database is in memory' };
  else if (!existsSync(dbFile)) database = { copied: false, reason: `${dbFile} does not exist yet` };
  else {
    // Inside the instance: the same relative place, so the copied agento.yaml finds it.
    const rel = relative(paths.root, dbFile);
    const out = rel.startsWith('..') || isAbsolute(rel) ? join(target, 'data', 'agento.db') : join(target, rel);
    mkdirSync(dirname(out), { recursive: true });
    const source = new DatabaseSync(dbFile, { readOnly: true });
    try {
      await backup(source, out);
    } finally {
      source.close();
    }
    chmodSync(out, 0o600);
    database = { copied: true, file: out };
  }
  return { target, database, files };
}
