import type { Clock } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { McpConnection } from './connection.ts';

interface Entry {
  client: string;
  connection: McpConnection;
  ready: Promise<void>;
  busy: number;
  usedAt: number;
  /** Not given out any more; closed when its last call has ended. */
  gone: boolean;
}

export interface PersonalDeps {
  clock: Clock;
  logger: Logger;
  /** Default 5 minutes. */
  idleMs?: number;
  /** Default 200. */
  max?: number;
}

/** An answer that says the server does not know this connection (any more). It has not run the call. */
const notKnown = (err: unknown): boolean => [400, 404].includes(Number((err as { code?: unknown } | undefined)?.code));

/**
 * Connections that belong to one person in one conversation, for servers that must know who is asking. Opened at
 * the first call, kept while they are used, and closed after a while. The caller builds the key, so
 * two people never get the same one.
 */
export class PersonalConnections {
  private readonly entries = new Map<string, Entry>();
  private readonly deps: PersonalDeps;
  private readonly timer: NodeJS.Timeout;
  private stopped = false;

  constructor(deps: PersonalDeps) {
    this.deps = deps;
    this.timer = setInterval(() => this.sweep(), 30_000);
    this.timer.unref();
  }

  get size(): number {
    return this.entries.size;
  }

  async use<T>(client: string, person: string, open: () => McpConnection, run: (c: McpConnection) => Promise<T>): Promise<T> {
    const key = JSON.stringify([client, person]);
    for (let again = false; ; again = true) {
      const known = this.entries.get(key);
      const entry = known ?? this.open(key, client, open);
      entry.busy++;
      try {
        await entry.ready;
        return await run(entry.connection);
      } catch (err) {
        // After any failure of the connection itself the next call starts with a new one.
        const code = (err as { code?: unknown } | undefined)?.code;
        const answered = entry.connection.connected && typeof code === 'number' && code < 0 && code !== -32000;
        if (!answered) this.leave(key, entry);
        // The server restarted, or forgot a connection nobody had used for a while.
        if (known && !again && notKnown(err)) continue;
        throw err;
      } finally {
        entry.busy--;
        entry.usedAt = this.deps.clock.now();
        if (entry.gone && entry.busy === 0) void entry.connection.stop();
      }
    }
  }

  private open(key: string, client: string, make: () => McpConnection): Entry {
    if (this.stopped) throw new Error('OneAgento is shutting down');
    const max = this.deps.max ?? 200;
    if (this.entries.size >= max) {
      const [oldest] = [...this.entries].filter(([, e]) => e.busy === 0).sort((a, b) => a[1].usedAt - b[1].usedAt);
      if (!oldest) throw new Error(`${max} people use tools that need a connection of their own at this moment; try again shortly`);
      this.leave(...oldest);
    }
    const connection = make();
    const entry: Entry = { client, connection, ready: connection.start(), busy: 0, usedAt: this.deps.clock.now(), gone: false };
    entry.ready.catch((err: unknown) => this.deps.logger.debug('a personal mcp connection did not open', { client, error: describeError(err) }));
    this.entries.set(key, entry);
    return entry;
  }

  private leave(key: string, entry: Entry): void {
    if (this.entries.get(key) === entry) this.entries.delete(key);
    entry.gone = true;
    if (entry.busy === 0) void entry.connection.stop();
  }

  /** Closes what nobody has used for a while. */
  sweep(): void {
    const before = this.deps.clock.now() - (this.deps.idleMs ?? 300_000);
    for (const [key, e] of this.entries) if (e.busy === 0 && e.usedAt <= before) this.leave(key, e);
  }

  /** The server was removed or its settings changed. Calls under way finish. */
  drop(client: string): void {
    for (const [key, e] of this.entries) if (e.client === client) this.leave(key, e);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(all.map((e) => e.connection.stop()));
  }
}
