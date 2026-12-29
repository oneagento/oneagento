import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { withLines } from './cli-io.ts';
import type { Io } from './cli-io.ts';
import type { ChatIo } from './chat.ts';

/** What the person can do while the agent works. */
export interface WhileWorking {
  /** Escape, or the first Ctrl+C. */
  stop(): void;
  /** Ctrl+C again: they want out, whatever the agent does. */
  leave(): void;
  /** A line typed meanwhile. */
  line(text: string): void;
}

export interface Keyboard {
  /** The next line, trimmed. Undefined: Ctrl+C, Ctrl+D, and with `question` also Escape. `question`: what was being typed is put aside, so it is not taken for the answer. */
  ask(prompt: string, opts?: { question?: boolean }): Promise<string | undefined>;
  /** Listens while the agent works, until the returned function is called. */
  during(work: WhileWorking): () => void;
}

/** The terminal, as much of it as the keyboard needs. Tests bring their own. */
export interface Terminal {
  input: NodeJS.ReadableStream;
  write(text: string): void;
  columns?: () => number | undefined;
}

/** How long the output has to be quiet before the prompt is shown again below it. */
const REDRAW_MS = 60;

/**
 * Reads keys all the time, so that an answer can be stopped while it is being written. What is
 * typed meanwhile is not shown in the middle of the answer: it is there at the next prompt.
 */
export function openKeyboard(term: Terminal): { keyboard: Keyboard; out(text: string): void; write(text: string): void; close(): void } {
  let muted = true;
  const output = new Writable({ write: (chunk, _enc, done) => (muted || term.write(String(chunk)), done()) });
  Object.defineProperty(output, 'columns', { get: () => term.columns?.() });
  const keys = createInterface({ input: term.input, output, terminal: true, historySize: 100 });
  let answer: ((line: string | undefined) => void) | undefined;
  let question = false;
  let working: WhileWorking | undefined;
  let stopped = false;
  let ended = false;
  let redraw: NodeJS.Timeout | undefined;

  const give = (line: string | undefined) => {
    const a = answer;
    answer = undefined;
    clearTimeout(redraw);
    if (line === undefined && a) term.write('\n');
    muted = true;
    a?.(line);
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    working?.stop();
  };
  const onKey = (_text: unknown, key?: { name?: string }) => {
    if (key?.name !== 'escape') return;
    if (!answer) stop();
    else if (question) give(undefined);
  };
  term.input.on('keypress', onKey);
  keys.on('line', (line) => (answer ? give(line.trim()) : working?.line(line.trim())));
  keys.on('SIGINT', () => {
    if (answer) give(undefined);
    else if (stopped) working?.leave();
    else stop();
  });
  keys.on('close', () => {
    ended = true;
    if (answer) give(undefined);
    else working?.leave();
  });

  /** Prints above the prompt, if one is shown, and shows it again once the output rests at the start of a line. */
  const print = (text: string) => {
    if (answer) {
      if (!muted) {
        const { rows } = keys.getCursorPos();
        term.write(`${rows ? `\x1b[${rows}A` : ''}\r\x1b[J`);
        muted = true;
      }
      clearTimeout(redraw);
      if (text.endsWith('\n')) {
        redraw = setTimeout(() => {
          muted = false;
          keys.prompt(true);
        }, REDRAW_MS);
      }
    }
    term.write(text);
  };

  return {
    out: (text) => print(`${text}\n`),
    write: print,
    close: () => {
      clearTimeout(redraw);
      term.input.off('keypress', onKey);
      working = undefined;
      keys.close();
    },
    keyboard: {
      async ask(prompt, opts = {}) {
        if (ended) return undefined;
        // Only the last line is the prompt; readline would draw the others again with every key.
        const cut = prompt.lastIndexOf('\n') + 1;
        term.write(prompt.slice(0, cut));
        let draft = '';
        if (opts.question && keys.line) {
          draft = keys.line;
          keys.write(null, { ctrl: true, name: 'e' });
          keys.write(null, { ctrl: true, name: 'u' });
        }
        question = opts.question === true;
        const line = new Promise<string | undefined>((resolve) => (answer = resolve));
        muted = false;
        keys.setPrompt(prompt.slice(cut));
        keys.prompt(true);
        const given = await line;
        if (draft && !ended) keys.write(draft);
        return given;
      },
      during(work) {
        working = work;
        stopped = false;
        return () => (working = undefined);
      },
    },
  };
}

/** Runs a chat with the terminal it has: a keyboard, or lines from a pipe. */
export async function withChatIo<T>(io: Io, use: (chat: ChatIo) => Promise<T>): Promise<T> {
  const write = io.write ?? ((t: string) => void process.stdout.write(t));
  if (io.lines || !process.stdin.isTTY || !process.stdout.isTTY) return withLines(io, (lines) => use({ out: io.out, write, lines }));
  const term = openKeyboard({ input: process.stdin, write, columns: () => process.stdout.columns });
  try {
    return await use(term);
  } finally {
    term.close();
    process.stdin.destroy();
  }
}
