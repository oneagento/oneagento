import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLocalJWKSet, createRemoteJWKSet, decodeProtectedHeader, importSPKI, jwtVerify } from 'jose';
import { Webhook } from 'standardwebhooks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CredentialStore, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, testDsn } from '@oneagento/testkit';
import { IdentityKeys, Outbound, OutboundAuth, OutboundError, checkedAddress, newSignatureSecret } from '../src/index.ts';

const NOW = 1_798_620_000_000;
let db: Db;
let clock: FakeClock;
let store: CredentialStore;
let keys: IdentityKeys;
const servers: Server[] = [];
let secrets: Record<string, string> = {};

const makeKeys = (s = store) => new IdentityKeys({ store: s, issuer: () => 'https://agent.example.com', now: () => clock.now() });
const outbound = (fetchImpl?: typeof fetch) =>
  new Outbound({
    interpolate: (v) => {
      const missing: string[] = [];
      return { value: v.replace(/\$\{secret:(\w+)\}/g, (_m, n: string) => secrets[n] ?? (missing.push(n), '')), missing };
    },
    identity: () => keys, now: () => clock.now(), ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });

interface Seen { method: string; path: string; headers: IncomingMessage['headers']; body: string }
async function serve(answer: (seen: Seen, res: ServerResponse) => void): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const s = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body };
      seen.push(s);
      answer(s, res);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
const code = async (p: Promise<unknown>) => p.then(() => 'no error', (e: unknown) => (e instanceof OutboundError ? e.code : e));

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(NOW);
  store = new CredentialStore(db, () => 'encryption-key', () => clock.now());
  keys = makeKeys();
  secrets = {};
});
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
  await db.destroy();
});

describe('identity tokens', () => {
  const claims = { audience: 'https://tickets.example.com/mcp', subject: 'google-1184', kind: 'jwt', role: 'member', sessionId: 'ses_1', agent: 'orders' };
  const check = async (token: string, audience = claims.audience) =>
    jwtVerify(token, createLocalJWKSet((await keys.jwks()) as Parameters<typeof createLocalJWKSet>[0]), { issuer: 'https://agent.example.com', audience, currentDate: new Date(clock.now()) });

  it('are checked by a common library with the published key', async () => {
    const { payload, protectedHeader } = await check(await keys.mint(claims));
    expect(payload).toMatchObject({ sub: 'google-1184', kind: 'jwt', role: 'member', sid: 'ses_1', act: { sub: 'orders' }, iat: NOW / 1000, exp: NOW / 1000 + 300 });
    expect(protectedHeader.alg).toBe('ES256');
  });

  it('are refused by another system, after five minutes, and when changed', async () => {
    const token = await keys.mint(claims);
    await expect(check(token, 'https://other.example.com/mcp')).rejects.toThrow(/aud/);
    const [h, p, s] = token.split('.') as [string, string, string];
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), sub: 'google-1' })).toString('base64url');
    await expect(check(`${h}.${forged}.${s}`)).rejects.toThrow(/signature/);
    await clock.advance(301_000);
    await expect(check(token)).rejects.toThrow(/exp/);
  });

  it('do not let extra claims set or replace who it is about', async () => {
    const { payload } = await check(await keys.mint({ audience: claims.audience, subject: 'visitor-1', kind: 'visitor', extra: { email: 'mara@example.com', sub: 'owner', role: 'operator', kind: 'operator', iss: 'x' } }));
    expect(payload).toMatchObject({ sub: 'visitor-1', kind: 'visitor', email: 'mara@example.com', iss: 'https://agent.example.com' });
    expect(payload.role).toBeUndefined();
  });

  it('publish nothing private, and asking never makes a key', async () => {
    expect(await keys.jwks()).toEqual({ keys: [] });
    expect(await store.names('identity_key')).toEqual([]);
    await keys.mint(claims);
    const { keys: [key] } = await keys.jwks();
    expect(Object.keys(key ?? {}).sort()).toEqual(['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y']);
    const row = await db.selectFrom('credentials').selectAll().executeTakeFirstOrThrow();
    expect(JSON.stringify(row)).not.toContain(key?.x ?? 'none');
  });

  it('are the same key for processes that start together', async () => {
    const others = Array.from({ length: 5 }, () => makeKeys(new CredentialStore(db, () => 'encryption-key', () => clock.now())));
    const kids = await Promise.all(others.map(async (k) => decodeProtectedHeader(await k.mint(claims)).kid));
    expect(new Set(kids).size).toBe(1);
  });

  it('follow a change of the key, with the one before published for a day', async () => {
    const running = makeKeys();
    const before = await running.mint(claims);
    const { kid } = await keys.rotate();
    await check(before);
    await clock.advance(31_000);
    expect(decodeProtectedHeader(await running.mint(claims)).kid).toBe(kid);
    expect((await keys.jwks()).keys).toHaveLength(2);
    await clock.advance(86_400_001);
    expect((await keys.jwks()).keys.map((k) => k.kid)).toEqual([kid]);
  });

  it('say what to do when the key cannot be read any more', async () => {
    await keys.mint(claims);
    const other = makeKeys(new CredentialStore(db, () => 'another-key', () => clock.now()));
    await expect(other.mint(claims)).rejects.toThrow(/rotate-key/);
    await other.rotate();
    await expect(other.mint(claims)).resolves.toBeTruthy();
  });

  it('can be checked with the key copied by hand', async () => {
    const { pem } = await keys.publicKey();
    await expect(jwtVerify(await keys.mint(claims), await importSPKI(pem, 'ES256'), { currentDate: new Date(clock.now()) })).resolves.toBeTruthy();
  });
});

describe('signed requests', () => {
  const send = async (auth: Record<string, unknown>, body = '{"text":"Où est ma commande ?"}') => {
    const s = await serve((_s, res) => res.end('{}'));
    await outbound().post({ url: `${s.url}/check`, auth: OutboundAuth.parse(auth), id: 'msg_1', body, timeoutMs: 2000 });
    return s.seen[0] as Seen;
  };
  const verify = (secret: string, seen: Seen, body = seen.body) => new Webhook(secret).verify(body, seen.headers as Record<string, string>);

  it('are accepted by the official library, and a changed text is not', async () => {
    clock = new FakeClock(Date.now());
    secrets.HOOK = newSignatureSecret();
    const seen = await send({ mode: 'signature', secret: '${secret:HOOK}' });
    expect(verify(secrets.HOOK, seen)).toEqual({ text: 'Où est ma commande ?' });
    expect(() => verify(secrets.HOOK as string, seen, '{"text":"x"}')).toThrow();
    expect(() => verify(newSignatureSecret(), seen)).toThrow();
    expect(JSON.stringify(seen)).not.toContain(secrets.HOOK.slice(6));
  });

  it('are refused by the library when they are old', async () => {
    clock = new FakeClock(Date.now() - 600_000);
    secrets.HOOK = newSignatureSecret();
    const seen = await send({ mode: 'signature', secret: '${secret:HOOK}' });
    expect(() => verify(secrets.HOOK as string, seen)).toThrow(/old/);
  });

  it('fit the old and the new secret while one is replaced', async () => {
    clock = new FakeClock(Date.now());
    Object.assign(secrets, { NEW: newSignatureSecret(), OLD: newSignatureSecret() });
    const seen = await send({ mode: 'signature', secret: '${secret:NEW}', previous_secret: '${secret:OLD}' });
    for (const s of ['NEW', 'OLD']) expect(verify(secrets[s] as string, seen)).toBeTruthy();
  });

  it('are not sent with a secret the other side would read differently', async () => {
    for (const weak of ['hunter2', 'my secret word', 'c2hvcnQ=']) {
      secrets.HOOK = weak;
      expect(await code(send({ mode: 'signature', secret: '${secret:HOOK}' }))).toBe('settings');
    }
  });
});

describe('other ways to prove who is calling', () => {
  it('sends a fixed key in the header of choice', async () => {
    secrets.KEY = 'k-123';
    const s = await serve((_s, res) => res.end('ok'));
    expect(await outbound().post({ url: s.url, auth: OutboundAuth.parse({ mode: 'header', name: 'X-Api-Key', value: '${secret:KEY}' }), id: 'm', body: '{}', timeoutMs: 2000 })).toEqual({ status: 200, ok: true, text: 'ok' });
    expect(s.seen[0]?.headers['x-api-key']).toBe('k-123');
  });

  it('sends a token of its own that the receiver checks over the network', async () => {
    clock = new FakeClock(Date.now());
    const jwks = await serve((_s, res) => void keys.jwks().then((k) => res.setHeader('content-type', 'application/json').end(JSON.stringify(k))));
    const s = await serve((_s, res) => res.end('{}'));
    await outbound().post({ url: `${s.url}/check?x=1`, auth: OutboundAuth.parse({ mode: 'identity' }), id: 'm', body: '{}', timeoutMs: 2000 });
    const token = String(s.seen[0]?.headers.authorization).slice(7);
    const { payload } = await jwtVerify(token, createRemoteJWKSet(new URL(jwks.url)), { audience: `${s.url}/check`, issuer: 'https://agent.example.com' });
    expect(payload).toMatchObject({ sub: 'agent', kind: 'agent' });
  });

  const login = (over: Record<string, unknown> = {}) => {
    let n = 0;
    return serve((_s, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ access_token: `t${++n}`, expires_in: 3600, ...over })));
  };
  const client = (url: string, over: Record<string, unknown> = {}) => OutboundAuth.parse({ mode: 'oauth_client', token_url: `${url}/token`, client_id: 'agento', client_secret: '${secret:CS}', scope: 'messages:check', ...over });

  it('gets a token from the login server once and keeps it until shortly before it ends', async () => {
    secrets.CS = 'p@ss:w/ord';
    const [ls, s] = [await login(), await serve((_s, res) => res.end('{}'))];
    const out = outbound();
    const go = () => out.post({ url: s.url, auth: client(ls.url), id: 'm', body: '{}', timeoutMs: 2000 });
    await Promise.all([go(), go(), go()]);
    expect(ls.seen).toHaveLength(1);
    expect(new URLSearchParams(ls.seen[0]?.body)).toEqual(new URLSearchParams({ grant_type: 'client_credentials', scope: 'messages:check' }));
    expect(Buffer.from(String(ls.seen[0]?.headers.authorization).slice(6), 'base64').toString()).toBe('agento:p%40ss%3Aw%2Ford');
    expect(s.seen.map((x) => x.headers.authorization)).toEqual(['Bearer t1', 'Bearer t1', 'Bearer t1']);
    await clock.advance(3_545_000);
    await go();
    expect(s.seen.at(-1)?.headers.authorization).toBe('Bearer t2');
  });

  it('asks once more when a kept token is refused, and only once', async () => {
    secrets.CS = 'x';
    const [ls, s] = [await login(), await serve((q, res) => { res.statusCode = q.headers.authorization === 'Bearer t1' ? 401 : 200; res.end('{}'); })];
    expect((await outbound().post({ url: s.url, auth: client(ls.url), id: 'm', body: '{}', timeoutMs: 2000 })).status).toBe(200);
    const never = await serve((_q, res) => { res.statusCode = 401; res.end(); });
    expect((await outbound().post({ url: never.url, auth: client(ls.url, { client_auth: 'post' }), id: 'm', body: '{}', timeoutMs: 2000 })).status).toBe(401);
    expect(never.seen).toHaveLength(2);
    expect(new URLSearchParams(ls.seen.at(-1)?.body).get('client_secret')).toBe('x');
    expect(ls.seen.at(-1)?.headers.authorization).toBeUndefined();
  });

  it('says that the sign-in failed, without the secret', async () => {
    secrets.CS = 'very-secret-value';
    const ls = await serve((_s, res) => { res.statusCode = 401; res.end('{"error":"invalid_client","error_description":"very-secret-value"}'); });
    const err: unknown = await outbound().post({ url: ls.url, auth: client(ls.url), id: 'm', body: '{}', timeoutMs: 2000 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'sign_in', message: 'the login server gave no token: HTTP 401 (invalid_client)' });
  });
});

describe('what is called', () => {
  const none = OutboundAuth.parse({ mode: 'none' });

  it('has to be https, except on this computer', () => {
    for (const ok of ['https://api.example.com/x', 'http://127.0.0.1:9/x', 'http://localhost:9', 'http://[::1]:9']) expect(checkedAddress(ok).href).toContain(new URL(ok).host);
    for (const [bad, why] of [['http://api.example.com', 'insecure'], ['http://192.168.1.4', 'insecure'], ['http://localhost.example.com', 'insecure'], ['http://127.0.0.1.example.com', 'insecure'], ['https://a:b@example.com', 'settings'], ['ftp://example.com', 'settings'], ['nonsense', 'settings']] as const) {
      expect(() => checkedAddress(bad), bad).toThrow(expect.objectContaining({ code: why }));
    }
  });

  it('must be this computer when nothing proves who is calling', async () => {
    expect(await code(outbound(() => Promise.reject(new Error('was called'))).post({ url: 'https://api.example.com', auth: none, id: 'm', body: '{}', timeoutMs: 1000 }))).toBe('insecure');
  });

  it('gets no proof of who we are through a redirect', async () => {
    const target = await serve((_s, res) => res.end('{}'));
    const s = await serve((_s, res) => { res.statusCode = 307; res.setHeader('location', target.url); res.end(); });
    secrets.KEY = 'k';
    expect(await code(outbound().post({ url: s.url, auth: OutboundAuth.parse({ mode: 'header', name: 'X-Api-Key', value: '${secret:KEY}' }), id: 'm', body: '{}', timeoutMs: 2000 }))).toBe('redirect');
    expect(target.seen).toEqual([]);
  });

  it('cannot hold us up or fill the memory', async () => {
    const hangs = await serve(() => undefined);
    expect(await code(outbound().post({ url: hangs.url, auth: none, id: 'm', body: '{}', timeoutMs: 100 }))).toBe('timeout');
    const slow = await serve((_s, res) => void res.write('{'));
    expect(await code(outbound().post({ url: slow.url, auth: none, id: 'm', body: '{}', timeoutMs: 100 }))).toBe('timeout');
    const big = await serve((_s, res) => res.end('x'.repeat(300 * 1024)));
    expect(await code(outbound().post({ url: big.url, auth: none, id: 'm', body: '{}', timeoutMs: 2000 }))).toBe('too_large');
    expect(await code(outbound().post({ url: 'http://127.0.0.1:1', auth: none, id: 'm', body: '{}', timeoutMs: 2000 }))).toBe('network');
  });

  it('is not called while a secret is missing', async () => {
    const err: unknown = await outbound(() => Promise.reject(new Error('was called'))).post({ url: 'https://api.example.com', auth: OutboundAuth.parse({ mode: 'header', name: 'X-Key', value: '${secret:NOPE}' }), id: 'm', body: '{}', timeoutMs: 1000 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'settings', message: 'missing secret(s): NOPE' });
  });
});

describe('the auth block', () => {
  it('names what is missing', () => {
    const problems = (v: unknown) => OutboundAuth.safeParse(v).error?.issues.map((i) => i.path.join('.') || i.message) ?? [];
    expect(problems({ mode: 'signature' })).toEqual(['secret']);
    expect(problems({ mode: 'header' })).toEqual(['name', 'value']);
    expect(problems({ mode: 'oauth_client' })).toEqual(['token_url', 'client_id', 'client_secret']);
    expect(problems({ mode: 'header', name: 'webhook-id', value: 'x' })).toEqual(['name']);
    expect(problems({ mode: 'header', name: 'X: y', value: 'x' })).toEqual(['name']);
    expect(problems({ mode: 'identity' })).toEqual([]);
    expect(problems({})).toEqual(['mode']);
    expect(problems({ mode: 'none', secrte: 'x' })).toHaveLength(1);
  });
});
