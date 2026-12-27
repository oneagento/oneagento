import { httpContext } from '@oneagento/auth';
import type { ServiceContainer } from '@oneagento/kernel';
import type { RouteContext } from './http.ts';
import { LIVE_CONNECTIONS } from './live.ts';

export interface EventStream {
  /** One event; `id` lets a client resume after it. */
  send(type: string, data: unknown, id?: number): void;
  /** Runs once, when the client is gone or the server stops. */
  onClose(fn: () => void): void;
}

/**
 * Turns a request into a stream of Server-Sent Events: kept alive every 15 s, ended when the
 * credential is revoked, and told about a shutdown first.
 */
export function openEventStream({ req, reply, principal, clientHost }: Pick<RouteContext, 'req' | 'reply' | 'principal' | 'clientHost'>, services: ServiceContainer): EventStream {
  const raw = reply.raw;
  for (const [k, v] of Object.entries(reply.getHeaders())) if (v !== undefined) raw.setHeader(k, v as string);
  reply.hijack();
  raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  // Without this the client learns that it is connected only with the first event.
  raw.flushHeaders();
  const closers: (() => void)[] = [];
  const keepAlive = setInterval(() => raw.write(': keep-alive\n\n'), 15_000);
  keepAlive.unref();
  const forget = services.tryGet(LIVE_CONNECTIONS)?.add({
    context: httpContext(req.headers, clientHost), principalId: principal.id, close: () => raw.end(),
    // Told before the end, so a client can tell a shutdown from a dropped line.
    shutdown: () => raw.end(`event: server_shutdown\ndata: ${JSON.stringify({ reason: 'server is stopping' })}\n\n`),
  });
  raw.on('close', () => {
    clearInterval(keepAlive);
    forget?.();
    for (const fn of closers) fn();
  });
  return {
    send: (type, data, id) => void raw.write(`${id !== undefined ? `id: ${id}\n` : ''}event: ${type}\ndata: ${JSON.stringify(data)}\n\n`),
    onClose: (fn) => void closers.push(fn),
  };
}
