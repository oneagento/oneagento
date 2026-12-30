import createClient from 'openapi-fetch';
import type { paths } from './schema.ts';

export type { components, operations, paths } from './schema.ts';

export interface AgentoClientOptions {
  /** Where the server listens, e.g. http://127.0.0.1:14014 */
  baseUrl: string;
  /** Admin token, API key, device token, visitor token or JWT. */
  token?: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

/**
 * A typed client for the OneAgento HTTP API (v2): every path, parameter, body and answer
 * checked by TypeScript against the generated API document.
 *
 *   const api = createAgentoClient({ baseUrl, token });
 *   const { data, error } = await api.POST('/api/v2/messages', { body: { text: 'hi', wait: true } });
 */
export function createAgentoClient(options: AgentoClientOptions) {
  return createClient<paths>({
    baseUrl: options.baseUrl.replace(/\/+$/, ''),
    headers: { ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...options.headers },
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
}

export type AgentoClient = ReturnType<typeof createAgentoClient>;

export { createAgentoLogin } from './login.ts';
export type { AgentoLogin, AgentoLoginOptions, LoginResult } from './login.ts';
export * from './connections.ts';
