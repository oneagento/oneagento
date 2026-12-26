import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Kysely, PostgresAdapter, SqliteDialect } from 'kysely';
import type { SqliteDatabase, SqliteStatement } from 'kysely';
import type { Database } from './schema.ts';
import { PostgresSchemaPlugin, postgresDialect } from './postgres.ts';

function bindable(value: unknown): null | number | bigint | string | Uint8Array {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string' || value instanceof Uint8Array) return value;
  if (value instanceof Date) return value.getTime();
  return JSON.stringify(value);
}

/** Presents Node's built-in SQLite as the small interface Kysely's SQLite dialect expects. */
function adapt(db: DatabaseSync): SqliteDatabase {
  return {
    close: () => db.close(),
    prepare: (sql: string): SqliteStatement => {
      const stmt = db.prepare(sql);
      return {
        reader: stmt.columns().length > 0,
        all: (params) => stmt.all(...params.map(bindable)),
        run: (params) => stmt.run(...params.map(bindable)),
        iterate: (params) => stmt.iterate(...params.map(bindable)) as IterableIterator<unknown>,
      };
    },
  };
}

export interface OpenOptions {
  /** `sqlite:<path>`, `sqlite::memory:` or `postgres://…`. Relative paths resolve against `baseDir`. */
  dsn: string;
  baseDir?: string;
  /** Postgres pool size (default 10). */
  poolMax?: number;
}

export type Db = Kysely<Database>;

export class UnsupportedDsnError extends Error {
  constructor(dsn: string) {
    super(`unsupported storage.dsn '${dsn.split(':')[0]}:…' — use sqlite:<path> or postgres://user@host/db`);
    this.name = 'UnsupportedDsnError';
  }
}

export type Dialect = 'sqlite' | 'postgres';

/** Which database a handle (or a transaction on it) talks to; raw SQL that differs branches on it. */
export function dialectOf(db: Db): Dialect {
  return db.getExecutor().adapter instanceof PostgresAdapter ? 'postgres' : 'sqlite';
}

export const isPostgresDsn = (dsn: string): boolean => /^postgres(ql)?:\/\//.test(dsn);

export function openDb(opts: OpenOptions): Db {
  if (isPostgresDsn(opts.dsn)) {
    const { dialect } = postgresDialect(opts.dsn, opts.poolMax !== undefined ? { max: opts.poolMax } : {});
    return new Kysely<Database>({ dialect, plugins: [new PostgresSchemaPlugin()] });
  }
  if (!opts.dsn.startsWith('sqlite:')) throw new UnsupportedDsnError(opts.dsn);
  let file = opts.dsn.slice('sqlite:'.length);
  if (file !== ':memory:') {
    if (!isAbsolute(file)) file = resolve(opts.baseDir ?? process.cwd(), file);
    mkdirSync(dirname(file), { recursive: true });
  }
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA foreign_keys = ON');
  if (file !== ':memory:') {
    raw.exec('PRAGMA journal_mode = WAL');
    raw.exec('PRAGMA synchronous = NORMAL');
    raw.exec('PRAGMA busy_timeout = 5000');
  }
  return new Kysely<Database>({ dialect: new SqliteDialect({ database: adapt(raw) }) });
}
