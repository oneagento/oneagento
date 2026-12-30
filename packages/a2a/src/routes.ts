import { A2A_VERSION_HEADER } from '@a2a-js/sdk';
import { JsonRpcTransportHandler, ServerCallContext, validateVersion } from '@a2a-js/sdk/server';
import type { AgentCard } from '@a2a-js/sdk';
import type { A2ARequestHandler } from '@a2a-js/sdk/server';
import { z } from 'zod';
import { CONFIG } from '@oneagento/config';
import { MAX_NAME_CHARS, hasScope } from '@oneagento/contracts';
import type { Principal } from '@oneagento/contracts';
import { AGENTS } from '@oneagento/engine';
import type { ServiceContainer } from '@oneagento/kernel';
import { HttpProblem, notFound } from '@oneagento/server';
import type { RouteModule } from '@oneagento/server';
import { A2aTokenError, a2aCaller, issueToken, listTokens, revokeToken } from './callers.ts';
import { CARD_PATH, RPC_PATH, buildCard, cardJson } from './card.ts';
import { baseUrl, serverSettings } from './config.ts';
import { PRINCIPAL_KEY } from './executor.ts';

const SSE_HEADERS = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' };
const sse = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const sseError = (event: unknown) => `event: error\ndata: ${JSON.stringify(event)}\n\n`;

const off = () => notFound('A2A is switched off (a2a.server.enabled)');

/** Tasks belong to the caller who started them: another caller's task id is "not found" (SEC-V01). */
export const ownerOf = (p: Principal): string => `${p.kind}:${p.id}`;

export function currentCard(services: ServiceContainer, version: string): AgentCard {
  const config = services.get(CONFIG);
  const agents = services.get(AGENTS);
  return buildCard(serverSettings(config), baseUrl(config), { description: agents.get(agents.defaultId).description ?? '', version });
}

const TokenOut = z.object({ key_id: z.string(), name: z.string(), role: z.string(), created_at: z.string(), last_used_at: z.string().nullable() });
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/**
 * Peer-facing routes keep Python's paths and are also served on the public listener; the
 * operator's routes are v2 (ADR 0018 §4). Everything answers 404 while A2A is off (NET-201).
 */
export function a2aRoutes(handler: () => A2ARequestHandler, version: string): RouteModule {
  return (router, services) => {
    const enabled = () => serverSettings(services.get(CONFIG)).enabled;
    let transport: JsonRpcTransportHandler | undefined;

    router.add({
      method: 'GET', path: CARD_PATH, surface: 'public', public: 'A2A discovery: the agent card is public by design',
      errors: [404], summary: 'The A2A agent card (A2A 1.0, camelCase JSON)', response: z.record(z.string(), z.unknown()),
      handler: ({ reply }) => {
        if (!enabled()) throw off();
        reply.header('cache-control', 'no-cache');
        return cardJson(currentCard(services, version)) as Record<string, unknown>;
      },
    });

    router.add({
      method: 'POST', path: RPC_PATH, surface: 'public',
      public: 'A2A callers sign in here with an A2A token, an OAuth token from /oauth/token, or any credential the instance accepts; checked by the handler',
      errors: [401, 403, 404], summary: 'A2A JSON-RPC 2.0 (SendMessage, SendStreamingMessage, GetTask, ListTasks, CancelTask, SubscribeToTask)', produces: 'application/json',
      description: 'Streaming methods answer with an event stream (text/event-stream). Each A2A context is a conversation of its own for the caller; tasks are visible to the caller who started them only.',
      handler: async ({ identify, req, reply, signedInAs }) => {
        if (!enabled()) throw off();
        const principal = await a2aCaller(services, req.headers.authorization, identify);
        if (!principal) throw new HttpProblem(401, 'Unauthorized', 'sign in with an A2A token (Authorization: Bearer …)', { code: 'unauthorized' });
        signedInAs(principal);
        if (!hasScope(principal, 'chat:send')) throw new HttpProblem(403, 'Forbidden', 'Forbidden: chat scope required', { code: 'forbidden' });

        const rawVersion = req.headers[A2A_VERSION_HEADER.toLowerCase()];
        const requestedVersion = (Array.isArray(rawVersion) ? rawVersion[0] : rawVersion) || undefined;
        const context = new ServerCallContext({ user: { isAuthenticated: true, userName: ownerOf(principal) }, ...(requestedVersion ? { requestedVersion } : {}) });
        context.state.set(PRINCIPAL_KEY, principal);
        const body = req.body as { id?: string | number | null } | undefined;
        const errorOf = (err: unknown) => ({ jsonrpc: '2.0', id: body?.id ?? null, error: JsonRpcTransportHandler.mapToJSONRPCError(err) });

        let result: Awaited<ReturnType<JsonRpcTransportHandler['handle']>>;
        try {
          const h = handler();
          validateVersion(context.requestedVersion, await h.getAgentCard(), 'JSONRPC');
          transport ??= new JsonRpcTransportHandler(h);
          result = await transport.handle((body ?? {}) as Record<string, unknown>, context);
        } catch (err) {
          return errorOf(err);
        }
        if (!(Symbol.asyncIterator in Object(result))) return result;

        // A stream: the first event decides between a JSON error and an event stream.
        const iterator = (result as AsyncGenerator<unknown>)[Symbol.asyncIterator]();
        let first: IteratorResult<unknown>;
        try {
          first = await iterator.next();
        } catch (err) {
          return errorOf(err);
        }
        for (const [k, v] of Object.entries(reply.getHeaders())) if (v !== undefined) reply.raw.setHeader(k, v as string);
        reply.hijack();
        reply.raw.writeHead(200, SSE_HEADERS);
        let closed = false;
        reply.raw.on('close', () => {
          closed = true;
          // The task keeps running and is stored; the caller can SubscribeToTask or GetTask later.
          void iterator.return?.(undefined);
        });
        try {
          if (!first.done) reply.raw.write(sse(first.value));
          while (!closed) {
            const next = await iterator.next();
            if (next.done) break;
            reply.raw.write(sse(next.value));
          }
        } catch (err) {
          if (!closed) reply.raw.write(sseError(errorOf(err)));
        } finally {
          if (!reply.raw.writableEnded) reply.raw.end();
        }
        return undefined;
      },
    });

    // ── static tokens (NET-219) ──────────────────────────────────────────
    router.add({
      method: 'POST', path: '/api/v2/a2a/tokens', scope: 'auth:manage', status: 201, errors: [400, 404],
      summary: 'Issue an A2A token for one remote agent (shown once)',
      body: z.object({ name: z.string().min(1).max(MAX_NAME_CHARS) }),
      response: z.object({ key_id: z.string(), name: z.string(), role: z.string(), token: z.string() }),
      handler: async ({ body }) => {
        if (!enabled()) throw off();
        try {
          const t = await issueToken(services, body.name);
          return { key_id: t.keyId, name: t.name, role: t.role, token: t.token };
        } catch (err) {
          if (err instanceof A2aTokenError) throw new HttpProblem(400, 'Bad Request', err.message, { code: 'invalid' });
          throw err;
        }
      },
    });
    router.add({
      method: 'GET', path: '/api/v2/a2a/tokens', scope: 'auth:manage', errors: [404], summary: 'Live A2A tokens',
      response: z.object({ tokens: z.array(TokenOut) }),
      handler: async () => {
        if (!enabled()) throw off();
        return { tokens: (await listTokens(services)).map((t) => ({ key_id: t.keyId, name: t.name, role: t.role, created_at: iso(t.createdAt) as string, last_used_at: iso(t.lastUsedAt) })) };
      },
    });
    router.add({
      method: 'DELETE', path: '/api/v2/a2a/tokens/:keyId', scope: 'auth:manage', errors: [404], summary: 'Revoke an A2A token',
      response: z.object({ key_id: z.string(), status: z.literal('revoked') }),
      handler: async ({ params }) => {
        if (!enabled()) throw off();
        if (!(await revokeToken(services, params.keyId ?? ''))) throw notFound('no live A2A token with that id');
        return { key_id: params.keyId ?? '', status: 'revoked' as const };
      },
    });
  };
}
