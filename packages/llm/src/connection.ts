import type { Outbound, OutboundAuth } from '@oneagento/auth';
import { LlmError } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import type { ProviderEntry } from './providers.ts';

/** The ways to sign in at a model provider: the others prove a message or nothing at all. */
export const PROVIDER_AUTH_MODES: readonly OutboundAuth['mode'][] = ['oauth_client', 'header', 'basic', 'identity'];

/**
 * Given to the adapters in place of a key, for a provider with `auth`. They put it where a key belongs,
 * and only in requests to the provider's own host; `signedFetch` then swaps it for the real proof.
 */
export const STAND_IN = 'agento-signs-in-when-sending';

/** What went wrong at the login server, as an error of a model call: only a passing trouble is tried again. */
function signInFailed(err: unknown, provider: string): LlmError {
  const { code, status } = err as { code?: string; status?: number };
  const passing = code === 'timeout' || code === 'network' || (status !== undefined && (status >= 500 || status === 429));
  return new LlmError(passing ? 'network' : 'auth', `signing in failed: ${describeError(err)}`, { provider, cause: err });
}

/**
 * `fetch` for a provider with `auth`: a short-lived token is asked for when it is needed, kept until shortly
 * before it ends, and asked for once more when the provider refuses it.
 */
export function signedFetch(provider: ProviderEntry, outbound: () => Outbound | undefined, base: typeof fetch = fetch): typeof fetch {
  const { auth } = provider;
  if (!auth) return base;
  return async (input, init) => {
    const given = new Headers(init?.headers);
    const places = [...given].filter(([, v]) => v.includes(STAND_IN)).map(([k]) => k);
    // No key belongs in this one, such as the download of a picture from another host.
    if (!places.length) return base(input, init);
    const send = async (renew: boolean) => {
      const headers = new Headers(given);
      for (const place of places) headers.delete(place);
      try {
        const service = outbound();
        if (!service) throw new Error('`auth` of a provider is not available in this setup');
        const url = new URL(input instanceof Request ? input.url : input);
        for (const [k, v] of Object.entries(await service.headers(auth, { url, id: '', body: '' }, renew))) headers.set(k, v);
      } catch (err) {
        throw signInFailed(err, provider.id);
      }
      return base(input, { ...init, headers });
    };
    const answer = await send(false);
    // The login server may have taken the token back before its time. A body that is a stream cannot be sent twice.
    if (answer.status !== 401 || auth.mode !== 'oauth_client' || init?.body instanceof ReadableStream) return answer;
    await answer.body?.cancel().catch(() => undefined);
    return send(true);
  };
}
