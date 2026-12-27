import type { Clock } from '@oneagento/contracts';
import { describeError } from './diagnostics.ts';
import type { Diagnostics, FixHint } from './diagnostics.ts';
import type { Logger } from './logger.ts';

/** Anything long-running that talks to the outside world: servers, channels, tunnels, MCP clients. */
export interface ManagedService {
  readonly name: string;
  /** A failed critical service makes the instance not ready. */
  readonly critical?: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Optional liveness probe; throwing or returning false triggers a restart. */
  healthy?(): Promise<boolean> | boolean;
  /** Shown to the operator when start fails. */
  fixHint?(err: unknown): FixHint | undefined;
}

export interface SupervisorOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Fraction of the delay added or removed at random. 0 disables jitter. */
  jitter?: number;
  random?: () => number;
}

type State = 'stopped' | 'starting' | 'running' | 'backoff';

interface Entry {
  service: ManagedService;
  state: State;
  attempts: number;
  generation: number;
  configHash?: string;
  abort?: AbortController;
}

/**
 * Starts services, restarts failed ones with exponential backoff, and reports each one's
 * status to Diagnostics. A service that cannot start never takes the process down.
 */
export class Supervisor {
  private readonly entries = new Map<string, Entry>();
  private readonly clock: Clock;
  private readonly diagnostics: Diagnostics;
  private readonly logger: Logger;
  private readonly opts: Required<SupervisorOptions>;

  constructor(deps: { clock: Clock; diagnostics: Diagnostics; logger: Logger }, opts: SupervisorOptions = {}) {
    this.clock = deps.clock;
    this.diagnostics = deps.diagnostics;
    this.logger = deps.logger.child({ subsystem: 'supervisor' });
    this.opts = { baseDelayMs: 1000, maxDelayMs: 60_000, jitter: 0.2, random: Math.random, ...opts };
  }

  state(name: string): State | undefined {
    return this.entries.get(name)?.state;
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  /** Registers and starts a service. Resolves after the first start attempt, success or not. */
  async add(service: ManagedService, configHash?: string): Promise<void> {
    if (this.entries.has(service.name)) await this.remove(service.name);
    const entry: Entry = { service, state: 'stopped', attempts: 0, generation: 0, configHash };
    this.entries.set(service.name, entry);
    await this.tryStart(entry);
  }

  async remove(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) return;
    this.entries.delete(name);
    await this.halt(entry);
    this.diagnostics.clear(`service:${name}`);
  }

  /**
   * Brings the running set in line with the desired set: starts new services, stops removed
   * ones, and restarts those whose config hash changed. They start side by side, so one that
   * hangs does not hold up the others.
   */
  async reconcile(desired: { service: ManagedService; configHash: string }[]): Promise<void> {
    const wanted = new Map(desired.map((d) => [d.service.name, d]));
    for (const name of this.names()) if (!wanted.has(name)) await this.remove(name);
    const changed = desired.filter((d) => this.entries.get(d.service.name)?.configHash !== d.configHash || !this.entries.has(d.service.name));
    await Promise.all(changed.map((d) => this.add(d.service, d.configHash)));
  }

  /**
   * A running service reports that it stopped on its own (a child process exited, a socket
   * closed). It is restarted with the same backoff as a failed start.
   */
  reportFailure(name: string, err: unknown): void {
    const entry = this.entries.get(name);
    if (!entry || entry.state !== 'running') return;
    entry.attempts++;
    entry.state = 'backoff';
    const generation = ++entry.generation;
    const delay = this.delayFor(entry.attempts);
    this.diagnostics.for(`service:${name}`, { critical: entry.service.critical }).failed(`stopped: ${describeError(err)}`, {
      detail: `attempt ${entry.attempts}; restarting in ${Math.round(delay / 1000)}s`,
      fix: entry.service.fixHint?.(err),
    });
    this.logger.warn('service stopped unexpectedly', { service: name, retryInMs: delay, error: describeError(err) });
    void this.safeStop(entry).then(() => this.scheduleRetry(entry, generation, delay));
  }

  /** Probes every running service once; unhealthy ones are restarted. */
  async checkHealth(): Promise<void> {
    for (const entry of this.entries.values()) {
      if (entry.state !== 'running' || !entry.service.healthy) continue;
      const { generation } = entry;
      let healthy: boolean;
      try {
        healthy = await entry.service.healthy();
      } catch {
        healthy = false;
      }
      // Stopped, replaced or already restarting while the probe was out: not ours to restart any more.
      if (healthy || entry.generation !== generation) continue;
      this.logger.warn('service unhealthy, restarting', { service: entry.service.name });
      await this.safeStop(entry);
      if (entry.generation === generation) await this.tryStart(entry);
    }
  }

  /** Stops everything in reverse start order, within one shared time budget. */
  async stopAll(budgetMs = 8000): Promise<void> {
    const entries = [...this.entries.values()].reverse();
    this.entries.clear();
    const timer = new AbortController();
    const deadline = this.clock.sleep(budgetMs, timer.signal).then(() => 'timeout' as const, () => 'done' as const);
    const all = (async () => {
      for (const entry of entries) await this.halt(entry);
      return 'done' as const;
    })();
    const outcome = await Promise.race([all, deadline]);
    timer.abort();
    if (outcome === 'timeout') this.logger.warn('shutdown budget exceeded; some services did not stop in time', { budgetMs });
  }

  private async halt(entry: Entry): Promise<void> {
    entry.generation++;
    entry.abort?.abort();
    if (entry.state === 'running' || entry.state === 'starting') await this.safeStop(entry);
    entry.state = 'stopped';
  }

  private async safeStop(entry: Entry): Promise<void> {
    try {
      await entry.service.stop();
    } catch (err) {
      this.logger.warn('service stop failed', { service: entry.service.name, error: describeError(err) });
    }
  }

  private async tryStart(entry: Entry): Promise<void> {
    const { service } = entry;
    const generation = ++entry.generation;
    const reporter = this.diagnostics.for(`service:${service.name}`, { critical: service.critical });
    entry.state = 'starting';
    try {
      await service.start();
      if (entry.generation !== generation) return; // removed or replaced while starting
      entry.state = 'running';
      entry.attempts = 0;
      reporter.ok('running');
    } catch (err) {
      if (entry.generation !== generation) return;
      entry.attempts++;
      entry.state = 'backoff';
      const delay = this.delayFor(entry.attempts);
      reporter.failed(`failed to start: ${describeError(err)}`, {
        detail: `attempt ${entry.attempts}; retrying in ${Math.round(delay / 1000)}s`,
        fix: service.fixHint?.(err),
      });
      this.logger.warn('service failed to start', { service: service.name, attempt: entry.attempts, retryInMs: delay, error: describeError(err) });
      this.scheduleRetry(entry, generation, delay);
    }
  }

  private scheduleRetry(entry: Entry, generation: number, delay: number): void {
    const abort = new AbortController();
    entry.abort = abort;
    this.clock.sleep(delay, abort.signal).then(
      () => {
        if (entry.generation === generation && this.entries.get(entry.service.name) === entry) void this.tryStart(entry);
      },
      () => undefined,
    );
  }

  private delayFor(attempt: number): number {
    const base = Math.min(this.opts.maxDelayMs, this.opts.baseDelayMs * 2 ** (attempt - 1));
    const spread = base * this.opts.jitter;
    return Math.max(0, base - spread + this.opts.random() * 2 * spread);
  }
}
