import { SchemaRegistry, referenceYaml } from '@oneagento/config';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { secretName } from '@oneagento/config';
import { jsonSink } from '@oneagento/kernel';
import { RESTART } from '@oneagento/server';
import type { Actor } from '@oneagento/config';
import { showIdentity, teamKeygen, teamSign } from './team.ts';
import { DEFAULT_INIT_PROFILE, RUN_CHANNEL_FLAGS, builtinProfiles, createApp, formatIssue } from './app.ts';
import type { RunChannel } from './app.ts';
import { InstanceFolderError, InstanceLockedError, ensureLayout, lockHolder, pathsFor, readIfExists, resolveInstanceRoot, resolveMode } from './instance.ts';
import { migrateCommand } from './migrate.ts';
import { backupInstance } from './backup.ts';
import type { InstancePaths, RunMode } from './instance.ts';
import { printTaskReply, runChat, runTask } from './chat.ts';
import { api, baseUrl, readServerInfo, remoteBackend } from './remote.ts';
import { formatReport } from './report.ts';
import { OPTIONAL_PLUGINS, WEB_APP, editPluginList, installPlugin, loadPlugins, outdatedPlugin, pluginDir, pluginName, resolvePlugin, runNpm, uninstallPlugin } from './plugins.ts';
import { tuiCommand } from './tui.ts';
import { EXIT, defaultIo, interactive, letGoOfKeyboard, readSecret, untilProcessSignal, usage, withApp, withPrompter } from './cli-io.ts';
import type { Io } from './cli-io.ts';
import { evalCommand } from './eval/command.ts';
import { withChatIo } from './keyboard.ts';
import { HELP, closestCommand } from './help.ts';
import { a2aCommand, p2pCommand } from './peer-commands.ts';
import { setupCommand } from './setup.ts';
import { devicesCommand, pairCommand, webAppLine } from './pair-commands.ts';
import { authCommand } from './auth-commands.ts';
import type { NpmRunner } from './plugins.ts';

export { VERSION } from './version.ts';
export { EXIT } from './cli-io.ts';
export type { Io } from './cli-io.ts';
import { VERSION } from './version.ts';

function starterConfig(profile: string): string {
  return [
    // Editors with the YAML language server complete and check keys from this.
    '# yaml-language-server: $schema=./config.schema.json',
    '# agento.yaml — this instance\'s configuration.',
    '# `agento validate` checks it; `agento config show --source` shows where each value comes from.',
    'apiVersion: agento/v1',
    'kind: Instance',
    `profile: ${profile}   # ${builtinProfiles().join(' | ')}`,
    '',
    '# server:',
    '#   port: 14014',
    '',
  ].join('\n');
}

/** Every setting with its default, from the schemas of the features this build has. Returns how many models are set up. */
async function writeReference(paths: InstancePaths, mode: RunMode, io: Io): Promise<number> {
  return withApp(paths.root, mode, io, (app) => {
    writeFileSync(join(paths.root, 'config.reference.yaml'), referenceYaml(app.config.schema()));
    writeFileSync(join(paths.root, 'config.schema.json'), `${JSON.stringify(app.config.jsonSchema(), null, 2)}\n`);
    return app.config.get<unknown[]>('models').length;
  });
}

/** `agento setup`. `chat`: the person wants to start talking right away. */
async function runSetup(root: string, mode: RunMode, io: Io): Promise<{ code: number; chat: boolean }> {
  return withPrompter(io, (p) => setupCommand(root, mode, io, p, {
    createInstance: async (paths) => {
      ensureLayout(paths);
      if (!existsSync(paths.configFile)) writeFileSync(paths.configFile, starterConfig(DEFAULT_INIT_PROFILE));
      await writeReference(paths, mode, io);
    },
    addPlugin: (name) => pluginCommand(root, mode, io, 'add', [name], false),
  }));
}

function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

type ImportOutcome = { added: string[]; skipped: { name: string; reason: string }[]; secrets: string[]; packs: Record<string, string> };

/**
 * `agento mcp import <file>`: through the running instance's API when one is running (so it
 * connects at once), otherwise straight into this instance's runtime config.
 */
async function importMcp(root: string, mode: RunMode, io: Io, file: string | undefined, workers: boolean): Promise<number> {
  if (!file) return usage(io, 'mcp import <file> [--workers]');
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(resolve(io.cwd, file), 'utf8'));
  } catch (err) {
    io.err(`agento: cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT.usage;
  }
  const report = (r: ImportOutcome, where: string) => {
    for (const name of r.added) io.out(`✓ ${name} added${r.packs[name] ? ` (policy pack: ${r.packs[name]})` : ''}`);
    for (const s of r.skipped) io.out(`- ${s.name} skipped: ${s.reason}`);
    if (r.secrets.length) io.out(`Credentials moved into the secret store: ${r.secrets.join(', ')}`);
    io.out(r.added.length ? `${r.added.length} server(s) added to ${where}.` : 'Nothing was added.');
    return r.added.length || !r.skipped.length ? EXIT.ok : EXIT.usage;
  };
  const paths = pathsFor(root);
  const running = readServerInfo(paths);
  if (running) {
    try {
      const r = await api<{ added: string[]; skipped: ImportOutcome['skipped']; secrets_stored?: string[]; policy_packs?: Record<string, string> }>(
        baseUrl(running), readIfExists(paths.adminTokenFile)?.trim() ?? '', 'POST', '/config/mcp-clients/import', { payload, section: workers ? 'worker_agents' : 'mcp_clients' },
      );
      return report({ added: r.added, skipped: r.skipped, secrets: r.secrets_stored ?? [], packs: r.policy_packs ?? {} }, 'the running instance');
    } catch (err) {
      io.err(`agento: the running instance refused the import: ${err instanceof Error ? err.message : String(err)}`);
      return EXIT.fatal;
    }
  }
  return withApp(root, mode, io, async (app) => {
    const [{ importClients }, { AUTH }] = await Promise.all([import('@oneagento/mcp'), import('@oneagento/auth')]);
    return report(importClients(app.config, app.kernel.services.get(AUTH).console(), payload, workers ? 'worker' : 'mcp', app.secrets), 'this instance (it connects on the next start)');
  });
}

/** `agento memory status | reindex` (spec 13 MEM-150, MEM-151). */
async function memoryCommand(root: string, mode: RunMode, io: Io, sub: string | undefined, opts: { collections: string[]; all: boolean; json: boolean }): Promise<number> {
  if (sub !== 'status' && sub !== 'reindex') return usage(io, 'memory status | memory reindex [--collection NAME]... [--all]');
  return withApp(root, mode, io, async (app) => {
    const { RAG } = await import('@oneagento/memory');
    if (!app.kernel.services.has(RAG)) {
      io.err('agento: memory is not available (the database could not be opened); run `agento doctor`');
      return EXIT.fatal;
    }
    const rag = app.kernel.services.get(RAG);
    const names = (await rag.store.collections()).filter((n) => !n.endsWith('__reindex'));
    if (sub === 'status') {
      const rows = await Promise.all(names.map((n) => rag.status(n)));
      if (opts.json) io.out(JSON.stringify(rows, null, 2));
      else if (!rows.length) io.out('No searchable collections yet.');
      else {
        for (const r of rows) {
          const model = r.stamp ? `${r.stamp.provider}/${r.stamp.model}${r.stamp.dims ? ` dims=${r.stamp.dims}` : ''}` : 'no vectors (words only)';
          const label = { mismatch: 'REINDEX NEEDED', no_vectors: 'REINDEX SUGGESTED', model_unavailable: 'EMBEDDING MODEL UNAVAILABLE', words_only: 'WORDS ONLY' }[r.problemKind ?? 'mismatch'];
          io.out(`${r.name}  ${r.count} record(s)  ${model}  ${r.problem ? label : 'OK'}`);
          if (r.problem) io.out(`    ${r.problem}`);
        }
      }
      return EXIT.ok;
    }
    const pid = lockHolder(app.paths);
    if (pid) {
      io.err(`agento: this instance is running (pid ${pid}); stop it before re-indexing.`);
      return EXIT.usage;
    }
    let targets = opts.collections.length ? opts.collections : opts.all ? names : [];
    // Only what a reindex fixes: an unreachable model or a missing one is a configuration problem.
    if (!opts.collections.length && !opts.all) targets = (await Promise.all(names.map((n) => rag.status(n)))).filter((r) => r.problemKind === 'mismatch' || r.problemKind === 'no_vectors').map((r) => r.name);
    const unknown = targets.filter((t) => !names.includes(t));
    if (unknown.length) {
      io.err(`agento: no collection named ${unknown.join(', ')} (have: ${names.join(', ') || 'none'})`);
      return EXIT.usage;
    }
    if (!targets.length) {
      io.out('Nothing to re-index: every collection matches the configured embedding model (use --all to re-embed anyway).');
      return EXIT.ok;
    }
    for (const name of targets) {
      const done = await rag.reindex(name, { progress: (n, total) => io.write?.(`\r  ${name}: ${n}/${total}`) });
      if (io.write) io.write('\n');
      io.out(`Re-indexed ${done} record(s) in '${name}'.`);
    }
    return EXIT.ok;
  });
}

/** `agento plugin …` (ADR 0020): edits `plugins:` in agento.yaml and the instance's plugin folder. */
export async function pluginCommand(root: string, mode: RunMode, io: Io, sub: string | undefined, rest: string[], json: boolean, npm: NpmRunner = runNpm): Promise<number> {
  const help = 'plugin list | plugin add <name|path> | plugin remove <name>';
  const arg = rest[0] && pluginName(rest[0]);
  const paths = pathsFor(root);
  if (sub === 'list') {
    return withApp(root, mode, io, (app) => {
      const rows = app.plugins.map((p) => ({ name: p.spec.name, status: p.status, critical: p.spec.critical, ...(p.status === 'loaded' ? {} : { error: p.error }) }));
      const available = OPTIONAL_PLUGINS.filter((o) => !rows.some((r) => r.name === o.name)).map((o) => ({ name: o.name, summary: o.summary, included: resolvePlugin(o.name, root) !== undefined }));
      if (json) {
        io.out(JSON.stringify({ plugins: rows, available }, null, 2));
        return EXIT.ok;
      }
      io.out(rows.length ? 'Plugins (agento.yaml `plugins:`):' : 'No optional plugins are on.');
      for (const r of rows) io.out(`  ${r.status === 'loaded' ? '✓' : '✗'} ${r.name}${r.critical ? ' (critical)' : ''}${'error' in r ? ` — ${r.error}` : ''}`);
      if (available.length) {
        io.out('Available:');
        for (const a of available) io.out(`  ${a.name} — ${a.summary}${a.included ? '' : ' (not installed; `plugin add` installs it)'}`);
      }
      return EXIT.ok;
    });
  }
  if ((sub !== 'add' && sub !== 'remove') || !arg) return usage(io, help);
  const pid = lockHolder(paths);
  if (pid) {
    io.err(`agento: this instance is running (pid ${pid}); stop it first — plugins load at start.`);
    return EXIT.usage;
  }
  if (sub === 'remove') {
    const listed = editPluginList(paths.configFile, arg, 'remove');
    const uninstalled = uninstallPlugin(arg, root, npm);
    if (!listed && !uninstalled) {
      io.err(`agento: '${arg}' is not a plugin of this instance (see \`agento plugin list\`)`);
      return EXIT.usage;
    }
    io.out(`Removed ${arg}${uninstalled ? ' and uninstalled it' : ''}. Its settings in agento.yaml, if any, are kept and do nothing until it is added again.`);
    return EXIT.ok;
  }
  // add: use what this build or the plugin folder already has; otherwise install it.
  let name = arg;
  let installed = false;
  const outdated = outdatedPlugin(arg, root);
  if (outdated || !resolvePlugin(arg, root)) {
    io.out(outdated ? `Updating ${arg} from ${outdated} to ${VERSION} …` : `Installing ${arg} into ${pluginDir(root)} …`);
    try {
      name = installPlugin(arg, root, npm);
      installed = !outdated;
    } catch (err) {
      io.err(`agento: ${err instanceof Error ? err.message : String(err)}`);
      return EXIT.fatal;
    }
  }
  const [loaded] = await loadPlugins([{ name, critical: false }], { baseDir: root, mode });
  if (!loaded || loaded.status !== 'loaded') {
    if (installed) uninstallPlugin(name, root, npm);
    io.err(`agento: ${name} cannot be used as a plugin: ${loaded?.error ?? 'unknown error'}`);
    return EXIT.usage;
  }
  const sections = new SchemaRegistry();
  loaded.feature.schema?.(sections);
  const changed = editPluginList(paths.configFile, name, 'add');
  const known = OPTIONAL_PLUGINS.find((o) => o.name === name);
  io.out(`${changed ? 'Added' : 'Already on:'} ${name}${known ? ` — ${known.summary}` : ''}.`);
  if (sections.keys().length) io.out(`Settings: ${sections.keys().join(', ')} (see \`agento config show\` once it is added).`);
  io.out('It loads the next time the agent starts.');
  return EXIT.ok;
}

export async function main(argv: string[], io: Io = defaultIo()): Promise<number> {
  try {
    return await dispatch(argv, io);
  } catch (err) {
    if (!(err instanceof InstanceFolderError)) throw err;
    io.err(`agento: ${err.message}`);
    return EXIT.fatal;
  }
}

async function dispatch(argv: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        home: { type: 'string' },
        mode: { type: 'string' },
        profile: { type: 'string' },
        here: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        quiet: { type: 'boolean', default: false },
        workers: { type: 'boolean', default: false },
        collection: { type: 'string', multiple: true },
        all: { type: 'boolean', default: false },
        always: { type: 'boolean', default: false },
        admin: { type: 'boolean', default: false },
        source: { type: 'boolean', default: false },
        strict: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        status: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        key: { type: 'string' },
        'valid-days': { type: 'string' },
        connect: { type: 'string' },
        token: { type: 'string' },
        theme: { type: 'string' },
        'no-telegram': { type: 'boolean', default: false },
        'no-discord': { type: 'boolean', default: false },
        from: { type: 'string' },
        apply: { type: 'boolean', default: false },
        user: { type: 'string', multiple: true },
        'memory-export': { type: 'string' },
        'replace-key': { type: 'boolean', default: false },
        'no-workspace': { type: 'boolean', default: false },
        'engine-db': { type: 'string' },
        'scheduler-db': { type: 'string' },
        'sessions-db': { type: 'string' },
        'memory-dir': { type: 'string' },
        model: { type: 'string' },
        filter: { type: 'string' },
        repeat: { type: 'string' },
        'min-pass': { type: 'string' },
        junit: { type: 'string' },
        list: { type: 'boolean', default: false },
      },
    });
  } catch (err) {
    io.err(`agento: ${err instanceof Error ? err.message : String(err)}\nRun \`agento --help\` for usage.`);
    return EXIT.usage;
  }
  const { values: flags, positionals } = parsed;
  const [command = 'run', sub, ...rest] = positionals;
  if (flags.help) {
    io.out(HELP);
    return EXIT.ok;
  }
  if (flags.version || command === 'version') {
    io.out(VERSION);
    return EXIT.ok;
  }
  if (flags.mode && flags.mode !== 'desktop' && flags.mode !== 'server') {
    io.err(`agento: --mode must be 'desktop' or 'server', not '${flags.mode}'`);
    return EXIT.usage;
  }

  const mode = resolveMode(flags.mode, io.env);
  const actor: Actor = { kind: 'operator', id: 'cli', via: 'cli' };

  if (command === 'init') {
    const root = flags.home ?? io.env.AGENTO_HOME ?? '.agento';
    const paths = pathsFor(resolve(io.cwd, root));
    if (flags.profile && !builtinProfiles().includes(flags.profile) && !existsSync(`${paths.profilesDir}/${flags.profile}.yaml`)) {
      io.err(`✗ Unknown profile '${flags.profile}'. Available: ${builtinProfiles().join(', ')}`);
      return EXIT.usage;
    }
    ensureLayout(paths);
    if (existsSync(paths.configFile) && !flags.force) {
      io.out(`An agento.yaml already exists in ${paths.root}; left unchanged (use --force to overwrite).`);
    } else {
      const profile = flags.profile ?? DEFAULT_INIT_PROFILE;
      writeFileSync(paths.configFile, starterConfig(profile));
      io.out(`Created ${paths.configFile} (profile: ${profile}${flags.profile ? '' : '; choose another with --profile'})`);
    }
    const models = await writeReference(paths, mode, io);
    io.out(`Wrote ${join(paths.root, 'config.reference.yaml')} (every setting with its default) and config.schema.json (for editors)`);
    io.out(`Instance folder: ${paths.root}\nNext: ${models ? '`agento doctor` to check it, then `agento chat` to talk to it' : '`agento setup` to choose a model (or write it into agento.yaml yourself)'}.`);
    return EXIT.ok;
  }

  // Team admin tools work on files named on the command line; no instance needed (NET-413/414).
  if (command === 'team') {
    try {
      if (sub === 'keygen') {
        const [path] = rest;
        if (!path) return usage(io, 'team keygen <admin-key.pem>');
        io.out(teamKeygen(resolve(io.cwd, path)));
        return EXIT.ok;
      }
      if (sub === 'sign') {
        const [path] = rest;
        if (!path || !flags.key) return usage(io, 'team sign <roster.yaml> --key <admin-key.pem> [--valid-days <n>]');
        io.out(teamSign(resolve(io.cwd, path), resolve(io.cwd, flags.key), new Date(), flags['valid-days'] === undefined ? undefined : Number(flags['valid-days'])));
        return EXIT.ok;
      }
      return usage(io, 'team keygen <admin-key.pem> | team sign <roster.yaml> --key <admin-key.pem>');
    } catch (err) {
      io.err(`agento: ${err instanceof Error ? err.message : String(err)}`);
      return EXIT.fatal;
    }
  }

  const { root } = resolveInstanceRoot({ home: flags.home, env: io.env, cwd: io.cwd, mode });

  if (command === 'setup') {
    if (sub) return usage(io, 'setup [--here]');
    if (!interactive(io)) {
      io.err('agento: setup asks questions, so it needs a terminal. Without one: `agento init`, then write providers, models and positions into agento.yaml.');
      return EXIT.usage;
    }
    const at = flags.here && !flags.home ? resolve(io.cwd, '.agento') : root;
    const done = await runSetup(at, mode, io);
    if (done.chat) return dispatch(['chat', '--home', at, '--mode', mode], io);
    letGoOfKeyboard(io);
    return done.code;
  }

  switch (command) {
    case 'doctor':
      return withApp(root, mode, io, (app) => {
        const snapshot = app.kernel.diagnostics.snapshot();
        if (flags.json) io.out(JSON.stringify(snapshot, null, 2));
        else {
          io.out(`Instance: ${app.paths.root}\nMode: ${mode}\n${formatReport(snapshot, { verbose: true })}`);
          // This process read the file just now; an agent that runs already may still use what was in it before.
          const pid = lockHolder(app.paths);
          if (pid && existsSync(app.paths.configFile) && statSync(app.paths.configFile).mtimeMs > statSync(app.paths.lockFile).mtimeMs) io.out(`The agent is running (pid ${pid}), and agento.yaml changed after it started. Restart it to use the changes, unless you reloaded it since.`);
        }
        return snapshot.ready && !app.config.issues().some((i) => i.severity === 'error') ? EXIT.ok : EXIT.usage;
      });

    case 'mcp': {
      if (sub === 'import') return importMcp(root, mode, io, rest[0], flags.workers === true);
      if (sub !== 'serve-stdio') return usage(io, 'mcp serve-stdio|import <file>');
      const { relayStdio, serveStdio } = await import('@oneagento/mcp');
      const paths = pathsFor(root);
      // stdout carries the MCP protocol here, so nothing else may be printed to it.
      const running = readServerInfo(paths);
      if (running) {
        await relayStdio(`${baseUrl(running)}/mcp`, readIfExists(paths.adminTokenFile)?.trim() ?? '');
        return EXIT.ok;
      }
      const app = await createApp({ root, mode, env: io.env, listen: false, logSink: jsonSink((line) => void process.stderr.write(line)) });
      try {
        const started = await app.start();
        if (started.failed.some((f) => f.name === 'engine')) {
          io.err('agento: the agent could not start; run `agento doctor`');
          return EXIT.fatal;
        }
        const { AUTH } = await import('@oneagento/auth');
        await serveStdio(app.kernel.services, app.kernel.services.get(AUTH).console(), VERSION);
        return EXIT.ok;
      } catch (err) {
        if (err instanceof InstanceLockedError) {
          io.err(`agento: ${err.message}`);
          return EXIT.fatal;
        }
        throw err;
      } finally {
        await app.stop();
      }
    }

    case 'backup': {
      if (!sub) return usage(io, 'backup <new folder>');
      const target = resolve(io.cwd, sub);
      return withApp(root, mode, io, async (app) => {
        try {
          const r = await backupInstance(app.paths, String(app.config.get('storage.dsn')), target);
          io.out(`✓ Backed up ${app.paths.root} to ${r.target} (${r.files} files${r.database.copied ? ' and the database' : ''}).`);
          if (!r.database.copied) io.out(`! Database not copied: ${r.database.reason}.`);
          io.out('It holds keys and secrets (owner-only). Check it with `agento doctor --home <dir>`; restore by copying it back while the agent is stopped.');
          return EXIT.ok;
        } catch (err) {
          io.err(`agento: backup failed: ${err instanceof Error ? err.message : String(err)}`);
          return EXIT.usage;
        }
      });
    }

    case 'security':
      if (sub !== 'check') return usage(io, 'security check');
      return withApp(root, mode, io, async (app) => {
        const { POSTURE } = await import('@oneagento/auth');
        const posture = app.kernel.services.get(POSTURE);
        const findings = posture.check();
        const accepted = new Set(posture.accepted());
        if (flags.json) io.out(JSON.stringify(findings.map((f) => ({ ...f, accepted: accepted.has(f.code) })), null, 2));
        else {
          for (const f of findings) io.out(`${f.level === 'error' ? (accepted.has(f.code) ? '~' : '✗') : '!'} ${f.code}\n    ${f.message}${accepted.has(f.code) ? ' (accepted)' : ''}\n    Fix: ${f.fix}`);
          const open = findings.filter((f) => f.level === 'error' && !accepted.has(f.code));
          const errors = open.length;
          const httpBlocked = open.some((f) => (f.surface ?? 'http') === 'http') && (mode === 'server' || posture.exposed());
          const others = [...new Set(open.map((f) => f.surface ?? 'http').filter((x) => x !== 'http'))];
          io.out(findings.length === 0 ? 'No security problems found.' : `${errors} error(s), ${findings.length - errors} warning(s) or accepted.${httpBlocked ? ' The HTTP server will not start until the errors are fixed or accepted.' : ''}${others.length ? ` Refused until fixed or accepted: ${others.join(', ')}.` : ''}`);
        }
        return findings.some((f) => f.level === 'error' && !accepted.has(f.code)) ? EXIT.usage : EXIT.ok;
      });

    case 'validate':
      return withApp(root, mode, io, (app) => {
        const issues = app.config.issues().filter((i) => i.severity !== 'info');
        const errors = issues.filter((i) => i.severity === 'error').length;
        const failed = errors > 0 || (flags.strict && issues.length > 0);
        if (flags.json) io.out(JSON.stringify({ valid: !failed, sources: app.config.describeSources(), issues }, null, 2));
        else {
          for (const i of issues) io.out(`${i.severity === 'error' ? '✗' : '!'} ${formatIssue(i, { fix: true })}`);
          io.out(failed ? `Invalid: ${errors} error(s), ${issues.length - errors} warning(s).` : issues.length ? `Valid, with ${issues.length} warning(s).` : 'Valid.');
          if (!failed) io.out('This is about the file. `agento doctor` also checks keys, plugins and prompt files.');
        }
        return failed ? EXIT.usage : EXIT.ok;
      });

    case 'migrate':
      return migrateCommand(root, io, sub, {
        apply: flags.apply === true, users: flags.user ?? [], replaceKey: flags['replace-key'] === true, workspace: flags['no-workspace'] !== true, json: flags.json === true,
        force: flags.force === true, quiet: flags.quiet === true,
        ...(flags.from ? { from: flags.from } : {}), ...(flags['memory-export'] ? { memoryExport: flags['memory-export'] } : {}),
        ...(flags['engine-db'] ? { engineDb: flags['engine-db'] } : {}), ...(flags['scheduler-db'] ? { schedulerDb: flags['scheduler-db'] } : {}),
        ...(flags['sessions-db'] ? { sessionsDb: flags['sessions-db'] } : {}), ...(flags['memory-dir'] ? { memoryDir: flags['memory-dir'] } : {}),
      }, (fn) => withApp(root, mode, io, fn), mode);

    case 'memory':
      return memoryCommand(root, mode, io, sub, { collections: flags.collection ?? [], all: flags.all === true, json: flags.json === true });

    case 'config':
      return withApp(root, mode, io, (app) => {
        const cfg = app.config;
        const writing = sub === 'set' || sub === 'unset' || sub === 'reset';
        const pid = writing ? lockHolder(app.paths) : undefined;
        if (pid) {
          io.err(`agento: this instance is running (pid ${pid}); change settings through its API so the running process sees them.`);
          return EXIT.usage;
        }
        switch (sub) {
          case 'show': {
            const values = cfg.snapshot().values;
            if (!flags.source) {
              io.out(JSON.stringify(redactSecrets(values), null, 2));
              return EXIT.ok;
            }
            for (const path of leafPaths(values)) {
              const e = cfg.explain(path);
              io.out(`${path} = ${JSON.stringify(e.value)}   [${e.layer}${e.locked ? ', locked' : ''}]`);
            }
            return EXIT.ok;
          }
          case 'get':
          case 'explain': {
            const path = rest[0];
            if (!path) return usage(io, `config ${sub} <path>`);
            const e = cfg.explain(path);
            if (!e.known) {
              io.err(`agento: unknown setting '${path}'`);
              return EXIT.usage;
            }
            io.out(sub === 'get' ? JSON.stringify(e.value, null, 2) : JSON.stringify(e, null, 2));
            return EXIT.ok;
          }
          case 'set':
          case 'unset': {
            const [path, raw] = rest;
            if (!path || (sub === 'set' && raw === undefined)) return usage(io, sub === 'set' ? 'config set <path> <value>' : 'config unset <path>');
            const result = cfg.patch([{ path, value: sub === 'set' ? parseValue(raw as string) : undefined }], actor);
            for (const r of result.rejected) io.err(`✗ ${r.path}: ${r.reason}`);
            for (const a of result.applied) {
              io.out(a.impact === 'restart' ? `✓ ${a.path} saved; takes effect after a restart` : `✓ ${a.path} ${sub === 'set' ? 'set' : 'restored'} (${a.impact.replace('_', ' ')})`);
            }
            return result.rejected.length ? EXIT.usage : EXIT.ok;
          }
          case 'reset':
            cfg.reset();
            io.out('✓ All runtime changes removed; configuration is back to agento.yaml.');
            return EXIT.ok;
          default:
            return usage(io, 'config show|get|explain|set|unset|reset');
        }
      });

    case 'secrets': {
      const [name = '', given] = rest;
      let value = given ?? '';
      if (sub === 'set') {
        const names = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
        if (!name) return usage(io, 'secrets set <NAME> (asks for the value, or reads it from a pipe)');
        if (names.test(name) && given === undefined) value = await readSecret(io, `Value for ${name} (it is not shown): `);
        if (!names.test(name) || secretName(value)) {
          io.err('agento: secret names use letters, digits, _ . - and the value must be the secret itself, not a reference');
          return EXIT.usage;
        }
        if (!value) {
          io.err('agento: no value given; nothing was stored');
          return EXIT.usage;
        }
      }
      return withApp(root, mode, io, (app) => {
        switch (sub) {
          case 'list': {
            const names = app.secrets.names();
            const missing = app.secrets.missing(app.config.snapshot().values);
            for (const n of names) io.out(`${n.name}   [${n.store}]`);
            for (const m of missing) io.out(`${m.name}   [missing — used by ${m.path}]`);
            if (!names.length && !missing.length) io.out('No secrets stored.');
            return EXIT.ok;
          }
          case 'set': {
            app.secrets.store(name, value);
            io.out(`✓ ${name} stored. Refer to it in config as \${secret:${name}}`);
            return EXIT.ok;
          }
          case 'rm': {
            if (!name) return usage(io, 'secrets rm <NAME>');
            io.out(app.secrets.remove(name) ? `✓ ${name} removed.` : `No stored secret named ${name}.`);
            return EXIT.ok;
          }
          default:
            return usage(io, 'secrets list|set|rm');
        }
      });
    }

    case 'eval':
      return withApp(root, mode, io, (app) => evalCommand(app, io, [sub, ...rest].filter((p): p is string => Boolean(p)), parsed.values));

    case 'task':
    case 'chat': {
      const text = [sub, ...rest].filter(Boolean).join(' ');
      if (command === 'task' && !text) return usage(io, 'task "<what to do>"');
      // An agent already running on this folder: talk to it instead of starting a second one.
      const running = readServerInfo(pathsFor(root));
      if (running) {
        const token = readIfExists(pathsFor(root).adminTokenFile)?.trim() ?? '';
        try {
          if (command === 'task') {
            const reply = await api<{ status: string; text: string }>(baseUrl(running), token, 'POST', '/api/v2/messages', { text, wait: true });
            return printTaskReply(reply, io) === 0 ? EXIT.ok : EXIT.usage;
          }
          io.out(`Connected to the agent running on port ${running.port} (pid ${running.pid}).`);
          const backend = await remoteBackend(baseUrl(running), token);
          return await withChatIo(io, (chat) => runChat(backend, chat));
        } catch (err) {
          io.err(`agento: ${err instanceof Error ? err.message : String(err)}`);
          return EXIT.fatal;
        }
      }
      const app = await createApp({ root, mode, env: io.env, listen: false, logSink: () => undefined });
      // As the engine sees it: without a position, the first chat model talks.
      if (!app.config.get<string | undefined>('positions.agent') && !app.config.get<{ kind: string }[]>('models').some((m) => m.kind === 'chat')) {
        await app.stop();
        if (command === 'task' || !interactive(io)) {
          io.err('agento: no model is set up yet. Run `agento setup`.');
          return EXIT.usage;
        }
        io.out('No model is set up yet, so the agent cannot answer.');
        const answer = await withPrompter(io, (p) => p.ask('Set one up now? [Y/n] '));
        if (answer === undefined || !/^(y|yes)?$/i.test(answer)) {
          letGoOfKeyboard(io);
          io.out('Run `agento setup` when you want to.');
          return EXIT.usage;
        }
        return dispatch(['setup', '--home', root, '--mode', mode], io);
      }
      try {
        const started = await app.start();
        const engine = started.failed.find((f) => f.name === 'engine' || f.name === 'llm');
        if (engine) {
          io.err(`agento: the agent could not start: ${engine.error} (\`agento doctor\` says why)`);
          return EXIT.fatal;
        }
        if (command === 'task') return (await runTask(app, text, io)) === 0 ? EXIT.ok : EXIT.usage;
        return await withChatIo(io, (chat) => runChat(app, chat));
      } catch (err) {
        if (err instanceof InstanceLockedError) {
          io.err(`agento: ${err.message}`);
          return EXIT.fatal;
        }
        throw err;
      } finally {
        await app.stop();
      }
    }

    case 'tui':
      return tuiCommand(root, mode, io, { ...(flags.connect ? { connect: flags.connect } : {}), ...(flags.token ? { token: flags.token } : {}), ...(flags.theme ? { theme: flags.theme } : {}) });

    case 'plugin':
    case 'plugins':
      return pluginCommand(root, mode, io, sub, rest, flags.json === true);

    case 'p2p':
      return p2pCommand(root, io, sub, rest, flags.json === true, flags.always === true);

    case 'a2a':
      return a2aCommand(root, mode, io, sub, rest, flags.json === true, typeof flags.status === 'string' ? flags.status : undefined);

    case 'pair':
      return sub ? usage(io, 'pair [--admin]') : pairCommand(root, mode, io, { admin: flags.admin === true, force: flags.force === true, json: flags.json === true });

    case 'devices':
      return devicesCommand(root, mode, io, sub, rest[0], flags.json === true);

    case 'auth':
      return rest.length ? usage(io, 'auth public-key | auth rotate-key | auth new-secret') : authCommand(root, mode, io, sub, flags.json === true);

    case 'identity':
      // NET-412: makes the agent key if there is none yet.
      io.out(showIdentity(root).trimEnd());
      return EXIT.ok;

    case 'run':
      return run(root, mode, io, RUN_CHANNEL_FLAGS.filter((type) => flags[`no-${type}`]), flags.json === true);

    default: {
      const meant = closestCommand(command);
      io.err(`agento: unknown command '${command}'${meant ? `. Did you mean \`agento ${meant}\`?` : ''}\nRun \`agento --help\` for usage.`);
      return EXIT.usage;
    }
  }
}

async function run(root: string, mode: RunMode, io: Io, channelsOff: RunChannel[] = [], json = false): Promise<number> {
  const app = await createApp({ root, mode, env: io.env, channelsOff });
  let result;
  try {
    result = await app.start();
  } catch (err) {
    if (err instanceof InstanceLockedError) {
      io.err(`agento: ${err.message}`);
      return EXIT.fatal;
    }
    throw err;
  }
  const snapshot = app.kernel.diagnostics.snapshot();
  const fatal = result.fatal && mode === 'server';
  const port = app.http?.boundPort;
  const url = port ? `http://${String(app.config.get('server.host'))}:${port}` : undefined;
  // `--json`: the startup report as one JSON object, for scripts and supervisors (spec 01 #30).
  if (json) {
    io.out(JSON.stringify({
      ...snapshot, instance: app.paths.root, mode, config: app.config.describeSources(), listening: url ?? null,
      admin_token_file: app.adminToken.created ? app.paths.adminTokenFile : undefined, exiting: fatal,
    }));
  } else io.out(formatReport(snapshot));
  if (fatal) {
    io.err('agento: a required component failed to start; exiting (server mode).');
    await app.stop();
    return EXIT.fatal;
  }
  if (!json) {
    if (url) io.out(`Listening on ${url}  (health: /health/ready)`);
    if (url && app.plugins.some((p) => p.spec.name === WEB_APP.plugin && p.status === 'loaded')) io.out(webAppLine(app.config, url));
    if (app.adminToken.created) io.out(`Admin token created: ${app.paths.adminTokenFile} (shown once here; keep it private)`);
    io.out(`Instance: ${app.paths.root}   Mode: ${mode}${mode === 'desktop' ? '   Press Ctrl+C to stop.' : ''}`);
  }

  const restart = app.kernel.services.tryGet(RESTART);
  const signal = await Promise.race([(io.untilSignal ?? untilProcessSignal)(), ...(restart ? [restart.wait().then(() => 'restart' as const)] : [])]);
  app.logger.info('shutting down', { signal });
  await app.stop();
  return signal === 'SIGINT' ? EXIT.interrupted : EXIT.ok;
}

function leafPaths(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) {
    const identified = value.length > 0 && value.every((v) => typeof v === 'object' && v !== null && typeof (v as { id?: unknown }).id === 'string');
    return identified ? value.flatMap((v) => leafPaths(v, `${prefix}[${(v as { id: string }).id}]`)) : [prefix];
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value);
    return entries.length ? entries.flatMap(([k, v]) => leafPaths(v, prefix ? `${prefix}.${k}` : k)) : [prefix];
  }
  return [prefix];
}

function redactSecrets(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v));
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactSecrets(v, k)]));
  if (typeof value === 'string' && /(api_?key|token|secret|password)$/i.test(key) && value !== '' && !secretName(value)) return '***';
  return value;
}
