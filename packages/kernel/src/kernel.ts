import { systemClock } from '@oneagento/contracts';
import type { Clock } from '@oneagento/contracts';
import { Diagnostics, describeError } from './diagnostics.ts';
import type { ComponentReporter } from './diagnostics.ts';
import { silentLogger } from './logger.ts';
import type { LogRecord, Logger } from './logger.ts';
import { RegistryHub } from './registry.ts';
import type { Registry, RegistryKind } from './registry.ts';
import { ServiceContainer, token } from './services.ts';
import { Supervisor } from './supervisor.ts';
import type { ManagedService, SupervisorOptions } from './supervisor.ts';

/** Recent log lines and log files, for surfaces that show them (the logs API). */
export interface LogAccess {
  /** Newest last; the in-memory buffer only. */
  recent(): LogRecord[];
  /** Folder of one JSON-lines file per conversation, if session logs are kept. */
  sessionsDir?: string;
  /** Folder of scheduled-job logs, once the scheduler exists. */
  jobsDir?: string;
}
export const LOGS = token<LogAccess>('logs');

/** The instance's health picture, for surfaces that show it (HTTP, CLI). */
export const DIAGNOSTICS = token<Diagnostics>('diagnostics');

export interface AgentoPlugin {
  name: string;
  version?: string;
  /** Names of plugins that must be set up and started first. */
  requires?: string[];
  /** If true, a failure of this plugin is fatal in server mode. */
  critical?: boolean;
  /** Register things only. No I/O here; do that in `onStart`. */
  setup(ctx: PluginContext): void | Promise<void>;
}

export interface PluginContext {
  readonly plugin: string;
  readonly logger: Logger;
  readonly services: ServiceContainer;
  readonly diagnostics: ComponentReporter;
  /** Adds an item to an extension point; withdrawn automatically if this plugin fails. */
  register<T>(kind: RegistryKind<T>, name: string, value: T): void;
  /** Reads an extension point: everything any plugin has registered under this kind. */
  registry<T>(kind: RegistryKind<T>): Registry<T>;
  /** Config-only checks that report to diagnostics. No I/O: these also run in one-shot commands. */
  onCheck(fn: () => void): void;
  onStart(fn: () => void | Promise<void>): void;
  onStop(fn: () => void | Promise<void>): void;
  /**
   * Runs first when the kernel stops, before services (HTTP, bots) and stop hooks: for child
   * processes and other work that must not outlive a slow drain.
   */
  onDrain(fn: () => void | Promise<void>): void;
  /** Hands a long-running service to the supervisor once the kernel starts. */
  supervise(service: ManagedService): void;
}

export type PluginState = 'registered' | 'started' | 'failed' | 'stopped';

interface PluginRecord {
  plugin: AgentoPlugin;
  state: PluginState;
  error?: string;
  checkHooks: (() => void)[];
  startHooks: (() => void | Promise<void>)[];
  stopHooks: (() => void | Promise<void>)[];
  drainHooks: (() => void | Promise<void>)[];
  services: ManagedService[];
}

export interface KernelOptions {
  clock?: Clock;
  logger?: Logger;
  supervisor?: SupervisorOptions;
}

export interface StartResult {
  started: string[];
  failed: { name: string; error: string; critical: boolean }[];
  /** True when a critical plugin failed; server mode exits non-zero on this. */
  fatal: boolean;
}

/** Orders plugins so each comes after what it requires. Reports unknown names and cycles. */
export function orderPlugins(plugins: readonly AgentoPlugin[]): { ordered: AgentoPlugin[]; rejected: { name: string; reason: string }[] } {
  const byName = new Map(plugins.map((p) => [p.name, p]));
  const ordered: AgentoPlugin[] = [];
  const rejected = new Map<string, string>();
  const done = new Set<string>();

  const visit = (p: AgentoPlugin, path: string[]): boolean => {
    if (done.has(p.name)) return true;
    if (rejected.has(p.name)) return false;
    if (path.includes(p.name)) {
      rejected.set(p.name, `dependency cycle: ${[...path, p.name].join(' → ')}`);
      return false;
    }
    for (const dep of p.requires ?? []) {
      const d = byName.get(dep);
      if (!d) {
        rejected.set(p.name, `requires plugin '${dep}', which is not installed`);
        return false;
      }
      if (!visit(d, [...path, p.name])) {
        if (!rejected.has(p.name)) rejected.set(p.name, `requires plugin '${dep}', which failed to load`);
        return false;
      }
    }
    done.add(p.name);
    ordered.push(p);
    return true;
  };

  for (const p of plugins) visit(p, []);
  return { ordered, rejected: [...rejected].map(([name, reason]) => ({ name, reason })) };
}

/**
 * Composition root. Loads plugins, runs their lifecycle, and isolates failures: a plugin
 * that throws is marked failed and its registrations are withdrawn; everything else runs.
 */
export class Kernel {
  readonly services = new ServiceContainer();
  readonly registries = new RegistryHub();
  readonly diagnostics: Diagnostics;
  readonly supervisor: Supervisor;
  readonly logger: Logger;
  readonly clock: Clock;
  private readonly records = new Map<string, PluginRecord>();
  private order: string[] = [];
  private started = false;

  constructor(opts: KernelOptions = {}) {
    this.clock = opts.clock ?? systemClock;
    this.logger = opts.logger ?? silentLogger;
    this.diagnostics = new Diagnostics(() => this.clock.now());
    this.services.provideValue(DIAGNOSTICS, this.diagnostics);
    this.supervisor = new Supervisor({ clock: this.clock, diagnostics: this.diagnostics, logger: this.logger }, opts.supervisor);
  }

  pluginState(name: string): PluginState | undefined {
    return this.records.get(name)?.state;
  }

  /** Runs `setup` for every plugin in dependency order. Never throws. */
  async load(plugins: readonly AgentoPlugin[]): Promise<void> {
    const { ordered, rejected } = orderPlugins(plugins);
    for (const r of rejected) {
      const plugin = plugins.find((p) => p.name === r.name);
      if (!plugin) continue;
      this.records.set(r.name, { plugin, state: 'failed', error: r.reason, checkHooks: [], startHooks: [], stopHooks: [], drainHooks: [], services: [] });
      this.reportFailure(plugin, r.reason, 'load');
    }
    for (const plugin of ordered) {
      const record: PluginRecord = { plugin, state: 'registered', checkHooks: [], startHooks: [], stopHooks: [], drainHooks: [], services: [] };
      this.records.set(plugin.name, record);
      const failedDep = (plugin.requires ?? []).find((d) => this.records.get(d)?.state === 'failed');
      if (failedDep) {
        this.fail(record, `requires plugin '${failedDep}', which failed`, 'load');
        continue;
      }
      try {
        await plugin.setup(this.contextFor(record));
        this.order.push(plugin.name);
      } catch (err) {
        this.fail(record, describeError(err), 'setup');
      }
    }
  }

  /** Runs every plugin's config checks. Safe to call repeatedly and without starting anything. */
  check(): void {
    for (const name of this.order) {
      const record = this.records.get(name);
      if (!record || record.state === 'failed') continue;
      for (const hook of record.checkHooks) {
        try {
          hook();
        } catch (err) {
          this.diagnostics.for(`plugin:${name}`, { critical: record.plugin.critical }).degraded(`check failed: ${describeError(err)}`);
        }
      }
    }
  }

  /** Runs checks and start hooks in dependency order, then starts supervised services. Never throws. */
  async start(): Promise<StartResult> {
    this.started = true;
    this.check();
    for (const name of this.order) {
      const record = this.records.get(name);
      if (!record || record.state !== 'registered') continue;
      const failedDep = (record.plugin.requires ?? []).find((d) => this.records.get(d)?.state === 'failed');
      if (failedDep) {
        this.fail(record, `requires plugin '${failedDep}', which failed`, 'start');
        continue;
      }
      try {
        for (const hook of record.startHooks) await hook();
        record.state = 'started';
        // Keep whatever the plugin reported about itself (e.g. a config warning from its check).
        if (!this.diagnostics.get(`plugin:${name}`)) this.diagnostics.for(`plugin:${name}`, { critical: record.plugin.critical }).ok('started');
        for (const service of record.services) await this.supervisor.add(service);
      } catch (err) {
        this.fail(record, describeError(err), 'start');
      }
    }
    const failed = [...this.records.values()]
      .filter((r) => r.state === 'failed')
      .map((r) => ({ name: r.plugin.name, error: r.error ?? 'unknown', critical: Boolean(r.plugin.critical) }));
    return {
      started: [...this.records.values()].filter((r) => r.state === 'started').map((r) => r.plugin.name),
      failed,
      fatal: failed.some((f) => f.critical),
    };
  }

  /**
   * Drain hooks first (child processes), then services, then plugins in reverse order.
   * One failing hook never blocks the rest.
   */
  async stop(budgetMs = 8000): Promise<void> {
    if (!this.started) return;
    this.started = false;
    const started = [...this.order].reverse().flatMap((name) => {
      const record = this.records.get(name);
      return record && record.state === 'started' ? [[name, record] as const] : [];
    });
    for (const [name, record] of started) await this.runHooks(name, record.drainHooks, 'plugin drain hook failed');
    await this.supervisor.stopAll(budgetMs);
    for (const [name, record] of started) {
      await this.runHooks(name, record.stopHooks, 'plugin stop hook failed');
      record.state = 'stopped';
    }
  }

  private async runHooks(plugin: string, hooks: readonly (() => void | Promise<void>)[], failure: string): Promise<void> {
    for (const hook of [...hooks].reverse()) {
      try {
        await hook();
      } catch (err) {
        this.logger.warn(failure, { plugin, error: describeError(err) });
      }
    }
  }

  private contextFor(record: PluginRecord): PluginContext {
    const name = record.plugin.name;
    return {
      plugin: name,
      logger: this.logger.child({ plugin: name }),
      services: this.services,
      diagnostics: this.diagnostics.for(`plugin:${name}`, { critical: record.plugin.critical }),
      register: (kind, itemName, value) => this.registries.of(kind).add(itemName, value, name),
      registry: (kind) => this.registries.of(kind),
      onCheck: (fn) => record.checkHooks.push(fn),
      onStart: (fn) => record.startHooks.push(fn),
      onStop: (fn) => record.stopHooks.push(fn),
      onDrain: (fn) => record.drainHooks.push(fn),
      supervise: (service) => record.services.push(service),
    };
  }

  private fail(record: PluginRecord, error: string, stage: 'load' | 'setup' | 'start'): void {
    record.state = 'failed';
    record.error = error;
    this.registries.withdrawAll(record.plugin.name);
    this.reportFailure(record.plugin, error, stage);
  }

  private reportFailure(plugin: AgentoPlugin, error: string, stage: string): void {
    this.diagnostics.for(`plugin:${plugin.name}`, { critical: plugin.critical }).failed(`${stage} failed: ${error}`);
    this.logger.warn('plugin failed', { plugin: plugin.name, stage, error });
  }
}
