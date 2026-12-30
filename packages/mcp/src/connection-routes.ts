import { z } from 'zod';
import { AUTH, AUTH_SERVICES, LOGINS } from '@oneagento/auth';
import { CONFIG } from '@oneagento/config';
import { hasScope } from '@oneagento/contracts';
import { APPROVALS } from '@oneagento/engine';
import type { ServiceContainer } from '@oneagento/kernel';
import { HttpProblem, browserPage, notFound, ownAddress } from '@oneagento/server';
import type { RouteModule } from '@oneagento/server';
import { DB } from '@oneagento/store';
import { ConnectError } from './accounts.ts';
import type { PersonAccounts } from './accounts.ts';
import { redirectBase } from './config.ts';
import { MCP_CLIENTS, PERSON_ACCOUNTS } from './feature.ts';

const STATUS: Record<ConnectError['code'], [number, string]> = { not_found: [404, 'Not Found'], forbidden: [403, 'Forbidden'], invalid: [422, 'Unprocessable Content'], unavailable: [503, 'Service Unavailable'] };
async function answered<T>(what: () => Promise<T>): Promise<T> {
  try {
    return await what();
  } catch (err) {
    if (err instanceof ConnectError) throw new HttpProblem(...STATUS[err.code], err.message, { code: err.code });
    throw err;
  }
}

function accounts(services: ServiceContainer): PersonAccounts {
  if (!services.has(DB)) throw new HttpProblem(503, 'Service Unavailable', 'connecting accounts needs the database', { code: 'unavailable' });
  return services.get(PERSON_ACCOUNTS);
}

/** "Connect Google Calendar": from the button to the account of this one person. */
export const connectionRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'GET', path: '/api/v2/connections', scope: 'connections:own', summary: 'Services you can connect your own account to',
    response: z.object({ connections: z.array(z.object({ service: z.string(), title: z.string(), connected: z.boolean(), connectedAt: z.number().int().optional() })) }),
    handler: async ({ principal }) => ({ connections: services.has(DB) ? await accounts(services).list(principal.userId) : [] }),
  });
  router.add({
    method: 'POST', path: '/api/v2/connections/finish', scope: 'connections:own', summary: 'Finish connecting an account', errors: [401, 422, 429, 503],
    description: 'Hand in the code from the address (`#agento_connect=<code>`) and the secret whose hash was the `challenge`, signed in as the person who began. Calls that waited for this account then go on.',
    body: z.object({ code: z.string().min(1).max(200), verifier: z.string().min(1).max(200) }),
    response: z.object({ service: z.string(), title: z.string(), continued: z.number().int().describe('How many waiting calls went on because of it.') }),
    handler: async ({ principal, body }) => {
      const { limiter } = services.get(AUTH);
      const now = services.get(AUTH_SERVICES).clock.now();
      const key = `connect-fail:${principal.userId}`;
      if (await limiter.blocked(key, 30, now)) throw new HttpProblem(429, 'Too Many Requests', 'too many wrong codes; try again in a minute', { code: 'rate_limited', retryAfter: 60 });
      const done = await answered(() => accounts(services).finish(body.code, body.verifier, principal));
      if (!done) {
        await limiter.allow(key, Number.MAX_SAFE_INTEGER, now);
        throw new HttpProblem(422, 'Unprocessable Content', 'this code is not good (any more), or somebody else began; connect again', { code: 'invalid' });
      }
      // The list of tools is read with the account of somebody who may change these settings anyway.
      if (hasScope(principal, 'config:write:mcp')) await services.get(MCP_CLIENTS).learnTools(done.service, principal.userId);
      const continued = await services.get(APPROVALS).connected(done.service, principal, done.approvalId);
      return { service: done.service, title: done.title, continued };
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/connections/:service', scope: 'connections:own', summary: 'Begin to connect your account', errors: [404, 422, 429, 503],
    description: 'Answers with the address to send the browser to. `challenge` is the SHA-256, in base64url, of a secret the page keeps. Afterwards the browser is sent to `returnTo` (its origin must be in `auth.login.return_to`) with `#agento_connect=<code>`, or `#agento_connect_error=cancelled|failed`.',
    body: z.object({ returnTo: z.string().max(2000), challenge: z.string().max(100), approvalId: z.string().max(100).optional().describe('The waiting call this is for. It runs when the account is connected.') }),
    response: z.object({ url: z.string() }),
    handler: async ({ principal, params, body, req }) => {
      if (!(await services.get(AUTH).limiter.allow(`connect:${principal.userId}`, 30, services.get(AUTH_SERVICES).clock.now()))) throw new HttpProblem(429, 'Too Many Requests', 'too many tries; wait a minute', { code: 'rate_limited', retryAfter: 60 });
      const own = ownAddress(services, req);
      const base = redirectBase(services.get(CONFIG))?.replace(/\/+$/, '') ?? own.base;
      if (!base) throw new HttpProblem(503, 'Service Unavailable', 'connecting accounts needs the public address of this agent: server.public_url in agento.yaml', { code: 'unavailable' });
      const service = params.service ?? '';
      const returnTo = accounts(services) && services.get(LOGINS).returnAddress(body.returnTo, own.origins);
      if (!returnTo) throw new HttpProblem(422, 'Unprocessable Content', 'the address of this page is not on the list auth.login.return_to of this agent', { code: 'invalid' });
      return answered(async () => ({
        url: await accounts(services).begin(service, principal, { returnTo, pageChallenge: body.challenge, redirectUri: `${base}/connect/callback/${encodeURIComponent(service)}`, ...(body.approvalId ? { approvalId: body.approvalId } : {}) }),
      }));
    },
  });
  router.add({
    method: 'DELETE', path: '/api/v2/connections/:service', scope: 'connections:own', summary: 'Disconnect your account', errors: [404],
    description: 'Deletes the key here, and asks the other service to end it where it offers that.', response: z.object({ disconnected: z.string() }),
    handler: async ({ principal, params }) => {
      const service = params.service ?? '';
      if (!(await accounts(services).disconnect(service, principal.userId, principal))) throw notFound('no account of yours is connected there');
      return { disconnected: service };
    },
  });
  router.add({
    method: 'GET', path: '/connect/callback/:service', surface: 'public', public: 'the browser returns here after a person allowed access to their account; only a live, single-use state is accepted', produces: 'text/html', errors: [404, 503],
    summary: 'Where the browser returns after connecting an account', description: 'Register this address at the login server of the service. Each service has one of its own.',
    handler: async ({ params, req, reply }) => {
      const query = new URLSearchParams(req.url.split('?').slice(1).join('?'));
      const next = await accounts(services).returned(params.service ?? '', query);
      if (!next) return browserPage(reply, 404, 'Link expired', 'This link has expired or was already used. Go back to the page and connect again.');
      return reply.header('referrer-policy', 'no-referrer').header('cache-control', 'no-store').redirect(next.href, 303);
    },
  });
};
