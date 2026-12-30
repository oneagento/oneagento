import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { z } from 'zod';
import type { ConfigService } from '@oneagento/config';
import { describeError } from '@oneagento/kernel';
import type { Clock } from '@oneagento/contracts';
import type { Logger, Registry } from '@oneagento/kernel';
import type { Db, OneTimeStore } from '@oneagento/store';
import { LoginFailure, loginFailure, LoginOptions } from './login-providers.ts';
import type { LoginAttempt, LoginProfile, LoginProvider, LoginProviderFactory, LoginProviderSettings } from './login-providers.ts';
import { chainOf } from './config.ts';
import { bearer } from './types.ts';
import type { AuthenticatorFactory, AuthServices, Identity } from './types.ts';

/** What is kept of a person, in the login token and with the sign-in. */
interface Person {
  /** Provider. */
  p: string;
  /** The provider's id for them. */
  s: string;
  e?: string;
  d?: string;
  n?: string;
  /** The claims some `who` asks for, and no others. */
  c?: Record<string, unknown>;
}
interface TokenBody extends Person {
  sid: string;
  /** End, in seconds. */
  x: number;
}

export interface LoginTokens {
  token: string;
  expiresAt: number;
  renewalToken: string;
  /** Until then the sign-in can be renewed; after it, the person signs in again. */
  signedInUntil: number;
}
export interface SignIn {
  id: string;
  userId: string;
  provider: string;
  email?: string;
  name?: string;
  createdAt: number;
  renewedAt: number;
  expiresAt: number;
}

const ATTEMPT = 'login_attempt';
const CODE = 'login_code';
const ATTEMPT_MS = 10 * 60_000;
const CODE_MS = 60_000;
/** A page may renew twice at once (two tabs, an answer that got lost): the number before is good a little longer. */
const RENEWAL_OVERLAP_MS = 60_000;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const s256 = (v: string) => createHash('sha256').update(v).digest('base64url');

interface Attempt extends LoginAttempt {
  provider: string;
  returnTo: string;
  /** Hash of the secret the page keeps; the code is worthless without it. */
  pageChallenge: string;
}

export interface LoginDeps {
  db: Db;
  oneTime: OneTimeStore;
  config: ConfigService;
  providers: Registry<LoginProviderFactory>;
  services: () => AuthServices;
  secret(): string | undefined;
  clock: Clock;
  logger: Logger;
  audit(kind: string, detail: Record<string, unknown>, principalId?: string): void;
  /** Makes the person a user of this instance. */
  ensureUser(id: string, name?: string): Promise<void>;
}

/** Signs people in through a provider, and keeps them signed in with tokens of our own. The provider's tokens are not kept. */
export class LoginService {
  private readonly deps: LoginDeps;
  private readonly made = new Map<string, LoginProvider>();
  /** Sign-ins ended here, for as long as a token of theirs could still be good. Other servers notice when it ends. */
  private readonly ended = new Map<string, number>();

  constructor(deps: LoginDeps) {
    this.deps = deps;
  }

  private settings(): Record<string, LoginProviderSettings> {
    return this.deps.config.get<Record<string, LoginProviderSettings>>('auth.providers');
  }
  private entries(): z.infer<typeof LoginOptions>[] {
    return chainOf(this.deps.config).filter((e) => e.type === 'login').map(({ type: _t, role: _r, ...o }) => LoginOptions.safeParse(o).data ?? {});
  }
  private offered(id: string): boolean {
    return Object.hasOwn(this.settings(), id) && this.entries().some((e) => e.who !== undefined && (e.providers?.includes(id) ?? true));
  }

  /** The buttons a page may show. */
  buttons(): { id: string; label: string }[] {
    return Object.entries(this.settings()).filter(([id]) => this.offered(id)).map(([id, p]) => ({ id, label: p.label ?? id.charAt(0).toUpperCase() + id.slice(1) }));
  }

  private provider(id: string): LoginProvider {
    const settings = this.settings()[id];
    if (!settings || !this.offered(id)) throw new LoginFailure('failed', `nobody can sign in with '${id}': it is not in auth.providers, or no \`login\` entry with \`who\` names it`);
    const { kind, ...options } = settings;
    const key = JSON.stringify([id, settings]);
    let made = this.made.get(key);
    if (!made) {
      const factory = this.deps.providers.get(kind);
      if (!factory) throw new LoginFailure('unavailable', `auth.providers.${id}: the kind '${kind}' is not installed`);
      made = factory(options, this.deps.services());
      if (this.made.size > 50) this.made.clear(); // settings that were changed again and again
      this.made.set(key, made);
    }
    return made;
  }

  /** Whether a page may be sent back to: one the operator listed, or one of our own. Compared by origin. */
  returnAddress(raw: string, own: readonly string[]): URL | undefined {
    const url = URL.parse(raw);
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return undefined;
    const listed = this.deps.config.get<string[]>('auth.login.return_to').map((o) => URL.parse(o)?.origin);
    if (![...listed, ...own].includes(url.origin)) return undefined;
    url.hash = '';
    return url;
  }

  /** The first step: where to send the browser. */
  async begin(input: { provider: string; returnTo: URL; pageChallenge: string; redirectUri: string }): Promise<string> {
    if (!CHALLENGE.test(input.pageChallenge)) throw new LoginFailure('failed', 'challenge is not a SHA-256 in base64url');
    const provider = this.provider(input.provider);
    const verifier = randomBytes(32).toString('base64url');
    const secrets = { nonce: randomBytes(24).toString('base64url'), verifier, challenge: s256(verifier) };
    const attempt: Omit<Attempt, 'state'> = { ...secrets, redirectUri: input.redirectUri, provider: input.provider, returnTo: input.returnTo.href, pageChallenge: input.pageChallenge };
    const state = await this.deps.oneTime.put(ATTEMPT, attempt, ATTEMPT_MS);
    return provider.begin({ ...secrets, redirectUri: input.redirectUri, state }).catch((err: unknown) => {
      this.deps.logger.warn(`sign-in with '${input.provider}' could not begin`, { why: describeError(err) });
      throw loginFailure(err, 'unavailable');
    });
  }

  /** The browser came back from the provider: where to send it next. Undefined for a sign-in nobody began here, or a used one. */
  async finish(providerId: string, query: URLSearchParams): Promise<URL | undefined> {
    const state = query.get('state') ?? '';
    const attempt = state ? await this.deps.oneTime.take<Omit<Attempt, 'state'>>(ATTEMPT, state) : undefined;
    // Each provider has a callback address of its own, so one can never answer for another.
    if (!attempt || attempt.provider !== providerId) return undefined;
    const back = new URL(attempt.returnTo);
    try {
      const callback = new URL(attempt.redirectUri);
      callback.search = query.toString();
      const person = this.person(providerId, await this.provider(providerId).finish({ ...attempt, state }, callback));
      const userId = this.userId(person);
      if (!userId) throw new LoginFailure('failed', `${providerId} gave no usable user id`);
      if (!this.entries().some((e) => admits(e, person))) {
        this.deps.audit('login.not_allowed', { provider: providerId, userId });
        throw new LoginFailure('not_allowed', `${userId} signed in with ${providerId}, but no \`login\` entry lets them in (\`who\`)`);
      }
      const code = await this.deps.oneTime.put(CODE, { person, pageChallenge: attempt.pageChallenge }, CODE_MS);
      back.hash = new URLSearchParams({ agento_login: code }).toString();
    } catch (err) {
      const failure = loginFailure(err, 'failed');
      if (failure.code !== 'cancelled') this.deps.logger.warn(`sign-in with '${providerId}' did not work`, { why: failure.message });
      back.hash = new URLSearchParams({ agento_login_error: failure.code }).toString();
    }
    return back;
  }

  private person(p: string, profile: LoginProfile): Person {
    const wanted = new Set(this.entries().flatMap((e) => (e.who && e.who !== 'anyone' ? Object.keys(e.who.claims ?? {}) : [])));
    const c = Object.fromEntries([...wanted].filter((k) => Object.hasOwn(profile.claims, k)).map((k) => [k, matching(profile.claims[k], namedValues(this.entries(), k))]));
    const d = profile.domain ?? profile.email?.split('@').at(-1);
    return { p, s: profile.subject, ...(profile.email ? { e: profile.email } : {}), ...(d ? { d } : {}), ...(profile.name ? { n: profile.name.slice(0, 200) } : {}), ...(Object.keys(c).length ? { c } : {}) };
  }

  /** `<provider>-<the provider's own id>`, never the email address: addresses change and are given to others. */
  private userId(person: Person): string | undefined {
    const settings = this.settings()[person.p];
    return settings && /^[^\s\p{C}]{1,200}$/u.test(person.s) ? `${settings.user_prefix ?? `${person.p}-`}${person.s}` : undefined;
  }

  /** The page swaps the code and its own secret for its tokens. */
  async exchange(code: string, verifier: string): Promise<LoginTokens | undefined> {
    const kept = await this.deps.oneTime.take<{ person: Person; pageChallenge: string }>(CODE, code);
    if (!kept || s256(verifier) !== kept.pageChallenge) return undefined;
    const userId = this.userId(kept.person);
    if (!userId) return undefined;
    const now = this.deps.clock.now();
    const id = randomBytes(16).toString('hex');
    const until = now + this.deps.config.get<number>('auth.login.stay_signed_in_days') * 86_400_000;
    await this.deps.ensureUser(userId, kept.person.n);
    await this.deps.db.insertInto('sign_ins').values({ id, user_id: userId, provider: kept.person.p, person: JSON.stringify(kept.person), renewal: 1, created_at: now, renewed_at: now, expires_at: until, ended_at: null }).execute();
    this.deps.audit('login.signed_in', { provider: kept.person.p, userId, signInId: id }, `login:${userId}`);
    return this.tokens(id, kept.person, 1, until);
  }

  private key(): string {
    const secret = this.deps.secret();
    if (!secret) throw new LoginFailure('unavailable', 'login tokens cannot be signed: no secret store is writable');
    return secret;
  }
  private mac(purpose: string, value: string): string {
    return createHmac('sha256', this.key()).update(`${purpose}\0${value}`).digest('base64url');
  }

  private tokens(sid: string, person: Person, renewal: number, until: number): LoginTokens {
    const expiresAt = Math.min(until, this.deps.clock.now() + this.deps.config.get<number>('auth.login.token_minutes') * 60_000);
    const body = Buffer.from(JSON.stringify({ sid, x: Math.floor(expiresAt / 1000), ...person } satisfies TokenBody)).toString('base64url');
    // The renewal token follows from its number, so an answer that got lost can be given again.
    return { token: `lt_${body}.${this.mac('login', body)}`, expiresAt, renewalToken: `lr_${sid}.${renewal}.${this.mac('renewal', `${sid}.${renewal}`)}`, signedInUntil: until };
  }

  private readRenewal(token: string): { sid: string; renewal: number } | undefined {
    const m = /^lr_([0-9a-f]{32})\.(\d{1,9})\.([\w-]{43})$/.exec(token);
    return m?.[1] && m[2] && m[3] && same(m[3], this.mac('renewal', `${m[1]}.${m[2]}`)) ? { sid: m[1], renewal: Number(m[2]) } : undefined;
  }

  /** New tokens for a renewal token. Each is good once: a second use means that somebody has a copy, and ends the sign-in. */
  async renew(token: string): Promise<LoginTokens | undefined> {
    const given = this.readRenewal(token);
    if (!given) return undefined;
    const now = this.deps.clock.now();
    const live = this.deps.db.updateTable('sign_ins').where('id', '=', given.sid).where('ended_at', 'is', null).where('expires_at', '>', now);
    const moved = await live.where('renewal', '=', given.renewal).set({ renewal: given.renewal + 1, renewed_at: now }).executeTakeFirst();
    const row = await this.deps.db.selectFrom('sign_ins').selectAll().where('id', '=', given.sid).executeTakeFirst();
    if (!row || row.ended_at !== null || Number(row.expires_at) <= now) return undefined;
    const person = JSON.parse(row.person) as Person;
    const current = Number(row.renewal);
    if (Number(moved.numUpdatedRows) !== 1 && !(given.renewal === current - 1 && now - Number(row.renewed_at) < RENEWAL_OVERLAP_MS)) {
      await this.end(given.sid);
      this.deps.audit('login.renewal_reused', { signInId: given.sid, userId: row.user_id });
      this.deps.logger.warn('a renewal token was used twice, so somebody may have a copy; that sign-in is ended', { userId: row.user_id });
      return undefined;
    }
    if (!this.entries().some((e) => admits(e, person))) {
      await this.end(given.sid);
      return undefined;
    }
    return this.tokens(given.sid, person, current, Number(row.expires_at));
  }

  /** Signs out with the renewal token, which the page has even when its login token is too old. */
  async signOut(token: string, everywhere = false): Promise<boolean> {
    const given = this.readRenewal(token);
    if (!given) return false;
    const row = await this.deps.db.selectFrom('sign_ins').select(['user_id', 'ended_at']).where('id', '=', given.sid).executeTakeFirst();
    if (!row || row.ended_at !== null) return false;
    const ids = everywhere ? (await this.list(row.user_id)).map((s) => s.id) : [given.sid];
    for (const id of ids) await this.end(id);
    this.deps.audit('login.signed_out', { userId: row.user_id, everywhere }, `login:${row.user_id}`);
    return true;
  }

  async end(id: string): Promise<boolean> {
    const now = this.deps.clock.now();
    for (const [sid, until] of this.ended) if (until <= now) this.ended.delete(sid);
    this.ended.set(id, now + 3_600_000);
    const r = await this.deps.db.updateTable('sign_ins').set({ ended_at: now }).where('id', '=', id).where('ended_at', 'is', null).executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }

  /** The sign-ins that stand, newest first. */
  async list(userId?: string): Promise<SignIn[]> {
    let q = this.deps.db.selectFrom('sign_ins').selectAll().where('ended_at', 'is', null).where('expires_at', '>', this.deps.clock.now());
    if (userId !== undefined) q = q.where('user_id', '=', userId);
    return (await q.orderBy('created_at', 'desc').limit(1000).execute()).map((r) => {
      const person = JSON.parse(r.person) as Person;
      return {
        id: r.id, userId: r.user_id, provider: r.provider, ...(person.e ? { email: person.e } : {}), ...(person.n ? { name: person.n } : {}),
        createdAt: Number(r.created_at), renewedAt: Number(r.renewed_at), expiresAt: Number(r.expires_at),
      };
    });
  }

  private async stands(sid: string): Promise<boolean> {
    const row = await this.deps.db.selectFrom('sign_ins').select(['ended_at', 'expires_at']).where('id', '=', sid).executeTakeFirst();
    return row !== undefined && row.ended_at === null && Number(row.expires_at) > this.deps.clock.now();
  }

  /** For what outlives a request: false once a person of a login provider has no sign-in left. Undefined for all others. */
  async signedIn(userId: string): Promise<boolean | undefined> {
    const ours = Object.entries(this.settings()).some(([id, p]) => userId.startsWith(p.user_prefix ?? `${id}-`));
    return ours ? (await this.list(userId)).length > 0 : undefined;
  }

  async eraseUser(userId: string): Promise<number> {
    for (const s of await this.list(userId)) await this.end(s.id);
    const r = await this.deps.db.deleteFrom('sign_ins').where('user_id', '=', userId).executeTakeFirst();
    return Number(r.numDeletedRows);
  }
  /** Removes sign-ins that ended or ran out more than a day ago. */
  async sweep(now: number): Promise<number> {
    const before = now - 86_400_000;
    const r = await this.deps.db.deleteFrom('sign_ins').where((eb) => eb.or([eb('expires_at', '<', before), eb('ended_at', '<', before)])).executeTakeFirst();
    return Number(r.numDeletedRows);
  }

  /**
   * The person of a login token, if `options` let them in. Without a look into the database, except for a
   * connection that stays open: it may outlive its token, but not the sign-in.
   */
  async identify(token: string, options: z.infer<typeof LoginOptions>, open: boolean): Promise<Identity | undefined> {
    const [body = '', mac = '', more] = token.slice(3).split('.');
    if (!body || more !== undefined || !same(mac, this.mac('login', body))) return undefined;
    const person = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenBody;
    if (this.ended.has(person.sid)) return undefined;
    if (open ? !(await this.stands(person.sid)) : person.x * 1000 <= this.deps.clock.now()) return undefined;
    const userId = this.userId(person);
    if (!userId || !admits(options, person)) return undefined;
    return {
      kind: 'login', id: `login:${userId}`, userId,
      attributes: { provider: person.p, sign_in_id: person.sid, ...(person.e ? { email: person.e } : {}), ...(person.n ? { name: person.n } : {}) },
    };
  }
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
/** The values some `who` names for a claim. */
const namedValues = (entries: z.infer<typeof LoginOptions>[], claim: string): Set<string> =>
  new Set(entries.flatMap((e) => (e.who && e.who !== 'anyone' ? listOf(e.who.claims?.[claim]) : [])).map(String));
/** Of a claim with many values (groups), only those that matter: the token travels with every request. */
const matching = (value: unknown, wanted: Set<string>): unknown => (Array.isArray(value) ? value.filter((v) => wanted.has(String(v))) : wanted.has(String(value)) ? value : null);

function admits(entry: z.infer<typeof LoginOptions>, person: Person): boolean {
  if (entry.providers && !entry.providers.includes(person.p)) return false;
  const who = entry.who;
  if (!who) return false; // nobody, until the operator says who
  if (who === 'anyone') return true;
  if (who.emails || who.domains) {
    if (!(person.e !== undefined && who.emails?.includes(person.e)) && !(person.d !== undefined && who.domains?.includes(person.d))) return false;
  }
  return Object.entries(who.claims ?? {}).every(([name, wanted]) => {
    const has = listOf(person.c?.[name]).map(String);
    return person.c?.[name] !== undefined && listOf(wanted).some((w) => has.includes(String(w)));
  });
}

/** `type: login`: the tokens this agent gave to people who signed in through a provider. */
export const login: AuthenticatorFactory = (options, services) => ({
  async authenticate(ctx) {
    const b = bearer(ctx);
    const token = ctx.credentials.login || (b.startsWith('lt_') ? b : '');
    if (!token.startsWith('lt_')) return undefined;
    return (await services.logins()?.identify(token, LoginOptions.parse(options), ctx.openConnection === true)) ?? { refused: true };
  },
});
