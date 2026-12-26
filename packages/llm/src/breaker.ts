export interface BreakerSettings {
  /** Transient failures in a row that open the circuit; 0 = no breaker. */
  failures: number;
  /** How long an open circuit refuses calls before one probe is let through. */
  cooldownMs: number;
}

interface State {
  failures: number;
  /** Clock time until which calls are refused; 0 while closed. */
  openUntil: number;
  /** The number of its last counted failure. */
  last: number;
  /** A probe call is out (half-open): everyone else waits for its outcome. */
  probing: boolean;
}

/**
 * One circuit per provider. A provider that keeps failing transiently
 * (rate limits, 5xx, no connection) is not called for a cooldown, so a turn moves to its
 * fallback model at once instead of spending every retry on it. After the cooldown one call
 * is let through: success closes the circuit, a transient failure opens it again.
 *
 * "In a row" means one after the other: calls that were under way together and fail together (a
 * network hiccup, connections that went stale while the machine slept) are one sign, not several.
 */
export class CircuitBreakers {
  private readonly states = new Map<string, State>();
  /** Counted failures so far, over all providers: a call remembers how many there were when it began. */
  private counted = 0;
  private readonly now: () => number;
  private readonly settings: () => BreakerSettings;

  constructor(now: () => number, settings: () => BreakerSettings) {
    this.now = now;
    this.settings = settings;
  }

  /** Each provider with recent failures, and whether calls to it are paused right now. */
  open(): { provider: string; open: boolean }[] {
    return [...this.states].map(([provider, s]) => ({ provider, open: s.openUntil > this.now() }));
  }

  /** Undefined when the provider may be called now; else how long its circuit stays open (ms). */
  blocked(provider: string): number | undefined {
    const s = this.states.get(provider);
    if (!s || s.openUntil === 0 || this.settings().failures <= 0) return undefined;
    const left = s.openUntil - this.now();
    if (left > 0) return left;
    if (s.probing) return this.settings().cooldownMs;
    s.probing = true;
    return undefined;
  }

  /** The provider answered (an answer that refuses the request still shows it is up). */
  succeeded(provider: string): void {
    this.states.delete(provider);
  }

  /** Taken when a call begins and given back when it fails. */
  begin(): number {
    return this.counted;
  }

  failed(provider: string, began = this.counted): void {
    const { failures, cooldownMs } = this.settings();
    if (failures <= 0) return;
    const s = this.states.get(provider) ?? { failures: 0, openUntil: 0, probing: false, last: -1 };
    // Under way already when the last failure was counted: part of the same trouble.
    if (!s.probing && began <= s.last) return;
    s.last = this.counted++;
    s.failures++;
    if (s.probing || s.failures >= failures) {
      s.openUntil = this.now() + cooldownMs;
      s.probing = false;
    }
    this.states.set(provider, s);
  }

  /** A call ended without telling anything about the provider (cancelled): a probe may go again. */
  released(provider: string): void {
    const s = this.states.get(provider);
    if (s) s.probing = false;
  }
}
