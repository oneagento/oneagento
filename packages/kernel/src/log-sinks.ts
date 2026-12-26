import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import type { LogRecord } from './logger.ts';

export type LogSink = (record: LogRecord) => void;

/** One JSON object per line, UTC ISO timestamp. For containers and log shippers. */
export function jsonSink(write: (line: string) => void = (l) => void process.stdout.write(l)): LogSink {
  return (r) => {
    const { time, level, msg, ...rest } = r;
    write(`${JSON.stringify({ time: new Date(time).toISOString(), level, msg, ...rest })}\n`);
  };
}

const COLORS: Record<string, string> = { debug: '\x1b[90m', info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m' };

/**
 * Whether terminal output may be coloured (spec 01 #30): never when `NO_COLOR` is set
 * (no-color.org), when the stream is not a terminal, or on a dumb terminal; `FORCE_COLOR` wins.
 */
export function colorWanted(env: Record<string, string | undefined>, isTTY: boolean | undefined): boolean {
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0') return true;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  return isTTY === true && env.TERM !== 'dumb';
}

/** Human-readable lines for a terminal. */
export function prettySink(write: (line: string) => void = (l) => void process.stderr.write(l), color = true): LogSink {
  return (r) => {
    const { time, level, msg, ...rest } = r;
    const clock = new Date(time).toISOString().slice(11, 19);
    const scope = [rest.subsystem, rest.plugin, rest.service].filter(Boolean).join('/');
    const extra = Object.entries(rest)
      .filter(([k]) => !['subsystem', 'plugin', 'service'].includes(k))
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' ');
    const tag = color ? `${COLORS[level] ?? ''}${level.toUpperCase().padEnd(5)}\x1b[0m` : level.toUpperCase().padEnd(5);
    write(`${clock} ${tag} ${scope ? `[${scope}] ` : ''}${msg}${extra ? ` ${color ? '\x1b[90m' : ''}${extra}${color ? '\x1b[0m' : ''}` : ''}\n`);
  };
}

export interface FileSinkOptions {
  path: string;
  maxSizeBytes?: number;
  maxFiles?: number;
  /** Rotated files older than this are deleted. */
  retentionDays?: number;
  now?: () => number;
}

/** Best-effort chmod: some filesystems have no POSIX modes. */
export function ownerOnly(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // not supported here
  }
}

/** JSON lines to a file, rotated by size: `app.log` → `app.log.1` → … */
export function fileSink(opts: FileSinkOptions): LogSink {
  const maxSize = opts.maxSizeBytes ?? 10 * 1024 * 1024;
  const maxFiles = opts.maxFiles ?? 5;
  const now = opts.now ?? Date.now;
  // Logs hold conversation content: owner-only folder and files.
  mkdirSync(dirname(opts.path), { recursive: true, mode: 0o700 });
  let size = existsSync(opts.path) ? statSync(opts.path).size : 0;
  // A folder or file left by an older version, at the default umask.
  ownerOnly(dirname(opts.path), 0o700);
  if (size) ownerOnly(opts.path, 0o600);

  const rotate = () => {
    for (let i = maxFiles - 1; i >= 1; i--) {
      const from = `${opts.path}.${i}`;
      if (!existsSync(from)) continue;
      if (i === maxFiles - 1) rmSync(from, { force: true });
      else renameSync(from, `${opts.path}.${i + 1}`);
    }
    if (maxFiles > 1) renameSync(opts.path, `${opts.path}.1`);
    else rmSync(opts.path, { force: true });
    size = 0;
    if (opts.retentionDays) {
      const cutoff = now() - opts.retentionDays * 86_400_000;
      for (const name of readdirSync(dirname(opts.path))) {
        if (!name.startsWith(`${basename(opts.path)}.`)) continue;
        const file = join(dirname(opts.path), name);
        if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
      }
    }
  };

  const toLine = jsonLine;
  return (r) => {
    const line = toLine(r);
    if (size > 0 && size + line.length > maxSize) rotate();
    appendFileSync(opts.path, line, { mode: 0o600 });
    size += line.length;
  };
}

export interface SweepOptions {
  retentionDays: number;
  now?: () => number;
  /** Folders (by name, directly under `dir`) another owner prunes, e.g. `sessions`. */
  skip?: readonly string[];
}

/**
 * Time-based retention for a logs folder (spec 01 #2, 03 D3): deletes rotated files (`x.log.3`)
 * in `dir` and every file in its sub-folders (debug captures in `llm/`, …) last written before
 * the cutoff. Files still being appended to at the top level are kept. Returns how many went.
 */
export function sweepLogs(dir: string, opts: SweepOptions): number {
  if (!(opts.retentionDays > 0)) return 0;
  const cutoff = (opts.now ?? Date.now)() - opts.retentionDays * 86_400_000;
  let removed = 0;
  const walk = (folder: string, top: boolean) => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const path = join(folder, e.name);
      if (e.isDirectory()) {
        if (!(top && opts.skip?.includes(e.name))) walk(path, false);
        continue;
      }
      if (!e.isFile() || (top && !/\.\d+$/.test(e.name))) continue;
      try {
        if (statSync(path).mtimeMs < cutoff) {
          rmSync(path, { force: true });
          removed++;
        }
      } catch {
        // gone already, or not ours to remove
      }
    }
  };
  walk(dir, true);
  return removed;
}

function jsonLine(r: LogRecord): string {
  const { time, level, msg, ...rest } = r;
  return `${JSON.stringify({ time: new Date(time).toISOString(), level, msg, ...rest })}\n`;
}

/** Sends each record to every sink; a failing sink never breaks logging. */
export function teeSink(...sinks: LogSink[]): LogSink {
  return (r) => {
    for (const s of sinks) {
      try {
        s(r);
      } catch {
        // logging must never throw
      }
    }
  };
}

/** Applies a transformation (e.g. secret redaction) before a sink sees the record. */
export function mapSink(transform: (record: LogRecord) => LogRecord, sink: LogSink): LogSink {
  return (r) => sink(transform(r));
}

/** Keeps the most recent records in memory, for a `/logs` endpoint or a TUI pane. */
export function ringSink(capacity = 1000): { sink: LogSink; records: () => LogRecord[] } {
  const buffer: LogRecord[] = [];
  return {
    sink: (r) => {
      buffer.push(r);
      if (buffer.length > capacity) buffer.shift();
    },
    records: () => [...buffer],
  };
}
