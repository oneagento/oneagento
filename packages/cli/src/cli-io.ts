import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { isatty } from 'node:tty';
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
  untilSignal?: () => Promise<'SIGINT' | 'SIGTERM' | 'SIGHUP'>;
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

/**
 * A secret from the keyboard, not shown while typed, or the first line of a pipe. Never from the
 * command line, where it would stay in the shell history and the process list. Empty = none given.
 */
export async function readSecret(io: Io, prompt: string): Promise<string> {
  if (io.lines || !process.stdin.isTTY) return String((await withLines(io, (lines) => lines.next())).value ?? '').trim();
  process.stderr.write(prompt);
  const hidden = createInterface({ input: process.stdin, output: new Writable({ write: (_chunk, _enc, done) => done() }), terminal: true, historySize: 0 });
  try {
    return await new Promise<string>((resolve) => {
      hidden.once('line', (line) => resolve(line.trim()));
      hidden.once('SIGINT', () => resolve(''));
      hidden.once('close', () => resolve(''));
    });
  } finally {
    hidden.close();
    process.stdin.destroy();
    process.stderr.write('\n');
  }
}

/** Asks one question after the other. */
export interface Prompter {
  /** What was typed, trimmed; undefined when the person stopped (Ctrl+C, end of input). `hidden`: not shown while typed. */
  ask(question: string, opts?: { hidden?: boolean }): Promise<string | undefined>;
}

/** Whether there is someone to answer questions. */
export const interactive = (io: Io): boolean => Boolean(io.lines) || (process.stdin.isTTY === true && process.stdout.isTTY === true);

/** Runs a dialogue at the keyboard. Afterwards the keyboard is free for the next reader; `letGoOfKeyboard` ends that. */
export async function withPrompter<T>(io: Io, use: (p: Prompter) => Promise<T>): Promise<T> {
  const { lines } = io;
  if (lines) {
    return use({
      ask: async (question) => {
        io.write?.(question);
        const { value, done } = await lines.next();
        return done ? undefined : String(value).trim();
      },
    });
  }
  let muted = false;
  const output = new Writable({ write: (chunk, _enc, done) => (muted || process.stdout.write(chunk), done()) });
  const keys = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  let stopped = false;
  let answer: ((line: string | undefined) => void) | undefined;
  const stop = () => {
    stopped = true;
    answer?.(undefined);
  };
  keys.on('line', (line) => answer?.(line.trim())).on('SIGINT', stop).on('close', stop);
  try {
    return await use({
      ask: async (question, opts = {}) => {
        if (stopped) return undefined;
        // Only the last line is the prompt; readline would draw the others again with every key.
        const cut = question.lastIndexOf('\n') + 1;
        process.stdout.write(question.slice(0, cut));
        keys.setPrompt(question.slice(cut));
        keys.prompt();
        muted = opts.hidden === true;
        const line = await new Promise<string | undefined>((resolve) => (answer = resolve));
        answer = undefined;
        if (muted || line === undefined) process.stdout.write('\n');
        muted = false;
        return line;
      },
    });
  } finally {
    keys.close();
  }
}

/** A held keyboard would keep the process alive. */
export function letGoOfKeyboard(io: Io): void {
  if (!io.lines) process.stdin.destroy();
}

/**
 * Resolves when the process is asked to stop. SIGHUP has two meanings: a service gets it to read its
 * settings again (`again`); a program that writes to a terminal gets it when the window is closed, and
 * stops. (Whether the window is gone cannot be asked: macOS still calls it a terminal.)
 */
export function untilProcessSignal(again: () => void): Promise<'SIGINT' | 'SIGTERM' | 'SIGHUP'> {
  // On Windows it only ever means that the window was closed.
  const window = process.platform === 'win32' || isatty(1);
  return new Promise((resolve) => {
    process.once('SIGINT', () => resolve('SIGINT'));
    process.once('SIGTERM', () => resolve('SIGTERM'));
    process.on('SIGHUP', () => (window ? resolve('SIGHUP') : again()));
  });
}

export function usage(io: Io, form: string): number {
  io.err(`Usage: agento ${form}`);
  return EXIT.usage;
}
