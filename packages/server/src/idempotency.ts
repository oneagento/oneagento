import { createHash } from 'node:crypto';
import { HttpProblem } from './http.ts';

/** A stored answer to a creating request, replayed when the same request is retried. */
interface Entry {
  /** Hash of the request body: the same key with a different body is a mistake, not a retry. */
  body: string;
  status?: number;
  answer?: string;
  expiresAt: number;
}

/**
 * `Idempotency-Key` for creating POSTs (spec 11 §9): a client that retries a
 * request after a lost answer gets the first answer again instead of creating a second thing.
 * Keyed by caller, method, path and key; kept 24 hours. In memory, so per process: replicas
 * behind a load balancer need sticky routing for retries (ADR 0030).
 */
export class IdempotencyCache {
  private readonly entries = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly max: number;
  private readonly now: () => number;

  constructor(opts: { ttlMs?: number; max?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? 24 * 3_600_000;
    this.max = opts.max ?? 10_000;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Called before the handler. Returns the stored answer to replay, or undefined to run the
   * handler (then `finish` or `abandon`). Throws a problem for a reused key or one still running.
   */
  begin(scope: string, key: string, body: unknown): { status: number; answer?: string } | undefined {
    if (key.length > 200) throw new HttpProblem(400, 'Bad Request', 'Idempotency-Key may be at most 200 characters', { code: 'invalid' });
    const id = `${scope}\n${key}`;
    const hash = createHash('sha256').update(JSON.stringify(body ?? null)).digest('hex');
    const now = this.now();
    const found = this.entries.get(id);
    if (found && found.expiresAt > now) {
      if (found.body !== hash) throw new HttpProblem(422, 'Unprocessable Content', 'this Idempotency-Key was already used with a different request body', { code: 'idempotency_key_reused' });
      if (found.status === undefined) throw new HttpProblem(409, 'Conflict', 'a request with this Idempotency-Key is still being processed; retry shortly', { code: 'idempotency_in_progress' });
      return { status: found.status, ...(found.answer !== undefined ? { answer: found.answer } : {}) };
    }
    this.prune(now);
    this.entries.set(id, { body: hash, expiresAt: now + this.ttlMs });
    return undefined;
  }

  finish(scope: string, key: string, status: number, answer?: string): void {
    const e = this.entries.get(`${scope}\n${key}`);
    if (e) Object.assign(e, { status, ...(answer !== undefined ? { answer } : {}) });
  }

  /** The request failed: a retry with the same key runs again. */
  abandon(scope: string, key: string): void {
    this.entries.delete(`${scope}\n${key}`);
  }

  private prune(now: number): void {
    for (const [id, e] of this.entries) {
      if (e.expiresAt <= now || this.entries.size >= this.max) this.entries.delete(id);
      else break; // insertion order = expiry order
    }
  }
}
