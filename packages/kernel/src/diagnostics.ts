/** `notice`: nothing is wrong, but something is left to set up (a fresh instance without a model). It does not lower the overall status. */
export type ComponentStatus = 'ok' | 'notice' | 'degraded' | 'failed' | 'disabled';

export interface FixHint {
  kind: 'config' | 'env' | 'install' | 'auth' | 'network';
  /** Config path or env var name to change, when known. */
  path?: string;
  hint: string;
}

export interface ComponentReport {
  component: string;
  status: ComponentStatus;
  summary: string;
  detail?: string;
  fix?: FixHint;
  /** A failed critical component makes the instance not ready. */
  critical?: boolean;
  updatedAt: number;
}

export interface DiagnosticsSnapshot {
  status: 'ok' | 'degraded' | 'failed';
  ready: boolean;
  components: ComponentReport[];
}

type Listener = (snapshot: DiagnosticsSnapshot, changed: ComponentReport) => void;

const RANK: Record<ComponentStatus, number> = { disabled: 0, ok: 0, notice: 0, degraded: 1, failed: 2 };

/**
 * The "always starts" contract: subsystems report problems here instead of throwing.
 * The snapshot feeds /health, the startup report, `agento doctor` and the UI.
 */
export class Diagnostics {
  private readonly components = new Map<string, ComponentReport>();
  private readonly listeners = new Set<Listener>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  report(component: string, report: Omit<ComponentReport, 'component' | 'updatedAt'>): void {
    const previous = this.components.get(component);
    const next: ComponentReport = { ...report, component, updatedAt: this.now() };
    this.components.set(component, next);
    const unchanged = previous && previous.status === next.status && previous.summary === next.summary && previous.detail === next.detail;
    if (unchanged) return;
    const snapshot = this.snapshot();
    for (const l of this.listeners) {
      try {
        l(snapshot, next);
      } catch {
        // a broken listener must not break reporting
      }
    }
  }

  ok(component: string, summary = 'ok'): void {
    this.report(component, { status: 'ok', summary });
  }

  get(component: string): ComponentReport | undefined {
    return this.components.get(component);
  }

  clear(component: string): void {
    this.components.delete(component);
  }

  /** A reporter bound to one component name, handed to plugins and services. */
  for(component: string, opts: { critical?: boolean } = {}): ComponentReporter {
    return {
      ok: (summary = 'ok') => this.report(component, { status: 'ok', summary, critical: opts.critical }),
      notice: (summary, extra = {}) => this.report(component, { status: 'notice', summary, critical: opts.critical, ...extra }),
      degraded: (summary, extra = {}) => this.report(component, { status: 'degraded', summary, critical: opts.critical, ...extra }),
      failed: (summary, extra = {}) => this.report(component, { status: 'failed', summary, critical: opts.critical, ...extra }),
      disabled: (summary = 'disabled') => this.report(component, { status: 'disabled', summary, critical: opts.critical }),
    };
  }

  snapshot(): DiagnosticsSnapshot {
    const components = [...this.components.values()].sort((a, b) => a.component.localeCompare(b.component));
    const worst = components.reduce((w, c) => Math.max(w, RANK[c.status]), 0);
    const ready = !components.some((c) => c.critical && c.status === 'failed');
    return { status: worst === 2 ? 'failed' : worst === 1 ? 'degraded' : 'ok', ready, components };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export interface ComponentReporter {
  ok(summary?: string): void;
  notice(summary: string, extra?: { detail?: string; fix?: FixHint }): void;
  degraded(summary: string, extra?: { detail?: string; fix?: FixHint }): void;
  failed(summary: string, extra?: { detail?: string; fix?: FixHint }): void;
  disabled(summary?: string): void;
}

/** One short line for logs and reports; never a stack trace. */
export function describeError(err: unknown): string {
  // No message: the error's own name says what went wrong, or else its class.
  if (err instanceof Error) return err.message.split('\n')[0] || (err.name !== 'Error' ? err.name : err.constructor.name);
  return String(err);
}
