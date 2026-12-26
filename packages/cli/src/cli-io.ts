import { createInterface } from 'node:readline';
import { createApp } from './app.ts';
import type { App } from './app.ts';
import type { RunMode } from './instance.ts';

/** Exit codes: 0 ok · 1 usage or config error · 2 could not start · 130 interrupted. */
export const EXIT = { ok: 0, usage: 1, fatal: 2, interrupted: 130 } as const;

export interface Io {
  out(text: string): void;
  err(text: string): void;
  env: Record<string, string | undefined>;
  cwd: string;
  /** Resolves when the process should shut down; value is the signal name. Tests inject this. */
  untilSignal?: () => Promise<'SIGINT' | 'SIGTERM'>;
  /** Prints without a newline. Default: stdout. */
  write?(text: string): void;
  /** Typed input for `agento chat`. Default: stdin. */
  lines?: AsyncIterator<string>;
}

export const defaultIo = (): Io => ({
  out: (t) => void process.stdout.write(`${t}\n`),
  err: (t) => void process.stderr.write(`${t}\n`),
  env: process.env,
  cwd: process.cwd(),
});

export async function withApp<T>(root: string, mode: RunMode, io: Io, fn: (app: App) => Promise<T> | T): Promise<T> {
  const app = await createApp({ root, mode, env: io.env, listen: false, logSink: () => undefined });
  try {
    // One-shot commands load plugins and run their config checks, but start nothing.
    await app.check();
    return await fn(app);
  } finally {
    await app.stop();
  }
}

/** Hands typed lines to `use` and lets go of the keyboard afterwards; a held stdin would keep the process alive. */
export async function withLines<T>(io: Io, use: (lines: AsyncIterator<string>) => Promise<T>): Promise<T> {
  if (io.lines) return use(io.lines);
  const typed = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    return await use(typed[Symbol.asyncIterator]());
  } finally {
    typed.close();
    process.stdin.destroy();
  }
}

export function untilProcessSignal(): Promise<'SIGINT' | 'SIGTERM'> {
  return new Promise((resolve) => {
    process.once('SIGINT', () => resolve('SIGINT'));
    process.once('SIGTERM', () => resolve('SIGTERM'));
  });
}

export function usage(io: Io, form: string): number {
  io.err(`Usage: agento ${form}`);
  return EXIT.usage;
}
