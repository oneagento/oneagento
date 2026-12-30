import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigService, MemoryOverlayStore, SchemaRegistry, registerCoreSchema } from '@oneagento/config';
import { MemoryRateLimiter, Registry, memoryLogger } from '@oneagento/kernel';
import { CredentialStore, OneTimeStore, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, FakeLoginServer, testDsn } from '@oneagento/testkit';
import { AuthService, BUILTIN_AUTHENTICATORS, BUILTIN_LOGIN_PROVIDERS, LoginFailure, LoginService, Outbound, coreRules, httpContext, registerAuthSchema, registerSecuritySchema } from '../src/index.ts';
import type { AuthenticatorFactory, AuthServices, LoginProviderFactory, LoginTokens } from '../src/index.ts';

const PAGE = 'https://shop.example.com/help?a=1';
const VERIFIER = 'the-secret-this-page-keeps-0123456789';
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const DAY = 86_400_000;

let db: Db;
let clock: FakeClock;
let google: FakeLoginServer;

const provider = (more: Record<string, unknown> = {}) => ({ kind: 'oidc', issuer: google.url, client_id: google.clientId, client_secret: google.clientSecret, ...more });

function make(entries: Record<string, unknown>[] = [{ type: 'login', role: 'member', who: 'anyone' }], providers?: Record<string, unknown>, login: Record<string, unknown> = {}, secret = 'signing-secret') {
  const registry = new SchemaRegistry();
  registerCoreSchema(registry);
  registerAuthSchema(registry);
  registerSecuritySchema(registry);
  const state = { auth: { authenticators: entries, providers: providers ?? { google: provider() }, login: { return_to: ['https://shop.example.com'], ...login }, roles: { member: { scopes: ['chat'] }, staff: { scopes: ['chat'] } } } };
  const config = new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text: JSON.stringify(state), source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
  const authenticators = new Registry<AuthenticatorFactory>('authenticator');
  for (const [name, f] of Object.entries(BUILTIN_AUTHENTICATORS)) authenticators.add(name, f, 'auth');
  const kinds = new Registry<LoginProviderFactory>('auth-provider');
  for (const [name, f] of Object.entries(BUILTIN_LOGIN_PROVIDERS)) kinds.add(name, f, 'auth');
  const log = memoryLogger();
  const audit: string[] = [];
  const credentials = new CredentialStore(db, () => 'encryption-key', () => clock.now());
  const services: AuthServices = {
    clock, adminToken: () => 'agt_admin', apiKeys: () => undefined, visitorSecret: () => 'x'.repeat(64), pairing: () => undefined, resolveSecret: (v) => v, platformUser: async () => undefined,
    outbound: () => new Outbound({ interpolate: (v) => ({ value: v, missing: [] }), identity: () => undefined, now: () => clock.now() }),
    limiter: new MemoryRateLimiter(), logins: () => logins,
  };
  const logins: LoginService = new LoginService({
    db, oneTime: new OneTimeStore(db, () => credentials, () => clock.now()), config, providers: kinds, services: () => services, secret: () => secret, clock, logger: log.logger,
    audit: (kind) => void audit.push(kind), ensureUser: async () => undefined,
  });
  return { logins, auth: new AuthService({ config, authenticators, services, logger: log.logger }), config, kinds, log, audit, state };
}
type Made = ReturnType<typeof make>;

/** The browser's way up to the page: returns what stands after the # of the address. */
async function browser({ logins }: Made, id = 'google', service = google): Promise<{ back: URL | undefined; hash: URLSearchParams; callback: URL }> {
  const returnTo = logins.returnAddress(PAGE, []);
  if (!returnTo) throw new Error('not allowed to return');
  const at = await logins.begin({ provider: id, returnTo, pageChallenge: CHALLENGE, redirectUri: `https://agent.example.com/login/callback/${id}` });
  const callback = await service.visit(at);
  const back = await logins.finish(id, callback.searchParams);
  return { back, hash: new URLSearchParams(back?.hash.slice(1)), callback };
}
async function signIn(m: Made, id = 'google', service = google): Promise<LoginTokens> {
  const { hash } = await browser(m, id, service);
  const tokens = await m.logins.exchange(hash.get('agento_login') ?? '', VERIFIER);
  if (!tokens) throw new Error(`no tokens: ${hash.toString()} ${JSON.stringify(m.log.records)}`);
  return tokens;
}
const who = ({ auth }: Made, token: string, extra = {}) => auth.authenticate({ ...httpContext({ authorization: `Bearer ${token}` }, '203.0.113.9'), ...extra });
const errorOf = async (m: Made, id?: string) => (await browser(m, id)).hash.get('agento_login_error');

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(Date.now());
  google = await new FakeLoginServer().start();
});
afterEach(async () => {
  google.stop();
  await db.destroy();
});

describe('signing in with a provider (OpenID Connect)', () => {
  it('brings the person back to the page with a code, and the page swaps it for tokens', async () => {
    const m = make();
    expect(m.logins.buttons()).toEqual([{ id: 'google', label: 'Google' }]);
    const { back, hash } = await browser(m);
    expect(back?.origin + (back?.pathname ?? '') + (back?.search ?? '')).toBe(PAGE);
    expect(hash.get('agento_login')).toMatch(/^[\w-]{43}$/);
    const tokens = await m.logins.exchange(hash.get('agento_login') ?? '', VERIFIER);
    expect(tokens).toMatchObject({ token: expect.stringMatching(/^lt_/), renewalToken: expect.stringMatching(/^lr_/), expiresAt: clock.now() + 15 * 60_000 });
    expect(await who(m, tokens?.token ?? '')).toMatchObject({ kind: 'login', id: 'login:google-1184', userId: 'google-1184', role: 'member', trust: 'untrusted', attributes: { provider: 'google', email: 'mara@example.com', name: 'Mara' } });
    expect(m.audit).toEqual(['login.signed_in']);
    // The provider's own tokens and codes are nowhere: not in what the page got, not in the database, not in the log.
    const rows = JSON.stringify([await db.selectFrom('sign_ins').selectAll().execute(), await db.selectFrom('one_time').selectAll().execute(), m.log.records, tokens]);
    expect(rows).not.toContain('provider-token');
  });

  it('uses PKCE, state and nonce, new ones each time', async () => {
    const m = make();
    const seen = new Set<string>();
    for (let i = 0; i < 2; i++) {
      const at = new URL(await m.logins.begin({ provider: 'google', returnTo: new URL(PAGE), pageChallenge: CHALLENGE, redirectUri: 'https://agent.example.com/login/callback/google' }));
      expect(at.searchParams.get('code_challenge_method')).toBe('S256');
      for (const k of ['state', 'nonce', 'code_challenge']) seen.add(at.searchParams.get(k) ?? '');
      expect(at.href).not.toContain(CHALLENGE);
    }
    expect(seen.size).toBe(6);
  });

  it('accepts each step only once, only from the page that began, and only for a short time', async () => {
    const m = make();
    const { hash, callback } = await browser(m);
    expect(await m.logins.finish('google', callback.searchParams)).toBeUndefined(); // the same answer again
    // Somebody who got hold of the code has not the secret of the page; trying uses the code up.
    const code = hash.get('agento_login') ?? '';
    expect(await m.logins.exchange(code, 'another-secret')).toBeUndefined();
    expect(await m.logins.exchange(code, VERIFIER)).toBeUndefined();
    const late = (await browser(m)).hash.get('agento_login') ?? '';
    clock.advance(61_000);
    expect(await m.logins.exchange(late, VERIFIER)).toBeUndefined();
    const at = await m.logins.begin({ provider: 'google', returnTo: new URL(PAGE), pageChallenge: CHALLENGE, redirectUri: 'https://agent.example.com/login/callback/google' });
    const back = await google.visit(at);
    clock.advance(11 * 60_000);
    expect(await m.logins.finish('google', back.searchParams)).toBeUndefined();
    expect(await m.logins.finish('google', new URLSearchParams({ state: 'made-up', code: 'x' }))).toBeUndefined();
  });

  it('gives a code to one of many who ask at the same moment', async () => {
    const m = make();
    const code = (await browser(m)).hash.get('agento_login') ?? '';
    const got = await Promise.all(Array.from({ length: 8 }, () => m.logins.exchange(code, VERIFIER)));
    expect(got.filter(Boolean)).toHaveLength(1);
  });

  it('never takes the answer of one provider for another', async () => {
    const evil = await new FakeLoginServer().start();
    try {
      const m = make(undefined, { google: provider(), evil: { kind: 'oidc', issuer: evil.url, client_id: evil.clientId, client_secret: evil.clientSecret } });
      const at = await m.logins.begin({ provider: 'evil', returnTo: new URL(PAGE), pageChallenge: CHALLENGE, redirectUri: 'https://agent.example.com/login/callback/evil' });
      expect(await m.logins.finish('google', (await evil.visit(at)).searchParams)).toBeUndefined();
    } finally {
      evil.stop();
    }
  });

  it('refuses an ID token that is false in any part', async () => {
    const m = make();
    const lies: Record<string, (c: Record<string, unknown>) => Record<string, unknown>> = {
      nonce: (c) => ({ ...c, nonce: 'of-another-sign-in' }), audience: (c) => ({ ...c, aud: 'another-app' }), issuer: (c) => ({ ...c, iss: 'https://evil.example' }), expired: (c) => ({ ...c, exp: Number(c.iat) - 1000 }),
    };
    for (const [what, lie] of Object.entries(lies)) {
      google.tamper = lie;
      expect(await errorOf(m), what).toBe('failed');
    }
    google.tamper = (c) => c;
    google.forge = true;
    expect(await errorOf(m), 'signature').toBe('failed');
    google.forge = false;
    expect(await errorOf(m)).toBeNull();
    expect(await db.selectFrom('sign_ins').selectAll().execute()).toEqual([]);
  });

  it('tells the page why it did not work, without details', async () => {
    const m = make();
    google.cancel = true;
    expect(await errorOf(m)).toBe('cancelled');
    google.cancel = false;
    const at = await m.logins.begin({ provider: 'google', returnTo: new URL(PAGE), pageChallenge: CHALLENGE, redirectUri: 'https://agent.example.com/login/callback/google' });
    const back = await google.visit(at);
    google.down = true;
    expect((await m.logins.finish('google', back.searchParams))?.hash).toMatch(/^#agento_login_error=(failed|unavailable)$/);
    // Not yet known here: it cannot even begin.
    const fresh = make();
    await expect(fresh.logins.begin({ provider: 'google', returnTo: new URL(PAGE), pageChallenge: CHALLENGE, redirectUri: 'x' })).rejects.toMatchObject({ code: 'unavailable' });
    google.down = false;
    await expect(fresh.logins.begin({ provider: 'google', returnTo: new URL(PAGE), pageChallenge: CHALLENGE, redirectUri: 'https://a.example/cb' })).resolves.toContain('/authorize'); // the failure is not remembered
    const wrongSecret = make(undefined, { google: provider({ client_secret: 'wrong' }) });
    expect(await errorOf(wrongSecret)).toBe('failed');
    expect(JSON.stringify(wrongSecret.log.records)).toContain('invalid_client');
  });

  it('proves itself in the way the login server asks for, and asks for what the ID token leaves out', async () => {
    google.authMethods = ['client_secret_post'];
    google.smallToken = true;
    expect(await who(make(), (await signIn(make())).token)).toMatchObject({ attributes: { email: 'mara@example.com' } });
    const at = google.requests.find((r) => r.path === '/token');
    expect(at?.form.get('client_secret')).toBe(google.clientSecret);
    google.authMethods = undefined; // then the standard says: basic
    google.requests.length = 0;
    await signIn(make());
    expect(google.requests.find((r) => r.path === '/token')?.headers.authorization).toMatch(/^Basic /);
  });

  it('goes back only to pages on the list, compared by origin', () => {
    const { logins } = make();
    expect(logins.returnAddress('https://shop.example.com/a#old', [])?.href).toBe('https://shop.example.com/a');
    expect(logins.returnAddress('https://agent.example.com/ui/', ['https://agent.example.com'])).toBeDefined();
    for (const bad of ['https://shop.example.com.evil.com/', 'https://shop.example.com@evil.com/', 'http://shop.example.com/', 'https://shop.example.com:8443/', '//shop.example.com/', 'javascript:alert(1)', 'https://user:pw@shop.example.com/', 'data:text/html,x', '']) {
      expect(logins.returnAddress(bad, []), bad).toBeUndefined();
    }
  });
});

describe('who may sign in', () => {
  const outcome = async (entries: Record<string, unknown>[], person: Record<string, unknown>, more: Record<string, unknown> = {}) => {
    google.person = { sub: '7', ...person };
    const m = make(entries, { google: provider(more) });
    const { hash } = await browser(m);
    const tokens = await m.logins.exchange(hash.get('agento_login') ?? '', VERIFIER);
    return tokens ? (await who(m, tokens.token))?.role : hash.get('agento_login_error');
  };
  const only = (w: unknown) => [{ type: 'login', role: 'member', who: w }];

  it('is decided by the operator: addresses the provider has checked, domains, claims', async () => {
    const mail = { email: 'Mara@Example.com', email_verified: true };
    expect(await outcome(only('anyone'), {})).toBe('member');
    expect(await outcome(only({ emails: ['mara@example.com'] }), mail)).toBe('member');
    expect(await outcome(only({ emails: ['ben@example.com'] }), mail)).toBe('not_allowed');
    expect(await outcome(only({ domains: ['example.com'] }), mail)).toBe('member');
    expect(await outcome(only({ domains: ['ample.com'] }), mail)).toBe('not_allowed');
    // An address nobody has checked is only a text the person typed.
    expect(await outcome(only({ domains: ['example.com'] }), { email: 'mara@example.com' })).toBe('not_allowed');
    expect(await outcome(only({ domains: ['example.com'] }), { email: 'mara@example.com', email_verified: false })).toBe('not_allowed');
    expect(await outcome(only({ domains: ['example.com'] }), { email: 'mara@example.com' }, { trust_email: true })).toBe('member');
    expect(await outcome(only({ claims: { groups: ['sales', 'support'], tid: 't1' } }), { groups: ['support', 'x'], tid: 't1' })).toBe('member');
    expect(await outcome(only({ claims: { groups: ['sales', 'support'], tid: 't1' } }), { groups: ['support'], tid: 't2' })).toBe('not_allowed');
    expect(await outcome(only({ claims: { tid: 't1' } }), {})).toBe('not_allowed');
  });

  it('gives each person the role of the first entry that lets them in', async () => {
    const entries = [{ type: 'login', role: 'staff', who: { domains: ['company.com'] } }, { type: 'login', role: 'member', who: 'anyone' }];
    expect(await outcome(entries, { email: 'a@company.com', email_verified: true })).toBe('staff');
    expect(await outcome(entries, { email: 'a@other.com', email_verified: true })).toBe('member');
  });

  it('applies a change of the settings at once', async () => {
    const m = make([{ type: 'login', role: 'member', who: { domains: ['example.com'] } }]);
    const { token } = await signIn(m);
    expect(await who(m, token)).toBeDefined();
    m.state.auth.authenticators = [{ type: 'login', role: 'member', who: { domains: ['company.com'] } }];
    m.config.reload();
    expect(await who(m, token)).toBeUndefined();
  });

  it('is nobody without `who`, and the operator is told', () => {
    const m = make([{ type: 'login', role: 'member' }, { type: 'login', role: 'member', who: 'anyone', providers: ['githb'] }]);
    expect(m.logins.buttons()).toEqual([]);
    expect(coreRules({ config: m.config, adminTokenSet: true, exposed: false }).map((f) => f.code)).toEqual(expect.arrayContaining(['login_without_who:0', 'login_unknown_provider:1', 'open_role_unrestricted:member']));
    // Nothing that a careless hand writes means "everybody".
    for (const w of [{}, { emails: [] }, { domains: [] }, 'everyone', { claims: {} }, { claims: { email: 'a@b.example' } }]) {
      expect(make([{ type: 'login', role: 'member', who: w }, { type: 'operator_token', role: 'operator' }]).config.get('auth.authenticators'), JSON.stringify(w)).toEqual([{ type: 'operator_token', role: 'operator' }]);
    }
  });

  it('never gives two ways to sign in the same user ids', () => {
    const codes = (entries: Record<string, unknown>[], providers: Record<string, unknown>) => coreRules({ config: make(entries, providers).config, adminTokenSet: true, exposed: false }).filter((f) => f.level === 'error').map((f) => f.code);
    const staff = [{ type: 'login', role: 'staff', who: { domains: ['a.example'] } }];
    expect(codes(staff, { a: provider(), b: provider() })).toEqual([]);
    expect(codes(staff, { a: provider(), b: provider({ user_prefix: 'a-' }) })).toEqual(['login_shared_user_prefix:b']);
    expect(codes([...staff, { type: 'jwt', role: 'staff', issuer: 'i', audience: 'a' }], { jwt: provider() })).toEqual(['login_shared_user_prefix:jwt']);
    expect(Object.keys(make(staff, { telegram: provider(), ok: provider() }).config.get<object>('auth.providers'))).toEqual(['ok']);
  });
});

describe('staying signed in, and signing out', () => {
  it('checks a login token without the database, and refuses it when it ended or was changed', async () => {
    const m = make([{ type: 'login', role: 'member', who: 'anyone' }, { type: 'local', role: 'operator' }]);
    const { token } = await signIn(m);
    const [head = '', mac = ''] = token.slice(3).split('.');
    const body = JSON.parse(Buffer.from(head, 'base64url').toString()) as Record<string, unknown>;
    const forged = `lt_${Buffer.from(JSON.stringify({ ...body, s: '1' })).toString('base64url')}.${mac}`;
    for (const bad of [forged, `lt_${head}.`, `lt_${head}`, 'lt_', `lt_.${mac}`, `${token}x`, `${token}.x`]) {
      expect(await m.auth.authenticate(httpContext({ authorization: `Bearer ${bad}`, host: '127.0.0.1' }, '127.0.0.1')), bad).toBeUndefined();
    }
    expect(await who(make(undefined, undefined, {}, 'another-instance'), token)).toBeUndefined();
    clock.advance(15 * 60_000);
    expect(await who(m, token)).toBeUndefined();
  });

  it('renews, and gives two tabs that ask at once the same answer', async () => {
    const m = make();
    const first = await signIn(m);
    clock.advance(14 * 60_000);
    const both = await Promise.all([m.logins.renew(first.renewalToken), m.logins.renew(first.renewalToken)]);
    expect(both[0]?.renewalToken).toBe(both[1]?.renewalToken);
    expect(both[0]?.renewalToken).not.toBe(first.renewalToken);
    expect(await who(m, both[0]?.token ?? '')).toMatchObject({ userId: 'google-1184' });
    clock.advance(30_000);
    expect(await m.logins.renew(first.renewalToken)).toBeDefined(); // the answer got lost on the way
  });

  it('ends the sign-in when an old renewal token comes back: somebody has a copy', async () => {
    const m = make();
    const first = await signIn(m);
    const second = await m.logins.renew(first.renewalToken);
    const third = await m.logins.renew(second?.renewalToken ?? '');
    clock.advance(61_000);
    expect(await m.logins.renew(second?.renewalToken ?? '')).toBeUndefined();
    expect(await m.logins.renew(third?.renewalToken ?? '')).toBeUndefined();
    expect(await who(m, third?.token ?? '')).toBeUndefined();
    expect(m.audit).toContain('login.renewal_reused');
    const again = await signIn(m);
    expect(await m.logins.renew(again.renewalToken.replace(/\.1\./, '.2.'))).toBeUndefined(); // a number somebody made up
    expect(await m.logins.renew(again.renewalToken)).toBeDefined();
  });

  it('asks the person to sign in again after the days the operator set', async () => {
    const m = make(undefined, undefined, { stay_signed_in_days: 2 });
    let t = await signIn(m);
    for (let i = 0; i < 4; i++) {
      clock.advance(DAY / 2 - 1000);
      t = (await m.logins.renew(t.renewalToken)) ?? t;
    }
    expect(t.expiresAt).toBe(t.signedInUntil);
    clock.advance(5000);
    expect(await m.logins.renew(t.renewalToken)).toBeUndefined();
  });

  it('signs out here, or everywhere, and an open connection notices', async () => {
    const m = make();
    const [a, b, c] = [await signIn(m), await signIn(m), await signIn(m)];
    const open = { openConnection: true };
    clock.advance(20 * 60_000); // longer than a token lives: an open connection stays, a new request needs a new token
    expect(await who(m, a.token)).toBeUndefined();
    expect(await who(m, a.token, open)).toBeDefined();
    expect(await m.logins.signOut(a.renewalToken)).toBe(true);
    expect(await who(m, a.token, open)).toBeUndefined();
    expect(await who(m, b.token, open)).toBeDefined();
    expect(await m.auth.stillAccepted('login:google-1184')).toBe(true);
    // Another server on the same database knows too.
    expect(await who(make(), a.token, open)).toBeUndefined();
    expect(await m.logins.signOut(b.renewalToken, true)).toBe(true);
    expect(await who(m, c.token, open)).toBeUndefined();
    expect(await m.auth.stillAccepted('login:google-1184')).toBe(false);
    expect(await m.auth.stillAccepted('login:ext-1')).toBe(true); // a user of ask_url
    expect(await m.logins.signOut('lr_nonsense')).toBe(false);
  });

  it('forgets a person who is erased, and old sign-ins', async () => {
    const m = make();
    const t = await signIn(m);
    expect(await m.logins.list()).toMatchObject([{ userId: 'google-1184', provider: 'google', email: 'mara@example.com' }]);
    expect(await m.logins.eraseUser('google-1184')).toBe(1);
    expect(await who(m, t.token)).toBeUndefined();
    await signIn(m);
    expect(await m.logins.sweep(clock.now())).toBe(0);
    expect(await m.logins.sweep(clock.now() + 32 * DAY)).toBe(1);
  });
});

describe('other providers', () => {
  it('signs in with GitHub, by the number of the account and the address GitHub has checked', async () => {
    const providers = { github: { kind: 'github', url: google.url, client_id: google.clientId, client_secret: google.clientSecret } };
    const m = make([{ type: 'login', role: 'member', who: { domains: ['example.com'], claims: { login: ['mara-gh'] } } }], providers);
    expect(await who(m, (await signIn(m, 'github')).token)).toMatchObject({ userId: 'github-1184', attributes: { email: 'mara@example.com', provider: 'github' } });
    expect(await errorOf(make([{ type: 'login', role: 'member', who: { domains: ['company.com'] } }], providers), 'github')).toBe('not_allowed'); // the address typed into the profile
    expect(await errorOf(make(undefined, { github: { ...providers.github, client_secret: 'wrong' } }), 'github')).toBe('failed');
    google.cancel = true;
    expect(await errorOf(m, 'github')).toBe('cancelled');
  });

  it('takes a kind of its own from a plugin', async () => {
    const m = make(undefined, { club: { kind: 'club-card', label: 'Club card', shop: 7 } });
    let given: Record<string, unknown> = {};
    m.kinds.add('club-card', (options) => {
      given = options;
      return {
        begin: async (a) => `${google.url}/authorize?${new URLSearchParams({ redirect_uri: a.redirectUri, state: a.state, code_challenge: a.challenge }).toString()}`,
        finish: async (_a, callback) => (callback.searchParams.get('code') ? { subject: 'c-9', claims: {} } : Promise.reject(new LoginFailure('failed', 'no'))),
      };
    }, 'plugin');
    // As the guide shows it: a plain error with a code.
    m.kinds.add('closed-club', () => ({ begin: async (a) => `${google.url}/authorize?${new URLSearchParams({ redirect_uri: a.redirectUri, state: a.state }).toString()}`, finish: async () => Promise.reject(Object.assign(new Error('x'), { code: 'cancelled' })) }), 'plugin');
    m.state.auth.providers = { club: { kind: 'closed-club' } };
    m.config.reload();
    expect(await errorOf(m, 'club')).toBe('cancelled');
    m.state.auth.providers = { club: { kind: 'club-card', label: 'Club card', shop: 7 } };
    m.config.reload();
    expect(m.logins.buttons()).toEqual([{ id: 'club', label: 'Club card' }]);
    expect(await who(m, (await signIn(m, 'club')).token)).toMatchObject({ userId: 'club-c-9' });
    expect(given).toMatchObject({ shop: 7 });
  });
});
