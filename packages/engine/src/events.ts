import { EPHEMERAL_EVENTS, EVENT_VERSION, newId } from '@oneagento/contracts';
import type { Clock, EngineEvent, EventPayload, EventType } from '@oneagento/contracts';
import type { Message } from '@oneagento/contracts';
import type { ConversationStore, NewEvent, NewMessage } from '@oneagento/store';

type Listener = (event: EngineEvent) => void;

/** Applies a text redaction to every string inside a JSON-like value. */
export function redactValue(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, redact));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v, redact)]));
  return value;
}

/**
 * Carries events between processes that serve the same instance (replicas). Delivery is at most
 * once and only to processes running now: stored events stay readable from the database, so a
 * client that missed some catches up by sequence number as it does after a reconnect.
 */
export interface BusTransport {
  /** What carries the events, for diagnostics: `redis`. */
  readonly kind: string;
  /** Sends an event this process published to the other processes. Never throws. */
  send(event: EngineEvent): void;
  /** Hands events from other processes to `receive` until the returned function is called. */
  listen(receive: (event: EngineEvent) => void): () => void;
}

export interface SubscribeAllOptions {
  /**
   * Also receive events published by other processes (replicas). Off by default: listeners that
   * act on events (channel replies, notifications, logs) must act only on this process's own,
   * or every replica would act on each one. Watchers that show events to people turn it on.
   */
  remote?: boolean;
}

/**
 * Fan-out of events, by session. Events published here go to this process's listeners and,
 * when a transport is connected, to the other replicas. Events from other replicas go to
 * per-session listeners and to `subscribeAll(…, { remote: true })` listeners.
 */
export class EventBus {
  private readonly bySession = new Map<string, Set<Listener>>();
  private readonly all = new Set<Listener>();
  private readonly allRemote = new Set<Listener>();
  private readonly unseen = new Set<Listener>();
  private readonly audiences = new Set<(sessionId: string) => boolean>();
  private transport?: BusTransport;

  /** `audience: false`: the listener says by itself (`addAudience`) when a person is looking. */
  subscribe(sessionId: string, listener: Listener, opts: { audience?: boolean } = {}): () => void {
    if (opts.audience === false) this.unseen.add(listener);
    let set = this.bySession.get(sessionId);
    if (!set) this.bySession.set(sessionId, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      this.unseen.delete(listener);
      if (set.size === 0) this.bySession.delete(sessionId);
    };
  }

  /** Every event of every session (logging, telemetry, notifications). */
  subscribeAll(listener: Listener, opts: SubscribeAllOptions = {}): () => void {
    this.all.add(listener);
    if (opts.remote) this.allRemote.add(listener);
    return () => {
      this.all.delete(listener);
      this.allRemote.delete(listener);
    };
  }

  listenerCount(sessionId: string): number {
    return this.bySession.get(sessionId)?.size ?? 0;
  }

  /**
   * Tells the bus which conversations a surface shows to a person right now (an open chat, a
   * connected app, a bot's chat). Whoever wants to reach someone who is not looking asks `hasAudience`.
   */
  addAudience(shows: (sessionId: string) => boolean): () => void {
    this.audiences.add(shows);
    return () => void this.audiences.delete(shows);
  }

  /** Whether a surface of this process shows the conversation now. */
  hasAudience(sessionId: string): boolean {
    return [...(this.bySession.get(sessionId) ?? [])].some((l) => !this.unseen.has(l)) || [...this.audiences].some((shows) => shows(sessionId));
  }

  /** Connects the bus to other replicas. Returns the disconnect. */
  connect(transport: BusTransport): () => void {
    this.transport = transport;
    const stop = transport.listen((e) => this.receive(e));
    return () => {
      stop();
      if (this.transport === transport) this.transport = undefined;
    };
  }

  /** What carries events to other replicas, if anything. */
  transportKind(): string | undefined {
    return this.transport?.kind;
  }

  publish(event: EngineEvent): void {
    this.deliver(event, this.all);
    this.transport?.send(event);
  }

  /** An event another replica published (called by the transport). */
  receive(event: EngineEvent): void {
    this.deliver(event, this.allRemote);
  }

  private deliver(event: EngineEvent, all: Set<Listener>): void {
    for (const l of [...(this.bySession.get(event.sessionId) ?? []), ...all]) {
      try {
        l(event);
      } catch {
        // one failing listener must not stop delivery to the others
      }
    }
  }
}

/**
 * How the engine announces what happened. Durable events are stored first (which gives them
 * their sequence number) and then published; stream-only events (text deltas) are published
 * with the sequence number 0 and never stored.
 */
export class EventSink {
  private readonly store: ConversationStore;
  private readonly bus: EventBus;
  private readonly clock: Clock;
  private readonly redact?: (text: string) => string;
  private readonly origin?: { surface: string; connectionId?: string };

  /**
   * `redact` masks known secret values in what the model wrote into tool calls before it is
   * stored or published. The call itself runs with the real arguments (approvals keep them
   * in the pending row, which only the engine reads).
   */
  constructor(store: ConversationStore, bus: EventBus, clock: Clock, redact?: (text: string) => string, origin?: { surface: string; connectionId?: string }) {
    this.store = store;
    this.bus = bus;
    this.clock = clock;
    this.redact = redact;
    this.origin = origin;
  }

  /** The same sink, stamping every event with where the turn's input came from (spec 04 §3.9). */
  withOrigin(origin: { surface: string; connectionId?: string }): EventSink {
    return new EventSink(this.store, this.bus, this.clock, this.redact, origin);
  }

  private stamped<T extends EventType>(event: NewEvent<T>): NewEvent<T> {
    return this.origin && !event.origin ? { ...event, origin: this.origin } : event;
  }

  private clean<T extends EventType>(event: NewEvent<T>): NewEvent<T> {
    if (!this.redact) return event;
    const p = event.payload as Record<string, unknown>;
    if (event.type === 'tool.call') return { ...event, payload: { ...p, args: redactValue(p.args, this.redact) } } as NewEvent<T>;
    if (event.type === 'approval.requested') {
      const a = p as EventPayload<'approval.requested'>;
      return {
        ...event,
        payload: { ...a, preview: redactValue(a.preview, this.redact), ...(a.summary ? { summary: this.redact(a.summary) } : {}), ...(a.argsPreview ? { argsPreview: this.redact(a.argsPreview) } : {}) },
      } as NewEvent<T>;
    }
    return event;
  }

  private cleanMessage(input: NewMessage): NewMessage {
    if (!this.redact || !input.parts.some((p) => p.type === 'tool_call')) return input;
    const redact = this.redact;
    return { ...input, parts: input.parts.map((p) => (p.type === 'tool_call' ? { ...p, args: redactValue(p.args, redact) } : p)) } as NewMessage;
  }

  async emit<T extends EventType>(event: NewEvent<T>): Promise<EngineEvent<T>> {
    const stored = await this.store.appendEvent(this.stamped(this.clean(event)));
    this.bus.publish(stored as EngineEvent);
    return stored;
  }

  /** Stores a message and its `message.saved` event together, then publishes the event. `alongside` is stored with them or not at all. */
  async saveMessage(input: NewMessage, alongside?: (tx: ConversationStore, message: Message) => Promise<void>): Promise<Message> {
    const { message, event } = await this.store.transaction(async (tx) => {
      const message = await tx.appendMessage(this.cleanMessage(input));
      const event = await tx.appendEvent(this.stamped({ sessionId: message.sessionId, type: 'message.saved', payload: { message }, turnId: message.turnId }));
      await alongside?.(tx, message);
      return { message, event };
    });
    this.bus.publish(event as EngineEvent);
    return message;
  }

  stream<T extends EventType>(sessionId: string, type: T, payload: EventPayload<T>, turnId?: string): void {
    if (!EPHEMERAL_EVENTS.has(type)) throw new Error(`event '${type}' must be stored; use emit()`);
    const now = this.clock.now();
    this.bus.publish({ v: EVENT_VERSION, id: newId('evt', now), seq: 0, sessionId, ts: now, type, payload, ...(turnId ? { turnId } : {}), ...(this.origin ? { origin: this.origin } : {}) } as EngineEvent);
  }
}
