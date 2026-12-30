import type { AuthContext, AuthService } from '@oneagento/auth';
import { hasScope } from '@oneagento/contracts';
import { describeError, token } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';

export interface LiveCredential {
  /** How the connection signed in; repeated to see whether that still works. */
  context: AuthContext;
  principalId: string;
  /** A scope the connection needs to stay open. */
  needs?: string;
  close(reason: string): void;
  /** Says goodbye and ends the connection when the server stops; WebSockets do this themselves. */
  shutdown?(): void;
}

/**
 * Long-lived connections and the credential each was opened with. A credential that is
 * revoked, expires, or loses the scope the connection needs closes the connection: at once
 * when the server revokes something or auth settings change, and otherwise on a periodic
 * check (`server.ws_recheck_seconds`). A plain HTTP request is checked every time anyway.
 */
export class LiveConnections {
  private readonly items = new Set<LiveCredential>();
  private readonly auth: () => AuthService;
  private readonly logger: Logger;
  private running?: Promise<number>;
  private again = false;

  constructor(auth: () => AuthService, logger: Logger) {
    this.auth = auth;
    this.logger = logger;
  }

  get size(): number {
    return this.items.size;
  }

  /** Returns a function that forgets the connection (call it when it closes). */
  add(item: LiveCredential): () => void {
    this.items.add(item);
    return () => this.items.delete(item);
  }

  /** The server is stopping: every connection that can say so is told and ended. */
  shutdown(): void {
    for (const item of [...this.items]) {
      if (!item.shutdown) continue;
      this.items.delete(item);
      try {
        item.shutdown();
      } catch (err) {
        this.logger.debug('could not end a live connection', { error: describeError(err) });
      }
    }
  }

  /**
   * Re-checks every connection; returns how many were closed. Overlapping calls share one run, and
   * a call made during it adds a full pass: what it revoked may already have been checked.
   */
  recheck(): Promise<number> {
    this.again = true;
    this.running ??= this.passes();
    return this.running;
  }

  private async passes(): Promise<number> {
    let closed = 0;
    try {
      do {
        this.again = false;
        closed += await this.run();
      } while (this.again);
      return closed;
    } finally {
      this.running = undefined;
    }
  }

  private async run(): Promise<number> {
    let closed = 0;
    for (const item of [...this.items]) {
      let ok: boolean;
      try {
        const p = await this.auth().authenticate({ ...item.context, openConnection: true });
        ok = !!p && p.id === item.principalId && (!item.needs || hasScope(p, item.needs));
      } catch (err) {
        this.logger.warn('could not re-check a live connection', { error: describeError(err) });
        continue;
      }
      if (ok) continue;
      this.items.delete(item);
      item.close('the credential this connection signed in with is no longer accepted');
      closed++;
    }
    if (closed) this.logger.info('closed live connections whose credential was revoked', { closed });
    return closed;
  }
}

export const LIVE_CONNECTIONS = token<LiveConnections>('live-connections');
