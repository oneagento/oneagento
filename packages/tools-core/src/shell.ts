import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineTool } from '@oneagento/engine';
import type { ToolDefinition } from '@oneagento/engine';
import { WorkspaceJails } from './jail.ts';
import type { Jail } from './jail.ts';
import { deniedBy, isAutoApproved, isBlockingSleep, truncateMiddle } from './shell-parse.ts';
import type { ShellTasks } from './shell-tasks.ts';

export interface ShellOptions {
  jail: Jail;
  shell?: string;
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  maxOutputChars: number;
  autoApprove: string[];
  deny: string[];
  blockForegroundSleep: boolean;
  /** `scoped` passes only a small safe set of variables to commands; `inherit` passes everything. */
  envMode: 'scoped' | 'inherit';
  env?: Record<string, string>;
  /** `monitor_command`: output batched every `batchSeconds`, at most `maxEvents` messages. Off when absent. */
  monitor?: { batchSeconds: number; maxEvents: number };
}

const SCOPED_ENV = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'USERPROFILE', 'COMSPEC', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'LANG', 'LC_ALL'];
const TERM_GRACE_MS = 2000;
const CAPTURE_LIMIT = 5_000_000;

function pickShell(configured?: string): string {
  if (configured) return configured;
  for (const dir of (process.env.PATH ?? '').split(':')) if (dir && existsSync(join(dir, 'bash'))) return join(dir, 'bash');
  return '/bin/sh';
}

/** Who a call runs for: picks the per-user workspace when `workspace.per_user` is on. */
type Who = { userId: string; kind?: string } | undefined;

/** Remembers each session's working directory between commands, and which jail each caller gets. */
export class ShellSessions {
  private readonly cwd = new Map<string, string>();
  readonly jails: WorkspaceJails;

  constructor(jails: Jail | WorkspaceJails) {
    this.jails = jails instanceof WorkspaceJails ? jails : new WorkspaceJails(jails);
  }

  /** The jail for this caller (the shared one without per-user workspaces). */
  jail(who?: Who): Jail {
    return this.jails.for(who);
  }

  /** A model-supplied path for this call, resolved against the conversation's cwd and checked against the caller's jail. */
  resolve(path: string, ctx: { session: { id: string }; principal?: Who }, label = 'path'): string {
    return this.jail(ctx.principal).resolve(path, { cwd: this.current(ctx.session.id, ctx.principal).cwd, label });
  }

  /** The directory the next command runs in, with a note if it had to be reset. */
  current(sessionId: string, who?: Who): { cwd: string; note?: string } {
    const jail = this.jail(who);
    const home = jail.home;
    const saved = this.cwd.get(sessionId);
    if (!saved) return { cwd: home };
    if (!existsSync(saved)) {
      this.cwd.delete(sessionId);
      return { cwd: home, note: `Shell cwd was reset to ${home} (previous cwd no longer exists).` };
    }
    // Checked against this caller's jail: another user's turn in the same conversation starts in its own folder.
    if (!jail.contains(saved)) {
      this.cwd.delete(sessionId);
      return { cwd: home, note: `Shell cwd was reset to ${home}` };
    }
    return { cwd: saved };
  }

  set(sessionId: string, cwd: string, who?: Who): string | undefined {
    const jail = this.jail(who);
    if (jail.contains(cwd)) {
      this.cwd.set(sessionId, cwd);
      return undefined;
    }
    this.cwd.delete(sessionId);
    return `Shell cwd was reset to ${jail.home}`;
  }

  forget(sessionId: string): void {
    this.cwd.delete(sessionId);
  }
}

interface RunResult {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  finalCwd?: string;
}

function runForeground(shell: string, command: string, cwd: string, env: Record<string, string>, timeoutMs: number, signal: AbortSignal): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), 'agento-sh-'));
    const pwdFile = join(dir, 'pwd');
    const script = `trap 'pwd -P > "$AGENTO_PWD_FILE" 2>/dev/null' EXIT\n${command}`;
    let child;
    try {
      // Own process group, so a kill reaches everything the command started.
      child = spawn(shell, ['-c', script], { cwd, env: { ...env, AGENTO_PWD_FILE: pwdFile }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      reject(new Error(`could not start shell: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }
    let output = '';
    let timedOut = false;
    let aborted = false;
    const append = (chunk: Buffer) => {
      if (output.length < CAPTURE_LIMIT) output += chunk.toString('utf8');
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        // already gone
      }
    };
    let hardKill: NodeJS.Timeout | undefined;
    const terminate = () => {
      killGroup('SIGTERM');
      hardKill = setTimeout(() => killGroup('SIGKILL'), TERM_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const finish = (exitCode: number | null, spawnError?: Error) => {
      clearTimeout(timer);
      if (hardKill) clearTimeout(hardKill);
      signal.removeEventListener('abort', onAbort);
      let finalCwd: string | undefined;
      try {
        finalCwd = readFileSync(pwdFile, 'utf8').trim() || undefined;
      } catch {
        finalCwd = undefined;
      }
      rmSync(dir, { recursive: true, force: true });
      if (spawnError) reject(new Error(`could not start shell: ${spawnError.message}`));
      else if (aborted) reject(new Error('the command was cancelled'));
      else resolve({ exitCode, timedOut, output, finalCwd });
    };
    child.once('error', (err) => finish(null, err));
    child.once('close', (code) => finish(code));
  });
}

export function shellTools(options: ShellOptions, sessions: ShellSessions, tasks?: ShellTasks): ToolDefinition[] {
  const shell = pickShell(options.shell);
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && (options.envMode === 'inherit' || SCOPED_ENV.includes(k))) baseEnv[k] = v;
  Object.assign(baseEnv, options.env ?? {});
  const clamp = (ms: number | null | undefined) => (!ms || ms <= 0 ? options.defaultTimeoutMs : Math.min(ms, options.maxTimeoutMs));

  const run = defineTool({
    name: 'run_command',
    description:
      'Run a shell command. The working directory carries over between calls; environment and shell state do not. ' +
      'Plain read-only commands run at once; anything else asks the user first. Prefer the file tools for reading and editing files. ' +
      `Commands run inside: ${options.jail.restricted ? options.jail.roots.join(', ') : 'no restriction'}${sessions.jails.isPerUser ? ' (each user other than the owner in their own folder under users/)' : ''}.`,
    input: z.object({
      command: z.string(),
      description: z.string().default('').describe('A few words on what this command is for, shown to the user.'),
      timeout_ms: z.number().int().nullable().optional().describe(`Default ${options.defaultTimeoutMs}, maximum ${options.maxTimeoutMs}.`),
      run_in_background: z.boolean().default(false).describe('Start it and return at once; you are told when it exits. Use for servers, builds and anything slow.'),
      when_done: z.string().max(1000).default('').describe('With run_in_background: what to do when it ends, if anything ("send the user the result"). You get it back with the end of the command.'),
    }),
    meta: { group: 'shell', modes: ['r', 'w', 'x'], criticality: 'high', permission: 'approval_required' },
    timeoutMs: options.maxTimeoutMs + 10_000,
    approvalPolicy: ({ command, run_in_background }, ctx) => {
      // Commands that will be refused anyway should not bother the user with a prompt.
      if (!command.trim() || deniedBy(command, options.deny)) return 'skip';
      if (!run_in_background && options.blockForegroundSleep && isBlockingSleep(command)) return 'skip';
      return isAutoApproved(command, options.autoApprove, sessions.current(ctx.session.id, ctx.principal).cwd, sessions.jail(ctx.principal)) ? 'skip' : 'ask';
    },
    preview: ({ command, description, timeout_ms, run_in_background, when_done }, ctx) => ({
      command, ...(description ? { description } : {}), cwd: sessions.current(ctx.session.id, ctx.principal).cwd,
      ...(run_in_background ? { run_in_background: true, ...(when_done ? { when_done } : {}) } : { timeout_ms: clamp(timeout_ms) }),
    }),
    async execute({ command, description, timeout_ms, run_in_background, when_done }, ctx) {
      if (!command.trim()) return { status: 'error', content: 'Error: command must not be empty.' };
      const rule = deniedBy(command, options.deny);
      if (rule) return { status: 'error', content: `Error: refused — command matches command_tools.deny rule '${rule}'.` };
      if (run_in_background && !tasks) return { status: 'error', content: 'Error: background commands are disabled (command_tools.enable_background=false).' };
      if (!run_in_background && options.blockForegroundSleep && isBlockingSleep(command)) {
        return { status: 'error', content: "Error: blocked — don't sleep in the foreground. To wait for something, start it with run_in_background=true (you'll be notified when it exits)." };
      }
      const timeout = clamp(timeout_ms);
      const { cwd, note } = sessions.current(ctx.session.id, ctx.principal);
      const notes = note ? [note] : [];
      if (run_in_background && tasks) {
        const started = tasks.start({ sessionId: ctx.session.id, command, description, cwd, env: baseEnv, shell, whenDone: when_done, notify: (text) => ctx.inject('background_command', text) });
        return { content: [started, ...notes].join('\n'), ledger: [{ kind: 'command_run', detail: `(background) ${command.slice(0, 180)}` }] };
      }
      const result = await runForeground(shell, command, cwd, baseEnv, timeout, ctx.signal);
      if (result.finalCwd) {
        const reset = sessions.set(ctx.session.id, result.finalCwd, ctx.principal);
        if (reset) notes.push(reset);
      }
      const body = truncateMiddle(result.output, options.maxOutputChars).replace(/\n+$/, '') || '(no output)';
      const head = result.timedOut ? `Command timed out after ${timeout} ms (process group killed). Partial output:` : `Exit code: ${result.exitCode ?? 'unknown'}`;
      const ok = !result.timedOut && result.exitCode === 0;
      return {
        status: ok ? 'ok' : 'error',
        content: [head, body, ...notes].join('\n'),
        ledger: [{ kind: 'command_run', detail: command.slice(0, 200), ok, ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}) }],
      };
    },
  });
  if (!tasks) return [run];
  const own = { group: 'shell', criticality: 'low' as const, permission: 'auto' as const };
  const monitorSettings = options.monitor;
  const monitor = monitorSettings
    ? [
        defineTool({
          name: 'monitor_command',
          description:
            'Start a command and receive its output lines as they appear (batched messages), for example to watch a log, a test run or a dev server. ' +
            'Plain read-only commands start at once; anything else asks the user first. Stop it with kill_command.',
          input: z.object({
            command: z.string(),
            description: z.string().default('').describe('A few words on what is being watched.'),
            timeout_ms: z.number().int().nullable().optional().describe('Stop after this long. Empty: run until it exits.'),
            when_done: z.string().max(1000).default('').describe('What to do when it ends, if anything. You get it back with the end of the command.'),
          }),
          meta: { group: 'shell', modes: ['r', 'w', 'x'] as ('r' | 'w' | 'x')[], criticality: 'high' as const, permission: 'approval_required' as const },
          approvalPolicy: ({ command }, ctx) => {
            if (!command.trim() || deniedBy(command, options.deny)) return 'skip';
            return isAutoApproved(command, options.autoApprove, sessions.current(ctx.session.id, ctx.principal).cwd, sessions.jail(ctx.principal)) ? 'skip' : 'ask';
          },
          preview: ({ command, description, timeout_ms }, ctx) => ({ command, ...(description ? { description } : {}), cwd: sessions.current(ctx.session.id, ctx.principal).cwd, ...(timeout_ms ? { timeout_ms } : {}) }),
          execute({ command, description, timeout_ms, when_done }, ctx) {
            if (!command.trim()) return { status: 'error', content: 'Error: command must not be empty.' };
            const rule = deniedBy(command, options.deny);
            if (rule) return { status: 'error', content: `Error: refused — command matches command_tools.deny rule '${rule}'.` };
            const { cwd } = sessions.current(ctx.session.id, ctx.principal);
            const started = tasks.startMonitor({
              sessionId: ctx.session.id, command, description, cwd, env: baseEnv, shell, whenDone: when_done, notify: (text) => ctx.inject('monitor', text),
              ...(timeout_ms && timeout_ms > 0 ? { timeoutMs: Math.min(timeout_ms, options.maxTimeoutMs * 60) } : {}), batchSeconds: monitorSettings.batchSeconds, maxEvents: monitorSettings.maxEvents,
            });
            return { content: started, ledger: [{ kind: 'command_run', detail: `(monitor) ${command.slice(0, 180)}` }] };
          },
        }),
      ]
    : [];
  return [
    run,
    ...monitor,
    defineTool({
      name: 'get_command_output',
      description: 'Read new output from a background task. Set block to wait for it to finish; filter keeps only lines matching a regular expression.',
      input: z.object({ task_id: z.string(), block: z.boolean().default(false), timeout_ms: z.number().int().default(30_000), filter: z.string().default('') }),
      meta: { ...own, modes: ['r'] },
      timeoutMs: 610_000,
      execute: ({ task_id, block, timeout_ms, filter }, ctx) => tasks.output(ctx.session.id, task_id, { block, timeoutMs: timeout_ms, filter }),
    }),
    defineTool({
      name: 'when_command_done',
      description:
        'Note what to do when a background task that is running now ends, for example "tell the user the result". You are given it back once, together with the end of the task. ' +
        'Use this, not memory_save, when the user asks for something once a running command is done. It replaces an earlier note; empty removes it.',
      input: z.object({ task_id: z.string(), do: z.string().max(1000).describe('What to do then, in your own words.') }),
      meta: { ...own, modes: ['w'] },
      execute: ({ task_id, do: text }, ctx) => tasks.setWhenDone(ctx.session.id, task_id, text),
    }),
    defineTool({
      name: 'kill_command',
      description: 'Stop a background task started in this conversation.',
      input: z.object({ task_id: z.string() }),
      meta: { ...own, modes: ['w'], criticality: 'mid' },
      execute: ({ task_id }, ctx) => tasks.kill(ctx.session.id, task_id),
    }),
    defineTool({
      name: 'list_commands',
      description: 'List the background tasks of this conversation and their status.',
      input: z.object({}),
      meta: { ...own, modes: ['r'] },
      execute: (_a, ctx) => tasks.list(ctx.session.id),
    }),
  ];
}
