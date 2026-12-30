import { z } from 'zod';
import { IDENTITY_KEYS, JWKS_PATH } from '@oneagento/auth';
import { DB } from '@oneagento/store';
import type { RouteModule } from '../http.ts';

/** The public keys other systems check this agent's tokens with. */
export const identityRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'GET', path: JWKS_PATH, surface: 'public', public: 'public keys, which other systems check the tokens of this agent with',
    summary: "Public keys of this agent's tokens (a JWK set)",
    description: 'For systems this agent calls with `auth: { mode: identity }`. Empty until the first token was made. A replaced key stays in the list for a day.',
    response: z.object({ keys: z.array(z.record(z.string(), z.unknown())) }),
    handler: async () => ({ keys: services.has(DB) ? ((await services.get(IDENTITY_KEYS).jwks()).keys as Record<string, unknown>[]) : [] }),
  });
};
