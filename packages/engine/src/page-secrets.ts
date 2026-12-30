interface Kept {
  userId: string;
  values: Record<string, string>;
  until: number;
}

/** A message that waits longer than this behind others is answered without them. */
const KEPT_MS = 10 * 60_000;
const MAX_KEPT = 10_000;
const MAX_LENGTH = 8192;

/**
 * Tokens that a page sends along with a message, for the tools of the turn the message starts: "with this token
 * you may act for me at company X". Only names a tool asked for are taken. They stay in the memory of this process until
 * that turn ends: they are not part of the message, so they are in no database, no event and no log, and
 * the model never sees them.
 */
export class PageSecrets {
  private readonly askers: (() => readonly string[])[] = [];
  private readonly kept = new Map<string, Kept>();
  private readonly deps: { now(): number; ours(value: string): boolean };

  /** `ours`: whether a value is a credential of this agent, which no tool may get. */
  constructor(deps: { now(): number; ours(value: string): boolean }) {
    this.deps = deps;
  }

  /** Names of headers to take from requests that bring a message. Asked each time, so settings can change. */
  want(names: () => readonly string[]): void {
    this.askers.push(names);
  }

  /** What tools asked for in the headers of a request, or in the `headers` field of a WebSocket message. */
  pick(given: Readonly<Record<string, unknown>>): Record<string, string> | undefined {
    const names = new Set(this.askers.flatMap((a) => a()).map((n) => n.toLowerCase()));
    if (!names.size) return undefined;
    const out: Record<string, string> = {};
    for (const [name, raw] of Object.entries(given)) {
      const key = name.toLowerCase();
      if (!names.has(key) || typeof raw !== 'string') continue;
      const value = raw.trim().replace(/^bearer /i, '').trim();
      if (value && value.length <= MAX_LENGTH && /^[\x21-\x7e]+$/.test(value) && !this.deps.ours(value)) out[key] = value;
    }
    return Object.keys(out).length ? out : undefined;
  }

  /** Until the turn of this message, or the run of this approved call, takes them. */
  keep(ref: string, userId: string, values: Record<string, string>): void {
    this.prune();
    if (this.kept.size >= MAX_KEPT) this.kept.delete(this.kept.keys().next().value as string);
    this.kept.delete(ref);
    this.kept.set(ref, { userId, values, until: this.deps.now() + KEPT_MS });
  }

  /** Good once, and only for work of the person who sent them: who approves a call for somebody else does not lend them their token. */
  take(ref: string, userId: string): Record<string, string> | undefined {
    const found = this.kept.get(ref);
    this.kept.delete(ref);
    return found && found.userId === userId && found.until > this.deps.now() ? found.values : undefined;
  }

  forget(ref: string): void {
    this.kept.delete(ref);
  }

  prune(): void {
    const now = this.deps.now();
    // Oldest first, and all live equally long.
    for (const [ref, k] of this.kept) {
      if (k.until > now) break;
      this.kept.delete(ref);
    }
  }

  get size(): number {
    return this.kept.size;
  }
}
