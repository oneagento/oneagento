import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PatternMatcher } from './pattern.ts';
import { truncateMiddle } from './shell-parse.ts';

export type TaskStatus = 'running' | 'completed' | 'failed' | 'killed' | 'timed_out';

interface Task {
  id: string;
  kind: 'background' | 'monitor';
  sessionId: string;
  command: string;
  description: string;
  log: string;
  child: ChildProcess;
  status: TaskStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  /** How much of the log the agent has already been given. */
  readOffset: number;
  /** The agent read the output after the task ended, so no completion notice is needed. */
  completionSeen: boolean;
  done: Promise<void>;
}

const NOTIFY_GRACE_MS = 300;
const TAIL_CHARS = 2000;
const TERM_GRACE_MS = 2000;

/** Commands started in the background, per session. Their output goes to a log file. */
export class ShellTasks {
  private readonly tasks = new Map<string, Task>();
  private readonly dir = mkdtempSync(join(tmpdir(), 'agento-bg-'));
  private readonly maxPerSession: number;
  private readonly maxOutputChars: number;
  private counter = 0;

  constructor(opts: { maxPerSession: number; maxOutputChars: number }) {
    this.maxPerSession = opts.maxPerSession;
    this.maxOutputChars = opts.maxOutputChars;
  }

  /** Where task logs are written; removed by `killAll()` at shutdown. Tasks are never persisted (spec 07 D24). */
  get logDir(): string {
    return this.dir;
  }

  private own(sessionId: string, id: string): Task | undefined {
    const t = this.tasks.get(id);
    return t && t.sessionId === sessionId ? t : undefined;
  }

  start(opts: { sessionId: string; command: string; description: string; cwd: string; env: Record<string, string>; shell: string; notify: (text: string) => void }): string {
    const running = [...this.tasks.values()].filter((t) => t.sessionId === opts.sessionId && t.status === 'running').length;
    if (running >= this.maxPerSession) {
      throw new Error(`${running} background tasks already running in this session — wait for one to finish or kill_command() one first.`);
    }
    const id = `bg_${++this.counter}`;
    const log = join(this.dir, `${id}.log`);
    const fd = openSync(log, 'w');
    let child: ChildProcess;
    try {
      child = spawn(opts.shell, ['-c', opts.command], { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', fd, fd] });
    } finally {
      closeSync(fd);
    }
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    const task: Task = {
      id, kind: 'background', sessionId: opts.sessionId, command: opts.command, description: opts.description, log, child, status: 'running', exitCode: null,
      startedAt: Date.now(), readOffset: 0, completionSeen: false, done,
    };
    this.tasks.set(id, task);
    const ended = (code: number | null) => {
      if (task.endedAt) return;
      task.exitCode = code;
      task.endedAt = Date.now();
      if (task.status !== 'killed') task.status = code === 0 ? 'completed' : 'failed';
      finish();
      setTimeout(() => {
        if (task.status === 'killed' || task.completionSeen || !this.tasks.has(id)) return;
        const text = this.readFrom(task, 0);
        const tail = text.length > TAIL_CHARS ? `...${text.slice(-TAIL_CHARS)}` : text;
        opts.notify(
          `[Background command ${id}${task.description ? ` (${task.description})` : ''} finished: exit ${code ?? 'unknown'} in ${((task.endedAt ?? Date.now()) - task.startedAt) / 1000}s]\n` +
            `${tail.trimEnd() || '(no output)'}\nUse get_command_output('${id}') for the full output.`,
        );
      }, NOTIFY_GRACE_MS).unref();
    };
    child.once('error', () => ended(null));
    child.once('close', (code) => ended(code));
    return `Started background task ${id} (pid ${child.pid ?? '?'}) in ${opts.cwd}.\nYou'll be notified automatically when it exits —\nuse get_command_output('${id}') to check progress or kill_command('${id}') to stop it.`;
  }

  /**
   * Starts a command whose output lines are sent to the conversation as they come, in
   * batches (spec 07 TCAT-025): for watching logs, test runs or anything the agent should
   * react to while it runs. Every line also goes to the task's log.
   */
  startMonitor(opts: {
    sessionId: string; command: string; description: string; cwd: string; env: Record<string, string>; shell: string; notify: (text: string) => void;
    timeoutMs?: number; batchSeconds: number; maxEvents: number;
  }): string {
    const running = [...this.tasks.values()].filter((t) => t.sessionId === opts.sessionId && t.status === 'running').length;
    if (running >= this.maxPerSession) throw new Error(`${running} background tasks already running in this session — wait for one to finish or kill_command() one first.`);
    const id = `mon_${++this.counter}`;
    const log = join(this.dir, `${id}.log`);
    closeSync(openSync(log, 'w', 0o600));
    const child = spawn(opts.shell, ['-c', opts.command], { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    const task: Task = {
      id, kind: 'monitor', sessionId: opts.sessionId, command: opts.command, description: opts.description, log, child, status: 'running', exitCode: null,
      startedAt: Date.now(), readOffset: 0, completionSeen: false, done,
    };
    this.tasks.set(id, task);
    const label = `[Monitor ${id}${opts.description ? ` (${opts.description})` : ''}]`;
    let buffer: string[] = [];
    let partial = '';
    let sent = 0;
    const take = (chunk: Buffer) => {
      appendFileSync(log, chunk);
      const text = partial + chunk.toString('utf8');
      const lines = text.split('\n');
      partial = lines.pop() ?? '';
      buffer.push(...lines);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    const flush = () => {
      if (!buffer.length) return;
      const lines = buffer;
      buffer = [];
      if (sent > opts.maxEvents) return;
      if (sent === opts.maxEvents) {
        sent++;
        opts.notify(`${label} ... reached monitor_max_events=${opts.maxEvents}; further output is only written to the task log (see get_command_output('${id}')).`);
        return;
      }
      sent++;
      opts.notify(`${label}\n${truncateMiddle(lines.join('\n'), this.maxOutputChars)}`);
    };
    const ticker = setInterval(flush, Math.max(100, opts.batchSeconds * 1000));
    ticker.unref();
    const deadline = opts.timeoutMs ? setTimeout(() => {
      if (task.status !== 'running') return;
      this.terminate(task);
      task.status = 'timed_out';
    }, opts.timeoutMs) : undefined;
    deadline?.unref();
    const ended = (code: number | null) => {
      if (task.endedAt) return;
      clearInterval(ticker);
      if (deadline) clearTimeout(deadline);
      if (partial) buffer.push(partial);
      partial = '';
      task.exitCode = code;
      task.endedAt = Date.now();
      const timedOut = task.status === 'timed_out';
      if (task.status === 'running') task.status = code === 0 ? 'completed' : 'failed';
      finish();
      flush();
      if (task.status === 'killed') return;
      const took = ((task.endedAt - task.startedAt) / 1000).toFixed(1);
      opts.notify(timedOut ? `${label} timed out after ${opts.timeoutMs} ms.` : `${label} exited with code ${code ?? 'unknown'} after ${took}s.`);
    };
    child.once('error', () => ended(null));
    child.once('close', (code) => ended(code));
    return `Started monitor ${id} (pid ${child.pid ?? '?'}) in ${opts.cwd}, running ${opts.timeoutMs ? `for up to ${opts.timeoutMs} ms` : 'until it exits'}. New output lines will arrive as separate messages, batched every ${Math.max(0.1, opts.batchSeconds)}s. Stop it with kill_command('${id}').`;
  }

  private readFrom(task: Task, offset: number): string {
    try {
      return readFileSync(task.log).subarray(offset).toString('utf8');
    } catch {
      return '';
    }
  }

  async output(sessionId: string, id: string, opts: { block: boolean; timeoutMs: number; filter: string }): Promise<string> {
    const task = this.own(sessionId, id);
    if (!task) throw new Error(`no task '${id}' in this session (see list_commands).`);
    if (opts.filter) {
      try {
        new RegExp(opts.filter);
      } catch (err) {
        throw new Error(`invalid filter regex: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
    }
    if (opts.block && task.status === 'running') {
      const wait = Math.min(Math.max(opts.timeoutMs, 0), 600_000);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([task.done, new Promise<void>((r) => (timer = setTimeout(r, wait)))]);
      if (timer) clearTimeout(timer);
    }
    let text = this.readFrom(task, task.readOffset);
    let end = task.readOffset;
    try {
      end = statSync(task.log).size;
    } catch {
      // log gone
    }
    if (opts.filter) {
      const lines = text.split('\n');
      text = (await PatternMatcher.once('regex', opts.filter, lines)).map((i) => lines[i]).join('\n');
    }
    task.readOffset = end;
    if (task.status !== 'running') task.completionSeen = true;
    const runtime = (((task.endedAt ?? Date.now()) - task.startedAt) / 1000).toFixed(1);
    const head = `Task ${id} [${task.kind}] status=${task.status}${task.exitCode !== null ? ` exit_code=${task.exitCode}` : ''} runtime=${runtime}s`;
    return `${head}\n${truncateMiddle(text, this.maxOutputChars).trimEnd() || '(no new output)'}`;
  }

  private terminate(task: Task): void {
    if (task.status === 'running') task.status = 'killed';
    const signal = (sig: NodeJS.Signals) => {
      try {
        if (task.child.pid) process.kill(-task.child.pid, sig);
      } catch {
        // already gone
      }
    };
    signal('SIGTERM');
    setTimeout(() => {
      if (!task.endedAt) signal('SIGKILL');
    }, TERM_GRACE_MS).unref();
  }

  kill(sessionId: string, id: string): string {
    const task = this.own(sessionId, id);
    if (!task) throw new Error(`no task '${id}' in this session (see list_commands).`);
    if (task.status !== 'running') return `Task ${id} already finished (${task.status}).`;
    this.terminate(task);
    return `Killed task ${id} (${task.command.slice(0, 80)}).`;
  }

  list(sessionId: string): string {
    const mine = [...this.tasks.values()].filter((t) => t.sessionId === sessionId).sort((a, b) => a.startedAt - b.startedAt);
    if (mine.length === 0) return 'No background tasks in this session.';
    return mine
      .map((t) => `Task ${t.id} [${t.kind}] status=${t.status}${t.exitCode !== null ? ` exit_code=${t.exitCode}` : ''}${t.description ? ` — ${t.description}` : ''}\n    $ ${t.command.slice(0, 120)}`)
      .join('\n');
  }

  /** Stops and forgets a session's tasks (session closed), or every task (shutdown). */
  killAll(sessionId?: string): void {
    for (const [id, task] of this.tasks) {
      if (sessionId && task.sessionId !== sessionId) continue;
      if (task.status === 'running') this.terminate(task);
      this.tasks.delete(id);
      rmSync(task.log, { force: true });
    }
    if (!sessionId) rmSync(this.dir, { recursive: true, force: true });
  }
}
