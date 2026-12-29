import { AUTH } from '@oneagento/auth';
import type { EngineEvent, EventPayload, Principal } from '@oneagento/contracts';
import { APPROVALS, ENGINE, EVENT_BUS, HUB, replyFiles } from '@oneagento/engine';
import type { ApprovalDecision, ReplyFile } from '@oneagento/engine';
import { MEDIA, PENDING_CALLS } from '@oneagento/store';
import { NOTIFICATIONS } from '@oneagento/triggers';
import type { App } from './app.ts';
import type { Keyboard } from './keyboard.ts';

export interface ChatIo {
  /** Prints a full line. */
  out(text: string): void;
  /** Prints text without a newline (streamed model output). */
  write(text: string): void;
  /** What is typed, one line at a time, when it comes from a pipe. */
  lines?: AsyncIterator<string>;
  /** Someone at a terminal: they can also type, and stop the agent, while it works. */
  keyboard?: Keyboard;
}

/** How many missed alerts a chat starts with. */
const MISSED_SHOWN = 5;

/** An alert as a line; `dated`: with when it was raised, on this computer's clock. */
export function alertLine(a: ChatAlert, dated = false): string {
  const mark = a.level === 'info' ? '🔔' : a.level === 'warning' ? '⚠️ ' : '🚨';
  const when = dated ? `${new Date(a.createdAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}: ` : '';
  return `${mark} ${when}${a.text}`;
}

/** The person at the keyboard of the machine the agent runs on. */
export function localOperator(app: App): Principal {
  return app.kernel.services.get(AUTH).console();
}

function brief(value: unknown, limit = 100): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** A file of a reply, as a line: a terminal cannot show it, so it says where it is. */
export function fileLine(file: ReplyFile, path?: string): string {
  const what = `File: ${file.filename} (${file.mime}${file.size !== undefined ? `, ${file.size} bytes` : ''})`;
  return path ? `${what}: ${path}` : `${what}, id ${file.mediaId}`;
}

/** Runs one message to completion and prints the answer. Exit code 0 only if it succeeded. */
export async function runTask(app: App, text: string, io: Pick<ChatIo, 'out'>): Promise<number> {
  const services = app.kernel.services;
  // Watch from the start: a background call can finish while the first reply is printed.
  const later: EngineEvent[] = [];
  let sessionId: string | undefined;
  const unsubscribe = services.get(EVENT_BUS).subscribeAll((e) => void later.push(e));
  try {
    const reply = await services.get(ENGINE).ask({ surface: 'cli', principal: localOperator(app), content: [{ type: 'text', text }] });
    sessionId = reply.sessionId;
    const code = printTaskReply(reply, io, await localPaths(app, reply.files));
    if (code !== 0) return code;
    return await awaitBackground(app, sessionId, later, io);
  } finally {
    unsubscribe();
  }
}

async function localPaths(app: App, files: readonly ReplyFile[] | undefined): Promise<Map<string, string>> {
  const media = app.kernel.services.tryGet(MEDIA);
  const paths = new Map<string, string>();
  for (const f of files ?? []) {
    const path = await media?.localPath(f.mediaId);
    if (path) paths.set(f.mediaId, path);
  }
  return paths;
}

/**
 * A tool still working in the background (a video being made) finishes after the reply. A task
 * run would otherwise exit and the result would reach nobody, so it waits for it, prints the
 * agent's follow-up and its files, and only then exits.
 */
async function awaitBackground(app: App, sessionId: string, events: EngineEvent[], io: Pick<ChatIo, 'out'>): Promise<number> {
  const services = app.kernel.services;
  const pending = services.tryGet(PENDING_CALLS);
  if (!pending) return 0;
  const waiting = async () => (await pending.waiting({ sessionId })).filter((p) => !p.suspend);
  const first = await waiting();
  if (first.length === 0) return 0;
  const deadline = Math.max(...first.map((p) => p.expiresAt ?? Date.now() + 3_600_000)) + 60_000;
  io.out(`(waiting for ${[...new Set(first.map((p) => p.tool))].join(', ')} to finish…)`);
  const start = events.length;
  while ((await waiting()).length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
  if ((await waiting()).length > 0) {
    io.out('Stopped waiting: it has not finished. It carries on when the agent next runs; see `agento chat`.');
    return 1;
  }
  await services.get(HUB).idle(sessionId);
  const mine = events.slice(start).filter((e) => e.sessionId === sessionId);
  const end = mine.findLast((e) => e.type === 'turn.completed' || e.type === 'turn.failed');
  const files = replyFiles(mine);
  return printTaskReply(end?.type === 'turn.failed' ? { status: 'error', text: end.payload.message } : { status: 'ok', text: end?.type === 'turn.completed' ? end.payload.text : '', files }, io, await localPaths(app, files));
}

export function printTaskReply(reply: { status: string; text: string; files?: ReplyFile[] }, io: Pick<ChatIo, 'out'>, paths: ReadonlyMap<string, string> = new Map()): number {
  if (reply.status === 'ok') {
    io.out(reply.text);
    for (const f of reply.files ?? []) io.out(fileLine(f, paths.get(f.mediaId)));
    return 0;
  }
  if (reply.status === 'suspended') io.out(`${reply.text ? `${reply.text}\n` : ''}Stopped: a step needs your approval. Continue it with \`agento chat\`.`);
  else io.out(`Failed: ${reply.text || reply.status}`);
  return 1;
}

export type ChatAlert = Pick<EventPayload<'notification.created'>, 'id' | 'level' | 'text' | 'createdAt'>;

/** What the chat loop needs from an agent, whether it runs in this process or in another one. */
export interface ChatBackend {
  onEvent(listener: (event: EngineEvent) => void): () => void;
  send(text: string, sessionId?: string): Promise<{ sessionId: string }>;
  /** Resolves when the conversation has stopped working: finished, failed, or waiting for approval. */
  settled(sessionId: string): Promise<void>;
  approvals(sessionId: string): Promise<{ id: string; tool: string; preview: unknown }[]>;
  resolve(approvalId: string, decision: ApprovalDecision): Promise<void>;
  cancel(sessionId: string): Promise<boolean>;
  /** Where a file of a reply is on this machine, when the agent runs here. */
  filePath?(mediaId: string): Promise<string | undefined>;
  /** The person's alerts: those not read yet, oldest first, and how to mark one read. New ones arrive as `notification.created` events. */
  alerts?: { unread(limit: number): Promise<{ alerts: ChatAlert[]; more: number }>; seen(id: string): Promise<void> };
  /** Tells the agent which conversation this chat shows, so that it raises no alert for what the person sees anyway. */
  showing?(current: () => string | undefined): () => void;
  close?(): Promise<void>;
}

/** The agent inside this process. */
export function localBackend(app: App): ChatBackend {
  const services = app.kernel.services;
  const principal = localOperator(app);
  return {
    onEvent: (listener) => services.get(EVENT_BUS).subscribeAll((e) => {
      if (e.type !== 'notification.created' || e.payload.userId === principal.userId) listener(e);
    }),
    ...(services.has(NOTIFICATIONS) ? {
      alerts: {
        async unread(limit) {
          const { items, total } = await services.get(NOTIFICATIONS).list({ userId: principal.userId, status: 'unread', limit });
          return { alerts: items.reverse(), more: Math.max(0, total - limit) };
        },
        seen: async (id) => void (await services.get(NOTIFICATIONS).markRead(id)),
      },
    } : {}),
    showing: (current) => services.get(EVENT_BUS).addAudience((id) => id === current()),
    send: (text, sessionId) => services.get(ENGINE).send({ surface: 'cli', principal, content: [{ type: 'text', text }], ...(sessionId ? { target: { sessionId } } : {}) }),
    settled: (sessionId) => services.get(HUB).idle(sessionId),
    approvals: async (sessionId) => (await services.get(APPROVALS).list(principal, sessionId)).map((p) => ({ id: p.ref, tool: p.tool, preview: p.preview ?? p.args })),
    resolve: (approvalId, decision) => services.get(APPROVALS).resolve(approvalId, decision, principal),
    cancel: (sessionId) => services.get(HUB).requestCancel(sessionId),
    filePath: async (mediaId) => services.tryGet(MEDIA)?.localPath(mediaId),
  };
}

/**
 * Interactive chat in the terminal. Model output streams as it arrives; tool calls are
 * shown; steps that need approval ask before running.
 * Commands: /new (fresh conversation), /stop, /exit. At a terminal, Escape or Ctrl+C stops an answer.
 */
export async function runChat(target: App | ChatBackend, io: ChatIo): Promise<number> {
  const backend = 'kernel' in target ? localBackend(target) : target;
  let sessionId: string | undefined;
  let midLine = false;
  /** Files tools made for the person during the current reply; listed once it is done. */
  let files: ReplyFile[] = [];
  /** True while a typed message is being answered; a turn that ends otherwise was started by a background result. */
  let busy = false;
  const listFiles = async () => {
    const list = files;
    files = [];
    for (const f of list) io.out(fileLine(f, await backend.filePath?.(f.mediaId)));
  };

  const endLine = () => {
    if (midLine) io.write('\n');
    midLine = false;
  };
  const seen = (id: string) => void backend.alerts?.seen(id).catch(() => undefined);
  const show = (e: EngineEvent) => {
    if (e.type === 'notification.created') {
      endLine();
      io.out(alertLine(e.payload));
      return seen(e.payload.id);
    }
    if (e.sessionId !== sessionId) return;
    for (const f of replyFiles([e])) if (!files.some((x) => x.mediaId === f.mediaId)) files.push(f);
    if (e.type === 'text.delta') {
      io.write(e.payload.text);
      midLine = true;
    } else if (e.type === 'tool.call') {
      endLine();
      io.out(`  → ${e.payload.name} ${brief(e.payload.args)}`);
    } else if (e.type === 'tool.result' && e.payload.status !== 'pending') {
      const first = e.payload.content[0];
      io.out(`  ${e.payload.status === 'ok' ? '✓' : '✗'} ${brief(first?.type === 'text' ? first.text.split('\n')[0] : '')}`);
    } else if (e.type === 'tool.resumed') {
      // An error here is a refusal or the tool's own failure: its first line says which.
      const first = e.payload.content[0];
      const line = first?.type === 'text' ? first.text.trim().split('\n')[0] : '';
      io.out(e.payload.status === 'ok' ? `  ✓ ${e.payload.name} ran` : `  ✗ ${e.payload.name}${line ? `: ${brief(line)}` : ' did not run'}`);
    } else if (e.type === 'turn.retry') {
      endLine();
      io.out(e.payload.kind === 'fallback' ? `  (switching model: ${e.payload.detail ?? ''})` : `  (retrying after ${e.payload.kind}…)`);
    } else if (e.type === 'turn.failed') {
      endLine();
      io.out(`✗ ${e.payload.message}`);
    } else if (e.type === 'turn.cancelled') {
      endLine();
      io.out('(stopped)');
    } else if (e.type === 'turn.completed') {
      endLine();
      // A video finished in the background: its follow-up was shown, and so are its files, now.
      if (!busy && files.length) void listFiles();
    }
  };
  // Events of a brand-new conversation can arrive before its id is known here; they are shown once it is.
  let early: EngineEvent[] | undefined;
  const unsubscribe = backend.onEvent((e) => {
    if (early) early.push(e);
    else show(e);
  });

  const leave = backend.showing?.(() => sessionId);
  const { keyboard, lines } = io;
  const next = async (prompt: string, question = false): Promise<string | undefined> => {
    if (keyboard) return keyboard.ask(prompt, { question });
    io.write(prompt);
    const { value, done } = (await lines?.next()) ?? { value: undefined, done: true };
    return done ? undefined : String(value).trim();
  };
  /** Typed while the agent was working: sent, in order, once it is done. */
  const ahead: string[] = [];
  const stop = (id: string) => backend.cancel(id).catch(() => false);
  const isStop = (line: string | undefined) => line === '/stop' || line === '/cancel';

  try {
    io.out(`Type a message. ${keyboard ? 'Esc stops an answer, ' : ''}/new starts over, /exit quits.`);
    const missed = await backend.alerts?.unread(MISSED_SHOWN).catch(() => undefined);
    if (missed?.alerts.length) {
      io.out('\nWhile you were away:');
      for (const a of missed.alerts) {
        io.out(alertLine(a, true));
        seen(a.id);
      }
      if (missed.more) io.out(`  (and ${missed.more} older)`);
    }
    for (;;) {
      const typed = ahead.shift();
      if (typed) io.out(`\n> ${typed}`);
      const line = typed ?? (await next('\n> '));
      if (line === undefined || line === '/exit' || line === '/quit') break;
      if (line === '') continue;
      if (line === '/new') {
        sessionId = undefined;
        io.out('Started a new conversation.');
        continue;
      }
      if (isStop(line)) {
        io.out(sessionId && (await stop(sessionId)) ? 'Stopping…' : 'Nothing is running.');
        continue;
      }
      if (line.startsWith('/')) {
        io.out(`Unknown command ${line}. Commands: /new, /stop, /exit.`);
        continue;
      }

      early = [];
      busy = true;
      let stopping = false;
      let gone: () => void = () => undefined;
      const left = new Promise<'left'>((resolve) => (gone = () => resolve('left')));
      /** Asked for before the turn has begun, a stop finds nothing yet: it is asked again until the answer is over. */
      const stopNow = async () => {
        stopping = true;
        while (busy && !(sessionId && (await stop(sessionId)))) await new Promise((r) => setTimeout(r, 50));
      };
      const quiet = keyboard?.during({
        stop: () => void stopNow(),
        leave: () => gone(),
        line: (text) => {
          if (isStop(text)) void (stopping || stopNow());
          else if (text) ahead.push(text);
        },
      });
      try {
        sessionId = (await backend.send(line, sessionId)).sessionId;
      } catch (err) {
        io.out(`✗ ${err instanceof Error ? err.message : String(err)}`);
        busy = false;
        quiet?.();
        continue;
      } finally {
        const held = early;
        early = undefined;
        for (const e of held) show(e);
      }

      // The turn may stop for approvals several times before it finishes.
      let leaving = false;
      for (;;) {
        if ((await Promise.race([backend.settled(sessionId), left])) === 'left') {
          leaving = true;
          break;
        }
        const waiting = await backend.approvals(sessionId);
        if (waiting.length === 0) break;
        let answered = true;
        for (const request of waiting) {
          endLine();
          io.out(`The agent wants to run ${request.tool}:\n  ${brief(request.preview, 400)}`);
          const answer = (await next('Allow? [y] once  [s] for this conversation  [n] no: ', true))?.toLowerCase();
          if (answer === undefined || isStop(answer)) {
            // At a terminal, leaving the question open would leave the conversation stuck on it: nothing runs, and it goes on from here.
            answered = (keyboard !== undefined || answer !== undefined) && (await stop(sessionId));
            break;
          }
          await backend.resolve(request.id, answer === 'y' || answer === 'yes' ? 'approve_once' : answer === 's' ? 'approve_session' : 'deny');
        }
        if (!answered) break;
      }
      endLine();
      busy = false;
      quiet?.();
      if (leaving) break;
      await listFiles();
    }
    return 0;
  } finally {
    endLine();
    leave?.();
    unsubscribe();
    await backend.close?.();
  }
}
