import { z } from 'zod';
import { isValidTimezone, meta, secretRef } from '@oneagento/config';
import type { ConfigService, SchemaRegistry } from '@oneagento/config';
import { AskUrlOptions, OWN_USER_PREFIXES, TokenHeader } from './ask-url.ts';
import { LoginOptions, LoginProviders } from './login-providers.ts';
import { isLoopbackName } from './loopback.ts';

/**
 * Scope names. A held scope grants itself and anything under it (`config:write` grants
 * `config:write:models`); `*` grants everything.
 */
export const SCOPES = [
  'chat:send', 'sessions:own', 'sessions:all', 'sessions:tools', 'agents:choose', 'approvals:resolve', 'connections:own', 'notifications:read',
  'scheduler:read', 'scheduler:write', 'config:read', 'config:write', 'secrets:manage', 'logs:read', 'diagnostics:read',
  'network:manage', 'pairing:manage', 'auth:manage', 'knowledge:manage', 'plugins:manage',
] as const;

/** Names used by the Python system, accepted so existing role definitions keep working. */
const ALIASES: Record<string, string> = { admin: '*', chat: 'chat:send', 'approvals:decide': 'approvals:resolve', notifications: 'notifications:read' };

export function normaliseScopes(scopes: readonly string[]): string[] {
  return [...new Set(scopes.map((s) => ALIASES[s] ?? s))];
}

const Role = z.object({
  scopes: z.array(z.string()).default([]).meta(meta({ description: `What callers may do: ${SCOPES.join(', ')}, or \`*\` for everything.` })),
  agent: z.string().default('').meta(meta({ description: 'Pin callers with this role to one agent. Empty = no pin.' })),
  // An unreadable value fails closed.
  memory: z.enum(['private', 'read_only', 'none']).catch('none').default('private').meta(meta({ description: 'Long-term memory: `private` reads and writes the caller\'s own, `read_only` never writes, `none` has none.' })),
  rate_per_minute: z.number().nonnegative().default(0).meta(meta({ description: 'Messages per minute per caller. 0 = unlimited.' })),
  tokens_per_day: z.number().int().nonnegative().default(0).meta(meta({ description: 'Model tokens (in + out) each user of this role may use per UTC day; further messages are refused. 0 = unlimited.' })),
  trust: z.enum(['trusted', 'untrusted']).optional().meta(meta({ description: 'Overrides the default for the kind of caller (visitors, API keys and JWTs are untrusted).' })),
});
export type RoleConfig = z.infer<typeof Role>;

export const BUILTIN_ROLES: Record<string, RoleConfig> = {
  operator: { scopes: ['admin'], agent: '', memory: 'private', rate_per_minute: 0, tokens_per_day: 0 },
  device: { scopes: ['chat', 'sessions:own', 'notifications', 'scheduler:read'], agent: '', memory: 'private', rate_per_minute: 0, tokens_per_day: 0 },
  // Other agents calling over A2A (a2a.server.role). Python made it on the fly, trusted; here it is untrusted (ADR 0018 §5).
  a2a_agent: { scopes: ['chat'], agent: '', memory: 'private', rate_per_minute: 30, tokens_per_day: 0, trust: 'untrusted' },
  // Agents connected over P2P that are not on a team roster (network.p2p.role, ADR 0019 §7).
  p2p_peer: { scopes: ['chat'], agent: '', memory: 'private', rate_per_minute: 30, tokens_per_day: 0, trust: 'untrusted' },
};

/** Only `header` is checked here: a wrong one would leave the sign-in without a word. */
const JwtOptions = z.looseObject({ header: TokenHeader });

const Entry = z.looseObject({
  type: z.string().min(1).meta(meta({ description: 'How the caller is recognised: operator_token, local, device_token, api_key, visitor, jwt, ask_url, login or channel_allowlist, or a type a plugin adds. Each takes settings of its own.' })),
  role: z.string().default('').meta(meta({ description: 'Role a recognised caller gets.' })),
}).superRefine(({ type, role: _role, ...options }, ctx) => {
  const schema = type === 'ask_url' ? AskUrlOptions : type === 'login' ? LoginOptions : type === 'jwt' ? JwtOptions : undefined;
  for (const i of schema?.safeParse(options).error?.issues ?? []) ctx.addIssue({ code: 'custom', path: i.path, message: i.message });
});
export type AuthenticatorEntry = z.infer<typeof Entry>;

/** An origin a browser may be sent back to with a sign-in code: nobody on the way may read it. */
const ReturnOrigin = z.string().superRefine((v, ctx) => {
  const url = URL.parse(v);
  if (!url || !/^https?:$/.test(url.protocol) || url.pathname !== '/' || url.search || url.hash) ctx.addIssue({ code: 'custom', message: 'write the origin of the page only, e.g. https://shop.example.com' });
  else if (url.protocol !== 'https:' && !isLoopbackName(url.host)) ctx.addIssue({ code: 'custom', message: 'has to start with https://, except on this computer' });
});

export function registerAuthSchema(registry: SchemaRegistry): void {
  registry.section(
    'auth',
    z
      .object({
        authenticators: z
          .array(Entry.meta(meta({ atomic: true })))
          .default([{ type: 'operator_token', role: 'operator' }, { type: 'device_token', role: 'device', admin_role: 'operator' }])
          .meta(meta({ description: 'Tried in order; the first that recognises the caller decides who they are. `local` is asked last, and only about callers who send no credential.' })),
        providers: LoginProviders.superRefine((all, ctx) => {
          for (const [id, p] of Object.entries(all)) if (OWN_USER_PREFIXES.includes(p.user_prefix ?? `${id}-`)) ctx.addIssue({ code: 'custom', path: [id], message: `users would be named '${p.user_prefix ?? `${id}-`}…', which the agent uses itself; choose another name or set user_prefix` });
        }).meta(meta({ description: 'Login providers people can sign in with: Google, GitHub, your company. Used by an entry `type: login` under auth.authenticators.' })),
        login: z
          .object({
            return_to: z.array(ReturnOrigin).default([]).meta(meta({ description: 'Origins of the pages a sign-in may go back to, e.g. https://shop.example.com. The web app of this agent needs no entry.' })),
            token_minutes: z.number().int().min(1).max(60).default(15).meta(meta({ description: 'How long a login token is good. The page renews it by itself. A sign-out reaches other servers after at most this long.' })),
            stay_signed_in_days: z.number().int().min(1).max(365).default(30).meta(meta({ description: 'After this many days a person signs in at the provider again. Someone removed there stays signed in here for at most this long.' })),
          })
          .prefault({}),
        roles: z.record(z.string(), Role).default({}).meta(meta({ description: 'Added to the built-in roles `operator`, `device`, `a2a_agent` and `p2p_peer`.' })),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator', security: true })),
    'auth',
  );
  registry.section(
    'pairing',
    z
      .object({
        enabled: z.boolean().default(false).meta(meta({ description: 'Let operators pair phones and other devices with a short code. Turning it off locks paired devices out at once.' })),
        code_ttl_seconds: z.number().int().min(30).max(3600).default(300).meta(meta({ description: 'How long a pairing code works.' })),
        device_token_ttl_days: z.number().int().min(0).default(0).meta(meta({ description: 'Days a device stays signed in. 0 = until revoked.' })),
        signing_secret: secretRef('Key for device token hashes. Generated and stored on first use when unset; changing it signs every device out.'),
        max_failed_per_minute: z.number().int().positive().default(10).meta(meta({ description: 'Wrong codes accepted per address per minute before further attempts are refused.' })),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator', security: true })),
    'auth',
  );
  registry.section(
    'identity',
    z
      .object({
        default_user_id: z.string().min(1).default('owner').meta(meta({ description: 'The user the owner is: whoever signs in with the admin token, from this machine or with a device paired as the owner.' })),
        timezone: z.string().default('').refine((tz) => tz === '' || isValidTimezone(tz), 'not an IANA timezone (e.g. Europe/London)').meta(meta({ description: 'Your timezone (IANA, e.g. Asia/Colombo): the agent tells and reads times in it, and schedules and quiet hours use it unless they name another. Empty = the timezone of the computer.' })),
        admin_token: secretRef('Overrides the generated admin token.'),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator', security: true })),
    'auth',
  );
}

export function rolesOf(config: ConfigService): Record<string, RoleConfig> {
  const configured = (config.get<Record<string, RoleConfig>>('auth.roles') as Record<string, RoleConfig> | undefined) ?? {};
  return { ...BUILTIN_ROLES, ...configured };
}

export function chainOf(config: ConfigService): AuthenticatorEntry[] {
  return (config.get<AuthenticatorEntry[]>('auth.authenticators') as AuthenticatorEntry[] | undefined) ?? [];
}
