import { z } from 'zod';
import { CONFIG } from '@oneagento/config';
import { MAX_ID_CHARS, MAX_NAME_CHARS, MAX_URL_CHARS } from '@oneagento/contracts';
import type { ServiceContainer } from '@oneagento/kernel';
import { HttpProblem, notFound } from '@oneagento/server';
import type { RouteModule } from '@oneagento/server';
import { EgressError } from '@oneagento/tools-core';
import type { A2aClient, A2aCredential } from './clients.ts';
import { serverSettings } from './config.ts';
import { A2aConnectError, OAUTH_PATHS, OAuthError, baseOf } from './oauth.ts';
import { A2A_CLIENTS, A2A_OAUTH } from './services.ts';

const off = () => notFound('A2A is switched off (a2a.server.enabled)');
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

const OAuthErrorOut = z.object({ error: z.string(), error_description: z.string().optional() });
const ClientOut = z.object({
  client_id: z.string(), name: z.string(), status: z.string(), agent_card_url: z.string().nullable(), signed: z.boolean(),
  created_at: z.string(), approved_at: z.string().nullable(), last_token_at: z.string().nullable(),
});
const PeerOut = z.object({ url: z.string(), client_id: z.string(), status: z.string(), created_at: z.string() });

export const clientOut = (c: A2aClient): z.infer<typeof ClientOut> => ({
  client_id: c.clientId, name: c.name, status: c.status, agent_card_url: c.agentCardUrl, signed: Boolean(c.agentPubkey),
  created_at: iso(c.createdAt) as string, approved_at: iso(c.approvedAt), last_token_at: iso(c.lastTokenAt),
});
// The secret never leaves the store through the API.
export const peerOut = (c: A2aCredential): z.infer<typeof PeerOut> => ({ url: c.targetUrl, client_id: c.clientId, status: c.status, created_at: iso(c.createdAt) as string });

/** Keys, signatures and secrets (base64 or PEM): generous, but bounded. */
const Key = z.string().max(4096);
const SignedAt = z.union([z.number(), z.string().max(64)]);

/** Form (`application/x-www-form-urlencoded`, raw bytes here) or JSON body, as a flat map. */
function formOf(body: unknown): Record<string, string> {
  if (Buffer.isBuffer(body)) return Object.fromEntries(new URLSearchParams(body.toString('utf8')));
  if (body && typeof body === 'object') return Object.fromEntries(Object.entries(body).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  return {};
}

/**
 * The A2A authorization server (peer-facing, Python's paths, also on the public listener)
 * and the operator's connection routes (v2, `auth:manage`); ADR 0018 §4 and §7.
 */
export function oauthRoutes(): RouteModule {
  return (router, services: ServiceContainer) => {
    const enabled = () => serverSettings(services.get(CONFIG)).enabled;
    const oauth = () => services.get(A2A_OAUTH);
    const store = () => services.get(A2A_CLIENTS);
    const oauthFailure = (reply: { status(n: number): unknown; header(k: string, v: string): unknown }, err: unknown) => {
      if (!(err instanceof OAuthError)) throw err;
      reply.status(err.status);
      if (err.status === 401) reply.header('www-authenticate', 'Basic realm="a2a"');
      if (err.status === 429) reply.header('retry-after', '3600');
      return err.toJSON();
    };

    // ── peer-facing ──────────────────────────────────────────────────────
    router.add({
      method: 'GET', path: OAUTH_PATHS.discovery, surface: 'public', public: 'OAuth discovery for agents that want to connect', errors: [404],
      summary: 'OAuth authorization server metadata for A2A connections', response: z.record(z.string(), z.unknown()),
      handler: () => {
        if (!enabled()) throw off();
        return oauth().discovery();
      },
    });
    router.add({
      method: 'GET', path: OAUTH_PATHS.jwks, surface: 'public', public: 'The agent\'s public key, which other agents check its signatures with', errors: [404],
      summary: 'This agent\'s identity key as a JWK set (kid = agent id)', response: z.object({ keys: z.array(z.record(z.string(), z.unknown())) }),
      handler: () => {
        if (!enabled()) throw off();
        return oauth().jwks() as { keys: Record<string, unknown>[] };
      },
    });
    router.add({
      method: 'POST', path: OAUTH_PATHS.register, surface: 'public', public: 'Dynamic client registration: any agent may ask to connect; the operator approves', errors: [404, 429],
      summary: 'Ask to connect (RFC 7591 style): 202 pending, or 201 with a secret when auto_approve is on',
      body: z.object({ client_name: z.string().max(MAX_NAME_CHARS).optional(), agent_card_url: z.string().max(MAX_URL_CHARS).optional(), agent_pubkey: Key.optional(), signature: Key.optional(), signed_at: SignedAt.optional(), bound_signature: Key.optional() }).loose(),
      response: z.union([z.object({ client_id: z.string(), status: z.string(), message: z.string().optional(), client_secret: z.string().optional(), token_endpoint: z.string().optional() }), OAuthErrorOut]),
      handler: async ({ body, clientHost, reply }) => {
        if (!enabled()) throw off();
        try {
          const r = await oauth().register(body, clientHost);
          reply.status(r.status);
          return r.body;
        } catch (err) {
          return oauthFailure(reply, err);
        }
      },
    });
    router.add({
      method: 'POST', path: OAUTH_PATHS.token, surface: 'public', public: 'Client credentials (HTTP Basic) are checked by the handler', errors: [401, 404],
      consumes: 'application/x-www-form-urlencoded',
      summary: 'Client credentials grant: an access token for /a2a (one hour)',
      response: z.union([z.object({ access_token: z.string(), token_type: z.literal('bearer'), expires_in: z.number(), scope: z.string() }), OAuthErrorOut]),
      handler: async ({ req, reply }) => {
        if (!enabled()) throw off();
        reply.header('cache-control', 'no-store').header('pragma', 'no-cache');
        try {
          return await oauth().token(req.headers.authorization, formOf(req.body).grant_type);
        } catch (err) {
          return oauthFailure(reply, err);
        }
      },
    });
    router.add({
      method: 'POST', path: OAUTH_PATHS.accept, surface: 'public', public: 'An agent we registered with sends our credentials here; the signature is checked against the key it publishes',
      errors: [403, 404], summary: 'Credentials from an agent that approved our registration',
      body: z.object({ client_id: z.string().max(MAX_ID_CHARS).optional(), client_secret: Key.optional(), caller_card_url: z.string().max(MAX_URL_CHARS).optional(), caller_pubkey: Key.optional(), signature: Key.optional(), signed_at: SignedAt.optional(), bound_signature: Key.optional() }).loose(),
      response: z.union([z.object({ status: z.literal('ok') }), OAuthErrorOut]),
      handler: async ({ body, reply }) => {
        if (!enabled()) throw off();
        try {
          return await oauth().accept(body);
        } catch (err) {
          return oauthFailure(reply, err);
        }
      },
    });

    // ── the operator's connections (agents that call us) ─────────────────
    router.add({
      method: 'GET', path: '/api/v2/a2a/connections', scope: 'auth:manage', errors: [404], summary: 'Agents that asked to call this one',
      query: z.object({ status: z.enum(['pending', 'approved', 'rejected', 'revoked']).optional() }),
      response: z.object({ connections: z.array(ClientOut) }),
      handler: async ({ query }) => {
        if (!enabled()) throw off();
        return { connections: (await store().list(query.status)).map(clientOut) };
      },
    });
    router.add({
      method: 'POST', path: '/api/v2/a2a/connections/:clientId/approve', scope: 'auth:manage', errors: [404],
      summary: 'Approve an agent: its secret goes to it, or to you when it cannot be delivered safely',
      description: 'The secret is sent only to the address the agent registered with, and only when that address publishes the key the request was signed with. Otherwise it is in the answer, once, for you to pass on.',
      response: ClientOut.extend({ delivered: z.boolean(), connecting_back: z.boolean(), client_secret: z.string().optional(), token_endpoint: z.string().optional(), note: z.string().optional() }),
      handler: async ({ params }) => {
        if (!enabled()) throw off();
        const r = await oauth().approve(params.clientId ?? '');
        if (!r) throw notFound('no pending connection with that id');
        return {
          ...clientOut(r.client), delivered: r.delivered, connecting_back: r.connectingBack,
          ...(r.secret ? { client_secret: r.secret } : {}), ...(r.tokenEndpoint ? { token_endpoint: r.tokenEndpoint } : {}), ...(r.note ? { note: r.note } : {}),
        };
      },
    });
    router.add({
      method: 'POST', path: '/api/v2/a2a/connections/:clientId/reject', scope: 'auth:manage', errors: [404], summary: 'Turn down a pending connection',
      response: z.object({ client_id: z.string(), status: z.literal('rejected') }),
      handler: async ({ params }) => {
        if (!enabled()) throw off();
        if (!(await store().reject(params.clientId ?? ''))) throw notFound('no pending connection with that id');
        return { client_id: params.clientId ?? '', status: 'rejected' as const };
      },
    });
    router.add({
      method: 'DELETE', path: '/api/v2/a2a/connections/:clientId', scope: 'auth:manage', errors: [404], summary: 'Revoke a connection; its tokens stop working at once',
      response: z.object({ client_id: z.string(), status: z.literal('revoked') }),
      handler: async ({ params }) => {
        if (!enabled()) throw off();
        if (!(await store().revoke(params.clientId ?? ''))) throw notFound('no pending or approved connection with that id');
        return { client_id: params.clientId ?? '', status: 'revoked' as const };
      },
    });

    // ── the operator's peers (agents we call) ────────────────────────────
    router.add({
      method: 'GET', path: '/api/v2/a2a/peers', scope: 'auth:manage', summary: 'Agents this one registered with, and whether they approved',
      response: z.object({ peers: z.array(PeerOut) }),
      handler: async () => ({ peers: (await store().listCredentials()).map(peerOut) }),
    });
    router.add({
      method: 'POST', path: '/api/v2/a2a/peers', scope: 'auth:manage', status: 201, errors: [400, 502],
      summary: 'Ask another agent to let this one call it (signed registration), or store credentials its operator gave you',
      description: 'With only `url`, this agent registers with the other one. With `client_id` and `client_secret` as well, they are stored as approved credentials and nothing is sent.',
      body: z.object({ url: z.string().min(1).max(MAX_URL_CHARS), client_id: z.string().min(1).max(MAX_ID_CHARS).optional(), client_secret: Key.min(1).optional() }),
      response: PeerOut,
      handler: async ({ body }) => {
        if (body.client_id || body.client_secret) {
          const target = baseOf(body.url);
          if (!body.client_id || !body.client_secret) throw new HttpProblem(400, 'Bad Request', 'client_id and client_secret go together', { code: 'invalid_request' });
          if (!/^https?:\/\//i.test(target)) throw new HttpProblem(400, 'Bad Request', 'url must be an http(s) address', { code: 'invalid_request' });
          await store().putCredential({ targetUrl: target, clientId: body.client_id, clientSecret: body.client_secret, status: 'approved' });
          const saved = await store().getCredential(target);
          if (!saved) throw new Error('credential not saved');
          return peerOut(saved);
        }
        try {
          return peerOut(await oauth().connect(body.url));
        } catch (err) {
          if (err instanceof A2aConnectError) throw new HttpProblem(502, 'Bad Gateway', err.message, { code: 'peer_refused' });
          if (err instanceof EgressError) throw new HttpProblem(400, 'Bad Request', err.message, { code: 'egress_refused' });
          throw new HttpProblem(502, 'Bad Gateway', `could not reach the agent: ${err instanceof Error ? err.message : String(err)}`, { code: 'peer_unreachable' });
        }
      },
    });
    router.add({
      method: 'DELETE', path: '/api/v2/a2a/peers', scope: 'auth:manage', errors: [404], summary: 'Forget our credentials for another agent',
      query: z.object({ url: z.string().min(1).max(MAX_URL_CHARS) }),
      response: z.object({ url: z.string(), status: z.literal('forgotten') }),
      handler: async ({ query }) => {
        if (!(await store().deleteCredential(baseOf(query.url)))) throw notFound('no credentials for that address');
        return { url: query.url, status: 'forgotten' as const };
      },
    });
  };
}
