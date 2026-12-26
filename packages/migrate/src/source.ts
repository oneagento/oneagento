import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parse } from 'yaml';

/**
 * A Python AgentO instance on disk, opened read-only (ADR 0028 decision 8). Paths follow
 * Python's rules: a config.yaml value starting with `./` is relative to the instance root, and
 * a missing key takes the default the shipped config.yaml sets.
 */

export interface PythonPaths {
  root: string;
  engineDb: string;
  schedulerDb: string;
  sessionsDb: string;
  memoryDir: string;
  mediaDir: string;
  workspaceDir: string;
  /** P2P and team rosters: next to engine.db. */
  p2pKey: string;
  /** A2A only. */
  a2aKey: string;
  authDb: string;
  pairingDb: string;
  memoryBackend: string;
  /** Python's default user id (`engine.default_user_id`). */
  defaultUser: string;
  /** `summarizer.keep_recent_messages` (Python's default 6): the kept part of an old compaction. */
  keepRecent: number;
}

export type PathOverrides = Partial<Pick<PythonPaths, 'engineDb' | 'schedulerDb' | 'sessionsDb' | 'memoryDir'>>;

type Row = Record<string, unknown>;

const at = (o: unknown, path: string): unknown => path.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Row)[k] : undefined), o);

export function pythonPaths(rootDir: string, overrides: PathOverrides = {}): PythonPaths {
  const root = resolve(rootDir);
  let config: unknown = {};
  const file = join(root, 'config.yaml');
  if (existsSync(file)) {
    try {
      config = parse(readFileSync(file, 'utf8')) ?? {};
    } catch {
      config = {};
    }
  }
  const path = (key: string, fallback: string): string => {
    const v = at(config, key);
    if (typeof v !== 'string' || !v.trim()) return fallback;
    return isAbsolute(v) ? v : resolve(root, v);
  };
  const memoryDir = overrides.memoryDir ?? path('memory.memory_dir', join(root, 'memory'));
  const engineDb = overrides.engineDb ?? path('engine.db_path', join(root, 'memory', 'session_db', 'engine.db'));
  const userId = at(config, 'engine.default_user_id');
  return {
    root,
    engineDb,
    // With the key missing, Python resolves it against memory_dir; the shipped config sets ./session_db/scheduler.db.
    schedulerDb: overrides.schedulerDb ?? (typeof at(config, 'scheduler.db_path') === 'string' ? path('scheduler.db_path', '') : join(memoryDir, 'session_db', 'scheduler.db')),
    sessionsDb: overrides.sessionsDb ?? join(root, 'session_db', 'sessions.db'),
    memoryDir,
    mediaDir: path('media.storage_dir', join(root, 'workspace', 'media')),
    workspaceDir: join(root, 'workspace'),
    p2pKey: join(dirname(engineDb), 'agent_key.pem'),
    a2aKey: join(root, 'state', 'agent_key.pem'),
    authDb: join(root, 'state', 'auth.db'),
    pairingDb: join(root, 'state', 'pairing.db'),
    memoryBackend: typeof at(config, 'memory.backend') === 'string' ? (at(config, 'memory.backend') as string) : 'rag',
    defaultUser: typeof userId === 'string' && userId.trim() ? userId.trim() : 'default_user',
    keepRecent: Number.isInteger(at(config, 'summarizer.keep_recent_messages')) ? (at(config, 'summarizer.keep_recent_messages') as number) : 6,
  };
}

/** A Python SQLite database, read-only. Missing tables read as empty. */
export class PyDb {
  readonly path: string;
  private readonly db: DatabaseSync;

  private constructor(path: string, db: DatabaseSync) {
    this.path = path;
    this.db = db;
  }

  static open(path: string): PyDb | undefined {
    if (!existsSync(path)) return undefined;
    return new PyDb(path, new DatabaseSync(path, { readOnly: true }));
  }

  hasTable(name: string): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name) !== undefined;
  }

  columns(table: string): Set<string> {
    if (!this.hasTable(table)) return new Set();
    return new Set((this.db.prepare(`PRAGMA table_info("${table.replace(/"/g, '')}")`).all() as Row[]).map((r) => String(r.name)));
  }

  /** Rows read so far (the report marks an opened file that held nothing). */
  rowsRead = 0;

  all<T = Row>(sql: string, ...params: (string | number | null)[]): T[] {
    const rows = this.db.prepare(sql).all(...params) as T[];
    this.rowsRead += rows.length;
    return rows;
  }

  /** Every row of a table (empty when the table does not exist). */
  rows<T = Row>(table: string, order = ''): T[] {
    if (!this.hasTable(table)) return [];
    return this.all<T>(`SELECT * FROM "${table}"${order ? ` ORDER BY ${order}` : ''}`);
  }

  close(): void {
    this.db.close();
  }
}
