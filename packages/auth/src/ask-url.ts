import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { describeError } from '@oneagento/kernel';
import { HEADER_NAME, OutboundAuth, OutboundError, checkedAddress, isHere, parseObject } from './outbound.ts';
import type { OutboundAnswer } from './outbound.ts';
import { SignInUnavailable, bearer, isRefused } from './types.ts';
import type { AuthContext, AuthenticatorFactory, AuthServices, Identity, Refused } from './types.ts';

const field = z.string().regex(/^[^.\s]+(\.[^.\s]+)*$/, 'not the name of a field; write "id" or "data.user.id"');
/** Prefixes of user ids the agent gives out itself: the same id must never mean two people. */
export const OWN_USER_PREFIXES = ['key-', 'visitor-', 'telegram-', 'discord-'];

/** Where the caller, or a gateway in front, puts the token. A cookie is no choice: a browser adds it to requests of other websites too. */
export const TokenHeader = z.string().regex(HEADER_NAME, 'not a header name')
  .refine((h) => h.toLowerCase() !== 'cookie', 'a cookie cannot be used: browsers send it along with requests that other websites make')
  .default('authorization').transform((h) => h.toLowerCase());

/** The token in a header of its own; `Bearer ` in front of it is allowed. */
export const tokenIn = (ctx: AuthContext, header: string): string => (ctx.headers[header] ?? '').trim().replace(/^bearer /i, '').trim();

/** Settings of `type: ask_url`, next to `type` and `role`. */
export const AskUrlOptions = z
  .strictObject({
    url: z.string().min(1),
    /** `bearer`: the token itself opens the address, which answers with the user. `introspection`: RFC 7662. */
    style: z.enum(['bearer', 'introspection']).default('bearer'),
    header: TokenHeader,
    /** `bearer`: where the user service expects it. */
    send_header: z.string().regex(HEADER_NAME, 'not a header name').default('authorization').transform((h) => h.toLowerCase()),
    user_id: field.optional(),
    user_prefix: z.string().regex(/^[A-Za-z0-9_.@:-]{1,40}$/, 'needs 1 to 40 letters, digits or _ . @ : -').refine((p) => !OWN_USER_PREFIXES.includes(p), 'this prefix belongs to users the agent names itself').default('ext-'),
    roles_field: field.optional(),
    role_map: z.record(z.string(), z.string()).default({}),
    /** More about the user, for plugins: name here → field of the answer. */
    attributes: z.record(z.string(), field).default({}),
    cache_seconds: z.number().min(0).max(600).default(60),
    timeout_seconds: z.number().min(0.5).max(30).default(5),
    max_refused_per_minute: z.number().int().positive().default(30),
    auth: OutboundAuth.optional(),
  })
  .superRefine((o, ctx) => {
    let url: URL;
    try {
      url = checkedAddress(o.url);
    } catch (err) {
      return ctx.addIssue({ code: 'custom', path: ['url'], message: describeError(err) });
    }
    if (o.style === 'introspection') {
      if (!isHere(url) && (!o.auth || o.auth.mode === 'none')) ctx.addIssue({ code: 'custom', path: ['auth'], message: 'introspection needs `auth`: such a service answers only to callers it knows' });
      return;
    }
    const takes = o.auth?.mode === 'header' ? o.auth.name?.toLowerCase() : o.auth && ['basic', 'oauth_client', 'identity'].includes(o.auth.mode) ? 'authorization' : undefined;
    if (takes === o.send_header) ctx.addIssue({ code: 'custom', path: ['send_header'], message: `the token of the user and \`auth\` would both use the header '${takes}'; send the token in another one with send_header` });
  });
export type AskUrlOptions = z.infer<typeof AskUrlOptions>;

const REFUSAL_KEPT_MS = 10_000;
const MAX_KEPT = 10_000;
/** Credentials this agent gives out itself. They are never shown to another system, whatever the order of the list. */
const OWN_TOKEN = /^(agt|ak|vt|dvt|lt|lr)_/;
/** Whether a value is a credential of this agent itself: the admin token, an API key, a device, visitor or login token. */
export const isOwnToken = (value: string, adminToken: string | undefined): boolean => OWN_TOKEN.test(value) || value === adminToken;
const USER = /^[^\s\p{C}]{1,200}$/u;

type Answer = Identity | Refused;
const refused = (hint?: string): Refused => ({ refused: true, ...(hint ? { hint } : {}) });
interface State {
  known: Map<string, { answer: Answer; until: number }>;
  asking: Map<string, Promise<Answer>>;
}
/** An authenticator is made anew for each request; what it remembers belongs to the instance. */
const states = new WeakMap<AuthServices, State>();

function tokenOf(ctx: AuthContext, o: AskUrlOptions): string {
  if (ctx.transport === 'channel') return '';
  const own = o.header === 'authorization' ? '' : tokenIn(ctx, o.header);
  // A browser cannot set headers on a WebSocket: there the token comes in the first message or in a subprotocol.
  if (ctx.transport === 'ws') return own || ctx.credentials.token || ctx.credentials.jwt || bearer(ctx);
  return o.header === 'authorization' ? bearer(ctx) : own;
}

/** Role names as systems write them: a list, or one text ("read write", "staff,admin"). */
export const roleNames = (given: unknown): string[] => (Array.isArray(given) ? given.map(String) : typeof given === 'string' ? [given, ...given.split(/[\s,]+/)] : typeof given === 'number' ? [String(given)] : []);

function at(value: unknown, path: string): unknown {
  let v = value;
  for (const key of path.split('.')) v = v !== null && typeof v === 'object' && Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined;
  return v;
}

function identityOf(o: AskUrlOptions, json: Record<string, unknown>): Answer {
  const path = o.user_id ?? (o.style === 'introspection' ? 'sub' : 'id');
  const raw = at(json, path);
  const user = typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : typeof raw === 'string' ? raw : '';
  if (!USER.test(user)) return refused(`the answer has no usable user id in the field '${path}' (setting: user_id)`);
  let role: string | undefined;
  if (o.roles_field) {
    const hit = roleNames(at(json, o.roles_field)).find((r) => Object.hasOwn(o.role_map, r));
    role = hit === undefined ? undefined : o.role_map[hit];
  }
  const attributes: Record<string, string> = {};
  for (const [name, from] of Object.entries(o.attributes)) {
    const v = at(json, from);
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') attributes[name] = String(v).slice(0, 500);
  }
  const userId = `${o.user_prefix}${user}`;
  return { kind: 'login', id: `login:${userId}`, userId, role, attributes };
}

async function ask(o: AskUrlOptions, token: string, services: AuthServices): Promise<Answer> {
  const common = { url: o.url, id: `ask_${randomUUID()}`, timeoutMs: o.timeout_seconds * 1000 };
  const introspect = o.style === 'introspection';
  let answer: OutboundAnswer;
  try {
    answer = introspect
      ? await services.outbound().post({ ...common, auth: o.auth ?? { mode: 'none', client_auth: 'basic' }, headers: { accept: 'application/json' }, contentType: 'application/x-www-form-urlencoded', body: new URLSearchParams({ token }).toString() })
      : await services.outbound().get({ ...common, auth: o.auth, headers: { accept: 'application/json', [o.send_header]: o.send_header === 'authorization' ? `Bearer ${token}` : token } });
  } catch (err) {
    throw err instanceof OutboundError ? new SignInUnavailable(`the user service gave no answer: ${err.message}`) : err;
  }
  // At an introspection address the token is only a parameter: 401 is about us, not about the user.
  if (!introspect && (answer.status === 401 || answer.status === 403)) return refused();
  if (!answer.ok) throw new SignInUnavailable(`the user service answered with HTTP ${answer.status}${introspect && answer.status === 401 ? '; it does not accept `auth`' : ''}`);
  const json = parseObject(answer.text);
  if (!json) throw new SignInUnavailable('the user service answered with something other than a JSON object');
  if (introspect && json.active !== true) {
    if (json.active === false) return refused();
    throw new SignInUnavailable("the answer of the user service has no field 'active'; is this an introspection address?");
  }
  return identityOf(o, json);
}

/**
 * Asks a company's own user service who a token belongs to. A good answer is kept for `cache_seconds`, which
 * is also how long a sign-out over there can take to be noticed here.
 */
export const askUrl: AuthenticatorFactory = (options, services) => ({
  async authenticate(ctx) {
    const o = AskUrlOptions.parse(options);
    const token = tokenOf(ctx, o);
    if (!token || isOwnToken(token, services.adminToken())) return undefined;
    if (token.length > 8192 || !/^[\x21-\x7e]+$/.test(token)) return refused();

    let state = states.get(services);
    if (!state) states.set(services, (state = { known: new Map(), asking: new Map() }));
    const { known, asking } = state;
    const key = createHash('sha256').update(JSON.stringify(options)).update('\0').update(token).digest('hex');
    const now = services.clock.now();
    const kept = known.get(key);
    if (kept && kept.until > now) return kept.answer;

    const address = `ask_url:${ctx.clientHost ?? 'unknown'}`;
    if (await services.limiter.blocked(address, o.max_refused_per_minute, now)) {
      throw new SignInUnavailable('too many tokens from this address were refused; try again in a minute', { reason: 'too_many', retryAfter: 60 });
    }
    // Several requests of one page arrive together: the service is asked once.
    let pending = asking.get(key);
    if (!pending) {
      pending = ask(o, token, services).then(async (answer) => {
        if (isRefused(answer)) await services.limiter.allow(address, o.max_refused_per_minute, now);
        const ms = isRefused(answer) ? REFUSAL_KEPT_MS : o.cache_seconds * 1000;
        if (ms > 0) {
          known.delete(key);
          known.set(key, { answer, until: now + ms });
          if (known.size > MAX_KEPT) for (const [k, v] of known) if (v.until <= now || known.size > MAX_KEPT) known.delete(k);
        }
        return answer;
      }).finally(() => asking.delete(key));
      asking.set(key, pending);
    }
    return pending;
  },
});
