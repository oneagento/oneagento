import type { Clock, PrincipalKind, TrustLevel } from '@oneagento/contracts';
import { registryKind } from '@oneagento/kernel';
import type { ApiKeyStore } from './api-keys.ts';
import type { PairingService } from './pairing.ts';

/** What a caller presented, in a form every surface (HTTP, WebSocket, chat channel) can fill in. */
export interface AuthContext {
  transport: 'http' | 'ws' | 'channel';
  /** Request headers with lower-case names. Empty for channels. */
  headers: Record<string, string>;
  /** Credentials carried in WebSocket subprotocols or a first frame: admin, apikey, visitor, jwt, device. */
  credentials: Record<string, string>;
  /** Address of the TCP peer. */
  clientHost?: string;
  channelType?: string;
  platformRef?: string;
}

/** What an authenticator establishes. The chain turns it into a Principal using the role's policy. */
export interface Identity {
  kind: PrincipalKind;
  /** Stable within its kind. */
  id: string;
  /** Unset means the instance's default user. */
  userId?: string;
  /** Unset means the role named on the chain entry. */
  role?: string;
  trust?: TrustLevel;
  attributes?: Record<string, string>;
}

export interface Authenticator {
  authenticate(ctx: AuthContext): Identity | undefined | Promise<Identity | undefined>;
}

/** Live providers: each is read at the moment of use, so rotation applies on the next request. */
export interface AuthServices {
  adminToken(): string | undefined;
  apiKeys(): ApiKeyStore | undefined;
  /** Device pairing, while `pairing.enabled` is on. Switching it off locks paired devices out at once. */
  pairing(): PairingService | undefined;
  /** Generated and stored on first use so visitor tokens survive a restart. */
  visitorSecret(): string | undefined;
  /** Resolves `${secret:NAME}` references in authenticator options. */
  resolveSecret(value: string | undefined): string | undefined;
  /** The user a chat-platform account is linked to, if any. */
  platformUser(channelType: string, platformRef: string): Promise<string | undefined>;
  clock: Clock;
}

export type AuthenticatorFactory = (options: Record<string, unknown>, services: AuthServices) => Authenticator;

/** Extension point: plugins add authenticator types by name; a later registration of a name replaces it. */
export const AUTHENTICATORS = registryKind<AuthenticatorFactory>('authenticator');

export function bearer(ctx: AuthContext): string {
  const h = ctx.headers.authorization ?? '';
  return /^bearer /i.test(h) ? h.slice(7).trim() : '';
}

export function httpContext(headers: Record<string, string | string[] | undefined>, clientHost?: string, transport: 'http' | 'ws' = 'http'): AuthContext {
  const flat: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined) flat[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  const credentials: Record<string, string> = {};
  if (transport === 'ws') {
    // Browsers cannot set headers on a WebSocket, so credentials ride in subprotocol offers: `agento.<kind>.<value>`.
    for (const raw of (flat['sec-websocket-protocol'] ?? '').split(',')) {
      const m = /^agento\.([a-z]+)\.(.+)$/.exec(raw.trim());
      if (!m?.[1] || !m[2] || m[1] in credentials) continue;
      try {
        credentials[m[1]] = decodeURIComponent(m[2]);
      } catch {
        // a malformed offer is ignored
      }
    }
  }
  return { transport, headers: flat, credentials, clientHost };
}

export function channelContext(channelType: string, platformRef: string): AuthContext {
  return { transport: 'channel', headers: {}, credentials: {}, channelType, platformRef };
}
