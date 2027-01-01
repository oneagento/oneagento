import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLOCK, CONFIG, ConfigService, REDACTOR, EnvSecretStore, FileSecretStore, MemoryOverlayStore, Redactor, SchemaRegistry, SECRETS, SecretResolver, buildConfig, getAt,
  registerCoreSchema,
} from '@oneagento/config';
import type { ConfigIssue, Feature, LoadInput, OverlayStore } from '@oneagento/config';
import { systemClock } from '@oneagento/contracts';
import type { Clock } from '@oneagento/contracts';
import { Kernel, LOCKS, LOGS, LOG_LEVELS, METRICS, MemoryLocks, MemoryRateLimiter, Metrics, RATE_LIMITER, colorWanted, createLogger, describeError, fileSink, jsonSink, mapSink, prettySink, ringSink, sweepLogs, teeSink, token } from '@oneagento/kernel';
import type { AgentoPlugin, LogLevel, LogSink, Logger, Locks, StartResult } from '@oneagento/kernel';
import { BLOBS, MEDIA, MediaStore, CONVERSATIONS, ConversationStore, DB, DbOverlayStore, JOBS, JobQueue, LocalBlobStore, PENDING_CALLS, PendingCalls, PgAdvisoryLocks, parsePostgresDsn, withTablePrefix, SECURITY_EVENTS, SecurityEventsRepo, USERS, UsersRepo, dialectOf, isPostgresDsn, migrate, openDb, pgvectorStatus } from '@oneagento/store';
import type { PgvectorState } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { authFeature } from '@oneagento/auth';
import { discordFeature } from '@oneagento/channel-discord';
import { telegramFeature } from '@oneagento/channel-telegram';
import { channelsFeature } from '@oneagento/channels';
import { BUS_TRANSPORT, engineFeature } from '@oneagento/engine';
import { llmFeature } from '@oneagento/llm';
import { a2aFeature } from '@oneagento/a2a';
import { instanceMetrics } from './metrics.ts';
import { VERSION } from './version.ts';
import { mcpFeature } from '@oneagento/mcp';
import { networkFeature } from '@oneagento/network';
import { p2pFeature } from '@oneagento/p2p';
import { memoryFeature } from '@oneagento/memory';
import { HTTP_SERVER, serverFeature } from '@oneagento/server';
import type { HttpServer } from '@oneagento/server';
import { skillsFeature, toolsCoreFeature } from '@oneagento/tools-core';
import { heartbeatFeature, inboundFeature, notifierFeature, triggersFeature } from '@oneagento/triggers';
import { acquireLock, ensureAdminToken, ensureLayout, pathsFor, readIfExists } from './instance.ts';
import type { InstancePaths, RunMode } from './instance.ts';
import { writeServerInfo } from './remote.ts';
import { OPTIONAL_PLUGINS, loadPlugins, pluginSpecs } from './plugins.ts';
import { optionalPluginAbilities } from './plugin-abilities.ts';
import type { LoadedPlugin } from './plugins.ts';

export const PATHS = token<InstancePaths>('paths');

const BUILTIN_PROFILES = join(dirname(fileURLToPath(import.meta.url)), '..', 'profiles');

/** The profile `init` writes when none is named: a private assistant on this machine (spec 12 SEC-V06). */
export const DEFAULT_INIT_PROFILE = 'personal';

export function builtinProfiles(): string[] {
  return ['personal', 'public_chatbot', 'server_bot', 'sandbox', 'team_node'];
}

/** The feature packages every instance runs. Optional plugins are added on top. */
/** Chat channels a run can keep off with `--no-<type>`. */
export const RUN_CHANNEL_FLAGS = ['telegram', 'discord'] as const;
export type RunChannel = (typeof RUN_CHANNEL_FLAGS)[number];

export function defaultFeatures(root: string, server: { mode: RunMode; listen?: boolean } = { mode: 'desktop', listen: false }, channelsOff: readonly RunChannel[] = []): Feature[] {
  const off = (type: RunChannel) => (channelsOff.includes(type) ? { offForRun: `--no-${type}` } : {});
  return [
    // The admin token file is read at the moment of use, so replacing it rotates the token.
    authFeature({ adminToken: () => readIfExists(pathsFor(root).adminTokenFile)?.trim() || undefined }),
    llmFeature({ captureDir: join(root, 'logs', 'llm') }),
    engineFeature({ sessionLogDir: join(root, 'logs', 'sessions'), baseDir: root }),
    toolsCoreFeature({ baseDir: root }),
    skillsFeature({ baseDir: root }),
    mcpFeature({ baseDir: root }),
    memoryFeature({ baseDir: root }),
    networkFeature({ baseDir: root }),
    a2aFeature({ version: VERSION, baseDir: root }),
    p2pFeature(),
    serverFeature({ ...server, version: VERSION }),
    triggersFeature({ endsWithCaller: server.listen === false }),
    heartbeatFeature(),
    notifierFeature(),
    inboundFeature({ baseDir: root }),
    channelsFeature(),
    telegramFeature(off('telegram')),
    discordFeature(off('discord')),
  ];
}

export interface AppOptions {
  root: string;
  mode: RunMode;
  env?: Record<string, string | undefined>;
  clock?: Clock;
  /** Feature packages: their config sections and plugins. Default: `defaultFeatures()`. */
  features?: Feature[];
  /** Extra plugins to load after the platform and feature ones. */
  plugins?: AgentoPlugin[];
  /** Tests pass a sink to capture logs; default is chosen by run mode. */
  logSink?: LogSink;
  /** Start the HTTP listener. Off for one-shot commands such as `doctor`. */
  listen?: boolean;
  /** Chat channels this run does not start (`agento run --no-telegram`), whatever the config says. */
  channelsOff?: readonly RunChannel[];
}

export interface App {
  kernel: Kernel;
  config: ConfigService;
  secrets: SecretResolver;
  paths: InstancePaths;
  logger: Logger;
  mode: RunMode;
  http?: HttpServer;
  adminToken: { token: string; created: boolean };
  /** The optional plugins named under `plugins:` and what became of each (ADR 0020). */
  plugins: LoadedPlugin[];
  /** Loads plugins and runs config checks without starting services or taking the instance lock. */
  check(): Promise<void>;
  start(): Promise<StartResult>;
  stop(): Promise<void>;
}

function sourcesFor(paths: InstancePaths, env: Record<string, string | undefined>): () => Omit<LoadInput, 'overlay'> {
  return () => {
    const text = readIfExists(paths.configFile);
    return {
      instance: text === undefined ? undefined : { text, source: paths.configFile },
      profile: (name) => {
        for (const file of [join(paths.profilesDir, `${name}.yaml`), join(BUILTIN_PROFILES, `${name}.yaml`)]) {
          if (existsSync(file)) return { text: readFileSync(file, 'utf8'), source: file };
        }
        return undefined;
      },
      env,
      readFile: readIfExists,
    };
  };
}

/** One problem, with `file:line:column` and, when known, what to do about it. */
export function formatIssue(issue: ConfigIssue, opts: { fix?: boolean } = {}): string {
  const where = issue.source ? ` (${issue.source}${issue.line ? `:${issue.line}${issue.column ? `:${issue.column}` : ''}` : ''})` : '';
  return `${issue.path ? `${issue.path}: ` : ''}${issue.message}${where}${opts.fix && issue.fix ? `\n    fix: ${issue.fix}` : ''}`;
}

/**
 * Builds a running instance: config → secrets → database → kernel. Nothing here throws for
 * a configuration problem; problems become diagnostics and the instance starts degraded.
 */
function levelOverrides(raw: unknown): Record<string, LogLevel> {
  if (!raw || typeof raw !== 'object') return {};
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, LogLevel] => LOG_LEVELS.includes(e[1] as LogLevel)));
}

/** How often a copy of the agent looks for settings that another one changed. */
const SETTINGS_EVERY_MS = 2000;

/** The password in a postgres:// DSN, so logs and errors never show it. */
function passwordOf(dsn: string): string | undefined {
  try {
    const p = new URL(dsn).password;
    return p ? decodeURIComponent(p) : undefined;
  } catch {
    return undefined;
  }
}

export async function createApp(opts: AppOptions): Promise<App> {
  const env = opts.env ?? process.env;
  const features = [...(opts.features ?? defaultFeatures(resolve(opts.root), { mode: opts.mode, listen: opts.listen }, opts.channelsOff))];
  const clock = opts.clock ?? systemClock;
  const paths = pathsFor(opts.root);
  ensureLayout(paths);

  const registry = new SchemaRegistry();
  registerCoreSchema(registry);
  for (const f of features) f.schema?.(registry);
  for (const p of OPTIONAL_PLUGINS) for (const section of p.sections) registry.reserve(section, p.name);
  const sources = sourcesFor(paths, env);

  // Optional plugins named in agento.yaml: imported before config loads, so their sections are known.
  const plugins = await loadPlugins(pluginSpecs(getAt(buildConfig(registry, sources()).config, 'plugins')), { baseDir: paths.root, mode: opts.mode });
  for (const p of plugins) {
    if (p.status !== 'loaded') continue;
    try {
      p.feature.schema?.(registry);
      features.push(p.feature);
    } catch (err) {
      registry.remove(p.feature.name);
      Object.assign(p, { status: 'invalid', error: `its settings could not be registered: ${describeError(err)}` });
    }
  }

  features.push(optionalPluginAbilities(plugins));

  // Boot keys (storage, logging, server) come from the file side only.
  const boot = buildConfig(registry, sources());
  const bootConfig = boot.config;
  const secrets = new SecretResolver([new EnvSecretStore(env), new FileSecretStore(paths.secretsFile)]);
  const redactor = new Redactor();

  const level = (getAt(bootConfig, 'logging.level') as LogLevel | undefined) ?? 'info';
  const format = getAt(bootConfig, 'logging.format') as string;
  const sinks: LogSink[] = [];
  if (opts.logSink) sinks.push(opts.logSink);
  else {
    sinks.push(format === 'json' || (format === 'auto' && opts.mode === 'server') ? jsonSink() : prettySink(undefined, colorWanted(env, process.stderr.isTTY)));
    if (getAt(bootConfig, 'logging.file.enabled') !== false && opts.mode === 'desktop') {
      sinks.push(fileSink({
        path: join(paths.logsDir, 'agento.jsonl'),
        maxSizeBytes: Number(getAt(bootConfig, 'logging.file.max_size_mb')) * 1024 * 1024,
        maxFiles: Number(getAt(bootConfig, 'logging.file.max_files')),
        retentionDays: Number(getAt(bootConfig, 'logging.file.retention_days')),
      }));
    }
  }
  // The last lines stay in memory for the logs API; the level can change while running (`logging.level`).
  const ring = ringSink(1000);
  sinks.push(ring.sink);
  const levelRef = { value: level, per: levelOverrides(getAt(bootConfig, 'logging.levels')) };
  // `logging.levels` overrides by subsystem: a logger's `subsystem` binding, else its `plugin`.
  const levelFor = (b: Record<string, unknown>) => levelRef.per[String(b.subsystem ?? '')] ?? levelRef.per[String(b.plugin ?? '')] ?? levelRef.value;
  const logger = createLogger(mapSink((r) => redactor.deep(r), teeSink(...sinks)), levelFor);

  const kernel = new Kernel({ clock, logger });
  const diag = kernel.diagnostics;
  for (const p of plugins) {
    if (p.status === 'loaded') {
      if (p.outdated) diag.for(`plugin-version:${p.spec.name}`).notice(`${p.spec.name} is version ${p.outdated}, this agento is ${VERSION}`, { fix: { kind: 'install', hint: `agento plugin add ${p.spec.name}` } });
      continue;
    }
    // A plugin that is named but cannot load never stops the rest; a critical one keeps the instance not ready.
    diag.for(`plugin:${p.spec.name}`, { critical: p.spec.critical }).failed(p.error, p.status === 'missing' ? { fix: { kind: 'install', hint: `agento plugin add ${p.spec.name}` } } : {});
  }

  // Database. If it cannot open, the instance still starts: config stays file-only.
  let db: Db | undefined;
  let overlay: OverlayStore = new MemoryOverlayStore();
  // A Postgres DSN carries a password: `postgres://agento:${secret:PG_PASSWORD}@host/db` keeps it in secrets.env.
  const { value: address, missing: dsnMissing } = secrets.interpolate(String(getAt(bootConfig, 'storage.dsn')));
  const prefix = String(getAt(bootConfig, 'storage.prefix') ?? '');
  let dsn = address;
  // A wrong name counts as none in the settings; here that would mean the tables of whoever else uses this database.
  const wrongPrefix = isPostgresDsn(address) ? boot.issues.find((i) => i.path === 'storage.prefix' && i.severity !== 'info') : undefined;
  const dsnPassword = isPostgresDsn(address) ? passwordOf(address) : undefined;
  if (dsnPassword) redactor.add(dsnPassword);
  try {
    if (dsnMissing.length) throw new Error(`storage.dsn refers to ${dsnMissing.join(', ')}, which is not set (agento secrets set ${dsnMissing[0] ?? 'NAME'} <value>)`);
    if (wrongPrefix) throw new Error('storage.prefix is not a valid name, and without it this agent could use the tables of another');
    dsn = withTablePrefix(address, prefix);
    const poolMax = Number(getAt(bootConfig, 'storage.pool_max'));
    db = openDb({ dsn, baseDir: paths.root, ...(Number.isFinite(poolMax) && poolMax > 0 ? { poolMax } : {}) });
    const report = await migrate(db);
    if (report.error) throw new Error(`migration failed: ${report.error}`);
    const dbOverlay = new DbOverlayStore(db, (err) => logger.warn('could not save a runtime config change', { error: describeError(err) }), { shared: dialectOf(db) === 'postgres' });
    await dbOverlay.init();
    overlay = dbOverlay;
    const kind = dialectOf(db) === 'postgres' ? `Postgres, tables in '${parsePostgresDsn(dsn).schema ?? 'public'}'` : 'SQLite';
    diag.for('store', { critical: true }).ok(report.applied.length ? `${kind}; migrated (${report.applied.length} applied)` : `${kind}; ready`);
    if (report.pgvectorError) logger.warn('could not set up pgvector; vector search stays exact', { error: report.pgvectorError });
    if (report.pgvector) await reportPgvector(db, report.pgvector, diag.for('vectors'));
  } catch (err) {
    db = undefined;
    diag.for('store', { critical: true }).failed(`database unavailable: ${describeError(err)}`, {
      fix: wrongPrefix ? { kind: 'config', path: 'storage.prefix', hint: wrongPrefix.message.split(';')[0] ?? '' } : { kind: 'config', path: 'storage.dsn', hint: isPostgresDsn(dsn) ? 'check that the Postgres server is reachable and the user, password and database are right' : 'check that the path is writable, or set storage.dsn' },
    });
  }

  const config = new ConfigService({ registry, store: overlay, sources, secrets, now: () => clock.now(), onBuilt: () => reportConfig() });
  const reportConfig = () => {
    // Secrets from any store (environment included) are masked wherever text is stored or shown.
    redactor.add(...secrets.referenced(config.snapshot().values));
    const issues = config.issues().filter((i) => i.severity !== 'info');
    const errors = issues.filter((i) => i.severity === 'error');
    // Names where the settings come from.
    const from = config.describeSources();
    if (issues.length === 0) diag.for('config').ok(existsSync(paths.configFile) ? from : 'no agento.yaml — running on defaults');
    else {
      diag.for('config').degraded(`${issues.length} config problem${issues.length > 1 ? 's' : ''} (${errors.length} error${errors.length === 1 ? '' : 's'}) in ${from}`, {
        detail: issues.map((i) => formatIssue(i)).join('\n'),
        fix: { kind: 'config', hint: 'run `agento validate` for details' },
      });
    }
    const missing = secrets.missing(config.snapshot().values);
    if (missing.length === 0) diag.for('secrets').ok();
    else {
      diag.for('secrets').degraded(`${missing.length} secret${missing.length > 1 ? 's are' : ' is'} not set: ${missing.map((m) => m.name).join(', ')}`, {
        detail: missing.map((m) => `${m.path} → ${m.name}`).join('\n'),
        fix: { kind: 'env', path: missing[0]?.name, hint: 'set it with `agento secrets set <NAME> <value>` or as an environment variable' },
      });
    }
  };
  reportConfig();
  for (const { name } of secrets.names()) redactor.add(secrets.lookup(name));

  config.subscribe('logging.level', () => {
    const next = config.get<LogLevel>('logging.level');
    if (LOG_LEVELS.includes(next)) levelRef.value = next;
  });
  config.subscribe('logging.levels', () => {
    levelRef.per = levelOverrides(config.get('logging.levels'));
  });
  kernel.services.provideValue(LOGS, { recent: ring.records, sessionsDir: join(paths.logsDir, 'sessions'), jobsDir: join(paths.logsDir, 'jobs') });
  kernel.services.provideValue(CONFIG, config);
  kernel.services.provideValue(SECRETS, secrets);
  kernel.services.provideValue(CLOCK, clock);
  kernel.services.provideValue(REDACTOR, redactor);
  kernel.services.provideValue(PATHS, paths);
  const metrics = new Metrics();
  kernel.services.provideValue(METRICS, metrics);
  if (db) {
    const database = db;
    kernel.services.provideValue(DB, database);
    kernel.services.provide(JOBS, () => new JobQueue(database, clock));
    kernel.services.provide(CONVERSATIONS, () => new ConversationStore(database, () => clock.now()));
    kernel.services.provide(PENDING_CALLS, () => new PendingCalls(database, () => clock.now()));
    kernel.services.provide(USERS, () => new UsersRepo(database, () => clock.now()));
    kernel.services.provide(SECURITY_EVENTS, () => new SecurityEventsRepo(database, () => clock.now()));
  }
  kernel.services.provide(BLOBS, () => new LocalBlobStore(join(paths.root, String(config.get('storage.media_dir')).replace(/^\.\//, ''))));
  // One process by default; a plugin (`@oneagento/bus-redis`) may replace these to share them across replicas.
  let ownLocks: Locks | undefined;
  kernel.services.provide(RATE_LIMITER, () => new MemoryRateLimiter());
  kernel.services.provide(LOCKS, () => (ownLocks = db && dialectOf(db) === 'postgres' ? new PgAdvisoryLocks(dsn) : new MemoryLocks()));
  if (db) {
    const database = db;
    // The quota is read on each upload (live); the `media` section comes with the server feature.
    kernel.services.provide(MEDIA, (c) => new MediaStore(database, c.get(BLOBS), () => clock.now(), () => Number(c.get(CONFIG).get('media.quota_mb_per_user') ?? 0) * 1024 * 1024));
  }

  const adminToken = ensureAdminToken(paths);
  redactor.add(adminToken.token);


  // Log retention by age, also on a quiet instance that never rotates (spec 01 #2, 03 D3).
  // `sessions/` goes with conversation retention (engine housekeeping).
  let sweepTimer: NodeJS.Timeout | undefined;
  let stopMetrics: (() => void) | undefined;
  const sweep = () => {
    try {
      const removed = sweepLogs(paths.logsDir, { retentionDays: Number(config.get('logging.file.retention_days')), now: () => clock.now(), skip: ['sessions'] });
      if (removed) logger.info('removed old log files', { removed });
    } catch (err) {
      logger.warn('log retention sweep failed', { error: describeError(err) });
    }
  };

  // Copies of the agent on one Postgres share the changes made while they run.
  let syncTimer: NodeJS.Timeout | undefined;
  let syncFailed = false;
  const followSettings = () => {
    syncTimer = setTimeout(() => {
      config.sync().then((r) => {
        syncFailed = false;
        if (r?.changed.length || r?.pendingRestart.length) logger.info('settings changed by another copy of this agent', { changed: r.changed, ...(r.pendingRestart.length ? { after_restart: r.pendingRestart } : {}) });
        if (r?.skipped.length) logger.warn('settings changed by another copy are not used here: the file or environment of this copy says something else', { settings: r.skipped });
      }, (err: unknown) => {
        if (!syncFailed) logger.warn('could not look for settings changed by other copies; trying again', { error: describeError(err) });
        syncFailed = true;
      }).finally(() => void (syncTimer && followSettings()));
    }, SETTINGS_EVERY_MS);
    syncTimer.unref();
  };

  let release: (() => void) | undefined;
  let forgetServer: (() => void) | undefined;
  let loaded = false;
  const load = async () => {
    if (loaded) return;
    loaded = true;
    await kernel.load([...features.flatMap((f) => (f.plugin ? [f.plugin] : [])), ...(opts.plugins ?? [])]);
  };
  const app: App = {
    kernel, config, secrets, paths, logger, mode: opts.mode, adminToken, plugins,
    get http() {
      return opts.listen === false ? undefined : kernel.services.tryGet(HTTP_SERVER);
    },
    async check() {
      await load();
      reportCoordination(kernel);
      kernel.check();
    },
    async start() {
      release = acquireLock(paths);
      config.dropOverridden();
      if (db && dialectOf(db) === 'postgres') followSettings();
      sweep();
      sweepTimer = setInterval(sweep, 6 * 3_600_000);
      sweepTimer.unref();
      await load();
      stopMetrics = instanceMetrics(metrics, kernel);
      reportCoordination(kernel);
      const started = await kernel.start();
      const unloaded = plugins.flatMap((p) => (p.status === 'loaded' ? [] : [{ name: p.spec.name, error: p.error, critical: p.spec.critical }]));
      const result = { ...started, failed: [...started.failed, ...unloaded], fatal: started.fatal || unloaded.some((u) => u.critical) };
      // Lets `agento chat` and other commands find and talk to this process.
      const listening = opts.listen === false ? undefined : kernel.services.tryGet(HTTP_SERVER);
      if (listening?.boundPort) forgetServer = writeServerInfo(paths, { pid: process.pid, host: String(config.get('server.host')), port: listening.boundPort });
      // A server must be reachable on its configured port; retrying in the background is not enough.
      if (opts.mode === 'server' && opts.listen !== false && kernel.supervisor.state('http') !== 'running') {
        return { ...result, fatal: true, failed: [...result.failed, { name: 'http', error: 'listener did not start', critical: true }] };
      }
      return result;
    },
    async stop() {
      clearInterval(sweepTimer);
      clearTimeout(syncTimer);
      syncTimer = undefined;
      stopMetrics?.();
      forgetServer?.();
      await kernel.stop(Number(config.get('server.shutdown_budget_ms')));
      if (overlay instanceof DbOverlayStore) await overlay.flush();
      await ownLocks?.close();
      await db?.destroy();
      release?.();
    },
  };
  return app;
}

const WHERE: Record<string, string> = { memory: 'in this process', postgres: 'in Postgres', redis: 'in Redis' };

/** Where events, rate limits, locks and session leases live: one process, or shared by replicas (ADR 0030). */
function reportCoordination(kernel: Kernel): void {
  const s = kernel.services;
  const parts: [string, string][] = [
    ['events', s.tryGet(BUS_TRANSPORT)?.kind ?? 'memory'],
    ['rate limits', s.get(RATE_LIMITER).kind],
    ['locks', s.get(LOCKS).kind],
  ];
  // Postgres may be shared by replicas: each session runs on the one holding its lease (step 4).
  const db = s.tryGet(DB);
  if (db && dialectOf(db) === 'postgres') parts.push(['session leases', 'postgres']);
  const groups = new Map<string, string[]>();
  for (const [what, kind] of parts) groups.set(kind, [...(groups.get(kind) ?? []), what]);
  const text = [...groups].map(([kind, whats]) => `${whats.length > 1 ? `${whats.slice(0, -1).join(', ')} and ${whats.at(-1) ?? ''}` : whats[0] ?? ''} ${WHERE[kind] ?? `in ${kind}`}`).join('; ');
  kernel.diagnostics.for('coordination').ok(text);
}

/** Postgres: where similarity search runs, and what would make it faster (ADR 0030). */
async function reportPgvector(db: Db, state: PgvectorState | 'failed', d: ReturnType<Kernel['diagnostics']['for']>): Promise<void> {
  if (state === 'not_installed') return d.ok('exact search (pgvector is not installed on this Postgres server)');
  if (state === 'not_allowed') return d.degraded('exact search: pgvector is on the server but this user may not enable it', { fix: { kind: 'install', hint: 'ask a database superuser to run: CREATE EXTENSION vector WITH SCHEMA public' } });
  if (state === 'failed') return d.degraded('exact search: setting up pgvector failed (see the log)');
  const status = await pgvectorStatus(db).catch(() => undefined);
  const todo = status?.unindexed ?? [];
  const wide = status?.unindexable ?? [];
  const wideNote = wide.length ? `; ${wide.map((u) => u.dims).join(', ')} dimensions searched without an index (HNSW takes at most 4,000)` : '';
  if (!todo.length) return d.ok(`pgvector${wideNote}`);
  d.degraded(`pgvector; no index yet for ${todo.map((u) => `${u.dims} dimensions (${u.rows} rows)`).join(', ')}: search works, unindexed${wideNote}`, {
    fix: { kind: 'config', hint: `build it without blocking writes (takes minutes for large sets): ${todo.map((u) => u.sql).join(' ')}` },
  });
}

