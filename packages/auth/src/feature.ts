import { CLOCK, CONFIG, SECRETS, publicAddress } from '@oneagento/config';
import type { Feature, SecretResolver } from '@oneagento/config';
import { DIAGNOSTICS, sharedLimiter, token } from '@oneagento/kernel';
import type { ServiceContainer } from '@oneagento/kernel';
import { CREDENTIALS, CredentialStore, DB, HOUSEKEEPERS, OneTimeStore, SECURITY_EVENTS, USERS } from '@oneagento/store';
import { ApiKeyStore } from './api-keys.ts';
import { BUILTIN_AUTHENTICATORS } from './builtin.ts';
import { chainOf, registerAuthSchema, rolesOf } from './config.ts';
import { POSTURE_RULES, PostureService, blockingFindings, coreRules, isExposed, registerSecuritySchema } from './posture.ts';
import type { PostureFinding, PostureRule } from './posture.ts';
import { IdentityKeys } from './identity.ts';
import { AUTH_PROVIDERS, BUILTIN_LOGIN_PROVIDERS } from './login-providers.ts';
import { LoginService } from './logins.ts';
import { Outbound } from './outbound.ts';
import { AuthService } from './service.ts';
import { PairingService } from './pairing.ts';
import { AUTHENTICATORS } from './types.ts';
import type { AuthServices } from './types.ts';

export const AUTH = token<AuthService>('auth');
export const API_KEYS = token<ApiKeyStore>('api-keys');
export const AUTH_SERVICES = token<AuthServices>('auth-services');
/** Signs who a call is for, for systems outside. Needs the database. */
export const IDENTITY_KEYS = token<IdentityKeys>('identity-keys');
/** Calls addresses from the settings and proves who is calling. */
export const OUTBOUND = token<Outbound>('outbound');
/** People signing in with Google, GitHub or their company. Needs the database. */
export const LOGINS = token<LoginService>('logins');
/** Values that can be fetched once: a sign-in on its way through the browser. Needs the database. */
export const ONE_TIME = token<OneTimeStore>('one-time');
export const POSTURE = token<PostureService>('posture');

/**
 * `posture.blocking(surface)` for any surface: HTTP, the chat bots and A2A all ask here
 * before they start or act. Without the posture service (auth not loaded) the surface's own
 * `rule` is checked the same way, so a surface never fails open.
 */
export function postureBlocking(services: ServiceContainer, surface: string, opts: { mode?: 'desktop' | 'server'; rule?: PostureRule } = {}): PostureFinding[] {
  const posture = services.tryGet(POSTURE);
  if (posture) return posture.blocking(surface, opts.mode);
  if (!opts.rule) return [];
  const config = services.get(CONFIG);
  const findings = opts.rule({ config, adminTokenSet: false, exposed: isExposed(String(config.get('server.host') ?? '')) });
  return blockingFindings(findings, surface, config.get<string[] | undefined>('security.accept_risks') ?? []);
}

export const VISITOR_SECRET = 'AGENTO_VISITOR_SECRET';
/** Key for the tokens of people who signed in through a login provider. Changing it signs everybody out. */
export const LOGIN_SECRET = 'AGENTO_LOGIN_SECRET';
export const PAIRING_SECRET = 'AGENTO_PAIRING_SIGNING_SECRET';
/** Key for the credentials this instance holds for other services (OAuth tokens). */
export const CREDENTIALS_SECRET = 'AGENTO_CREDENTIALS_KEY';
export const PAIRING = token<PairingService>('pairing');

export interface AuthFeatureOptions {
  /** The generated admin token; `identity.admin_token` in config overrides it. */
  adminToken?: () => string | undefined;
}

export function authFeature(options: AuthFeatureOptions = {}): Feature {
  return {
    name: 'auth',
    schema(registry) {
      registerAuthSchema(registry);
      registerSecuritySchema(registry);
    },
    plugin: {
      name: 'auth',
      critical: true,
      setup(ctx) {
        for (const [name, factory] of Object.entries(BUILTIN_AUTHENTICATORS)) ctx.register(AUTHENTICATORS, name, factory);
        for (const [kind, factory] of Object.entries(BUILTIN_LOGIN_PROVIDERS)) ctx.register(AUTH_PROVIDERS, kind, factory);
        ctx.register(POSTURE_RULES, 'core', coreRules);
        const s = ctx.services;
        ctx.register(HOUSEKEEPERS, 'sign-ins', {
          eraseUser: async (userId) => (s.has(DB) ? s.get(LOGINS).eraseUser(userId) : 0),
          sweep: async (now) => (s.has(DB) ? s.get(LOGINS).sweep(now) : 0),
        });
        s.provide(POSTURE, (c) =>
          new PostureService({
            config: c.get(CONFIG), rules: ctx.registry(POSTURE_RULES), diagnostics: c.get(DIAGNOSTICS), logger: ctx.logger,
            adminTokenSet: () => Boolean(c.get(AUTH_SERVICES).adminToken()),
          }),
        );
        s.provide(API_KEYS, (c) => new ApiKeyStore(c.get(DB), () => c.get(CLOCK).now()));
        /** A secret the instance generates for itself on first use and keeps in the secret store. */
        const ownSecret = (secrets: SecretResolver, name: string, configured?: string) => {
          const fromConfig = secrets.resolve(configured);
          if (fromConfig?.ok) return fromConfig.value;
          const value = secrets.ensure(name);
          if (!value) ctx.logger.warn(`could not store ${name}: no writable secret store`);
          return value;
        };
        s.provide(CREDENTIALS, (c) => new CredentialStore(c.get(DB), () => ownSecret(c.get(SECRETS), CREDENTIALS_SECRET), () => c.get(CLOCK).now()));
        s.provide(ONE_TIME, (c) => new OneTimeStore(c.get(DB), () => c.get(CREDENTIALS), () => c.get(CLOCK).now()));
        s.provide(LOGINS, (c) => new LoginService({
          db: c.get(DB), oneTime: c.get(ONE_TIME), config: c.get(CONFIG), providers: ctx.registry(AUTH_PROVIDERS), services: () => c.get(AUTH_SERVICES),
          secret: () => ownSecret(c.get(SECRETS), LOGIN_SECRET), clock: c.get(CLOCK), logger: ctx.logger,
          audit: (kind, detail, principalId) => void c.tryGet(SECURITY_EVENTS)?.append(kind, detail, principalId).catch(() => undefined),
          ensureUser: async (id, name) => { if (c.has(USERS)) await c.get(USERS).ensure(id, name); },
        }));
        s.provide(IDENTITY_KEYS, (c) => new IdentityKeys({
          store: c.get(CREDENTIALS), now: () => c.get(CLOCK).now(),
          issuer: () => publicAddress(c.get(CONFIG)) || `http://127.0.0.1:${c.get(CONFIG).get<number>('server.port')}`,
        }));
        s.provide(OUTBOUND, (c) => new Outbound({
          interpolate: (v) => c.get(SECRETS).interpolate(v), identity: () => (c.has(DB) ? c.get(IDENTITY_KEYS) : undefined), now: () => c.get(CLOCK).now(),
        }));
        s.provide(PAIRING, (c) => {
          const config = c.get(CONFIG);
          return new PairingService({
            db: c.get(DB), now: () => c.get(CLOCK).now(),
            signingSecret: () => ownSecret(c.get(SECRETS), PAIRING_SECRET, config.get<string | undefined>('pairing.signing_secret')),
            settings: () => ({ codeTtlSeconds: config.get<number>('pairing.code_ttl_seconds'), deviceTokenTtlDays: config.get<number>('pairing.device_token_ttl_days') }),
          });
        });
        s.provide(AUTH_SERVICES, (c) => {
          const config = c.get(CONFIG);
          const secrets = c.get(SECRETS);
          return {
            pairing: () => (config.get<boolean>('pairing.enabled') && c.has(DB) ? c.get(PAIRING) : undefined),
            clock: c.get(CLOCK),
            adminToken: () => {
              const configured = secrets.resolve(config.get<string | undefined>('identity.admin_token'));
              return configured?.ok ? configured.value : options.adminToken?.();
            },
            apiKeys: () => (c.has(DB) ? c.get(API_KEYS) : undefined),
            visitorSecret: () => ownSecret(secrets, VISITOR_SECRET),
            resolveSecret: (value) => {
              const r = secrets.resolve(value);
              return r?.ok ? r.value : undefined;
            },
            platformUser: async (channelType, platformRef) => (c.has(USERS) ? await c.get(USERS).resolveIdentity(channelType, platformRef) : undefined),
            outbound: () => c.get(OUTBOUND),
            logins: () => (c.has(DB) ? c.get(LOGINS) : undefined),
            limiter: sharedLimiter(c),
          };
        });
        s.provide(AUTH, (c) =>
          new AuthService({
            config: c.get(CONFIG), authenticators: ctx.registry(AUTHENTICATORS), services: c.get(AUTH_SERVICES), logger: ctx.logger, limiter: sharedLimiter(c),
            onRejected: (a) => {
              c.tryGet(SECURITY_EVENTS)?.append('auth.rejected', { transport: a.transport, client: a.clientHost ?? null }).catch(() => undefined);
            },
          }),
        );

        ctx.onCheck(() => {
          const config = s.get(CONFIG);
          const roles = rolesOf(config);
          const chain = chainOf(config);
          const registry = ctx.registry(AUTHENTICATORS);
          const problems: string[] = [];
          for (const e of chain) {
            if (!registry.has(e.type)) problems.push(`authenticator type '${e.type}' is not installed`);
            else if (e.role && !roles[e.role]) problems.push(`authenticator '${e.type}' uses role '${e.role}', which is not defined, so its callers get no permissions`);
          }
          const kinds = ctx.registry(AUTH_PROVIDERS);
          for (const [id, p] of Object.entries(config.get<Record<string, { kind: string; client_secret?: string }>>('auth.providers'))) {
            if (!kinds.has(p.kind)) problems.push(`auth.providers.${id}: the kind '${p.kind}' is not installed`);
            else if (p.client_secret && !s.get(AUTH_SERVICES).resolveSecret(p.client_secret)) problems.push(`auth.providers.${id}: its client_secret is not set, so nobody can sign in with it`);
          }
          if (chain.length === 0) problems.push('no authenticators are configured, so nobody can sign in');
          if (problems.length === 0) ctx.diagnostics.ok(`${chain.map((e) => e.type).join(', ')}`);
          else ctx.diagnostics.degraded(`${problems.length} sign-in problem(s)`, { detail: problems.join('\n'), fix: { kind: 'config', path: 'auth', hint: 'fix auth.authenticators and auth.roles in agento.yaml' } });
          s.get(POSTURE).report();
        });
        // Rules read several sections (auth, server, agents, channels), so any change re-runs them.
        ctx.onStart(() => void s.get(CONFIG).subscribe('**', () => s.get(POSTURE).report()));
      },
    },
  };
}
