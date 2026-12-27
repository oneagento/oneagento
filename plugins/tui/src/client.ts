import type { EngineEvent } from '@oneagento/contracts';

export type Decision = 'approve_once' | 'approve_session' | 'deny';

interface Problem { title?: string; detail?: string; status?: number }

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, problem: Problem) {
    super(problem.detail ?? problem.title ?? `the agent answered ${status}`);
    this.name = 'ApiError';
    this.status = status;
  }
}

type Frame = { type: string; id?: number; event?: EngineEvent; problem?: Problem; [key: string]: unknown };

/** What the terminal app needs from the agent: its WebSocket and HTTP API (architecture 08 §5). */
export interface TuiClient {
  readonly baseUrl: string;
  /** Who signed in, from the socket's `ready` frame. */
  readonly principal: { userId: string; role: string; scopes: string[] };
  onEvent(listener: (e: EngineEvent) => void): () => void;
  /** Called once when the connection is lost. */
  onClose(listener: (reason: string) => void): () => void;
  /** Follows a conversation from now on (`since` replays stored events after that sequence number). */
  subscribe(sessionId: string, since?: number): Promise<void>;
  unsubscribe(sessionId: string): Promise<void>;
  /** Sends a message; a new conversation is made when `sessionId` is not given. */
  send(text: string, sessionId?: string): Promise<{ sessionId: string }>;
  approve(approvalId: string, decision: Decision): Promise<void>;
  cancel(sessionId: string): Promise<boolean>;
  get<T>(path: string): Promise<T>;
  call<T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T>;
  close(): void;
}

export interface ConnectOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
}

/** Opens the socket, signs in with the token and returns the client. */
export async function connect(options: ConnectOptions): Promise<TuiClient> {
  const base = options.baseUrl.replace(/\/+$/, '');
  const doFetch = options.fetch ?? fetch;
  const Ws = options.WebSocket ?? WebSocket;
  const ws = new Ws(`${base.replace(/^http/, 'ws')}/api/v2/ws`, ['agento.v2']);
  const listeners = new Set<(e: EngineEvent) => void>();
  const closers = new Set<(reason: string) => void>();
  const pending = new Map<number, { resolve(f: Frame): void; reject(err: Error): void }>();
  let nextId = 1;
  let closed: string | undefined;

  const fail = (reason: string) => {
    if (closed) return;
    closed = reason;
    for (const p of pending.values()) p.reject(new Error(reason));
    pending.clear();
    for (const c of closers) c(reason);
  };
  const request = (frame: Record<string, unknown>): Promise<Frame> =>
    new Promise((resolve, reject) => {
      if (closed) return reject(new Error(closed));
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ ...frame, id }));
    });

  let ready: { resolve(f: Frame): void; reject(err: Error): void } | undefined;
  const signedIn = new Promise<Frame>((resolve, reject) => (ready = { resolve, reject }));
  ws.addEventListener('message', (m: MessageEvent) => {
    let frame: Frame;
    try {
      frame = JSON.parse(String(m.data)) as Frame;
    } catch {
      return;
    }
    if (frame.type === 'ready') return ready?.resolve(frame);
    if (frame.type === 'event' && frame.event) {
      for (const l of listeners) l(frame.event);
      return;
    }
    const waiter = typeof frame.id === 'number' ? pending.get(frame.id) : undefined;
    if (!waiter) {
      if (frame.type === 'error') ready?.reject(new ApiError(frame.problem?.status ?? 401, frame.problem ?? {}));
      return;
    }
    pending.delete(frame.id as number);
    if (frame.type === 'error') waiter.reject(new ApiError(frame.problem?.status ?? 500, frame.problem ?? {}));
    else waiter.resolve(frame);
  });
  ws.addEventListener('close', () => {
    ready?.reject(new Error('the agent closed the connection (is the token right?)'));
    fail('the connection to the agent closed');
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error(`could not connect to the agent at ${base}`)));
  });
  ws.send(JSON.stringify({ type: 'auth', token: options.token }));
  const hello = await signedIn;
  const who = (hello.principal ?? {}) as { userId?: string; role?: string; scopes?: string[] };

  const http = async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await doFetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${options.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!res.ok) throw new ApiError(res.status, (json ?? { title: text.slice(0, 200) }) as Problem);
    return json as T;
  };

  return {
    baseUrl: base,
    principal: { userId: who.userId ?? 'owner', role: who.role ?? 'operator', scopes: who.scopes ?? [] },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onClose(listener) {
      closers.add(listener);
      return () => closers.delete(listener);
    },
    async subscribe(sessionId, since) {
      await request({ type: 'subscribe', sessionId, ...(since !== undefined ? { since } : {}) });
    },
    async unsubscribe(sessionId) {
      await request({ type: 'unsubscribe', sessionId });
    },
    async send(text, sessionId) {
      const ack = await request({ type: 'message', text, ...(sessionId ? { sessionId } : {}) });
      return { sessionId: String(ack.sessionId) };
    },
    async approve(approvalId, decision) {
      await request({ type: 'approve', approvalId, decision });
    },
    async cancel(sessionId) {
      return (await request({ type: 'cancel', sessionId })).cancelled === true;
    },
    get: (path) => http('GET', path),
    call: (method, path, body) => http(method, path, body),
    close() {
      closed ??= 'closed';
      ws.close();
    },
  };
}
