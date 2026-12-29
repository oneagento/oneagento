import { CONVERSATIONS } from '@oneagento/store';
import { KNOWLEDGE, MEMORY } from '@oneagento/memory';
import { knowledgeSearchTool, memoryTools } from './memory-tools.ts';
import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { CONFIG, meta } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { ABILITIES, AGENTS, EVENT_BUS, TOOLS } from '@oneagento/engine';
import { knowledgeAbility, memoryAbility } from './abilities.ts';
import { POSTURE_RULES } from '@oneagento/auth';
import { hostAccessRule } from './posture.ts';
import { describeError, token } from '@oneagento/kernel';
import { egressGuard } from './egress.ts';
import { fileTools } from './files.ts';
import { httpCheckTool } from './http-check.ts';
import { sendFileTool } from './send-file.ts';
import { readAttachmentTool, saveAttachmentTool } from './attachments.ts';
import { MEDIA } from '@oneagento/store';
import { Jail, WorkspaceJails } from './jail.ts';
import { DEFAULT_AUTO_APPROVE, DEFAULT_DENY } from './shell-parse.ts';
import { ShellTasks } from './shell-tasks.ts';
import { ShellSessions, shellTools } from './shell.ts';

/**
 * The workspace the file tools are confined to, for plugin tools that touch files (image, audio…):
 * one jail for every tool (spec 07 D2). `jail` is undefined until tools-core has started, or when
 * the workspace could not be prepared (then file-touching plugin tools should stay off).
 */
export interface Workspace {
  /** The caller's jail: give the tool call's principal, so per-user workspaces apply (spec 12 V04). Without one: the shared jail. */
  jail(principal?: { userId: string; kind?: string }): Jail | undefined;
  /** The conversation's shell directory, where relative paths start (inside the caller's jail). */
  cwd(sessionId: string, principal?: { userId: string; kind?: string }): string | undefined;
}

export const WORKSPACE = token<Workspace>('tools-core.workspace');

export interface ToolsCoreOptions {
  /** Relative workspace paths resolve against this (the instance folder). */
  baseDir: string;
}

/** Shell and file tools. Both are confined to `workspace.roots`; each family can be switched off. */
export function toolsCoreFeature(options: ToolsCoreOptions): Feature {
  return {
    name: 'tools-core',
    schema(registry) {
      registry.section(
        'workspace',
        z
          .object({
            roots: z.array(z.string()).default(['./workspace']).meta(meta({ security: true, description: 'Folders the shell and file tools may touch. Empty = no restriction.' })),
            per_user: z.boolean().default(false).meta(meta({
              security: true,
              description: 'Give every user other than the owner (identity.default_user_id) their own folder, <first root>/users/<user>, for file tools, the shell\'s directory and send_file; they cannot reach the shared workspace or each other\'s folders. The owner keeps the whole workspace. On in the sandbox and public_chatbot profiles.',
            })),
          })
          .prefault({})
          .meta(meta({ impact: 'restart', mutableBy: 'operator' })),
      );
      registry.section(
        'egress',
        z
          .object({
            allow_hosts: z.array(z.string()).default([]).meta(meta({ security: true, description: 'What the agent may reach although it is private or local: hostnames, addresses, or ranges such as 10.0.0.0/8 (any host that resolves into one).' })),
            auto_approve: z.array(z.string().regex(/^(\*\.)?[^\s/*:@?#]+$|^[0-9a-f:.]*:[0-9a-f:.]*$/i, 'write a host such as example.com or *.example.com, without https:// or a path')).default([]).meta(meta({ impact: 'live', security: true, description: 'Sites the agent may contact without asking: hosts such as status.example.com, or *.example.com for all below it. Before a tool opens any other address (http_check, a picture or sound from a link, looking up another agent), you are asked, because an address can carry data out. Private addresses also need allow_hosts.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'restart', mutableBy: 'operator' })),
      );
      registry.section(
        'send_file_tool',
        z
          .object({
            enabled: z.boolean().default(true).meta(meta({ description: 'Offer send_file, which hands a workspace file to the person. It asks first.' })),
            max_file_size_bytes: z.number().int().positive().default(25 * 1024 * 1024).meta(meta({ description: 'Largest file it sends.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'restart', mutableBy: 'operator' })),
      );
      registry.section(
        'file_ops_tools',
        z
          .object({
            enabled: z.boolean().default(true).meta(meta({ description: 'Offer the file tools (list_directory, read_file and those below).' })),
            max_file_size_bytes: z.number().int().positive().default(10 * 1024 * 1024).meta(meta({ description: 'Largest file they read or write.' })),
            max_read_chars: z.number().int().min(1000).default(40_000).meta(meta({ description: 'read_file returns at most this many characters per call and says which offset to continue from.' })),
            max_list_entries: z.number().int().min(10).default(500).meta(meta({ description: 'list_directory returns at most this many entries per call and says which offset to continue from.' })),
            enable_search: z.boolean().default(true).meta(meta({ description: 'Offer search_files.' })),
            enable_write: z.boolean().default(true).meta(meta({ description: 'Offer write_file and make_directory.' })),
            enable_append: z.boolean().default(true).meta(meta({ description: 'Offer append_file.' })),
            enable_edit: z.boolean().default(true).meta(meta({ description: 'Offer edit_file.' })),
            enable_copy: z.boolean().default(true).meta(meta({ description: 'Offer copy_file.' })),
            enable_move: z.boolean().default(true).meta(meta({ description: 'Offer move_file.' })),
            enable_delete: z.boolean().default(true).meta(meta({ description: 'Offer delete_file.' })),
            ask_all_writes: z.boolean().default(true).meta(meta({ impact: 'live', description: 'Creating a file (write_file, copy_file, save_attachment) and append_file ask first. Off: only replacing, editing, moving or deleting a file asks.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'restart', mutableBy: 'operator' })),
      );
      registry.section(
        'command_tools',
        z
          .object({
            enabled: z.boolean().default(true).meta(meta({ description: 'Offer run_command and the tools around it.' })),
            shell: z.string().default('').meta(meta({ description: 'Shell to run commands with. Empty = bash, else /bin/sh.' })),
            default_timeout_ms: z.number().int().positive().default(120_000).meta(meta({ description: 'How long a command may run when the agent names no limit.' })),
            max_timeout_ms: z.number().int().positive().default(600_000).meta(meta({ description: 'The longest limit the agent may ask for.' })),
            max_output_chars: z.number().int().positive().default(30_000).meta(meta({ description: 'Longer output is cut.' })),
            env_mode: z.enum(['scoped', 'inherit']).default('scoped').meta(meta({ security: true, description: 'inherit passes every environment variable, including secrets, to commands.' })),
            auto_approve: z.array(z.string()).default(DEFAULT_AUTO_APPROVE).meta(meta({ security: true, description: 'Read-only commands that run without asking. Leave git out unless you trust every repository in the workspace: git runs programs a repository\'s own config names (core.fsmonitor, diff.external, textconv).' })),
            deny: z.array(z.string()).default(DEFAULT_DENY).meta(meta({ description: 'Commands refused outright. A guard against accidents, not a security boundary.' })),
            block_foreground_sleep: z.boolean().default(true).meta(meta({ description: 'Refuse commands that only wait (`sleep 60`): the agent should run them in the background or schedule a task.' })),
            enable_background: z.boolean().default(true).meta(meta({ description: 'Let the agent run commands in the background and look at them later.' })),
            max_background_tasks: z.number().int().positive().default(8).meta(meta({ description: 'Per conversation (background commands and monitors together).' })),
            enable_monitor: z.boolean().default(true).meta(meta({ description: 'Offer monitor_command: run a command and receive its output lines as they appear.' })),
            monitor_batch_seconds: z.number().min(0.1).default(2).meta(meta({ description: 'How often new monitor output is sent to the conversation.' })),
            monitor_max_events: z.number().int().positive().default(200).meta(meta({ description: 'After this many monitor messages, output only goes to the task log.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'restart', mutableBy: 'operator' })),
      );
    },
    plugin: {
      name: 'tools-core',
      requires: ['engine'],
      setup(ctx) {
        let shared: { jail: Jail; sessions: ShellSessions } | undefined;
        ctx.services.provideValue(WORKSPACE, { jail: (who) => shared?.sessions.jail(who), cwd: (id, who) => shared?.sessions.current(id, who).cwd });
        ctx.register(ABILITIES, 'memory', memoryAbility(ctx.services));
        ctx.register(ABILITIES, 'knowledge', knowledgeAbility(ctx.services));
        const setting = (path: string) => ctx.services.get(CONFIG).get<boolean | undefined>(path) !== false;
        ctx.register(ABILITIES, 'files', {
          title: 'Files', about: 'you read, write, search and organise files in the workspace.', tools: ['read_file', 'write_file'],
          state: () => ({ on: setting('file_ops_tools.enabled'), detail: `Folders: ${shared?.jail.roots.join(', ') || 'no limit'}.` }),
          setup: 'set file_ops_tools.enabled: true; workspace.roots lists the folders.',
        });
        ctx.register(ABILITIES, 'commands', {
          title: 'Commands', about: 'you run programs and scripts on this computer; commands that do more than look ask the owner first.', tools: ['run_command'],
          state: () => ({ on: setting('command_tools.enabled') }),
          setup: 'set command_tools.enabled: true.',
        });
        ctx.register(POSTURE_RULES, 'tools-core-host-access', hostAccessRule(() => ctx.services.tryGet(AGENTS)));
        ctx.onStart(() => {
          const config = ctx.services.get(CONFIG);
          const registry = ctx.services.get(TOOLS);
          let shellTasks: ShellTasks | undefined;
          registry.add(httpCheckTool(egressGuard(config)), { source: 'builtin:utility', priority: 30 });
          // Memory tools exist only where the memory feature is loaded; the service decides who may use them.
          if (ctx.services.has(MEMORY)) {
            for (const t of memoryTools(() => ctx.services.tryGet(MEMORY), () => ctx.services.tryGet(CONVERSATIONS), (sessionId, text) => shellTasks?.mentioned(sessionId, text))) registry.add(t, { source: 'builtin:memory', priority: 15 });
          }
          // knowledge_search exists while bases are configured; its description lists them, so it is rebuilt when they change.
          if (ctx.services.has(KNOWLEDGE)) {
            const syncKnowledge = () => {
              registry.removeSource('builtin:knowledge');
              if ((ctx.services.tryGet(KNOWLEDGE)?.bases() ?? []).length) {
                registry.add(knowledgeSearchTool(() => ctx.services.tryGet(KNOWLEDGE), (agent) => ctx.services.tryGet(AGENTS)?.get(agent)), { source: 'builtin:knowledge', priority: 15 });
              }
            };
            syncKnowledge();
            config.subscribe('knowledge', syncKnowledge);
          }
          let jail: Jail;
          try {
            const roots = config.get<string[]>('workspace.roots').map((r) => (isAbsolute(r) ? r : resolve(options.baseDir, r)));
            jail = new Jail(roots);
          } catch (err) {
            ctx.diagnostics.degraded(`shell and file tools are off: the workspace could not be prepared (${describeError(err)})`, {
              fix: { kind: 'config', path: 'workspace.roots', hint: 'point workspace.roots at folders this process can create and write' },
            });
            return;
          }
          const sessions = new ShellSessions(new WorkspaceJails(jail, {
            perUser: () => config.get<boolean>('workspace.per_user'),
            owner: () => config.get<string | undefined>('identity.default_user_id') || 'owner',
            usersRoot: join(jail.roots[0] ?? resolve(options.baseDir, 'workspace'), 'users'),
          }));
          shared = { jail, sessions };
          const loaded: string[] = [];
          let closeTasks: ((sessionId: string) => void) | undefined;
          // A closed conversation must not leave commands running or a remembered directory behind.
          const unsubscribe = ctx.services.get(EVENT_BUS).subscribeAll((e) => {
            if (e.type !== 'session.closed') return;
            closeTasks?.(e.sessionId);
            sessions.forget(e.sessionId);
          }, { remote: true }); // closed on another replica: clean up here too
          ctx.onStop(unsubscribe);
          const askAllWrites = () => config.get<boolean>('file_ops_tools.ask_all_writes') !== false;
          if (config.get<boolean>('file_ops_tools.enabled')) {
            const f = (key: string) => config.get<boolean>(`file_ops_tools.enable_${key}`);
            const tools = fileTools(
              {
                jail, askAllWrites, maxFileSizeBytes: config.get<number>('file_ops_tools.max_file_size_bytes'), maxReadChars: config.get<number>('file_ops_tools.max_read_chars'), maxListEntries: config.get<number>('file_ops_tools.max_list_entries'), enable: { search: f('search'), write: f('write'), append: f('append'), edit: f('edit'), copy: f('copy'), move: f('move'), delete: f('delete') },
                outside: async (data) => {
                  const media = data.length ? ctx.services.tryGet(MEDIA) : undefined;
                  const item = media && (await media.receivedWith(createHash('sha256').update(data).digest('hex')));
                  return item ? `attachment:${item.filename}` : undefined;
                },
              },
              sessions,
            );
            for (const t of tools) registry.add(t, { source: 'builtin:file_ops', priority: 20 });
            loaded.push(`${tools.length} file tools`);
          }
          // Attached files: readable wherever the media store is; saving needs the file tools' write permission.
          const canSave = config.get<boolean>('file_ops_tools.enabled') && config.get<boolean>('file_ops_tools.enable_write');
          if (ctx.services.has(MEDIA)) {
            registry.add(readAttachmentTool({ media: () => ctx.services.tryGet(MEDIA), canSave }), { source: 'builtin:attachments', priority: 20 });
            if (canSave) registry.add(saveAttachmentTool({ askAllWrites, media: () => ctx.services.tryGet(MEDIA) }, sessions), { source: 'builtin:file_ops', priority: 20 });
            loaded.push(canSave ? 'attachments' : 'read_attachment');
          }
          if (config.get<boolean>('send_file_tool.enabled')) {
            registry.add(sendFileTool({ media: () => ctx.services.tryGet(MEDIA), maxBytes: config.get<number>('send_file_tool.max_file_size_bytes') }, sessions), { source: 'builtin:delivery', priority: 25 });
            loaded.push('send_file');
          }
          if (config.get<boolean>('command_tools.enabled')) {
            const c = <T,>(key: string) => config.get<T>(`command_tools.${key}`);
            const tasks = c<boolean>('enable_background') ? new ShellTasks({ maxPerSession: c<number>('max_background_tasks'), maxOutputChars: c<number>('max_output_chars') }) : undefined;
            if (tasks) {
              // Killed before the HTTP drain, so no shell outlives a slow shutdown.
              ctx.onDrain(() => tasks.killAll());
              closeTasks = (sessionId) => tasks.killAll(sessionId);
              shellTasks = tasks;
            }
            const tools = shellTools(
              {
                jail, shell: c<string>('shell') || undefined, defaultTimeoutMs: c<number>('default_timeout_ms'), maxTimeoutMs: c<number>('max_timeout_ms'),
                maxOutputChars: c<number>('max_output_chars'), autoApprove: c<string[]>('auto_approve'), deny: c<string[]>('deny'),
                blockForegroundSleep: c<boolean>('block_foreground_sleep'), envMode: c<'scoped' | 'inherit'>('env_mode'),
                ...(c<boolean>('enable_monitor') ? { monitor: { batchSeconds: c<number>('monitor_batch_seconds'), maxEvents: c<number>('monitor_max_events') } } : {}),
              },
              sessions,
              tasks,
            );
            for (const t of tools) registry.add(t, { source: 'builtin:shell', priority: 10 });
            loaded.push(`shell (${tools.length} tools)`);
          }
          ctx.diagnostics.ok(`${loaded.join(', ') || 'no tools enabled'}; workspace: ${jail.restricted ? jail.roots.join(', ') : 'unrestricted'}${config.get<boolean>('workspace.per_user') ? ' (a folder per user)' : ''}`);
          if (!jail.restricted) ctx.diagnostics.degraded('shell and file tools are not confined to a workspace', { fix: { kind: 'config', path: 'workspace.roots', hint: 'set workspace.roots unless this is a personal machine you trust the agent on' } });
        });
      },
    },
  };
}
