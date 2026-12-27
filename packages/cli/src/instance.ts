import { randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tokenKeyPath } from '@oneagento/a2a';
import { agentKeyPath } from '@oneagento/network';

export type RunMode = 'desktop' | 'server';

export interface InstancePaths {
  root: string;
  configFile: string;
  profilesDir: string;
  agentsDir: string;
  skillsDir: string;
  dataDir: string;
  stateDir: string;
  logsDir: string;
  secretsFile: string;
  adminTokenFile: string;
  lockFile: string;
  /** An empty database that the running process keeps locked. */
  lockDbFile: string;
  /** The agent identity key (D-KEY): P2P, rosters, A2A signatures and the team CLI all use this one (SEC-V31). */
  agentKeyFile: string;
  /** The A2A token signing key, never published (ADR 0018 §7). */
  a2aTokenKeyFile: string;
}

export function pathsFor(root: string): InstancePaths {
  const r = resolve(root);
  return {
    root: r,
    configFile: join(r, 'agento.yaml'),
    profilesDir: join(r, 'profiles'),
    agentsDir: join(r, 'agents'),
    skillsDir: join(r, 'skills'),
    dataDir: join(r, 'data'),
    stateDir: join(r, 'state'),
    logsDir: join(r, 'logs'),
    secretsFile: join(r, 'secrets.env'),
    adminTokenFile: join(r, 'state', 'admin-token'),
    lockFile: join(r, 'state', 'instance.lock'),
    lockDbFile: join(r, 'state', 'instance.flock'),
    // From the features' own helpers, so there is one definition of each path (SEC-V31, spec 09 D18).
    agentKeyFile: agentKeyPath(r),
    a2aTokenKeyFile: tokenKeyPath(r),
  };
}

export function globalDir(env: Record<string, string | undefined> = process.env): string {
  if (platform() === 'darwin') return join(homedir(), 'Library', 'Application Support', 'agento');
  if (platform() === 'win32') return join(env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'agento');
  return join(env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'agento');
}

export function resolveMode(flag: string | undefined, env: Record<string, string | undefined>): RunMode {
  const raw = flag ?? env.AGENTO_MODE;
  return raw === 'server' ? 'server' : 'desktop';
}

/**
 * Where this instance lives, first match wins:
 * `--home` → `AGENTO_HOME` → nearest `.agento` folder walking up from the working directory
 * → `/data` in server mode, or the per-user application-data folder on a desktop.
 */
export function resolveInstanceRoot(opts: { home?: string; env?: Record<string, string | undefined>; cwd?: string; mode?: RunMode }): {
  root: string;
  source: 'flag' | 'env' | 'project' | 'server-default' | 'global';
} {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  if (opts.home) return { root: resolve(cwd, opts.home), source: 'flag' };
  if (env.AGENTO_HOME) return { root: resolve(cwd, env.AGENTO_HOME), source: 'env' };
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.agento'))) return { root: join(dir, '.agento'), source: 'project' };
    if (dirname(dir) === dir) break;
  }
  if (opts.mode === 'server') return { root: '/data', source: 'server-default' };
  return { root: globalDir(env), source: 'global' };
}

/** The instance folder cannot be used. The message is for the person who has to put it right. */
export class InstanceFolderError extends Error {
  constructor(dir: string, code: string) {
    const uid = process.getuid?.();
    super(`cannot write to ${dir} (${code}). The user that runs agento${uid === undefined ? '' : ` (uid ${uid})`} needs to own the instance folder.${
      uid === undefined ? '' : ` For a folder mounted into a container: \`chown -R ${uid} <folder>\` on the host, or use a Docker volume.`}`);
    this.name = 'InstanceFolderError';
  }
}

/** Creates the folders an instance needs. Safe to call on every start. */
export function ensureLayout(paths: InstancePaths): void {
  for (const dir of [paths.root, paths.profilesDir, paths.agentsDir, paths.skillsDir, paths.dataDir, paths.stateDir, paths.logsDir]) {
    try {
      mkdirSync(dir, { recursive: true });
      // Texts and settings may be mounted read-only; the agent itself writes to these three.
      accessSync(dir, [paths.dataDir, paths.stateDir, paths.logsDir].includes(dir) ? constants.R_OK | constants.W_OK : constants.R_OK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (['EACCES', 'EPERM', 'EROFS'].includes(code)) throw new InstanceFolderError(existsSync(dir) ? dir : dirname(dir), code);
      throw err;
    }
  }
  try {
    chmodSync(paths.stateDir, 0o700);
  } catch {
    // best effort
  }
}

/** Returns the admin token, generating it on first use. The file is readable by the owner only. */
export function ensureAdminToken(paths: InstancePaths): { token: string; created: boolean } {
  if (existsSync(paths.adminTokenFile)) {
    const existing = readFileSync(paths.adminTokenFile, 'utf8').trim();
    if (existing) return { token: existing, created: false };
  }
  mkdirSync(paths.stateDir, { recursive: true });
  const token = `agt_${randomBytes(32).toString('base64url')}`;
  writeFileSync(paths.adminTokenFile, `${token}\n`, { mode: 0o600 });
  return { token, created: true };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class InstanceLockedError extends Error {
  readonly pid: number;
  constructor(pid: number, root: string) {
    super(`another agento process${pid ? ` (pid ${pid})` : ''} is already running on ${root}`);
    this.name = 'InstanceLockedError';
    this.pid = pid;
  }
}

/** The locks this process holds: a handle nobody keeps is closed by the garbage collector, and its lock with it. */
const held = new Set<DatabaseSync>();

/** SQLite's "database is locked". */
const SQLITE_BUSY = 5;

/**
 * Takes a lock that the operating system holds for as long as this process lives, through an empty
 * SQLite file: it also counts between containers that share the folder, where process ids say
 * nothing, and a crash leaves none behind. `undefined`: somebody has it. Throws where the file
 * system has no locks.
 */
function osLock(file: string, waitMs: number): (() => void) | undefined {
  const db = new DatabaseSync(file, { timeout: waitMs });
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch (err) {
    db.close();
    if ((err as { errcode?: number }).errcode === SQLITE_BUSY) return undefined;
    throw err;
  }
  held.add(db);
  return () => {
    if (held.delete(db)) db.close();
  };
}

const pidIn = (file: string): number => {
  const pid = Number(readIfExists(file)?.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : 0;
};

/**
 * One running process per instance directory. What a process that no longer exists left behind is
 * taken over. The lock file says who holds it; where the file system has no locks, its process id
 * is all there is to go by.
 */
export function acquireLock(paths: InstancePaths, pid: number = process.pid): () => void {
  mkdirSync(paths.stateDir, { recursive: true });
  let unlock: (() => void) | undefined;
  try {
    // The wait lets `lockHolder` in another process finish looking.
    unlock = osLock(paths.lockDbFile, 250);
    if (!unlock) throw new InstanceLockedError(pidIn(paths.lockFile), paths.root);
  } catch (err) {
    if (err instanceof InstanceLockedError) throw err;
    const holder = pidIn(paths.lockFile);
    if (holder && holder !== pid && alive(holder)) throw new InstanceLockedError(holder, paths.root);
  }
  writeFileSync(paths.lockFile, String(pid));
  return () => {
    if (pidIn(paths.lockFile) === pid) rmSync(paths.lockFile, { force: true });
    unlock?.();
  };
}

/** The process id of the agent running on this instance, in this container or another; undefined when none is. */
export function lockHolder(paths: InstancePaths): number | undefined {
  const pid = pidIn(paths.lockFile);
  if (!pid) return undefined;
  try {
    const free = osLock(paths.lockDbFile, 0);
    free?.();
    return free ? undefined : pid;
  } catch {
    return pid !== process.pid && alive(pid) ? pid : undefined;
  }
}

export function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
