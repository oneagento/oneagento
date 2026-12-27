import { EVENT_VERSION, newId } from '@oneagento/contracts';
import type { Clock, EngineEvent } from '@oneagento/contracts';
import { token } from '@oneagento/kernel';

interface Endpoint {
  id: string;
  surface: string;
  since: number;
}

/**
 * Which live connections are following each conversation. Every attach and detach announces
 * the new list to the conversation (`presence.changed`, streamed, never stored), so a tab can
 * show that the same conversation is open elsewhere.
 */
export class Presence {
  private readonly bySession = new Map<string, Map<string, Endpoint>>();
  private readonly publish: (event: EngineEvent) => void;
  private readonly clock: Clock;

  constructor(publish: (event: EngineEvent) => void, clock: Clock) {
    this.publish = publish;
    this.clock = clock;
  }

  /** Returns a function that detaches again; attaching the same id twice is one endpoint. */
  attach(sessionId: string, id: string, surface: string): () => void {
    let endpoints = this.bySession.get(sessionId);
    if (!endpoints) this.bySession.set(sessionId, (endpoints = new Map()));
    if (!endpoints.has(id)) {
      endpoints.set(id, { id, surface, since: this.clock.now() });
      this.announce(sessionId);
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.detach(sessionId, id);
    };
  }

  detach(sessionId: string, id: string): void {
    const endpoints = this.bySession.get(sessionId);
    if (!endpoints?.delete(id)) return;
    if (endpoints.size === 0) this.bySession.delete(sessionId);
    this.announce(sessionId);
  }

  list(sessionId: string): Endpoint[] {
    return [...(this.bySession.get(sessionId)?.values() ?? [])];
  }

  private announce(sessionId: string): void {
    const endpoints = this.list(sessionId);
    const now = this.clock.now();
    this.publish({
      v: EVENT_VERSION, id: newId('evt', now), seq: 0, sessionId, ts: now, type: 'presence.changed',
      payload: { connections: endpoints.length, surfaces: [...new Set(endpoints.map((e) => e.surface))], endpoints },
    } as EngineEvent);
  }
}

export const PRESENCE = token<Presence>('presence');
