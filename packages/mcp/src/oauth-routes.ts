import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CONFIG } from '@oneagento/config';
import { HttpProblem, notFound } from '@oneagento/server';
import type { RouteContext, RouteModule } from '@oneagento/server';

type FastifyReply = RouteContext['reply'];
type FastifyRequest = RouteContext['req'];
import { MCP_CLIENTS } from './feature.ts';
import { SignInError } from './manager.ts';
import { flowView } from './oauth.ts';
import type { OAuthFlow } from './oauth.ts';
import type { ServiceContainer } from '@oneagento/kernel';
import { OPERATIONS } from '@oneagento/server';

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const CLOSE_SCRIPT = 'setTimeout(function(){window.close()},1500)';
const CLOSE_SCRIPT_HASH = `'sha256-${createHash('sha256').update(CLOSE_SCRIPT).digest('base64')}'`;

/** A small page for the sign-in popup. Everything shown is escaped and nothing else may run. */
function page(reply: FastifyReply, status: number, title: string, message: string, close = false): FastifyReply {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title>`
    + '<style>body{font:15px system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#222}h1{font-size:1.2rem}</style></head>'
    + `<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${close ? `<script>${CLOSE_SCRIPT}</script>` : ''}</body></html>`;
  return reply
    .status(status)
    .header('content-security-policy', `default-src 'none'; style-src 'unsafe-inline'; script-src ${CLOSE_SCRIPT_HASH}; frame-ancestors 'none'; base-uri 'none'`)
    .header('referrer-policy', 'no-referrer')
    .type('text/html; charset=utf-8')
    .send(html);
}

/** Where the browser comes back to after signing in: the configured address, or the one this request used. */
export function callbackUrl(base: string | undefined, req: FastifyRequest): string {
  const root = base?.trim() ? base.trim().replace(/\/+$/, '') : `${req.protocol}://${req.headers.host ?? 'localhost'}`;
  return `${root}/oauth/callback`;
}

/** Reports a sign-in as an operation (`GET /api/v2/operations/{id}`) besides its flow. */
export function trackSignIn(services: ServiceContainer, flow: OAuthFlow, ownerUserId: string): string | undefined {
  const ops = services.tryGet(OPERATIONS);
  if (!ops) return undefined;
  const op = ops.start({ kind: 'mcp.sign_in', title: `Sign in to MCP server '${flow.client}'`, ownerUserId, detail: 'asking the server how to sign in' });
  const stop = services.get(MCP_CLIENTS).flows.watch((f) => {
    if (f.id !== flow.id) return;
    if (f.status === 'pending') ops.update(op.id, { detail: 'waiting for the sign-in in the browser', result: { flow_id: f.id, authorize_url: f.authorizeUrl } });
    else {
      if (f.status === 'connected') ops.succeed(op.id, { flow_id: f.id, tools: f.tools ?? [] });
      else ops.fail(op.id, f.error ?? 'the sign-in failed');
      stop();
    }
  });
  return op.id;
}

export function signInProblem(err: unknown): never {
  if (err instanceof SignInError) {
    if (err.code === 'not_found') throw notFound(err.message);
    if (err.code === 'unavailable') throw new HttpProblem(503, 'Service Unavailable', err.message, { code: 'unavailable' });
    throw new HttpProblem(422, 'Unprocessable Content', err.message, { code: 'invalid' });
  }
  throw err;
}

const FlowSchema = z.object({
  flow_id: z.string(), mcp_name: z.string(), status: z.enum(['pending', 'connected', 'error']),
  authorize_url: z.string().nullable().describe('Where to send the user; set while pending once the server has been asked.'), error: z.string().nullable(),
});

/** Browser sign-in to MCP servers that use OAuth (spec 12 §4.14). */
export const oauthRoutes: RouteModule = (router, services) => {
  const manager = () => services.get(MCP_CLIENTS);
  const redirectBase = () => services.get(CONFIG).get<string | undefined>('mcp.oauth.redirect_base_url');

  router.add({
    method: 'GET', path: '/oauth/callback', surface: 'public', public: 'the browser returns here from an MCP server sign-in; only a live, single-use state is accepted',
    summary: 'Where the browser returns after signing in to an MCP server', produces: 'text/html', errors: [400, 404, 503],
    description: 'Finds the sign-in by `state` only, and only once. A small page: signed in (the popup closes itself), refused, or expired. Everything shown is escaped and a content security policy allows no other script.',
    query: z.object({ code: z.string().max(4096).optional(), state: z.string().max(512).optional(), error: z.string().max(200).optional(), error_description: z.string().max(2000).optional() }),
    handler: ({ query, reply }) => {
      if (!services.has(MCP_CLIENTS)) return page(reply, 503, 'Not ready', 'This OneAgento instance is not running its MCP connections right now.');
      const flow = query.state ? manager().flows.callback(query.state, query.error ? { error: `${query.error}${query.error_description ? `: ${query.error_description}` : ''}` } : { code: query.code ?? '' }) : undefined;
      if (!flow) return page(reply, 404, 'Sign-in link expired', 'This sign-in has expired or was already used. Start it again from OneAgento.');
      if (query.error) return page(reply, 400, 'Sign-in failed', `The server said: ${query.error}${query.error_description ? ` — ${query.error_description}` : ''}`);
      if (!query.code) return page(reply, 400, 'Sign-in failed', 'The server sent no authorization code.');
      return page(reply, 200, 'Signed in', `OneAgento is finishing the connection to '${flow.client}'. You can close this window.`, true);
    },
  });

  router.add({
    method: 'GET', path: '/oauth/flows/:id', surface: 'public', public: 'sign-in progress; the flow id is unguessable and only shows the server name and status',
    summary: 'Progress of an MCP server sign-in', response: FlowSchema, errors: [404],
    description: 'Poll until `authorize_url` appears, open it in a browser, and keep polling until `status` is `connected` or `error`. Finished flows are forgotten after `mcp.oauth.flow_ttl_seconds`.',
    handler: ({ params }) => {
      const flow = manager().flows.get(params.id ?? '');
      if (!flow) throw notFound('no such sign-in (it may have expired)');
      return flowView(flow);
    },
  });

  router.add({
    method: 'POST', path: '/api/v2/mcp/clients/:id/sign-in', scope: 'config:write:mcp', status: 202,
    summary: 'Start a browser sign-in to an OAuth MCP server', response: FlowSchema.extend({ poll: z.string(), operation_id: z.string().optional().describe('The same sign-in as an operation (GET /api/v2/operations/{id}).') }), errors: [404, 422, 503],
    description: 'Returns at once; poll `/oauth/flows/{flow_id}`. A server that is already signed in just reconnects. The callback address is `mcp.oauth.redirect_base_url`, or the address this request came in on, plus `/oauth/callback`.',
    handler: ({ params, req, principal }) => {
      try {
        const flow = manager().startSignIn(params.id ?? '', { redirectUrl: callbackUrl(redirectBase(), req) });
        const operation = trackSignIn(services, flow, principal.userId);
        return { ...flowView(flow), poll: `/oauth/flows/${flow.id}`, ...(operation ? { operation_id: operation } : {}) };
      } catch (err) {
        return signInProblem(err);
      }
    },
  });

  router.add({
    method: 'DELETE', path: '/api/v2/mcp/clients/:id/sign-in', scope: 'config:write:mcp', summary: 'Forget the tokens for an OAuth MCP server', errors: [404],
    response: z.object({ signed_out: z.boolean().describe('False when nothing was stored.') }),
    handler: async ({ params }) => {
      const id = params.id ?? '';
      if (!manager().status().some((s) => s.id === id)) throw notFound(`no MCP server named '${id}'`);
      return { signed_out: await manager().signOut(id) };
    },
  });
};
