import { createPublicKey, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { JWTPayload, JWTVerifyGetKey } from 'jose';
import { SignInUnavailable, bearer, isSignInUnavailable } from './types.ts';
import type { AuthContext, AuthenticatorFactory, Refused } from './types.ts';
import { verifyVisitorToken } from './visitor.ts';
import { describeError } from '@oneagento/kernel';
import { mixedAlgorithms } from './jwt-algorithms.ts';
import { isLoopback, isLoopbackName } from './loopback.ts';
import { TokenHeader, askUrl, roleNames, tokenIn } from './ask-url.ts';
import { login } from './logins.ts';

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The instance's admin token, as `Authorization: Bearer`, `X-Admin-Token`, or the `admin` WebSocket credential. */
export const operatorToken: AuthenticatorFactory = (_options, services) => ({
  authenticate(ctx) {
    const expected = services.adminToken();
    if (!expected) return undefined; // an unset token matches nothing
    for (const given of [ctx.credentials.admin, bearer(ctx), ctx.headers['x-admin-token']]) {
      if (given && sameSecret(given, expected)) return { kind: 'operator', id: 'operator' };
    }
    return undefined;
  },
});

const FORWARDING_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'x-real-ip', 'ngrok-agent-ips', 'x-original-forwarded-for'];

/** True when the request came from a page this server served itself: its Origin names the Host it was sent to. */
function sameOrigin(origin: string, host: string | undefined): boolean {
  try {
    return new URL(origin).host.toLowerCase() === (host ?? '').trim().toLowerCase();
  } catch {
    return false;
  }
}

/**
 * A request from this machine with no sign of a proxy in front is the owner. Opt-in
 * (personal profile): behind a reverse proxy or tunnel every request arrives from loopback,
 * which is why any forwarding header disqualifies it. So does a browser page from another
 * origin, even one allowed by CORS: any page the browser opens could be that page, so it
 * signs in like everyone else (spec 12 SEC-V11). The Host has to name this computer too: a
 * website can point a name of its own at 127.0.0.1, and its page then arrives from here with
 * an Origin that matches its Host (DNS rebinding). Listing a name in `server.allowed_hosts`
 * lets it in; it does not make its requests the owner's.
 */
export const local: AuthenticatorFactory = () => ({
  authenticate(ctx) {
    if (ctx.transport === 'channel' || !isLoopback(ctx.clientHost)) return undefined;
    if (FORWARDING_HEADERS.some((h) => h in ctx.headers)) return undefined;
    const { origin, host } = ctx.headers;
    if (host !== undefined && !isLoopbackName(host)) return undefined;
    if (origin !== undefined && !sameOrigin(origin, host)) return undefined;
    return { kind: 'local', id: 'local' };
  },
});

const USER_REF = /^[A-Za-z0-9_.@:-]{1,128}$/;

export const apiKey: AuthenticatorFactory = (_options, services) => ({
  async authenticate(ctx) {
    const store = services.apiKeys();
    if (!store) return undefined;
    const b = bearer(ctx);
    const token = ctx.credentials.apikey || ctx.headers['x-api-key'] || (b.startsWith('ak_') ? b : '');
    if (!token) return undefined;
    const key = await store.verify(token);
    if (!key) return undefined;
    if (key.origins.length > 0) {
      const origin = ctx.headers.origin;
      if (origin && !key.origins.includes(origin)) return undefined;
      // A browser always sends Origin on a WebSocket; its absence means the key was lifted out of a page.
      if (!origin && ctx.transport === 'ws') return undefined;
    }
    let userId = `key-${key.keyId}`;
    let id = `apikey:${key.keyId}`;
    const ref = ctx.headers['x-agento-user'];
    if (key.trustedUser && ref !== undefined) {
      if (!USER_REF.test(ref)) return undefined;
      userId = `key-${key.keyId}-${ref}`;
      id = `apikey:${key.keyId}:${ref}`;
    }
    return { kind: 'api_key', id, userId, role: key.role, attributes: { key_id: key.keyId, key_name: key.name } };
  },
});

/**
 * A paired device's token (`dvt_…`), as `Authorization: Bearer` or the `device` WebSocket
 * credential. A device paired with admin rights gets the `admin_role` option's role.
 */
export const deviceToken: AuthenticatorFactory = (options, services) => ({
  async authenticate(ctx) {
    const pairing = services.pairing();
    if (!pairing) return undefined;
    const b = bearer(ctx);
    const token = ctx.credentials.device || (b.startsWith('dvt_') ? b : '');
    if (!token) return undefined;
    const device = await pairing.verify(token);
    if (!device) return undefined;
    const adminRole = typeof options.admin_role === 'string' ? options.admin_role : '';
    return {
      kind: 'device', id: `device:${device.deviceId}`, userId: device.userId, role: device.isAdmin && adminRole ? adminRole : undefined,
      attributes: { device_id: device.deviceId, device_name: device.deviceName, is_admin: String(device.isAdmin) },
    };
  },
});

export const visitor: AuthenticatorFactory = (_options, services) => ({
  authenticate(ctx) {
    const b = bearer(ctx);
    const token = ctx.credentials.visitor || (b.startsWith('vt_') ? b : '');
    if (!token) return undefined;
    const visitorId = verifyVisitorToken(services.visitorSecret(), token, services.clock.now());
    return visitorId ? { kind: 'visitor', id: `visitor:${visitorId}`, userId: `visitor-${visitorId}` } : undefined;
  },
});

/**
 * Options: `channel` (empty = any), `ids` (or `all`), `per_user`. Listed senders without
 * `per_user` are the instance owner. With `per_user` — and always when the list is open to
 * all — each sender is their own user: the account they linked, or `<channel>-<id>`, so
 * strangers never share the owner's conversations.
 */
export const channelAllowlist: AuthenticatorFactory = (options, services) => ({
  async authenticate(ctx) {
    if (ctx.transport !== 'channel' || !ctx.platformRef || !ctx.channelType) return undefined;
    const channel = typeof options.channel === 'string' ? options.channel : '';
    if (channel && channel !== ctx.channelType) return undefined;
    const ids = (Array.isArray(options.ids) ? options.ids : []).map(String);
    const listed = ids.includes(ctx.platformRef);
    if (!listed && !ids.includes('all')) return undefined;
    const ownUser = options.per_user === true || !listed;
    const safeRef = ctx.platformRef.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 100);
    const userId = ownUser ? ((await services.platformUser(ctx.channelType, ctx.platformRef)) ?? `${ctx.channelType}-${safeRef}`) : undefined;
    return { kind: 'channel_user', id: `${ctx.channelType}:${ctx.platformRef}`, userId, attributes: { channel: ctx.channelType, platform_ref: ctx.platformRef } };
  },
});

/** True when the chain decides who may use this channel, rather than the channel's own allowlist. */
export function channelConfigured(chain: readonly { type: string; channel?: unknown }[], channelType: string): boolean {
  return chain.some((e) => e.type === 'channel_allowlist' && (!e.channel || e.channel === channelType));
}

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
const ASYMMETRIC = ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'PS256'];
const jwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/** An identity provider that gives no keys says nothing about the token; a key it does not have does. */
const reachable = (keys: JWTVerifyGetKey, url: string): JWTVerifyGetKey => async (header, token) => {
  try {
    return await keys(header, token);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== undefined && code !== 'ERR_JOSE_GENERIC' && code !== 'ERR_JWKS_TIMEOUT') throw err;
    throw new SignInUnavailable(`the keys at ${URL.parse(url)?.host ?? 'jwks_url'} could not be read: ${describeError(err)}`);
  }
};

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Why a token of a gateway was refused, where its settings or ours may be the reason. A token that ran out is the everyday case. */
function whyRefused(err: unknown): string | undefined {
  return (err as { code?: string }).code === 'ERR_JWT_EXPIRED' ? undefined : `the token is not good: ${describeError(err)}`;
}

/**
 * Tokens from an external identity provider. Options: one of `jwks_url`, `public_key` (PEM),
 * `secret`; `header` (default `authorization`), `issuer`, `audience`, `algorithms`, `user_claim`
 * (default `sub`), `roles_claim`, `role_map`, `user_prefix` (default `jwt-`). In a header of its own a
 * token can only be meant for this entry, so a bad one is refused there: the chain does not know that
 * header as a credential, and the caller could otherwise pass for the owner on this computer.
 * User ids keep Python's `<user_prefix><subject>`; two jwt authenticators with one prefix are a posture
 * error rather than silently sharing users (spec 12 SEC-V24), so a single-IdP instance's ids do not change.
 */
export const jwt: AuthenticatorFactory = (options, services) => ({
  async authenticate(ctx: AuthContext) {
    if (ctx.transport === 'channel') return undefined;
    const header = TokenHeader.parse(options.header);
    const own = header === 'authorization' ? '' : tokenIn(ctx, header);
    const no = (hint?: string): Refused | undefined => (own ? { refused: true, ...(hint ? { hint: `${header}: ${hint}` } : {}) } : undefined);
    const b = header === 'authorization' ? bearer(ctx) : '';
    const token = own || ctx.credentials.jwt || (JWT_SHAPE.test(b) && !b.startsWith('ak_') && !b.startsWith('vt_') ? b : '');
    if (!token) return undefined;
    if (!JWT_SHAPE.test(token)) {
      return no(/^[\w+/=-]+\.[\w+/=-]+\.[\w+/=-]*$/.test(token) ? 'the token is written in base64, and the standard (RFC 7515) wants base64url; the system that makes it usually has a setting for this' : 'this is not a signed token (JWT)');
    }

    const secret = services.resolveSecret(str(options.secret) || undefined);
    const algorithms = Array.isArray(options.algorithms) && options.algorithms.length ? options.algorithms.map(String) : secret ? ['HS256'] : ASYMMETRIC;
    // One family only (RFC 8725 §2.1); posture reports the setting as an error.
    if (mixedAlgorithms(algorithms)) return no();
    const verifyOptions = {
      algorithms, clockTolerance: 30, requiredClaims: ['exp'],
      ...(str(options.issuer) ? { issuer: str(options.issuer) } : {}),
      ...(str(options.audience) ? { audience: str(options.audience) } : {}),
    };
    let claims: JWTPayload;
    try {
      if (str(options.jwks_url)) {
        const url = str(options.jwks_url);
        let set = jwks.get(url);
        // A slow identity provider costs a sign-in at most 5 s.
        if (!set) jwks.set(url, (set = createRemoteJWKSet(new URL(url), { cacheMaxAge: 3_600_000, timeoutDuration: 5000 })));
        claims = (await jwtVerify(token, reachable(set, url), verifyOptions)).payload;
      } else if (str(options.public_key)) claims = (await jwtVerify(token, createPublicKey(str(options.public_key)), verifyOptions)).payload;
      else if (secret) claims = (await jwtVerify(token, new TextEncoder().encode(secret), verifyOptions)).payload;
      else return no('there is no key to check it with; set jwks_url, public_key or secret');
    } catch (err) {
      if (isSignInUnavailable(err)) throw err;
      return no(whyRefused(err));
    }

    const claim = str(options.user_claim) || 'sub';
    const subject = claims[claim];
    if ((typeof subject !== 'string' && typeof subject !== 'number') || subject === '') return no(`the token has no user in '${claim}' (setting: user_claim); it has ${Object.keys(claims).slice(0, 30).join(', ')}`);
    let role: string | undefined;
    if (str(options.roles_claim)) {
      const map = (options.role_map ?? {}) as Record<string, unknown>;
      const hit = roleNames(claims[str(options.roles_claim)]).find((g) => Object.hasOwn(map, g) && typeof map[g] === 'string');
      role = hit ? (map[hit] as string) : undefined;
    }
    const attributes: Record<string, string> = {};
    for (const k of ['iss', 'sub', 'email', 'name']) if (typeof claims[k] === 'string') attributes[k] = claims[k];
    return { kind: 'jwt', id: `jwt:${claims.iss ?? ''}:${subject}`, userId: `${typeof options.user_prefix === 'string' ? options.user_prefix : 'jwt-'}${subject}`, role, attributes };
  },
});

export const BUILTIN_AUTHENTICATORS: Record<string, AuthenticatorFactory> = {
  operator_token: operatorToken,
  device_token: deviceToken,
  local,
  api_key: apiKey,
  visitor,
  anonymous: visitor, // the Python name
  channel_allowlist: channelAllowlist,
  jwt,
  ask_url: askUrl,
  login,
};
