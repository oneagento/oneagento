import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConfigService, MemoryOverlayStore, SchemaRegistry, registerCoreSchema } from '@oneagento/config';
import { MemoryRateLimiter, Registry, memoryLogger } from '@oneagento/kernel';
import { FakeApiGateway, FakeClock } from '@oneagento/testkit';
import { AskUrlOptions, AuthService, BUILTIN_AUTHENTICATORS, Outbound, SignInUnavailable, coreRules, httpContext, registerAuthSchema, registerSecuritySchema } from '../src/index.ts';
import type { AuthContext, AuthenticatorFactory, AuthServices } from '../src/index.ts';

const ADMIN = 'an-admin-token-without-a-prefix';
interface Seen { method: string; headers: IncomingHttpHeaders; body: string }
const servers: Server[] = [];
let seen: Seen[] = [];
let clock: FakeClock;

/** A company's user service: knows `mara` and `ben`, refuses everything else, unless a test says otherwise. */
const known = (s: Seen, res: ServerResponse) => {
  const token = (s.headers.authorization ?? '').replace('Bearer ', '');
  if (token === 'tok-mara') return res.end(JSON.stringify({ id: 1184, email: 'mara@example.com', groups: ['staff', 'vip'], account: { name: 'Mara' } }));
  if (token === 'tok-ben') return res.end(JSON.stringify({ id: 'ben', groups: [] }));
  return res.writeHead(401).end('{}');
};
async function service(answer: (s: Seen, res: ServerResponse) => unknown = known): Promise<string> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const s = { method: req.method ?? '', headers: req.headers, body };
      seen.push(s);
      answer(s, res);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/me`;
}

function make(entries: Record<string, unknown>[]) {
  const registry = new SchemaRegistry();
  registerCoreSchema(registry);
  registerAuthSchema(registry);
  registerSecuritySchema(registry);
  const text = `auth: ${JSON.stringify({ authenticators: entries, roles: { member: { scopes: ['chat'] }, vip_member: { scopes: ['chat'] } } })}`;
  const config = new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text, source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
  const authenticators = new Registry<AuthenticatorFactory>('authenticator');
  for (const [name, f] of Object.entries(BUILTIN_AUTHENTICATORS)) authenticators.add(name, f, 'auth');
  const log = memoryLogger();
  const services: AuthServices = {
    clock, adminToken: () => ADMIN, apiKeys: () => undefined, visitorSecret: () => 'x'.repeat(64), pairing: () => undefined, resolveSecret: (v) => v, platformUser: async () => undefined,
    logins: () => undefined, outbound: () => new Outbound({ interpolate: (v) => ({ value: v, missing: [] }), identity: () => undefined, now: () => clock.now() }),
    limiter: new MemoryRateLimiter(),
  };
  const rejected: AuthContext[] = [];
  return { auth: new AuthService({ config, authenticators, services, logger: log.logger, onRejected: (c) => rejected.push(c) }), authenticators, config, log, rejected };
}
const http = (headers: Record<string, string>, host = '203.0.113.9') => httpContext(headers, host);
const as = (token: string, host?: string) => http({ authorization: `Bearer ${token}` }, host);
const problem = (p: Promise<unknown>) => p.then((v) => v ?? 'nobody', (e: unknown) => (e instanceof SignInUnavailable ? e.reason : e));

beforeEach(() => {
  clock = new FakeClock(1_798_620_000_000);
  seen = [];
});
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

describe('ask_url', () => {
  it('asks the user service who a token belongs to', async () => {
    const { auth } = make([{ type: 'ask_url', role: 'member', url: await service(), user_prefix: 'shop-', roles_field: 'groups', role_map: { vip: 'vip_member' }, attributes: { email: 'email', name: 'account.name' } }]);
    expect(await auth.authenticate(as('tok-mara'))).toMatchObject({ kind: 'login', id: 'login:shop-1184', userId: 'shop-1184', role: 'vip_member', trust: 'untrusted', attributes: { email: 'mara@example.com', name: 'Mara' } });
    expect(await auth.authenticate(as('tok-ben'))).toMatchObject({ userId: 'shop-ben', role: 'member' });
    expect(await auth.authenticate(as('tok-nobody'))).toBeUndefined();
    expect(await auth.authenticate(http({}))).toBeUndefined();
    expect(seen).toHaveLength(3);
    expect(seen[0]).toMatchObject({ method: 'GET', headers: { authorization: 'Bearer tok-mara' }, body: '' });
  });

  it('takes the token from the header the page uses, and hands it on in the one the service wants', async () => {
    const url = await service((s, res) => (s.headers['x-session'] === 'tok-mara' && s.headers['x-api-key'] === 'ours' ? res.end('{"data":{"user":{"id":"m1"}}}') : res.writeHead(401).end()));
    const { auth } = make([{ type: 'ask_url', role: 'member', url, header: 'X-Shop-Token', send_header: 'X-Session', user_id: 'data.user.id', auth: { mode: 'header', name: 'X-Api-Key', value: 'ours' } }]);
    expect(await auth.authenticate(http({ 'x-shop-token': 'tok-mara' }))).toMatchObject({ userId: 'ext-m1' });
    expect(await auth.authenticate(as('tok-mara'))).toBeUndefined(); // the wrong place over HTTP
    expect(seen).toHaveLength(1);
    // A browser can only send it in the first message of a WebSocket, which arrives as a bearer token.
    expect(await auth.authenticate(httpContext({ authorization: 'Bearer tok-mara' }, '203.0.113.9', 'ws'))).toMatchObject({ userId: 'ext-m1' });
  });

  it('remembers a good answer for a while, and asks once for requests that arrive together', async () => {
    const { auth } = make([{ type: 'ask_url', role: 'member', url: await service(), cache_seconds: 60 }]);
    await Promise.all(Array.from({ length: 10 }, () => auth.authenticate(as('tok-mara'))));
    expect(seen).toHaveLength(1);
    clock.advance(59_000);
    await auth.authenticate(as('tok-mara'));
    expect(seen).toHaveLength(1);
    clock.advance(2000);
    await auth.authenticate(as('tok-mara'));
    expect(seen).toHaveLength(2);
    // Another person's token never gets the answer of the first.
    expect(await auth.authenticate(as('tok-ben'))).toMatchObject({ userId: 'ext-ben' });
  });

  it('never shows the service a credential of our own, wherever it stands in the list', async () => {
    const { auth } = make([{ type: 'ask_url', role: 'member', url: await service() }, { type: 'operator_token', role: 'operator' }]);
    expect(await auth.authenticate(as(ADMIN))).toMatchObject({ kind: 'operator' });
    for (const t of ['agt_old', 'ak_1.x', 'vt_1.2.3', 'dvt_1', 'lt_1', 'lr_1']) expect(await auth.authenticate(as(t))).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it('says "cannot tell" while the service gives no usable answer, and keeps nothing of it', async () => {
    let answer: (s: Seen, res: ServerResponse) => unknown = (_s, res) => res.writeHead(500).end();
    const { auth, rejected } = make([{ type: 'ask_url', role: 'member', url: await service((s, res) => answer(s, res)), timeout_seconds: 0.5 }]);
    expect(await problem(auth.authenticate(as('tok-mara')))).toBe('unavailable');
    for (const broken of ['not json', '[1]', '<html>']) {
      answer = (_s, res) => res.end(broken);
      expect(await problem(auth.authenticate(as('tok-mara')))).toBe('unavailable');
    }
    answer = (_s, res) => res.writeHead(302, { location: 'https://elsewhere.example/' }).end();
    expect(await problem(auth.authenticate(as('tok-mara')))).toBe('unavailable');
    answer = () => undefined; // hangs
    expect(await problem(auth.authenticate(as('tok-mara')))).toBe('unavailable');
    expect(rejected).toEqual([]);
    answer = known;
    expect(await auth.authenticate(as('tok-mara'))).toMatchObject({ userId: 'ext-1184' });
    expect(await problem(make([{ type: 'ask_url', role: 'member', url: 'http://127.0.0.1:9/me' }]).auth.authenticate(as('tok-mara')))).toBe('unavailable');
  });

  it('lets another type of the list recognise the caller while the service is down', async () => {
    const { auth } = make([{ type: 'ask_url', role: 'member', url: 'http://127.0.0.1:9/me', header: 'x-shop-token' }, { type: 'operator_token', role: 'operator' }]);
    expect(await auth.authenticate(http({ 'x-shop-token': 'tok-mara', authorization: `Bearer ${ADMIN}` }))).toMatchObject({ kind: 'operator' });
  });

  it('refuses an answer without a usable user id, and tells the operator which field it looked in', async () => {
    let body = '{}';
    const { auth, log } = make([{ type: 'ask_url', role: 'member', url: await service((_s, res) => res.end(body)), user_id: 'user.id' }]);
    let n = 0;
    for (const id of [undefined, null, '', 'two words', 'a\u0000b', 'x'.repeat(201), 1.5, {}, true]) {
      body = JSON.stringify({ user: { id } });
      expect(await auth.authenticate(as(`tok-${n++}`))).toBeUndefined();
    }
    const lines = JSON.stringify(log.records);
    expect(lines).toContain("'user.id'");
    expect(lines).not.toContain('tok-');
  });

  it('stops asking for an address that sends one wrong token after another', async () => {
    const { auth } = make([{ type: 'ask_url', role: 'member', url: await service(), max_refused_per_minute: 3 }]);
    await auth.authenticate(as('tok-mara'));
    for (let i = 0; i < 3; i++) expect(await auth.authenticate(as(`wrong-${i}`))).toBeUndefined();
    expect(await problem(auth.authenticate(as('wrong-4')))).toBe('too_many');
    expect(seen).toHaveLength(4);
    expect(await auth.authenticate(as('tok-mara'))).toMatchObject({ userId: 'ext-1184' }); // known already
    expect(await auth.authenticate(as('tok-ben', '203.0.113.10'))).toMatchObject({ userId: 'ext-ben' }); // somebody else
    clock.advance(61_000);
    expect(await auth.authenticate(as('tok-ben'))).toMatchObject({ userId: 'ext-ben' });
  });

  it('counts one wrong token that is repeated only once', async () => {
    const { auth } = make([{ type: 'ask_url', role: 'member', url: await service(), max_refused_per_minute: 2 }]);
    for (let i = 0; i < 20; i++) expect(await auth.authenticate(as('stale'))).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(await auth.authenticate(as('tok-mara'))).toMatchObject({ userId: 'ext-1184' });
  });

  it('speaks token introspection, where 401 is about us and not about the user', async () => {
    let status = 200;
    const url = await service((s, res) => res.writeHead(status).end(JSON.stringify(new URLSearchParams(s.body).get('token') === 'tok-mara' ? { active: true, sub: 'mara', scope: 'read vip' } : { active: false })));
    const { auth, log } = make([{ type: 'ask_url', role: 'member', style: 'introspection', url, roles_field: 'scope', role_map: { vip: 'vip_member' }, auth: { mode: 'basic', client_id: 'agento', client_secret: 's3cret:+' } }]);
    expect(await auth.authenticate(as('tok-mara'))).toMatchObject({ userId: 'ext-mara', role: 'vip_member' });
    expect(seen[0]).toMatchObject({ method: 'POST', body: 'token=tok-mara', headers: { authorization: `Basic ${Buffer.from('agento:s3cret%3A%2B').toString('base64')}` } });
    expect(await auth.authenticate(as('other'))).toBeUndefined();
    status = 401;
    expect(await problem(auth.authenticate(as('third')))).toBe('unavailable');
    expect(JSON.stringify(log.records)).toContain('does not accept `auth`');
  });

  it('refuses tokens no header could carry, without asking', async () => {
    const { auth } = make([{ type: 'ask_url', role: 'member', url: await service() }]);
    const ws = (token: string): AuthContext => ({ transport: 'ws', headers: {}, credentials: { token }, clientHost: '203.0.113.9' });
    expect(await auth.authenticate(ws('a\r\nx-admin: 1'))).toBeUndefined();
    expect(await auth.authenticate(ws('x'.repeat(9000)))).toBeUndefined();
    expect(seen).toEqual([]);
    expect(await auth.authenticate(ws('tok-mara'))).toMatchObject({ userId: 'ext-1184' });
  });

  it('refuses settings that cannot work or would be unsafe, and leaves the whole entry out', () => {
    const wrong = (o: Record<string, unknown>) => AskUrlOptions.safeParse({ url: 'https://users.example.com/me', ...o }).error?.issues.map((i) => i.path.join('.')) ?? [];
    expect(wrong({})).toEqual([]);
    expect(wrong({ url: 'http://users.example.com/me' })).toEqual(['url']);
    expect(wrong({ header: 'Cookie' })).toEqual(['header']);
    expect(wrong({ user_prefix: 'key-' })).toEqual(['user_prefix']);
    expect(wrong({ user_prefix: '' })).toEqual(['user_prefix']);
    expect(wrong({ style: 'introspection' })).toEqual(['auth']);
    expect(wrong({ auth: { mode: 'identity' } })).toEqual(['send_header']);
    expect(wrong({ auth: { mode: 'identity' }, send_header: 'x-user-token' })).toEqual([]);
    expect(wrong({ role_mapp: {} })).toHaveLength(1);
    const { config } = make([{ type: 'operator_token', role: 'operator' }, { type: 'ask_url', role: 'member', url: 'http://users.example.com/me' }]);
    expect(config.get('auth.authenticators')).toEqual([{ type: 'operator_token', role: 'operator' }]);
  });

  it('must not share its user ids with another outside sign-in', () => {
    const codes = (entries: Record<string, unknown>[]) => coreRules({ config: make(entries).config, adminTokenSet: true, exposed: false }).filter((f) => f.level === 'error').map((f) => f.code);
    const one = { type: 'ask_url', role: 'member', url: 'https://a.example.com/me' };
    expect(codes([one, { ...one, url: 'https://b.example.com/me' }])).toEqual(['jwt_shared_user_prefix:1']);
    expect(codes([one, { ...one, url: 'https://b.example.com/me', user_prefix: 'b-' }])).toEqual([]);
    expect(codes([{ ...one, user_prefix: 'jwt-' }, { type: 'jwt', role: 'member', issuer: 'i', audience: 'a' }])).toEqual(['jwt_shared_user_prefix:1']);
  });
});

describe('a signed token in a header of its own', () => {
  const gateway = new FakeApiGateway();
  const entry = { type: 'jwt', role: 'member', header: 'X-Gateway-User', issuer: gateway.issuer, user_claim: 'https://example.com/enduser' };
  const here = (headers: Record<string, string>) => http({ host: '127.0.0.1:14014', ...headers }, '127.0.0.1');
  const mara = { 'https://example.com/enduser': 'mara' };
  beforeAll(() => gateway.start('http://127.0.0.1:9'));
  afterAll(() => gateway.stop());

  it('is read there and nowhere else, with or without "Bearer"', async () => {
    const { auth } = make([{ ...entry, jwks_url: `${gateway.url}/jwks` }]);
    const token = gateway.sign(mara);
    for (const value of [token, `Bearer ${token}`]) expect(await auth.authenticate(http({ 'x-gateway-user': value }))).toMatchObject({ kind: 'jwt', userId: 'jwt-mara', role: 'member', trust: 'untrusted' });
    expect(await auth.authenticate(as(token))).toBeUndefined();
    // The gateway may leave its own token in the usual place.
    expect(await auth.authenticate(http({ authorization: 'Bearer of-the-gateway', 'x-gateway-user': token }))).toMatchObject({ userId: 'jwt-mara' });
    // Two of them: somebody added one, and nobody can say which is genuine.
    expect(await auth.authenticate(http({ 'x-gateway-user': `${token}, ${token}` }))).toBeUndefined();
  });

  it('never makes the owner of a caller on this computer whose token is not good, and says why', async () => {
    const { auth, log, rejected } = make([{ type: 'local', role: 'operator' }, { ...entry, jwks_url: `${gateway.url}/jwks`, audience: 'support' }]);
    const why = async (token: string) => {
      await clock.advance(61_000);
      log.records.length = 0;
      expect(await auth.authenticate(here({ 'x-gateway-user': token }))).toBeUndefined();
      return JSON.stringify(log.records);
    };
    expect(await auth.authenticate(here({ 'x-gateway-user': gateway.sign({ ...mara, aud: 'support' }) }))).toMatchObject({ kind: 'jwt' });
    expect(await why(gateway.sign({ ...mara, aud: 'other' }))).toContain('x-gateway-user: the token is not good: unexpected \\"aud\\"');
    expect(await why(gateway.sign({ sub: 'mara', aud: 'support' }))).toContain("no user in 'https://example.com/enduser' (setting: user_claim); it has iss, exp, sub, aud");
    expect(await why('mara')).toContain('not a signed token');
    // Some gateways write standard base64 unless told otherwise.
    const [head = '', body = '', sig = ''] = gateway.sign({ ...mara, aud: 'support' }).split('.');
    expect(await why([head, body, Buffer.from(sig, 'base64url').toString('base64')].join('.'))).toContain('base64url');
    // A token that ran out happens every day: no word in the log.
    expect(await why(gateway.sign({ ...mara, aud: 'support' }, -60))).toBe('[]');
    expect(rejected).toHaveLength(5);
  });

  it('finds the role in a list or in one text', async () => {
    const { auth } = make([{ ...entry, jwks_url: `${gateway.url}/jwks`, roles_claim: 'groups', role_map: { vip: 'vip_member' } }]);
    const role = async (groups: unknown) => (await auth.authenticate(http({ 'x-gateway-user': gateway.sign({ ...mara, groups }) })))?.role;
    for (const groups of [['staff', 'vip'], 'vip', 'staff,vip', 'staff vip']) expect(await role(groups)).toBe('vip_member');
    for (const groups of [undefined, [], 'vipers', 'toString', 7, { vip: true }]) expect(await role(groups)).toBe('member');
  });

  it('reports a header that cannot work, and trust in this computer next to a gateway', () => {
    const issues = (header: unknown) => make([{ ...entry, header }]).config.issues().filter((i) => i.severity === 'error').length;
    expect([issues('X-JWT-Assertion'), issues('cookie'), issues('two words'), issues(7)]).toEqual([0, 1, 1, 1]);
    const codes = (entries: Record<string, unknown>[]) => coreRules({ config: make(entries).config, adminTokenSet: true, exposed: false }).map((f) => f.code);
    expect(codes([entry, { type: 'local', role: 'operator' }])).toContain('local_trust_behind_gateway');
    expect(codes([entry])).not.toContain('local_trust_behind_gateway');
    expect(codes([{ ...entry, header: 'Authorization' }, { type: 'local', role: 'operator' }])).not.toContain('local_trust_behind_gateway');
  });
});

describe('the list of sign-ins', () => {
  const here = (headers: Record<string, string>) => http({ host: '127.0.0.1:14014', ...headers }, '127.0.0.1');

  it('never makes a refused credential the owner of this computer, wherever `local` stands', async () => {
    const url = await service();
    for (const order of [0, 1]) {
      const entries: Record<string, unknown>[] = [{ type: 'ask_url', role: 'member', url, header: 'x-shop-token' }, { type: 'operator_token', role: 'operator' }];
      entries.splice(order * 2, 0, { type: 'local', role: 'operator' });
      const { auth } = make(entries);
      expect(await auth.authenticate(here({}))).toMatchObject({ kind: 'local' });
      expect(await auth.authenticate(here({ 'x-shop-token': 'expired' }))).toBeUndefined();
      expect(await auth.authenticate(here({ 'x-shop-token': 'tok-ben' }))).toMatchObject({ kind: 'login' });
      for (const headers of [{ authorization: 'Bearer expired' }, { 'x-api-key': 'ak_1.x' }, { 'x-admin-token': 'old' }] as Record<string, string>[]) expect(await auth.authenticate(here(headers))).toBeUndefined();
      expect(await auth.authenticate({ ...here({}), transport: 'ws', credentials: { device: 'dvt_old' } })).toBeUndefined();
    }
    const down = make([{ type: 'local', role: 'operator' }, { type: 'ask_url', role: 'member', url: 'http://127.0.0.1:9/me', header: 'x-shop-token' }]);
    expect(await problem(down.auth.authenticate(here({ 'x-shop-token': 'tok-mara' })))).toBe('unavailable');
  });

  it('takes the same answers from a plugin that brings nothing of ours', async () => {
    const { auth, authenticators, log } = make([{ type: 'theirs', role: 'member' }, { type: 'local', role: 'operator' }]);
    let answer: () => unknown = () => ({ refused: true });
    authenticators.add('theirs', () => ({ authenticate: () => answer() as undefined }), 'plugin');
    expect(await auth.authenticate(here({}))).toBeUndefined();
    answer = () => { throw Object.assign(new Error('down'), { code: 'sign_in_unavailable' }); };
    await expect(auth.authenticate(here({}))).rejects.toMatchObject({ code: 'sign_in_unavailable' });
    // Broken without a word about the caller: skipped for those who presented nothing, "cannot tell" for the others.
    answer = () => { throw new Error('bug'); };
    expect(await auth.authenticate(here({}))).toMatchObject({ kind: 'local' });
    expect(await problem(auth.authenticate(as('something')))).toBe('unavailable');
    const before = log.records.length;
    for (let i = 0; i < 50; i++) await problem(auth.authenticate(as('something')));
    expect(log.records.length).toBe(before); // once a minute is enough
  });

  it('cannot tell either while the keys of an identity provider are out of reach', async () => {
    const jwt = { type: 'jwt', role: 'member', jwks_url: 'http://127.0.0.1:9/jwks.json', issuer: 'i', audience: 'a' };
    const token = `${Buffer.from('{"alg":"ES256","kid":"k"}').toString('base64url')}.${Buffer.from('{"sub":"x"}').toString('base64url')}.AAAA`;
    expect(await problem(make([jwt]).auth.authenticate(as(token)))).toBe('unavailable');
    const empty = await service((_s, res) => res.end('{"keys":[]}'));
    expect(await problem(make([{ ...jwt, jwks_url: empty }]).auth.authenticate(as(token)))).toBe('nobody');
  });
});
