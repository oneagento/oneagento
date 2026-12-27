import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineEvent } from '@oneagento/contracts';
import type { ChatAlert, ChatBackend } from './chat.ts';
import type { InstancePaths } from './instance.ts';

/** Where a running instance can be reached, written when it starts listening. */
export interface ServerInfo {
  pid: number;
  host: string;
  port: number;
}

const infoFile = (paths: InstancePaths) => join(paths.stateDir, 'server.json');

export function writeServerInfo(paths: InstancePaths, info: ServerInfo): () => void {
  writeFileSync(infoFile(paths), `${JSON.stringify(info)}\n`, { mode: 0o600 });
  return () => rmSync(infoFile(paths), { force: true });
}

/** The running instance on this folder, if its process is still alive. */
export function readServerInfo(paths: InstancePaths): ServerInfo | undefined {
  try {
    const info = JSON.parse(readFileSync(infoFile(paths), 'utf8')) as ServerInfo;
    if (!Number.isInteger(info.pid) || !Number.isInteger(info.port)) return undefined;
    if (info.pid !== process.pid) process.kill(info.pid, 0);
    return info;
  } catch {
    return undefined;
  }
}

export function baseUrl(info: ServerInfo): string {
  const host = info.host === '0.0.0.0' || info.host === '::' ? '127.0.0.1' : info.host;
  return `http://${host.includes(':') ? `[${host}]` : host}:${info.port}`;
}

interface Problem { title?: string; detail?: string }

export class RemoteError extends Error {
  readonly status: number;
  constructor(status: number, problem: Problem) {
    super(problem.detail ?? problem.title ?? `the server answered ${status}`);
    this.name = 'RemoteError';
    this.status = status;
  }
}

export async function api<T>(base: string, token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const json = (text ? JSON.parse(text) : undefined) as unknown;
  if (!res.ok) throw new RemoteError(res.status, (json ?? {}) as Problem);
  return json as T;
}

type Frame = { type: string; id?: string | number; event?: EngineEvent; problem?: Problem & { status?: number }; [key: string]: unknown };

/**
 * Chat with an agent running in another process, over its WebSocket. Used when
 * `agento chat` finds that `agento run` already holds the instance.
 */
export async function remoteBackend(base: string, token: string): Promise<ChatBackend> {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/api/v2/ws`, ['agento.v2']);
  const listeners = new Set<(e: EngineEvent) => void>();
  const pending = new Map<number, { resolve(f: Frame): void; reject(err: Error): void }>();
  /** Conversations expected to do some work, with whoever is waiting for them to stop. */
  const working = new Map<string, (() => void)[]>();
  let nextId = 1;
  let failure: Error | undefined;

  const fail = (err: Error) => {
    failure ??= err;
    for (const p of pending.values()) p.reject(failure);
    pending.clear();
    for (const waiters of working.values()) for (const w of waiters) w();
    working.clear();
  };
  const request = (frame: Record<string, unknown>): Promise<Frame> =>
    new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ ...frame, id }));
    });

  ws.addEventListener('message', (m) => {
    const frame = JSON.parse(String(m.data)) as Frame;
    if (frame.type === 'event' && frame.event) {
      const e = frame.event;
      for (const l of listeners) l(e);
      if (e.type === 'session.state' && e.payload.state !== 'running') {
        for (const w of working.get(e.sessionId) ?? []) w();
        working.delete(e.sessionId);
      }
      return;
    }
    const waiter = typeof frame.id === 'number' ? pending.get(frame.id) : undefined;
    if (!waiter) return;
    pending.delete(frame.id as number);
    if (frame.type === 'error') waiter.reject(new RemoteError(frame.problem?.status ?? 500, frame.problem ?? {}));
    else waiter.resolve(frame);
  });
  ws.addEventListener('close', () => fail(new Error('the connection to the running agent closed')));

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error(`could not connect to the running agent at ${base}`)));
  });
  const ready = new Promise<void>((resolve, reject) => {
    const onMessage = (m: MessageEvent) => {
      const frame = JSON.parse(String(m.data)) as Frame;
      if (frame.type === 'ready') resolve();
      else if (frame.type === 'error') reject(new RemoteError(frame.problem?.status ?? 401, frame.problem ?? {}));
      else return;
      ws.removeEventListener('message', onMessage);
    };
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', () => reject(new Error('the running agent did not accept the admin token')));
  });
  ws.send(JSON.stringify({ type: 'auth', token }));
  await ready;
  // An agent older than this command does not know the frame; its alerts are then only listed at the start.
  await request({ type: 'alerts' }).catch(() => undefined);

  return {
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(text, sessionId) {
      if (sessionId) working.set(sessionId, working.get(sessionId) ?? []);
      const ack = await request({ type: 'message', text, ...(sessionId ? { sessionId } : {}) });
      const id = String(ack.sessionId);
      if (!working.has(id)) working.set(id, []);
      return { sessionId: id };
    },
    settled(sessionId) {
      const waiters = working.get(sessionId);
      if (!waiters || failure) return Promise.resolve();
      return new Promise((resolve) => {
        // The state event is the signal. The poll covers a step that changed nothing (so no event is coming).
        const poll = setInterval(() => {
          api<{ busy: boolean; state: string }>(base, token, 'GET', `/api/v2/sessions/${encodeURIComponent(sessionId)}`)
            .then((s) => {
              if (s.busy || s.state === 'running') return;
              working.delete(sessionId);
              done();
            })
            .catch(() => done());
        }, 1000);
        const done = () => {
          clearInterval(poll);
          resolve();
        };
        waiters.push(done);
      });
    },
    async approvals(sessionId) {
      const { approvals } = await api<{ approvals: { approvalId: string; tool: string; preview: unknown }[] }>(base, token, 'GET', `/api/v2/approvals?sessionId=${encodeURIComponent(sessionId)}`);
      return approvals.map((a) => ({ id: a.approvalId, tool: a.tool, preview: a.preview }));
    },
    async resolve(approvalId, decision) {
      // The approved step runs next; wait for the conversation to stop again.
      const { approvals } = await api<{ approvals: { approvalId: string; sessionId: string }[] }>(base, token, 'GET', '/api/v2/approvals');
      const sessionId = approvals.find((a) => a.approvalId === approvalId)?.sessionId;
      if (sessionId && !working.has(sessionId)) working.set(sessionId, []);
      await request({ type: 'approve', approvalId, decision });
    },
    async cancel(sessionId) {
      return (await request({ type: 'cancel', sessionId })).cancelled === true;
    },
    alerts: {
      async unread(limit) {
        const r = await api<{ notifications: ChatAlert[]; total: number }>(base, token, 'GET', `/api/v2/notifications?status=unread&limit=${limit}`);
        return { alerts: r.notifications.reverse(), more: Math.max(0, r.total - limit) };
      },
      seen: async (id) => void (await api(base, token, 'POST', `/api/v2/notifications/${encodeURIComponent(id)}/read`)),
    },
    close() {
      ws.close();
      return Promise.resolve();
    },
  };
}
