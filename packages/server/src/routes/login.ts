import { z } from 'zod';
import { AUTH, AUTH_SERVICES, LOGINS, LoginFailure, isLoopbackName } from '@oneagento/auth';
import type { LoginService } from '@oneagento/auth';
import { CONFIG, publicAddress } from '@oneagento/config';
import type { ServiceContainer } from '@oneagento/kernel';
import { DB, SECURITY_EVENTS } from '@oneagento/store';
import { HttpProblem, notFound } from '../http.ts';
import type { RouteContext, RouteModule } from '../http.ts';
import { LIVE_CONNECTIONS } from '../live.ts';
import { browserPage } from '../page.ts';

const Tokens = z.object({
  token: z.string().describe('Send it as `Authorization: Bearer`, or as the credential of a WebSocket.'),
  expiresAt: z.number().int(),
  renewalToken: z.string().describe('Swap it for new tokens before `token` ends. Good once.'),
  signedInUntil: z.number().int().describe('After this the person signs in at the provider again.'),
});
const SignIn = z.object({ id: z.string(), userId: z.string(), provider: z.string(), email: z.string().optional(), name: z.string().optional(), createdAt: z.number().int(), renewedAt: z.number().int(), expiresAt: z.number().int() });
const Renewal = z.string().min(1).max(200);

function logins(services: ServiceContainer): LoginService {
  if (!services.has(DB)) throw new HttpProblem(503, 'Service Unavailable', 'signing in needs the database', { code: 'unavailable' });
  return services.get(LOGINS);
}

/** Wrong codes and renewal tokens count against the address, like wrong pairing codes. */
async function limited<T>(services: ServiceContainer, clientHost: string, what: () => Promise<T | undefined>): Promise<T> {
  const { limiter } = services.get(AUTH);
  const now = services.get(AUTH_SERVICES).clock.now();
  const key = `login-fail:${clientHost}`;
  if (await limiter.blocked(key, 30, now)) throw new HttpProblem(429, 'Too Many Requests', 'too many wrong codes from this address; try again in a minute', { code: 'rate_limited', retryAfter: 60 });
  const found = await what();
  if (found !== undefined) return found;
  await limiter.allow(key, Number.MAX_SAFE_INTEGER, now);
  throw new HttpProblem(401, 'Unauthorized', 'this code or renewal token is not good (any more); sign in again', { code: 'signed_out' });
}

/** The address of this agent as the browser sees it: the public one, or this computer. */
export function ownAddress(services: ServiceContainer, req: RouteContext['req']): { base: string | undefined; origins: string[] } {
  const open = publicAddress(services.get(CONFIG));
  const here = isLoopbackName(req.headers.host) ? `http://${String(req.headers.host)}` : undefined;
  const origins = [URL.parse(open)?.origin, here].filter((o): o is string => o !== undefined);
  return { base: open || here, origins };
}

const FAILED: Record<LoginFailure['code'], string> = {
  cancelled: 'The sign-in was cancelled.', failed: 'The sign-in did not work.', unavailable: 'The login service cannot be reached just now. Try again in a moment.', not_allowed: 'This account may not sign in here.',
};

/** "Sign in with Google": from the button to the tokens of the page. */
export const loginRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'GET', path: '/api/v2/auth/login', public: 'what buttons to show; names only', summary: 'Login providers people can sign in with',
    response: z.object({ providers: z.array(z.object({ id: z.string(), label: z.string() })) }),
    handler: () => ({ providers: services.has(DB) ? services.get(LOGINS).buttons() : [] }),
  });
  router.add({
    method: 'GET', path: '/login/:provider', surface: 'public', public: 'the first step of signing in; sends the browser to the login provider', produces: 'text/html', errors: [400, 404, 429, 503],
    summary: 'Sign in with a login provider (open it in the browser)',
    description: 'Open it as a page, not with fetch. `challenge` is the SHA-256, in base64url, of a secret the page keeps. Afterwards the browser is sent to `return_to` (its origin must be in `auth.login.return_to`) with `#agento_login=<code>`, or `#agento_login_error=cancelled|failed|unavailable|not_allowed`.',
    query: z.object({ return_to: z.string().max(2000), challenge: z.string().max(100) }),
    handler: async ({ params, query, req, reply, clientHost }) => {
      const service = logins(services);
      if (!(await services.get(AUTH).limiter.allow(`login-start:${clientHost}`, 30, services.get(AUTH_SERVICES).clock.now()))) return browserPage(reply, 429, 'Too many tries', 'Wait a minute and try again.');
      const id = params.provider ?? '';
      if (!service.buttons().some((b) => b.id === id)) return browserPage(reply, 404, 'Not found', 'There is no such way to sign in here.');
      const own = ownAddress(services, req);
      if (!own.base) return browserPage(reply, 503, 'Not set up', 'Signing in needs the public address of this agent: server.public_url in agento.yaml.');
      const returnTo = service.returnAddress(query.return_to, own.origins);
      if (!returnTo) return browserPage(reply, 400, 'This page may not sign you in', 'Its address is not on the list auth.login.return_to of this agent.');
      try {
        const url = await service.begin({ provider: id, returnTo, pageChallenge: query.challenge, redirectUri: `${own.base}/login/callback/${id}` });
        return reply.header('referrer-policy', 'no-referrer').header('cache-control', 'no-store').redirect(url, 303);
      } catch (err) {
        if (!(err instanceof LoginFailure)) throw err;
        return browserPage(reply, err.code === 'unavailable' ? 503 : 400, 'Sign-in failed', FAILED[err.code]);
      }
    },
  });
  router.add({
    method: 'GET', path: '/login/callback/:provider', surface: 'public', public: 'the browser returns here from the login provider; only a live, single-use state is accepted', produces: 'text/html', errors: [404, 503],
    summary: 'Where the browser returns after signing in at a login provider', description: 'Register this address at the provider. Each has one of its own.',
    handler: async ({ params, req, reply }) => {
      const query = new URLSearchParams(req.url.split('?').slice(1).join('?'));
      const next = await logins(services).finish(params.provider ?? '', query);
      if (!next) return browserPage(reply, 404, 'Sign-in link expired', 'This sign-in has expired or was already used. Go back to the page and start again.');
      return reply.header('referrer-policy', 'no-referrer').header('cache-control', 'no-store').redirect(next.href, 303);
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/auth/login/token', public: 'the page has no credential until it swaps its code; wrong ones are limited per address', errors: [401, 429, 503],
    summary: 'Swap the code of a sign-in for tokens', body: z.object({ code: z.string().min(1).max(200), verifier: z.string().min(1).max(200).describe('The secret `challenge` was made of.') }), response: Tokens, ownIdempotency: true,
    handler: async ({ body, clientHost, reply }) => {
      reply.header('cache-control', 'no-store');
      return limited(services, clientHost, () => logins(services).exchange(body.code, body.verifier));
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/auth/login/renew', public: 'the renewal token is the credential; wrong ones are limited per address', errors: [401, 429, 503],
    summary: 'New tokens for a renewal token', description: 'Each renewal token is good once (for a minute more, so that two tabs do not get in each other\'s way). Later use of an old one ends the sign-in, because somebody may have a copy.',
    body: z.object({ renewalToken: Renewal }), response: Tokens, ownIdempotency: true,
    handler: async ({ body, clientHost, reply }) => {
      reply.header('cache-control', 'no-store');
      return limited(services, clientHost, () => logins(services).renew(body.renewalToken));
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/auth/login/sign-out', public: 'the renewal token is the credential, so that a page can sign out after its login token has ended', errors: [503], status: 204,
    summary: 'End a sign-in, or all of this person', body: z.object({ renewalToken: Renewal, everywhere: z.boolean().default(false) }),
    handler: async ({ body }) => {
      if (await logins(services).signOut(body.renewalToken, body.everywhere)) await services.tryGet(LIVE_CONNECTIONS)?.recheck();
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/auth/sign-ins', scope: 'auth:manage', summary: 'Who is signed in through a login provider', query: z.object({ userId: z.string().max(300).optional() }),
    response: z.object({ signIns: z.array(SignIn) }), handler: async ({ query }) => ({ signIns: await logins(services).list(query.userId) }),
  });
  router.add({
    method: 'DELETE', path: '/api/v2/auth/sign-ins/:id', scope: 'auth:manage', summary: 'End a sign-in', status: 204, errors: [404],
    handler: async ({ params, principal }) => {
      if (!(await logins(services).end(params.id ?? ''))) throw notFound('no such sign-in');
      services.tryGet(SECURITY_EVENTS)?.append('login.ended', { signInId: params.id }, principal.id).catch(() => undefined);
      await services.tryGet(LIVE_CONNECTIONS)?.recheck();
    },
  });
};
