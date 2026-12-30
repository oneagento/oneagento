import * as oidc from 'openid-client';
import { z } from 'zod';
import { meta, secretRef } from '@oneagento/config';
import { describeError, registryKind } from '@oneagento/kernel';
import { checkedAddress, isHere, parseObject } from './outbound.ts';
import type { AuthServices } from './types.ts';

/** Who came back from a provider. */
export interface LoginProfile {
  /** The provider's own id for this person: never changes, never given to somebody else. */
  subject: string;
  /** Only when the provider has checked that the address is theirs. */
  email?: string;
  /** The organisation the provider says they belong to. Left out: the part of the email address after the @. */
  domain?: string;
  name?: string;
  /** Everything it said, for `who.claims`. */
  claims: Record<string, unknown>;
}

export type LoginFailureCode = 'cancelled' | 'failed' | 'unavailable' | 'not_allowed';
/** Why a sign-in did not work. The message is for the operator's log; the page hears only the code. */
export class LoginFailure extends Error {
  readonly code: LoginFailureCode;
  constructor(code: LoginFailureCode, message: string) {
    super(message);
    this.name = 'LoginFailure';
    this.code = code;
  }
}

const FAILURE_CODES: readonly LoginFailureCode[] = ['cancelled', 'failed', 'unavailable', 'not_allowed'];
/** An error with one of the codes counts, whatever its class: a plugin may bring its own copy of this package, or none. */
export function loginFailure(err: unknown, otherwise: LoginFailureCode): LoginFailure {
  if (err instanceof LoginFailure) return err;
  const code = FAILURE_CODES.find((c) => c === (err as { code?: unknown } | undefined)?.code);
  return new LoginFailure(code ?? otherwise, describeError(err));
}

/** Made anew for each sign-in, and checked when the browser comes back. */
export interface LoginAttempt {
  redirectUri: string;
  state: string;
  nonce: string;
  /** PKCE: the secret, and what is shown of it at the start (S256). */
  verifier: string;
  challenge: string;
}

export interface LoginProvider {
  /** Where to send the browser. */
  begin(attempt: LoginAttempt): Promise<string>;
  /** Who came back. `callback` is the address the browser was sent to, with everything the provider added. */
  finish(attempt: LoginAttempt, callback: URL): Promise<LoginProfile>;
}

export type LoginProviderFactory = (options: Record<string, unknown>, services: Pick<AuthServices, 'resolveSecret' | 'outbound'>) => LoginProvider;

/** Extension point: plugins add kinds of login provider by name (`auth.providers.<id>.kind`). */
export const AUTH_PROVIDERS = registryKind<LoginProviderFactory>('auth-provider');

const address = z.string().min(1).superRefine((v, ctx) => {
  try {
    checkedAddress(v);
  } catch (err) {
    ctx.addIssue({ code: 'custom', message: describeError(err) });
  }
});
/** The same for every kind; read by the login itself. */
const COMMON = {
  label: z.string().max(60).optional(),
  user_prefix: z.string().optional(),
};

export const OidcOptions = z.strictObject({
  ...COMMON,
  issuer: address,
  client_id: z.string().min(1),
  client_secret: secretRef('The secret of this client. Left out: a public client, protected by PKCE alone.'),
  client_auth: z.enum(['auto', 'basic', 'post']).default('auto'),
  scope: z.string().default('openid email profile'),
  /** For a login server of your own that sends no `email_verified`. */
  trust_email: z.boolean().default(false),
});
export const GithubOptions = z.strictObject({
  ...COMMON,
  /** GitHub Enterprise Server has an address of its own. */
  url: address.default('https://github.com'),
  client_id: z.string().min(1),
  client_secret: secretRef('The secret of the OAuth app.'),
});

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : undefined);

function secretOf(services: Pick<AuthServices, 'resolveSecret'>, given: string | undefined): string | undefined {
  if (!given) return undefined;
  const secret = services.resolveSecret(given);
  if (!secret) throw new LoginFailure('unavailable', 'client_secret is missing: the secret it names is not set');
  return secret;
}

const TIMEOUT_S = 10;
/** Addresses and keys of a login server are read again after this long. */
const SERVER_KEPT_MS = 3_600_000;
const GOOGLE = 'https://accounts.google.com';

/** OpenID Connect: Google, Microsoft, Okta, Keycloak, ThunderID and most login servers of companies. */
export const oidcProvider: LoginProviderFactory = (options, services) => {
  const o = OidcOptions.parse(options);
  let kept: { config: Promise<oidc.Configuration>; until: number } | undefined;

  const connect = async (): Promise<oidc.Configuration> => {
    const issuer = checkedAddress(o.issuer);
    const secret = secretOf(services, o.client_secret);
    const insecure = isHere(issuer) ? [oidc.allowInsecureRequests] : [];
    const found = await oidc.discovery(issuer, o.client_id, secret, undefined, { timeout: TIMEOUT_S, execute: insecure });
    const server = found.serverMetadata();
    // The form where it is taken: servers disagree on how to read a `-` in the header. Without a word about it, the standard says `basic`.
    const methods = server.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    const how = !secret ? oidc.None() : o.client_auth === 'post' || (o.client_auth === 'auto' && methods.includes('client_secret_post')) ? oidc.ClientSecretPost(secret) : oidc.ClientSecretBasic(secret);
    const config = new oidc.Configuration(server, o.client_id, {}, how);
    config.timeout = TIMEOUT_S;
    // The signature of the ID token is checked too, although it comes straight from the login server.
    for (const extra of [...insecure, oidc.enableNonRepudiationChecks]) extra(config);
    return config;
  };
  const configuration = (): Promise<oidc.Configuration> => {
    if (!kept || kept.until < Date.now()) {
      const config = connect().catch((err: unknown) => {
        kept = undefined;
        throw err instanceof LoginFailure ? err : new LoginFailure('unavailable', `the login server ${o.issuer} could not be read: ${describeError(err)}`);
      });
      kept = { config, until: Date.now() + SERVER_KEPT_MS };
    }
    return kept.config;
  };

  return {
    async begin(a) {
      return oidc.buildAuthorizationUrl(await configuration(), {
        redirect_uri: a.redirectUri, scope: o.scope, state: a.state, nonce: a.nonce, code_challenge: a.challenge, code_challenge_method: 'S256',
      }).href;
    },
    async finish(a, callback) {
      const config = await configuration();
      let claims: Record<string, unknown>;
      try {
        const tokens = await oidc.authorizationCodeGrant(config, callback, { pkceCodeVerifier: a.verifier, expectedState: a.state, expectedNonce: a.nonce, idTokenExpected: true });
        claims = { ...tokens.claims() };
        // Some servers keep the ID token small and say the rest here.
        if (claims.email === undefined && config.serverMetadata().userinfo_endpoint) claims = { ...(await oidc.fetchUserInfo(config, tokens.access_token, String(claims.sub))), ...claims };
      } catch (err) {
        throw oidcFailure(err);
      }
      const email = claims.email_verified === true || claims.email_verified === 'true' || o.trust_email ? text(claims.email)?.toLowerCase() : undefined;
      // Google: an address may end in a company's domain without belonging to it; only `hd` says that it does.
      const google = checkedAddress(o.issuer).origin === GOOGLE;
      return { subject: String(claims.sub), email, domain: google ? (text(claims.hd)?.toLowerCase() ?? '') : undefined, name: text(claims.name) ?? text(claims.preferred_username), claims };
    },
  };
};

function oidcFailure(err: unknown): LoginFailure {
  if (err instanceof oidc.AuthorizationResponseError) {
    return err.error === 'access_denied' ? new LoginFailure('cancelled', 'cancelled at the login server') : new LoginFailure('failed', `the login server answered: ${err.error}`);
  }
  if (err instanceof oidc.ResponseBodyError) return new LoginFailure('failed', `the login server refused: ${err.error} (HTTP ${err.status})`);
  const code = (err as { code?: string }).code;
  const away = code === 'OAUTH_TIMEOUT' || code === 'OAUTH_ABORT' || (err instanceof TypeError && code === undefined);
  return new LoginFailure(away ? 'unavailable' : 'failed', `the answer of the login server was not accepted: ${describeError(err)}${code ? ` (${code})` : ''}`);
}

/** GitHub has a login of its own kind: no ID token, the person is asked for at the API. */
export const githubProvider: LoginProviderFactory = (options, services) => {
  const o = GithubOptions.parse(options);
  const base = o.url.replace(/\/+$/, '');
  const api = base === 'https://github.com' ? 'https://api.github.com' : `${base}/api/v3`;
  const call = async (what: () => Promise<{ status: number; ok: boolean; text: string }>): Promise<unknown> => {
    let answer;
    try {
      answer = await what();
    } catch (err) {
      throw new LoginFailure('unavailable', `GitHub could not be reached: ${describeError(err)}`);
    }
    if (!answer.ok) throw new LoginFailure(answer.status >= 500 || answer.status === 429 ? 'unavailable' : 'failed', `GitHub answered with HTTP ${answer.status}`);
    try {
      return JSON.parse(answer.text);
    } catch {
      throw new LoginFailure('failed', 'GitHub answered with something other than JSON');
    }
  };
  const read = (path: string, token: string) =>
    call(() => services.outbound().get({ url: `${api}${path}`, id: 'github', timeoutMs: TIMEOUT_S * 1000, headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'OneAgento' } }));

  return {
    async begin(a) {
      const url = new URL(`${base}/login/oauth/authorize`);
      url.search = new URLSearchParams({ client_id: o.client_id, redirect_uri: a.redirectUri, scope: 'read:user user:email', state: a.state, code_challenge: a.challenge, code_challenge_method: 'S256' }).toString();
      return url.href;
    },
    async finish(a, callback) {
      const q = callback.searchParams;
      const error = q.get('error');
      if (error) throw error === 'access_denied' ? new LoginFailure('cancelled', 'cancelled at GitHub') : new LoginFailure('failed', `GitHub answered: ${error}`);
      const code = q.get('code');
      if (!code) throw new LoginFailure('failed', 'GitHub sent no code');
      const secret = secretOf(services, o.client_secret) ?? '';
      const form = new URLSearchParams({ client_id: o.client_id, client_secret: secret, code, redirect_uri: a.redirectUri, code_verifier: a.verifier });
      const answer = (await call(() => services.outbound().post({
        url: `${base}/login/oauth/access_token`, id: 'github', timeoutMs: TIMEOUT_S * 1000, body: form.toString(), contentType: 'application/x-www-form-urlencoded', headers: { accept: 'application/json', 'user-agent': 'OneAgento' },
      }))) as { access_token?: unknown; error?: unknown };
      // GitHub reports a wrong code or secret with status 200.
      const token = text(answer?.access_token);
      if (!token) throw new LoginFailure('failed', `GitHub gave no token: ${text(answer?.error) ?? 'no reason given'}`);
      const user = parseObject(JSON.stringify(await read('/user', token))) ?? {};
      if (typeof user.id !== 'number') throw new LoginFailure('failed', 'GitHub did not say who this is');
      const emails = await read('/user/emails', token).catch(() => []);
      const main = (Array.isArray(emails) ? (emails as { email?: unknown; primary?: unknown; verified?: unknown }[]) : []).find((e) => e.primary === true && e.verified === true);
      // The address on the profile is typed by the user and not used.
      return { subject: String(user.id), email: text(main?.email)?.toLowerCase(), name: text(user.name) ?? text(user.login), claims: { login: user.login, id: user.id } };
    },
  };
};

export const BUILTIN_LOGIN_PROVIDERS: Record<string, LoginProviderFactory> = { oidc: oidcProvider, github: githubProvider };
const SCHEMAS: Record<string, z.ZodType> = { oidc: OidcOptions, github: GithubOptions };

/** `auth.providers`: named here once, used by the login (and by whatever else signs people in). */
export const LoginProviders = z
  .record(
    z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, 'use small letters, digits, - and _'),
    z
      .looseObject({
        kind: z.string().min(1).meta(meta({ description: 'What it speaks: `oidc` (OpenID Connect: Google, Microsoft, Okta, Keycloak, ThunderID, most companies), `github`, or a kind a plugin adds. Each takes settings of its own.' })),
        label: z.string().max(60).optional().meta(meta({ description: 'Name on the button. Default: the name in the settings, with a capital.' })),
        user_prefix: z.string().regex(/^[A-Za-z0-9_.@:-]{1,40}$/, 'needs 1 to 40 letters, digits or _ . @ : -').optional().meta(meta({ description: 'Start of the user ids. Default: the name in the settings and a dash. Changing it makes everybody a new user.' })),
      })
      .superRefine(({ kind, ...options }, ctx) => {
        for (const i of SCHEMAS[kind]?.safeParse(options).error?.issues ?? []) ctx.addIssue({ code: 'custom', path: i.path, message: i.message });
      })
      .meta(meta({ atomic: true })),
  )
  .default({});
export type LoginProviderSettings = z.infer<typeof LoginProviders>[string];

const claimValue = z.union([z.string(), z.number(), z.boolean()]);
/** Who an entry lets in. A list of addresses, of domains, and of claims that all have to fit. */
export const Who = z.union([
  z.literal('anyone'),
  z
    .strictObject({
      emails: z.array(z.email().transform((e) => e.toLowerCase())).optional(),
      domains: z.array(z.string().regex(/^[^@\s/]+\.[^@\s/]+$/, 'write a domain such as example.com').transform((d) => d.toLowerCase())).optional(),
      claims: z.record(z.string().refine((k) => k !== 'email', 'write `emails` or `domains`: they count only addresses the provider has checked'), z.union([claimValue, z.array(claimValue).min(1)])).optional(),
    })
    .refine((w) => (w.emails?.length ?? 0) + (w.domains?.length ?? 0) + Object.keys(w.claims ?? {}).length > 0, 'names nobody; write `anyone`, or emails, domains or claims'),
]);
export type Who = z.infer<typeof Who>;
/** Settings of `type: login`, next to `type` and `role`. */
export const LoginOptions = z.strictObject({ providers: z.array(z.string()).optional(), who: Who.optional() });
