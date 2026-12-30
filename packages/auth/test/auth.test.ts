import { createServer } from 'node:http';
import { SignJWT, exportJWK, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigService, MemoryOverlayStore, MemorySecretStore, SchemaRegistry, SecretResolver, registerCoreSchema } from '@oneagento/config';
import { hasScope } from '@oneagento/contracts';
import { Diagnostics, MemoryRateLimiter, Registry, silentLogger } from '@oneagento/kernel';
import { migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, rateLimiterConformance, testDsn } from '@oneagento/testkit';
import {
  ApiKeyStore, AuthService, POSTURE_RULES, PostureService, coreRules, registerSecuritySchema, BUILTIN_AUTHENTICATORS, PairingError, PairingService, Outbound, newPairingCode, channelConfigured, channelContext, httpContext, mintVisitorToken, registerAuthSchema, verifyVisitorToken,
} from '../src/index.ts';
import type { AuthContext, AuthenticatorFactory, PostureRule } from '../src/index.ts';

const ADMIN = 'agt_admin-token-for-tests';
const VISITOR_SECRET = 'a'.repeat(64);
let db: Db;
let keys: ApiKeyStore;
let clock: FakeClock;
let rejected: AuthContext[];
let pairing: PairingService;
let pairingOn = true;

function make(yaml: string, opts: { adminToken?: string | undefined } = { adminToken: ADMIN }) {
  const registry = new SchemaRegistry();
  registerCoreSchema(registry);
  registerAuthSchema(registry);
  registerSecuritySchema(registry);
  const secrets = new SecretResolver([new MemorySecretStore({ JWT_SECRET: 'jwt-shared-secret-0123456789abcdef' })]);
  const state = { yaml };
  const config = new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text: state.yaml, source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
  const authenticators = new Registry<AuthenticatorFactory>('authenticator');
  for (const [name, f] of Object.entries(BUILTIN_AUTHENTICATORS)) authenticators.add(name, f, 'auth');
  const auth = new AuthService({
    config, authenticators, logger: silentLogger, onRejected: (c) => rejected.push(c),
    services: {
      clock, adminToken: () => opts.adminToken, apiKeys: () => keys, visitorSecret: () => VISITOR_SECRET, pairing: () => (pairingOn ? pairing : undefined),
      resolveSecret: (v) => { const r = secrets.resolve(v); return r?.ok ? r.value : undefined; },
      platformUser: async (_c, ref) => (ref === '42' ? 'linked-user' : undefined),
      logins: () => undefined, outbound: () => new Outbound({ interpolate: (v) => ({ value: v, missing: [] }), identity: () => undefined, now: () => clock.now() }),
      limiter: new MemoryRateLimiter(),
    },
  });
  return { auth, config, state, authenticators };
}

const http = (headers: Record<string, string> = {}, host = '203.0.113.9') => httpContext(headers, host);

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(1_700_000_000_000);
  keys = new ApiKeyStore(db, () => clock.now());
  pairingOn = true;
  pairing = new PairingService({ db, now: () => clock.now(), signingSecret: () => 'pairing-signing-secret', settings: () => ({ codeTtlSeconds: 300, deviceTokenTtlDays: 30 }) });
  rejected = [];
});
afterEach(async () => {
  await db.destroy();
});

describe('authenticator chain', () => {
  // TST-0775 TST-0776 TST-0835 TST-0836
  it('defaults to the operator token and grants everything', async () => {
    const { auth } = make('');
    const p = await auth.authenticate(http({ Authorization: `Bearer ${ADMIN}` }));
    expect(p).toMatchObject({ kind: 'operator', id: 'operator', userId: 'owner', role: 'operator', trust: 'trusted', memoryMode: 'private' });
    expect(p && hasScope(p, 'config:write:models')).toBe(true);
    expect((await auth.authenticate(http({ 'X-Admin-Token': ADMIN })))?.kind).toBe('operator');
    expect((await auth.authenticate(httpContext({ 'sec-websocket-protocol': `agento.v2, agento.admin.${encodeURIComponent(ADMIN)}` }, '203.0.113.9', 'ws')))?.kind).toBe('operator');
  });

  // TST-0780 TST-0838
  it('rejects a wrong token, records it, and never matches an unset admin token', async () => {
    const { auth } = make('');
    expect(await auth.authenticate(http({ Authorization: 'Bearer nope' }))).toBeUndefined();
    expect(rejected).toHaveLength(1);
    expect(await auth.authenticate(http())).toBeUndefined();
    expect(rejected).toHaveLength(1); // no credential presented, nothing to record
    const unset = make('', { adminToken: undefined });
    expect(await unset.auth.authenticate(http({ Authorization: 'Bearer ' }))).toBeUndefined();
    expect(await unset.auth.authenticate(http({ 'X-Admin-Token': '' }))).toBeUndefined();
  });

  // TST-0781
  it('skips unknown and faulty authenticators instead of locking everyone out', async () => {
    const { auth, authenticators } = make('auth:\n  authenticators:\n    - {type: nonsense, role: operator}\n    - {type: broken, role: operator}\n    - {type: operator_token, role: operator}\n');
    authenticators.add('broken', () => ({ authenticate: () => { throw new Error('boom'); } }), 'test');
    expect((await auth.authenticate(http({ Authorization: `Bearer ${ADMIN}` })))?.kind).toBe('operator');
  });

  // TST-0793
  it('gives a role that is not defined no permissions', async () => {
    const { auth } = make('auth:\n  authenticators:\n    - {type: operator_token, role: ghost}\n');
    const p = await auth.authenticate(http({ Authorization: `Bearer ${ADMIN}` }));
    expect(p).toMatchObject({ role: 'ghost', scopes: [], memoryMode: 'none' });
  });

  // TST-0785
  it('reads the chain and roles live', async () => {
    const { auth, config, state } = make('');
    expect(await auth.authenticate(http({}, '127.0.0.1'))).toBeUndefined();
    state.yaml = 'auth:\n  authenticators:\n    - {type: local, role: operator}\n';
    config.reload();
    expect((await auth.authenticate(http({}, '127.0.0.1')))?.kind).toBe('local');
  });

  // TST-0793 TST-0809
  it('applies role policy: pin, memory, rate limit, alias scopes', async () => {
    const { auth } = make('auth:\n  authenticators:\n    - {type: visitor, role: guest}\n  roles:\n    guest: {scopes: [chat, "sessions:own"], agent: helpdesk, memory: bogus, rate_per_minute: 2}\n');
    const { token } = mintVisitorToken(VISITOR_SECRET, 30, clock.now());
    const p = await auth.authenticate(http({ Authorization: `Bearer ${token}` }));
    if (!p) throw new Error('visitor was not recognised');
    expect(p).toMatchObject({ kind: 'visitor', trust: 'untrusted', agentPin: 'helpdesk', memoryMode: 'none', scopes: ['chat:send', 'sessions:own'], limits: { messagesPerMin: 2 } });
    expect(p.userId).toMatch(/^visitor-[0-9a-f]{32}$/);
    expect([await auth.allowMessage(p), await auth.allowMessage(p), await auth.allowMessage(p)]).toEqual([true, true, false]);
    clock.advance(61_000);
    expect(await auth.allowMessage(p)).toBe(true);
  });

  it('builds console and system principals from roles', () => {
    const { auth } = make('auth:\n  roles:\n    guest: {scopes: [chat]}\n');
    expect(auth.console()).toMatchObject({ kind: 'local', role: 'operator', scopes: ['*'], userId: 'owner' });
    expect(auth.system('u9', 'guest')).toMatchObject({ kind: 'system', userId: 'u9', scopes: ['chat:send'] });
  });
});

describe('built-in roles and plug-in authenticators', () => {
  // TST-0777
  it('gives a device exactly chat, its own sessions, notifications and scheduler reading — not approvals or config', async () => {
    const { auth } = make('pairing:\n  enabled: true\nauth:\n  authenticators:\n    - {type: device_token, role: device, admin_role: operator}\n');
    const device = await pairing.exchange((await pairing.mint()).code, 'phone');
    const p = await auth.authenticate(http({ Authorization: `Bearer ${device.token}` }));
    expect(p?.scopes.slice().sort()).toEqual(['chat:send', 'notifications:read', 'scheduler:read', 'sessions:own']);
    for (const s of ['approvals:resolve', 'config:read', 'sessions:all', 'secrets:manage']) expect(hasScope(p!, s), s).toBe(false); // eslint-disable-line @typescript-eslint/no-non-null-assertion
  });

  // TST-0782
  it('keeps the built-in roles beside configured ones, and drops an authenticator entry without a type', async () => {
    const { auth, config } = make('auth:\n  authenticators:\n    - {role: operator}\n    - {type: operator_token, role: operator}\n    - {type: device_token, role: device}\n  roles:\n    reader: {scopes: [chat]}\n');
    expect(config.issues().some((i) => i.path?.startsWith('auth.authenticators'))).toBe(true);
    expect(await auth.authenticate(http({ Authorization: `Bearer ${ADMIN}` }))).toMatchObject({ role: 'operator' });
    const device = await pairing.exchange((await pairing.mint()).code, 'phone');
    expect(await auth.authenticate(http({ Authorization: `Bearer ${device.token}` }))).toMatchObject({ role: 'device', scopes: expect.arrayContaining(['chat:send']) });
  });

  // TST-0783
  it('lets a plug-in add an authenticator type by registering it, and gives its callers the configured role', async () => {
    const { auth, authenticators } = make('auth:\n  authenticators:\n    - {type: header_user, role: member, header: x-user}\n  roles:\n    member: {scopes: [chat, "sessions:own"]}\n');
    authenticators.add('header_user', (options) => ({
      authenticate: async (ctx) => (ctx.headers[String(options.header)] === 'alice' ? { kind: 'channel_user', id: 'user:alice', userId: 'user-alice' } : undefined),
    }), 'plugin');
    expect(await auth.authenticate(http({ 'X-User': 'alice' }))).toMatchObject({ id: 'user:alice', userId: 'user-alice', role: 'member', scopes: ['chat:send', 'sessions:own'] });
    expect(await auth.authenticate(http({ 'X-User': 'bob' }))).toBeUndefined();
  });
});

describe('local', () => {
  // TST-0784
  it('accepts loopback only when nothing forwarded the request', async () => {
    const { auth } = make('auth:\n  authenticators:\n    - {type: local, role: operator}\n');
    expect((await auth.authenticate(http({}, '::1')))?.id).toBe('local');
    expect((await auth.authenticate(http({}, '::ffff:127.0.0.1')))?.id).toBe('local');
    expect(await auth.authenticate(http({}, '192.168.1.5'))).toBeUndefined();
    expect(await auth.authenticate(http({ 'X-Forwarded-For': '1.2.3.4' }, '127.0.0.1'))).toBeUndefined();
    expect(await auth.authenticate(channelContext('telegram', '1'))).toBeUndefined();
  });
});

describe('api keys', () => {
  const yaml = 'auth:\n  authenticators:\n    - {type: api_key}\n  roles:\n    app: {scopes: [chat]}\n';

  // TST-0806
  it('creates, verifies, lists and revokes', async () => {
    const created = await keys.create({ name: ' ', role: 'app' });
    expect(created.token).toMatch(/^ak_[0-9a-f]{16}\..{40,}$/);
    expect(created.name).toBe('unnamed');
    const { auth } = make(yaml);
    const p = await auth.authenticate(http({ 'X-API-Key': created.token }));
    expect(p).toMatchObject({ kind: 'api_key', id: `apikey:${created.keyId}`, userId: `key-${created.keyId}`, role: 'app', trust: 'untrusted', scopes: ['chat:send'] });
    expect((await keys.list())[0]).toMatchObject({ keyId: created.keyId, lastUsedAt: clock.now() });
    expect(JSON.stringify(await keys.list())).not.toContain(created.token.split('.')[1]);
    expect(await auth.authenticate(http({ Authorization: `Bearer ${created.token}x` }))).toBeUndefined();
    expect(await keys.revoke(created.keyId)).toBe(true);
    expect(await keys.revoke(created.keyId)).toBe(false);
    expect(await auth.authenticate(http({ 'X-API-Key': created.token }))).toBeUndefined();
  });

  // TST-0806
  it('pins a key to its origins', async () => {
    const k = await keys.create({ role: 'app', origins: ['https://shop.example'] });
    const { auth } = make(yaml);
    expect(await auth.authenticate(http({ 'X-API-Key': k.token, Origin: 'https://evil.example' }))).toBeUndefined();
    expect(await auth.authenticate(http({ 'X-API-Key': k.token, Origin: 'https://shop.example' }))).toBeDefined();
    expect(await auth.authenticate(http({ 'X-API-Key': k.token }))).toBeDefined();
    expect(await auth.authenticate(httpContext({ 'sec-websocket-protocol': `agento.apikey.${encodeURIComponent(k.token)}` }, '1.1.1.1', 'ws'))).toBeUndefined();
  });

  // TST-0806
  it('lets only a trusted key name its own users', async () => {
    const plain = await keys.create({ role: 'app' });
    const trusted = await keys.create({ role: 'app', trustedUser: true });
    const { auth } = make(yaml);
    expect((await auth.authenticate(http({ 'X-API-Key': plain.token, 'X-AgentO-User': 'bob' })))?.userId).toBe(`key-${plain.keyId}`);
    expect((await auth.authenticate(http({ 'X-API-Key': trusted.token, 'X-AgentO-User': 'bob' })))?.userId).toBe(`key-${trusted.keyId}-bob`);
    expect(await auth.authenticate(http({ 'X-API-Key': trusted.token, 'X-AgentO-User': 'bad user!' }))).toBeUndefined();
  });
});

describe('visitor tokens', () => {
  // TST-0807
  it('verifies signature, shape and expiry', () => {
    const now = clock.now();
    const { token, visitorId, expiresAt } = mintVisitorToken(VISITOR_SECRET, 1, now);
    expect(verifyVisitorToken(VISITOR_SECRET, token, now)).toBe(visitorId);
    expect(expiresAt).toBe((Math.floor(now / 1000) + 86_400) * 1000);
    expect(verifyVisitorToken(VISITOR_SECRET, token, now + 2 * 86_400_000)).toBeUndefined();
    expect(verifyVisitorToken('b'.repeat(64), token, now)).toBeUndefined();
    expect(verifyVisitorToken(undefined, token, now)).toBeUndefined();
    expect(verifyVisitorToken(VISITOR_SECRET, `${token}.x`, now)).toBeUndefined();
    expect(verifyVisitorToken(VISITOR_SECRET, token.replace('vt_', 'xx_'), now)).toBeUndefined();
    const [id, , sig] = token.slice(3).split('.');
    expect(verifyVisitorToken(VISITOR_SECRET, `vt_${id}.9999999999.${sig}`, now)).toBeUndefined();
  });
});

describe('channel allowlist', () => {
  // TST-0804
  it('matches listed senders on its channel and resolves linked users', async () => {
    const { auth, config } = make('auth:\n  authenticators:\n    - {type: channel_allowlist, role: device, channel: telegram, ids: ["42", "7"], per_user: true}\n');
    expect(await auth.authenticate(channelContext('telegram', '42'))).toMatchObject({ kind: 'channel_user', id: 'telegram:42', userId: 'linked-user' });
    expect((await auth.authenticate(channelContext('telegram', '7')))?.userId).toBe('telegram-7');
    expect(await auth.authenticate(channelContext('telegram', '8'))).toBeUndefined();
    expect(await auth.authenticate(channelContext('discord', '42'))).toBeUndefined();
    const chain = config.get<{ type: string; channel?: unknown }[]>('auth.authenticators');
    expect(channelConfigured(chain, 'telegram')).toBe(true);
    expect(channelConfigured(chain, 'discord')).toBe(false);
  });

  // TST-0803
  it('maps the owner and strangers to their roles, and never matches plain HTTP', async () => {
    const { auth } = make('auth:\n  authenticators:\n    - {type: channel_allowlist, role: operator, channel: telegram, ids: ["100"]}\n    - {type: channel_allowlist, role: visitor, channel: telegram, ids: [all], per_user: true}\n  roles:\n    visitor: {scopes: [chat], agent: helpdesk, rate_per_minute: 5}\n');
    expect(await auth.authenticate(channelContext('telegram', '100'))).toMatchObject({ role: 'operator', userId: 'owner' });
    expect(await auth.authenticate(channelContext('telegram', '999'))).toMatchObject({ role: 'visitor', userId: 'telegram-999', agentPin: 'helpdesk' });
    expect(await auth.authenticate(channelContext('discord', '999'))).toBeUndefined();
    expect(await auth.authenticate(http())).toBeUndefined();
  });
});

describe('jwt', () => {
  const secret = new TextEncoder().encode('jwt-shared-secret-0123456789abcdef');
  const yaml = 'auth:\n  authenticators:\n    - {type: jwt, role: member, secret: "${secret:JWT_SECRET}", issuer: https://idp.example, audience: agento, roles_claim: groups, role_map: {admins: operator}}\n  roles:\n    member: {scopes: [chat]}\n';
  const sign = (claims: Record<string, unknown>, exp: number | undefined, key = secret) => {
    const j = new SignJWT(claims).setProtectedHeader({ alg: 'HS256' });
    if (exp !== undefined) j.setExpirationTime(exp);
    return j.sign(key);
  };
  const soon = () => Math.floor(Date.now() / 1000) + 600;

  // TST-0811
  it('accepts a valid token and maps roles', async () => {
    const { auth } = make(yaml);
    const member = await auth.authenticate(http({ Authorization: `Bearer ${await sign({ sub: 'u1', iss: 'https://idp.example', aud: 'agento', email: 'u1@example.com' }, soon())}` }));
    expect(member).toMatchObject({ kind: 'jwt', id: 'jwt:https://idp.example:u1', userId: 'jwt-u1', role: 'member', trust: 'untrusted', attributes: { email: 'u1@example.com' } });
    const admin = await auth.authenticate(http({ Authorization: `Bearer ${await sign({ sub: 'u2', iss: 'https://idp.example', aud: 'agento', groups: ['staff', 'admins'] }, soon())}` }));
    expect(admin).toMatchObject({ role: 'operator', scopes: ['*'] });
  });

  // TST-0811
  it('rejects a bad signature, issuer, audience, expiry or missing subject', async () => {
    const { auth } = make(yaml);
    const ok = { sub: 'u1', iss: 'https://idp.example', aud: 'agento' };
    const tokens = [
      await sign(ok, soon(), new TextEncoder().encode('another-secret-another-secret-00')),
      await sign({ ...ok, iss: 'https://other.example' }, soon()),
      await sign({ ...ok, aud: 'someone-else' }, soon()),
      await sign(ok, Math.floor(Date.now() / 1000) - 3600),
      await sign(ok, undefined),
      await sign({ iss: ok.iss, aud: ok.aud }, soon()),
    ];
    for (const t of tokens) expect(await auth.authenticate(http({ Authorization: `Bearer ${t}` }))).toBeUndefined();
  });
  // TST-0812
  it('verifies RS256 tokens with a configured public key, and refuses one signed by another key', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const forger = await generateKeyPair('RS256');
    const pem = await exportSPKI(publicKey);
    const { auth } = make(`auth:\n  authenticators:\n    - {type: jwt, role: member, public_key: ${JSON.stringify(pem)}, roles_claim: roles, role_map: {admin: operator}}\n  roles:\n    member: {scopes: [chat]}\n`);
    const rs = (claims: Record<string, unknown>, key: CryptoKey) => new SignJWT(claims).setProtectedHeader({ alg: 'RS256' }).setExpirationTime(soon()).sign(key);
    expect(await auth.authenticate(http({ Authorization: `Bearer ${await rs({ sub: 'm1' }, privateKey)}` }))).toMatchObject({ kind: 'jwt', role: 'member', userId: 'jwt-m1' });
    expect(await auth.authenticate(http({ Authorization: `Bearer ${await rs({ sub: 'a1', roles: ['admin'] }, privateKey)}` }))).toMatchObject({ role: 'operator' });
    expect(await auth.authenticate(http({ Authorization: `Bearer ${await rs({ sub: 'm1', roles: ['admin'] }, forger.privateKey)}` }))).toBeUndefined();
  });

  // TST-0813
  it('fetches signing keys from a JWKS endpoint', async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
    const server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [jwk] })));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/jwks.json`;
      const { auth } = make(`auth:\n  authenticators:\n    - {type: jwt, role: member, jwks_url: "${url}", audience: agento}\n  roles:\n    member: {scopes: [chat]}\n`);
      const token = await new SignJWT({ sub: 'j1', aud: 'agento' }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setExpirationTime(soon()).sign(privateKey);
      expect(await auth.authenticate(http({ Authorization: `Bearer ${token}` }))).toMatchObject({ kind: 'jwt', userId: 'jwt-j1', role: 'member' });
      const wrongAudience = await new SignJWT({ sub: 'j1', aud: 'other' }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setExpirationTime(soon()).sign(privateKey);
      expect(await auth.authenticate(http({ Authorization: `Bearer ${wrongAudience}` }))).toBeUndefined();
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  // TST-0814
  it('leaves API keys, visitor tokens and plain tokens to the authenticators after it', async () => {
    const { auth } = make(`auth:\n  authenticators:\n    - {type: jwt, role: member, secret: "\${secret:JWT_SECRET}"}\n    - {type: api_key}\n    - {type: visitor, role: guest}\n    - {type: operator_token, role: operator}\n  roles:\n    member: {scopes: [chat]}\n    guest: {scopes: [chat]}\n    host: {scopes: [chat]}\n`);
    const key = await keys.create({ role: 'host' });
    expect(await auth.authenticate(http({ Authorization: `Bearer ${key.token}` }))).toMatchObject({ kind: 'api_key', role: 'host' });
    const visitor = mintVisitorToken(VISITOR_SECRET, 1, clock.now());
    expect(await auth.authenticate(http({ Authorization: `Bearer ${visitor.token}` }))).toMatchObject({ kind: 'visitor', role: 'guest' });
    expect(await auth.authenticate(http({ Authorization: `Bearer ${ADMIN}` }))).toMatchObject({ kind: 'operator' });
  });
});

// TST-0794
rateLimiterConformance('memory', () => new MemoryRateLimiter());

describe('device pairing', () => {
  const chain = 'auth:\n  authenticators:\n    - {type: operator_token, role: operator}\n    - {type: device_token, role: device, admin_role: operator}\n';

  // TST-0847 TST-0849 TST-0850 TST-0851 TST-0852
  it('mints readable single-use codes that expire', async () => {
    expect(newPairingCode()).toMatch(/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    const code = await pairing.mint();
    expect(code.expiresAt).toBe(clock.now() + 300_000);
    const device = await pairing.exchange(` ${code.code.toLowerCase()} `, '  My phone ');
    expect(device).toMatchObject({ deviceName: 'My phone', isAdmin: false });
    expect(device.token).toMatch(/^dvt_[0-9a-f]{32}\.[0-9a-f]{48}$/);
    await expect(pairing.exchange(code.code)).rejects.toBeInstanceOf(PairingError);
    const late = await pairing.mint();
    clock.advance(301_000);
    await expect(pairing.exchange(late.code)).rejects.toBeInstanceOf(PairingError);
    await expect(pairing.exchange('NOPE-NOPE')).rejects.toBeInstanceOf(PairingError);
  });

  // TST-0851
  it('lets only one of two simultaneous exchanges win', async () => {
    const code = await pairing.mint();
    const results = await Promise.allSettled([pairing.exchange(code.code, 'a'), pairing.exchange(code.code, 'b')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  // TST-0778 TST-0779 TST-0855 TST-0857 TST-0858
  it('knows whether the access behind an id still stands', async () => {
    const { auth } = make('pairing:\n  enabled: true\n');
    const device = await pairing.exchange((await pairing.mint()).code, 'phone');
    const key = await keys.create({ role: 'member' });
    const ids = [`device:${device.deviceId}`, `apikey:${key.keyId}:someone`, 'operator', 'device:unknown', 'apikey:unknown'];
    const now = async () => Promise.all(ids.map((id) => auth.stillAccepted(id)));
    expect(await now()).toEqual([true, true, true, false, false]);
    pairingOn = false;
    expect(await now()).toEqual([false, true, true, false, false]);
    pairingOn = true;
    await pairing.revoke(device.deviceId);
    await keys.revoke(key.keyId);
    expect(await now()).toEqual([false, false, true, false, false]);
    const old = await pairing.exchange((await pairing.mint()).code, 'old phone');
    clock.advance(31 * 86_400_000);
    expect(await auth.stillAccepted(`device:${old.deviceId}`)).toBe(false);
  });

  it('reads a code typed without the dash or with spaces', async () => {
    const typed = [(c: string) => c.replace('-', ''), (c: string) => ` ${c.toLowerCase().replace('-', ' ')} `, (c: string) => c.replace('-', '–')];
    for (const as of typed) expect(await pairing.exchange(as((await pairing.mint()).code), 'phone')).toMatchObject({ deviceName: 'phone' });
  });

  it('signs a device in with its role, and stops when revoked, expired, or pairing is switched off', async () => {
    const { auth } = make(chain);
    const plain = await pairing.exchange((await pairing.mint({ userId: 'alice' })).code, 'phone');
    const admin = await pairing.exchange((await pairing.mint({ grantAdmin: true })).code, 'tablet');
    expect(await auth.authenticate(http({ Authorization: `Bearer ${plain.token}` }))).toMatchObject({ kind: 'device', id: `device:${plain.deviceId}`, userId: 'alice', role: 'device', trust: 'trusted' });
    expect(await auth.authenticate(httpContext({ 'sec-websocket-protocol': `agento.v1, agento.device.${plain.token}` }, '1.2.3.4', 'ws'))).toMatchObject({ kind: 'device' });
    expect(await auth.authenticate(http({ Authorization: `Bearer ${admin.token}` }))).toMatchObject({ role: 'operator', scopes: ['*'], userId: 'owner' });
    expect((await pairing.list()).find((d) => d.deviceId === plain.deviceId)?.lastSeenAt).toBe(clock.now());
    // Change the last character to a different one (#32: replacing it with '0' was a no-op one run in 16).
    const tampered = `${plain.token.slice(0, -1)}${plain.token.endsWith('0') ? '1' : '0'}`;
    expect(await auth.authenticate(http({ Authorization: `Bearer ${tampered}` }))).toBeUndefined();

    pairingOn = false;
    expect(await auth.authenticate(http({ Authorization: `Bearer ${plain.token}` }))).toBeUndefined();
    pairingOn = true;
    expect(await pairing.revoke(plain.deviceId)).toBe(true);
    expect(await pairing.revoke(plain.deviceId)).toBe(false);
    expect(await auth.authenticate(http({ Authorization: `Bearer ${plain.token}` }))).toBeUndefined();
    clock.advance(31 * 86_400_000);
    expect(await auth.authenticate(http({ Authorization: `Bearer ${admin.token}` }))).toBeUndefined();
  });

  // TST-0855
  it('cannot be forged without the signing secret', async () => {
    const device = await pairing.exchange((await pairing.mint()).code);
    const other = new PairingService({ db, now: () => clock.now(), signingSecret: () => 'a-different-secret', settings: () => ({ codeTtlSeconds: 300, deviceTokenTtlDays: 0 }) });
    expect(await other.verify(device.token)).toBeUndefined();
    expect(await pairing.verify(device.token)).toMatchObject({ deviceId: device.deviceId });
  });

  // TST-0848 TST-0853 TST-0854 TST-0856 TST-0859 TST-0860
  it('names unnamed devices, refuses garbage and unknown devices, and lists revocations', async () => {
    const device = await pairing.exchange((await pairing.mint()).code, '   ');
    expect(device.deviceName).toBe('Unnamed device');
    expect(await pairing.verify(device.token)).toMatchObject({ deviceId: device.deviceId, deviceName: 'Unnamed device' });
    for (const bad of ['', 'garbage', 'dvt_', 'dvt_nodot', `dvt_${'0'.repeat(32)}.${'0'.repeat(48)}`]) expect(await pairing.verify(bad), bad).toBeUndefined();
    expect(await pairing.revoke('no-such-device')).toBe(false);
    expect(await pairing.revoke(device.deviceId)).toBe(true);
    expect((await pairing.list()).find((d) => d.deviceId === device.deviceId)?.revokedAt).toBe(clock.now());
  });
});

describe('security posture rules', () => {
  function posture(yaml: string, adminTokenSet = true) {
    const { config, state } = make(yaml);
    const rules = new Registry<PostureRule>(POSTURE_RULES.kind);
    rules.add('core', coreRules, 'auth');
    const diagnostics = new Diagnostics();
    const service = new PostureService({ config, rules, diagnostics, logger: silentLogger, adminTokenSet: () => adminTokenSet });
    return { service, diagnostics, config, state };
  }
  const codes = (p: ReturnType<typeof posture>) => p.service.check().map((f) => `${f.level}:${f.code}`);

  // TST-0826 TST-0827 TST-0828 TST-0830
  it('flags an exposed server without an admin token, local trust while exposed, and roles pinned to missing agents', () => {
    expect(codes(posture(''))).toEqual([]);
    expect(codes(posture('server:\n  host: 0.0.0.0\n', false))).toContain('error:exposed_without_admin_token');
    expect(codes(posture('server:\n  host: 0.0.0.0\n', true))).not.toContain('error:exposed_without_admin_token');
    expect(codes(posture('server:\n  host: 0.0.0.0\nauth:\n  authenticators:\n    - {type: local, role: operator}\n'))).toContain('warning:local_trust_while_exposed');
    expect(codes(posture('auth:\n  authenticators:\n    - {type: local, role: operator}\n'))).not.toContain('warning:local_trust_while_exposed');
    expect(codes(posture('auth:\n  roles:\n    visitor: {scopes: [chat], agent: nowhere}\n'))).toContain('warning:role_agent_missing:visitor');
  });

  // TST-0833
  it('publishes findings as health components and clears them once fixed', () => {
    const p = posture('server:\n  cors_allow_origins: ["*"]\n');
    p.service.report();
    expect(p.diagnostics.get('security:cors_wildcard')?.status).toBe('degraded');
    p.state.yaml = 'server:\n  cors_allow_origins: []\n';
    p.config.reload();
    p.service.report();
    expect(p.diagnostics.get('security:cors_wildcard')).toBeUndefined();
    const address = (url: string) => posture(`server:\n  public_url: "${url}"\n`).service.check().some((f) => f.code === 'public_url_without_https');
    expect([address('http://agent.example.com'), address('https://agent.example.com'), address('http://127.0.0.1:14014'), address('')]).toEqual([true, false, false, false]);
  });
});

describe('removed settings (#4)', () => {
  it('reports identity.single_user_mode as unknown; unnamed callers are the owner, others their own user', async () => {
    const { auth, config } = make('identity:\n  single_user_mode: true\nauth:\n  authenticators:\n    - {type: operator_token, role: operator}\n    - {type: api_key}\n  roles:\n    app: {scopes: [chat]}\n');
    expect(config.issues().some((i) => i.path === 'identity.single_user_mode')).toBe(true);
    expect((await auth.authenticate(http({ Authorization: `Bearer ${ADMIN}` })))?.userId).toBe('owner');
    const key = await keys.create({ role: 'app' });
    expect((await auth.authenticate(http({ Authorization: `Bearer ${key.token}` })))?.userId).toBe(`key-${key.keyId}`);
  });
});

describe('P8-04 posture rules and authenticator hardening (SEC-V11, SEC-V24, SEC-V25, ISS-007, ISS-023, ISS-029)', () => {
  /** The core rules over a config that also has the llm and skills keys they read. */
  function findings(yaml: string) {
    const registry = new SchemaRegistry();
    registerCoreSchema(registry);
    registerAuthSchema(registry);
    registerSecuritySchema(registry);
    registry.section('llm', z.object({ debug_capture: z.boolean().default(false) }).prefault({}));
    registry.section('skills', z.object({ self_config_enabled: z.boolean().default(false) }).prefault({}));
    const config = new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text: yaml, source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
    const rules = new Registry<PostureRule>(POSTURE_RULES.kind);
    rules.add('core', coreRules, 'auth');
    return new PostureService({ config, rules, diagnostics: new Diagnostics(), logger: silentLogger, adminTokenSet: () => true }).check();
  }
  const codes = (yaml: string) => findings(yaml).map((f) => `${f.level}:${f.code}`);
  const withKeys = 'auth:\n  authenticators:\n    - {type: operator_token, role: operator}\n    - {type: api_key, role: app}\n  roles:\n    app: {scopes: [chat]}\n';

  it('SEC-V25: warns when debug capture records the conversations of non-operator callers', () => {
    expect(codes(`${withKeys}llm:\n  debug_capture: true\n`)).toContain('warning:debug_capture_other_callers');
    expect(codes('auth:\n  authenticators:\n    - {type: operator_token, role: operator}\nllm:\n  debug_capture: true\n')).not.toContain('warning:debug_capture_other_callers');
    expect(codes(withKeys)).not.toContain('warning:debug_capture_other_callers');
  });

  it('SEC-V25: warns about unpinned non-operator roles while self-config is on', () => {
    expect(codes(`${withKeys}skills:\n  self_config_enabled: true\n`)).toContain('warning:self_config_unpinned:app');
    expect(codes(`${withKeys.replace('app: {scopes: [chat]}', 'app: {scopes: [chat], agent: assistant}')}skills:\n  self_config_enabled: true\n`)).not.toContain('warning:self_config_unpinned:app');
    expect(codes(withKeys)).not.toContain('warning:self_config_unpinned:app');
  });

  it('SEC-V24, ISS-023: jwt without issuer or audience warns; mixed algorithm families and a shared user prefix are errors', () => {
    const jwt = (opts: string) => `auth:\n  authenticators:\n    - {type: operator_token, role: operator}\n${opts}`;
    expect(codes(jwt('    - {type: jwt, secret: x}\n'))).toEqual(expect.arrayContaining(['warning:jwt_no_issuer:1', 'warning:jwt_no_audience:1']));
    expect(codes(jwt('    - {type: jwt, secret: x, issuer: https://idp.example, audience: agento}\n')).filter((c) => c.includes('jwt'))).toEqual([]);
    expect(codes(jwt('    - {type: jwt, public_key: x, issuer: i, audience: a, algorithms: [RS256, HS256]}\n'))).toContain('error:jwt_mixed_algorithms:1');
    expect(codes(jwt('    - {type: jwt, public_key: x, issuer: i, audience: a, algorithms: [RS256, ES256]}\n'))).not.toContain('error:jwt_mixed_algorithms:1');
    const two = jwt('    - {type: jwt, jwks_url: https://a.example/jwks, issuer: a, audience: x}\n    - {type: jwt, jwks_url: https://b.example/jwks, issuer: b, audience: x}\n');
    expect(codes(two)).toContain('error:jwt_shared_user_prefix:2');
    expect(codes(two.replace('issuer: b,', 'issuer: b, user_prefix: idp-b-,'))).not.toContain('error:jwt_shared_user_prefix:2');
  });

  it('ISS-029: every finding says what happens: errors refuse, warnings report', () => {
    const all = findings('auth:\n  authenticators:\n    - {type: jwt, public_key: x, algorithms: [RS256, HS256]}\n');
    expect(all.find((f) => f.code === 'jwt_mixed_algorithms:0')).toMatchObject({ level: 'error', action: 'refuse' });
    expect(all.find((f) => f.code === 'jwt_no_issuer:0')).toMatchObject({ level: 'warning', action: 'report' });
  });

  it('ISS-023: a jwt authenticator configured with mixed algorithm families accepts no token', async () => {
    const key = new TextEncoder().encode('jwt-shared-secret-0123456789abcdef');
    const token = await new SignJWT({ sub: 'u1' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime(Math.floor(Date.now() / 1000) + 600).sign(key);
    const ok = make('auth:\n  authenticators:\n    - {type: jwt, role: member, secret: "${secret:JWT_SECRET}"}\n  roles:\n    member: {scopes: [chat]}\n');
    expect(await ok.auth.authenticate(http({ Authorization: `Bearer ${token}` }))).toMatchObject({ kind: 'jwt' });
    const mixed = make('auth:\n  authenticators:\n    - {type: jwt, role: member, secret: "${secret:JWT_SECRET}", algorithms: [HS256, RS256]}\n  roles:\n    member: {scopes: [chat]}\n');
    expect(await mixed.auth.authenticate(http({ Authorization: `Bearer ${token}` }))).toBeUndefined();
  });

  it('SEC-V11, ISS-007: local trust is refused to a page of another web origin, kept for the server\'s own pages', async () => {
    const { auth } = make('auth:\n  authenticators:\n    - {type: local, role: operator}\n');
    const local = (headers: Record<string, string>) => auth.authenticate(httpContext({ host: '127.0.0.1:14014', ...headers }, '127.0.0.1'));
    expect(await local({})).toMatchObject({ kind: 'local' });
    expect(await local({ origin: 'http://127.0.0.1:14014' })).toMatchObject({ kind: 'local' });
    expect(await local({ origin: 'http://localhost:5173' })).toBeUndefined();
    expect(await local({ origin: 'null' })).toBeUndefined();
    expect(await auth.authenticate(httpContext({ host: '127.0.0.1:14014', origin: 'https://evil.example' }, '127.0.0.1', 'ws'))).toBeUndefined();
  });

  it('local trust needs a Host that names this computer: a website can point its own name at 127.0.0.1', async () => {
    const { auth } = make('server:\n  host: 0.0.0.0\n  allowed_hosts: ["agent.example.com"]\nauth:\n  authenticators:\n    - {type: local, role: operator}\n');
    const from = (host: string, transport: 'http' | 'ws' = 'http') => auth.authenticate(httpContext({ host, origin: `http://${host}` }, '127.0.0.1', transport));
    for (const host of ['evil.example:14014', 'agent.example.com', '192.168.1.20:14014', 'localhost.evil.example', '127.0.0.1.evil.example:14014']) {
      expect(await from(host), host).toBeUndefined();
      expect(await from(host, 'ws'), host).toBeUndefined();
    }
    for (const host of ['127.0.0.1:14014', 'LOCALHOST:14014', '[::1]:14014']) expect(await from(host), host).toMatchObject({ kind: 'local' });
  });
});
