import { API_KEYS, AUTH } from '@oneagento/auth';
import type { ApiKey } from '@oneagento/auth';
import { CONFIG } from '@oneagento/config';
import type { Principal } from '@oneagento/contracts';
import type { ServiceContainer } from '@oneagento/kernel';
import { serverSettings } from './config.ts';
import { A2A_OAUTH } from './services.ts';

/** Static A2A tokens are API keys with this name prefix and the A2A role (NET-219). */
export const TOKEN_PREFIX = 'a2a:';
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class A2aTokenError extends Error {}

/** Another agent calling us, as a Principal of kind `a2a_client` with its own user (ADR 0018 §5). */
export function a2aPrincipal(services: ServiceContainer, client: { id: string; user: string; name: string }): Principal {
  const role = serverSettings(services.get(CONFIG)).role;
  return services.get(AUTH).principalFor({ kind: 'a2a_client', id: client.id, userId: `a2a-${client.user}`, attributes: { name: client.name } }, role);
}

/**
 * Who is calling `/a2a`. A2A credentials count here only, never on other routes (Python put
 * them in the global chain): a static A2A token first, then any caller the instance's chain
 * already signed in (an operator token, for testing). OAuth tokens from `/oauth/token` come
 * first; the client must still be approved when the token is used.
 */
export async function a2aCaller(services: ServiceContainer, authorization: string | undefined, chain: () => Promise<Principal | undefined>): Promise<Principal | undefined> {
  const token = /^bearer /i.test(authorization ?? '') ? (authorization ?? '').slice(7).trim() : '';
  if (token.includes('.') && !token.startsWith('ak_') && services.has(A2A_OAUTH)) {
    const found = await services.get(A2A_OAUTH).clientOf(token);
    if (found) return a2aPrincipal(services, { id: `a2a:${found.client.clientId}`, user: found.client.clientId, name: found.client.name });
  }
  if (token.startsWith('ak_')) {
    const key = await services.get(API_KEYS).verify(token);
    if (key && isA2aKey(services, key)) {
      const name = key.name.slice(TOKEN_PREFIX.length);
      return a2aPrincipal(services, { id: `a2a-key:${key.keyId}`, user: name, name });
    }
  }
  return chain();
}

const isA2aKey = (services: ServiceContainer, key: ApiKey) => key.name.startsWith(TOKEN_PREFIX) && key.role === serverSettings(services.get(CONFIG)).role && key.revokedAt === null;

/** `agento a2a token issue <name>`: a token for one remote agent, shown once (NET-219). */
export async function issueToken(services: ServiceContainer, name: string): Promise<{ keyId: string; name: string; role: string; token: string }> {
  if (!NAME.test(name)) throw new A2aTokenError(`'${name}' is not a usable name: use letters, digits, '.', '_' or '-' (up to 64)`);
  const role = serverSettings(services.get(CONFIG)).role;
  const key = await services.get(API_KEYS).create({ name: `${TOKEN_PREFIX}${name}`, role });
  return { keyId: key.keyId, name, role, token: key.token };
}

/** Live A2A tokens: keys named `a2a:…` that hold the A2A role. */
export async function listTokens(services: ServiceContainer): Promise<{ keyId: string; name: string; role: string; createdAt: number; lastUsedAt: number | null }[]> {
  const keys = await services.get(API_KEYS).list();
  return keys
    .filter((k) => isA2aKey(services, k))
    .map((k) => ({ keyId: k.keyId, name: k.name.slice(TOKEN_PREFIX.length), role: k.role, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt }));
}

/** Revokes an A2A token; any other key is left alone (false), so this cannot touch web or app keys. */
export async function revokeToken(services: ServiceContainer, keyId: string): Promise<boolean> {
  const key = (await services.get(API_KEYS).list()).find((k) => k.keyId === keyId);
  if (!key || !isA2aKey(services, key)) return false;
  return services.get(API_KEYS).revoke(keyId);
}
