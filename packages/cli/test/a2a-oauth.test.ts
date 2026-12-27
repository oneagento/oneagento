import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { A2A_CLIENTS, A2A_OAUTH, TokenSigner, acceptBoundMessage, acceptMessage, baseOf, registerBoundMessage, tokenKeyPath } from '@oneagento/a2a';
import { IDENTITY, agentIdOf } from '@oneagento/network';
import { CONVERSATIONS } from '@oneagento/store';
import { EXIT, main } from '../src/index.ts';
import type { Io } from '../src/index.ts';
import { approvedClient, basic, boot, call, form, newIdentity, running, send, signedRegistration, tokenFor } from './a2a-harness.ts';
import type { Json } from './a2a-harness.ts';

describe('A2A tokens (NET-213/214, SEC-V16)', () => {
  const signer = new TokenSigner(generateKeyPairSync('ed25519').privateKey);
  const base = 'https://agent.example.test';

  it('TST-1048: a minted token round-trips: iss and aud are the base, one hour, kid in the header', () => {
    const { token, claims } = signer.mint({ clientId: 'c1', role: 'a2a_agent', base: `${base}/`, now: 1_700_000_000_000 });
    expect(token.split('.')).toHaveLength(3);
    const header = JSON.parse(Buffer.from(token.split('.')[0] as string, 'base64url').toString()) as Json;
    expect(header).toEqual({ alg: 'EdDSA', typ: 'JWT', kid: signer.kid });
    expect(claims).toMatchObject({ iss: base, aud: base, sub: 'c1', scope: 'chat', role: 'a2a_agent' });
    expect(claims.exp - claims.iat).toBe(3600);
    expect(signer.check(token, base, 1_700_000_000_000 + 1000)).toEqual(claims);
  });

  it('TST-1037…TST-1040: only valid, unexpired tokens of this key for this base are accepted', () => {
    const now = Date.now();
    const { token } = signer.mint({ clientId: 'c1', role: 'a2a_agent', base, now });
    expect(signer.check(token, base, now)?.sub).toBe('c1');
    // TST-1038: an API key is not a token.
    expect(signer.check('ak_abc.def', base, now)).toBeUndefined();
    // TST-1039: tampered payload, garbage.
    const [h, , s] = token.split('.');
    const forged = `${h}.${Buffer.from(JSON.stringify({ sub: 'admin', iss: base, aud: base, exp: 9e9 })).toString('base64url')}.${s}`;
    expect(signer.check(forged, base, now)).toBeUndefined();
    expect(signer.check('a.b.c', base, now)).toBeUndefined();
    // TST-1040: expired (30 s leeway).
    expect(signer.check(token, base, now + 3600_000 + 20_000)?.sub).toBe('c1');
    expect(signer.check(token, base, now + 3600_000 + 40_000)).toBeUndefined();
    // SEC-V16: another issuer/audience, or another key, does not count.
    expect(signer.check(token, 'https://other.example.test', now)).toBeUndefined();
    const other = new TokenSigner(generateKeyPairSync('ed25519').privateKey);
    expect(other.check(token, base, now)).toBeUndefined();
  });

  it('baseOf strips card, API and /a2a paths (NET-216/217/218)', () => {
    expect(baseOf('https://a.test/.well-known/agent-card.json')).toBe('https://a.test');
    expect(baseOf('https://a.test/x/api/v1/a2a/connections/accept')).toBe('https://a.test/x');
    expect(baseOf('https://a.test/a2a')).toBe('https://a.test');
    expect(baseOf('https://a.test/')).toBe('https://a.test');
  });
});

describe('A2A authorization server (P6-05 step 2, ADR 0018 §7)', () => {
  it('NET-201 (TST-1024, TST-1029): every OAuth route answers 404 while A2A is off', async () => {
    const x = await boot('', [], { a2a: false });
    for (const path of ['/oauth/.well-known/openid-configuration', '/oauth/jwks.json']) expect((await call(x, 'GET', path, { token: null })).status).toBe(404);
    expect((await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: 'y' } })).status).toBe(404);
    expect((await tokenFor(x, 'a', 'b')).status).toBe(404);
    expect((await call(x, 'POST', '/api/v1/a2a/connections/accept', { token: null, body: {} })).status).toBe(404);
    expect((await call(x, 'GET', '/api/v2/a2a/connections')).status).toBe(404);
  });

  it('NET-208/209, SEC-V16 (TST-1025, TST-1047): discovery names the endpoints without an implicit flow; JWKS is the identity key', async () => {
    const x = await boot();
    const d = await call(x, 'GET', '/oauth/.well-known/openid-configuration', { token: null });
    expect(d.json).toEqual({
      issuer: x.base, jwks_uri: `${x.base}/oauth/jwks.json`, token_endpoint: `${x.base}/oauth/token`, registration_endpoint: `${x.base}/oauth/register`,
      token_endpoint_auth_methods_supported: ['client_secret_basic'], grant_types_supported: ['client_credentials'], response_types_supported: [],
    });
    const jwks = (await call(x, 'GET', '/oauth/jwks.json', { token: null })).json;
    const identity = x.app.kernel.services.get(IDENTITY);
    expect(jwks.keys).toEqual([{ kty: 'OKP', crv: 'Ed25519', use: 'sig', alg: 'EdDSA', kid: identity.agentId, x: identity.pubkey }]);
    expect(jwks.keys[0].x).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(agentIdOf(jwks.keys[0].x)).toBe(identity.agentId);
  });

  it('NET-210 (TST-1026, TST-1027, TST-1030): registration is pending without a secret; a blank name is refused', async () => {
    const x = await boot();
    const card = (await call(x, 'GET', '/.well-known/agent-card.json', { token: null })).json;
    expect(card.securitySchemes.oauth2.oauth2SecurityScheme.flows.clientCredentials).toEqual({ tokenUrl: `${x.base}/oauth/token`, scopes: { chat: 'Send messages to this agent' } });
    const reg = await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: 'agent-y' } });
    expect(reg.status).toBe(202);
    expect(reg.json).toEqual({ client_id: expect.stringMatching(/^[0-9a-f]{16}$/), status: 'pending', message: 'Connection request pending operator approval.' });
    const blank = await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: '  ' } });
    expect(blank.status).toBe(400);
    expect(blank.json).toEqual({ error: 'invalid_client_metadata', error_description: 'client_name required' });
    const listed = await call(x, 'GET', '/api/v2/a2a/connections?status=pending');
    expect(listed.json.connections).toEqual([expect.objectContaining({ client_id: reg.json.client_id, name: 'agent-y', status: 'pending', signed: false })]);
  });

  it('NET-210 (TST-1028), SEC-V25: auto_approve answers 201 with the secret', async () => {
    const x = await boot('    auto_approve: true\n', [], { yaml: 'security:\n  accept_risks: [a2a_auto_approve]\n' });
    const reg = await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: 'agent-y' } });
    expect(reg.status).toBe(201);
    expect(reg.json).toEqual({ client_id: expect.any(String), client_secret: expect.any(String), status: 'approved', token_endpoint: `${x.base}/oauth/token` });
    expect((await tokenFor(x, reg.json.client_id, reg.json.client_secret)).status).toBe(200);
  });

  it('NET-211, NET-217: a signed registration is checked; a partly signed one counts as unsigned; Python\'s connect-back form verifies', async () => {
    const x = await boot();
    const k = newIdentity();
    const card = 'https://k.example.test/.well-known/agent-card.json';
    const good = await call(x, 'POST', '/oauth/register', { token: null, body: signedRegistration(k, card) });
    expect(good.status).toBe(202);
    expect((await x.app.kernel.services.get(A2A_CLIENTS).get(good.json.client_id))?.agentPubkey).toBe(k.pubkey);
    const bad = await call(x, 'POST', '/oauth/register', { token: null, body: { ...signedRegistration(k, card), agent_card_url: 'https://evil.example.test/.well-known/agent-card.json' } });
    expect(bad.json).toEqual({ error: 'invalid_client_metadata', error_description: 'bad signature' });
    const stale = await call(x, 'POST', '/oauth/register', { token: null, body: signedRegistration(k, card, 'k', Math.floor(Date.now() / 1000) - 400) });
    expect(stale.json.error_description).toBe('signature timestamp too far from now');
    const partial = await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: 'p', agent_card_url: card, agent_pubkey: k.pubkey } });
    expect(partial.status).toBe(202);
    // A key the agent did not prove it holds is not kept.
    expect((await x.app.kernel.services.get(A2A_CLIENTS).get(partial.json.client_id))?.agentPubkey).toBeNull();
    // Python's connect-back signs `a2a-accept/<its own base>/t` (NET-217 §9): accepted for that base only.
    const t = Math.floor(Date.now() / 1000);
    const python = { client_name: 'Agent-P', agent_card_url: card, agent_pubkey: k.pubkey, signature: k.sign(acceptMessage('https://k.example.test', t)), signed_at: t };
    expect((await call(x, 'POST', '/oauth/register', { token: null, body: python })).status).toBe(202);
    const otherBase = { ...python, signature: k.sign(acceptMessage(x.base, t)) };
    expect((await call(x, 'POST', '/oauth/register', { token: null, body: otherBase })).json.error_description).toBe('bad signature');
  });

  it('SEC-V23: registration is rate-limited per address, and pending requests are capped', async () => {
    const x = await boot();
    for (let i = 0; i < 10; i++) expect((await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: `a${i}` } })).status).toBe(202);
    const limited = await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: 'a10' } });
    expect(limited.status).toBe(429);
    expect(limited.json.error).toBe('slow_down');
    const y = await boot();
    const store = y.app.kernel.services.get(A2A_CLIENTS);
    for (let i = 0; i < 50; i++) await store.register({ name: `p${i}` });
    const capped = await call(y, 'POST', '/oauth/register', { token: null, body: { client_name: 'one-more' } });
    expect(capped.status).toBe(429);
    expect(capped.json.error_description).toContain('waiting for the operator');
  });

  it('NET-212 (TST-1031…TST-1035): client credentials for a token; everything else is invalid_client', async () => {
    const x = await boot();
    const { id, secret } = await approvedClient(x);
    expect(secret.length).toBeGreaterThan(16);
    const ok = await tokenFor(x, id, secret);
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ access_token: expect.stringMatching(/^[\w-]+\.[\w-]+\.[\w-]+$/), token_type: 'bearer', expires_in: 3600, scope: 'chat' });
    expect(ok.headers.get('cache-control')).toBe('no-store');
    // JSON body and no grant_type also work (default client_credentials).
    expect((await call(x, 'POST', '/oauth/token', { token: null, headers: { authorization: basic(id, secret) } })).status).toBe(200);
    const wrong = await tokenFor(x, id, 'nope'); // TST-1034
    expect(wrong.status).toBe(401);
    expect(wrong.json).toEqual({ error: 'invalid_client' });
    expect(wrong.headers.get('www-authenticate')).toBe('Basic realm="a2a"');
    const none = await call(x, 'POST', '/oauth/token', { token: null, raw: 'grant_type=client_credentials', headers: form });
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toBe('Basic realm="a2a"');
    expect((await tokenFor(x, id, secret, 'grant_type=password')).json).toEqual({ error: 'unsupported_grant_type' });
    // Pending, rejected and revoked clients get nothing.
    const pending = await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: 'p' } });
    expect((await tokenFor(x, pending.json.client_id, 'x')).status).toBe(401); // TST-1032
    expect((await call(x, 'DELETE', `/api/v2/a2a/connections/${id}`)).json).toEqual({ client_id: id, status: 'revoked' });
    expect((await tokenFor(x, id, secret)).status).toBe(401); // TST-1033
  });

  it('NET-214, SEC-V01/V16 (TST-1036): the token opens /a2a only, as the client; revocation applies at once', async () => {
    const x = await boot('', [{ text: 'Hello from X.' }]);
    const { id, secret } = await approvedClient(x);
    const token = (await tokenFor(x, id, secret)).json.access_token as string;
    const r = await send(x, 'hi', token);
    expect(r.status).toBe(200);
    expect(r.json.result.task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(r.json.result.task.artifacts[0].parts[0].text).toBe('Hello from X.');
    // Not a credential for the rest of the API (x-forwarded-for: not the local operator).
    expect((await call(x, 'GET', '/api/v2/sessions', { token, headers: { 'x-forwarded-for': '203.0.113.9' } })).status).toBe(401);
    // The conversation belongs to the client's own user.
    const sessions = await x.app.kernel.services.get(CONVERSATIONS).listSessions({ ownerUserId: `a2a-${id}` });
    expect(sessions.map((s) => s.title)).toEqual(['A2A: agent-y']);
    await call(x, 'DELETE', `/api/v2/a2a/connections/${id}`);
    expect((await send(x, 'again', token)).status).toBe(401);
  });

  it('NET-215 (TST-1041, TST-1042, TST-1043, TST-1044, TST-1045, TST-1046): the connection routes need auth:manage; approve, reject, revoke', async () => {
    const x = await boot();
    // TST-1042: the pending list is GET /api/v2/a2a/connections?status=pending. TST-1043: approve.
    for (const [m, p] of [['GET', '/api/v2/a2a/connections'], ['GET', '/api/v2/a2a/connections?status=pending'], ['POST', '/api/v2/a2a/connections/x/approve'], ['POST', '/api/v2/a2a/connections/x/reject'], ['DELETE', '/api/v2/a2a/connections/x'], ['GET', '/api/v2/a2a/peers']] as const) {
      expect((await call(x, m, p, { token: null, headers: { 'x-forwarded-for': '203.0.113.9' } })).status).toBe(401);
    }
    const a = await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: 'a' } });
    const approved = await call(x, 'POST', `/api/v2/a2a/connections/${a.json.client_id}/approve`);
    // TST-1044: no callback for an unsigned agent: the operator gets the secret.
    expect(approved.json).toMatchObject({ client_id: a.json.client_id, status: 'approved', delivered: false, connecting_back: false, token_endpoint: `${x.base}/oauth/token` });
    expect(approved.json.client_secret.length).toBeGreaterThan(16);
    expect(approved.json.note).toContain('did not register as a signed OneAgento agent');
    expect((await call(x, 'POST', `/api/v2/a2a/connections/${a.json.client_id}/approve`)).status).toBe(404);
    const b = await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: 'b' } });
    // TST-1045: reject marks the client rejected.
    expect((await call(x, 'POST', `/api/v2/a2a/connections/${b.json.client_id}/reject`)).json).toEqual({ client_id: b.json.client_id, status: 'rejected' });
    expect((await call(x, 'POST', `/api/v2/a2a/connections/${b.json.client_id}/reject`)).status).toBe(404);
    expect((await call(x, 'DELETE', `/api/v2/a2a/connections/${b.json.client_id}`)).status).toBe(404);
    const statuses = (await call(x, 'GET', '/api/v2/a2a/connections')).json.connections.map((c: Json) => [c.name, c.status]);
    expect(statuses.sort()).toEqual([['a', 'approved'], ['b', 'rejected']]);
  });

  it('the token key is its own file (0600), separate from the published identity key (SEC-V16)', async () => {
    const x = await boot();
    const { id, secret } = await approvedClient(x);
    const token = (await tokenFor(x, id, secret)).json.access_token as string;
    const kid = JSON.parse(Buffer.from(token.split('.')[0] as string, 'base64url').toString()).kid as string;
    expect(kid).not.toBe(x.app.kernel.services.get(IDENTITY).agentId);
    expect(statSync(tokenKeyPath(x.root)).mode & 0o777).toBe(0o600);
  });
});

describe('A2A auto_approve is a posture error (SEC-V03, ISS-010)', () => {
  it('SEC-V03: auto_approve is not honoured until a2a_auto_approve is accepted; registrations wait for the operator', async () => {
    const x = await boot('    auto_approve: true\n');
    const { POSTURE } = await import('@oneagento/auth');
    expect(x.app.kernel.services.get(POSTURE).check().find((f) => f.code === 'a2a_auto_approve')).toMatchObject({ level: 'error', surface: 'a2a' });
    const reg = await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: 'agent-z' } });
    expect(reg.status).toBe(202);
    expect(reg.json).toMatchObject({ status: 'pending' });
  });
});

describe('A2A connections between two agents (NET-216…218, SEC-V12…V15)', () => {
  it('X asks Y; Y approves; the secret reaches X signed; X gets a token and calls Y; Y connects back', async () => {
    const x = await boot('    name: Agent-X\n');
    const y = await boot('    name: Agent-Y\n', [{ text: 'Y here.' }]);
    // X registers with Y (signed).
    const asked = await call(x, 'POST', '/api/v2/a2a/peers', { body: { url: `${y.base}/.well-known/agent-card.json` } });
    expect(asked.status).toBe(201);
    expect(asked.json).toMatchObject({ url: y.base, status: 'pending' });
    const pending = (await call(y, 'GET', '/api/v2/a2a/connections?status=pending')).json.connections;
    expect(pending).toEqual([expect.objectContaining({ name: 'Agent-X', agent_card_url: `${x.base}/.well-known/agent-card.json`, signed: true })]);
    // Y approves: X publishes the key it signed with, so the secret goes to X.
    const approved = await call(y, 'POST', `/api/v2/a2a/connections/${pending[0].client_id}/approve`);
    expect(approved.json).toMatchObject({ status: 'approved', delivered: true, connecting_back: true });
    expect(approved.json.client_secret).toBeUndefined();
    const cred = await x.app.kernel.services.get(A2A_CLIENTS).getCredential(y.base);
    expect(cred).toMatchObject({ clientId: pending[0].client_id, status: 'approved' });
    expect((await call(x, 'GET', '/api/v2/a2a/peers')).json.peers).toEqual([expect.objectContaining({ url: y.base, status: 'approved' })]);
    expect(JSON.stringify((await call(x, 'GET', '/api/v2/a2a/peers')).json)).not.toContain(cred?.clientSecret);
    // X uses it.
    const token = (await tokenFor(y, cred?.clientId ?? '', cred?.clientSecret ?? '')).json.access_token as string;
    const r = await send(y, 'hello', token);
    expect(r.json.result.task.artifacts[0].parts[0].text).toBe('Y here.');
    // Y registered with X in turn (auto_connect_back), signed: X sees a pending request from Y.
    await Promise.allSettled([...y.app.kernel.services.get(A2A_OAUTH).background]);
    expect((await call(x, 'GET', '/api/v2/a2a/connections?status=pending')).json.connections).toEqual([expect.objectContaining({ name: 'Agent-Y', signed: true })]);
    expect((await y.app.kernel.services.get(A2A_CLIENTS).getCredential(x.base))?.status).toBe('pending');
  });

  it('SEC-V14: the secret is not sent to an address that does not publish the registering key', async () => {
    const x = await boot();
    const y = await boot();
    // Someone signs a registration with their own key but names X's card.
    const reg = await call(y, 'POST', '/oauth/register', { token: null, body: signedRegistration(newIdentity(), `${x.base}/.well-known/agent-card.json`) });
    const approved = await call(y, 'POST', `/api/v2/a2a/connections/${reg.json.client_id}/approve`);
    expect(approved.json).toMatchObject({ delivered: false, connecting_back: false });
    expect(approved.json.note).toContain('does not publish the key');
    expect(approved.json.client_secret).toBeTruthy();
  });

  it('SEC-V15: approval callbacks pass the egress guard', async () => {
    const x = await boot();
    const y = await boot('', [], { allowLoopback: false });
    const xId = x.app.kernel.services.get(IDENTITY);
    const reg = await call(y, 'POST', '/oauth/register', { token: null, body: signedRegistration(xId, `${x.base}/.well-known/agent-card.json`) });
    const approved = await call(y, 'POST', `/api/v2/a2a/connections/${reg.json.client_id}/approve`);
    expect(approved.json.delivered).toBe(false);
    expect(approved.json.note).toContain('non-public address');
    // Registering with a loopback agent is refused the same way.
    const asked = await call(y, 'POST', '/api/v2/a2a/peers', { body: { url: x.base } });
    expect(asked.status).toBe(400);
    expect(asked.json.code).toBe('egress_refused');
  });

  it('SEC-V12/V13: the accept callback needs our registration there and a signature by the key that agent publishes; both message forms verify', async () => {
    const x = await boot();
    const y = await boot();
    const yId = y.app.kernel.services.get(IDENTITY);
    const at = () => Math.floor(Date.now() / 1000);
    const body = (over: Json = {}) => {
      const t = at();
      return { client_id: 'c-1', client_secret: 's3cret', caller_card_url: `${y.base}/.well-known/agent-card.json`, caller_pubkey: yId.pubkey, signature: yId.sign(acceptMessage(x.base, t)), signed_at: t, ...over };
    };
    const accept = (b: unknown) => call(x, 'POST', '/api/v1/a2a/connections/accept', { token: null, body: b });
    // No registration of ours at Y: refused, nothing stored.
    expect((await accept(body())).json).toMatchObject({ error: 'unknown_registration' });
    expect((await accept(body())).status).toBe(403);
    const store = x.app.kernel.services.get(A2A_CLIENTS);
    await store.putCredential({ targetUrl: y.base, clientId: 'c-1', clientSecret: '', status: 'pending' });
    // Another client id, unsigned, a key Y does not publish, a stale time: all refused.
    expect((await accept(body({ client_id: 'c-2' }))).status).toBe(403);
    expect((await accept(body({ signature: undefined }))).json.error).toBe('invalid_signature');
    const mallory = newIdentity();
    const t = at();
    expect((await accept(body({ caller_pubkey: mallory.pubkey, signature: mallory.sign(acceptMessage(x.base, t)), signed_at: t }))).json.error).toBe('invalid_signature');
    expect((await accept(body({ signed_at: at() - 400 }))).json.error).toBe('signature_expired');
    expect((await store.getCredential(y.base))?.status).toBe('pending');
    // Python's form (the approver's own base) verifies too.
    const t2 = at();
    const ok = await accept(body({ signature: yId.sign(acceptMessage(y.base, t2)), signed_at: t2 }));
    expect(ok.json).toEqual({ status: 'ok' });
    expect(await store.getCredential(y.base)).toMatchObject({ clientId: 'c-1', clientSecret: 's3cret', status: 'approved' });
  });
});

describe('agento a2a connections / peers (NET-220)', () => {
  const io = (env: Record<string, string>): Io & { stdout: string[]; stderr: string[] } => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    return { stdout, stderr, out: (t) => void stdout.push(t), err: (t) => void stderr.push(t), env, cwd: tmpdir() };
  };

  it('TST-1021: lists, approves (showing the secret when it cannot be delivered), rejects and revokes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agento-a2a-cli-'));
    const env = { AGENTO_HOME: join(dir, '.agento') };
    const empty = io(env);
    expect(await main(['a2a', 'connections', 'list'], empty)).toBe(EXIT.ok);
    expect(empty.stdout[0]).toBe('No connections found.');
    // Requests arrive while the agent runs; the CLI works on the same database afterwards.
    const x = await boot('', [], { root: env.AGENTO_HOME });
    const id = (await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: 'agent-y' } })).json.client_id as string;
    const other = (await call(x, 'POST', '/oauth/register', { token: null, body: { client_name: 'agent-z' } })).json.client_id as string;
    await x.app.stop();
    running.splice(running.indexOf(x.app), 1);
    const listed = io(env);
    await main(['a2a', 'connections', 'list', '--status', 'pending'], listed);
    expect(listed.stdout.join('\n')).toMatch(new RegExp(`${id}\\s+pending\\s+agent-y`));
    const approved = io(env);
    expect(await main(['a2a', 'connections', 'approve', id], approved)).toBe(EXIT.ok);
    expect(approved.stdout.join('\n')).toMatch(/client_secret: {2}\S{20,}/);
    expect(await main(['a2a', 'connections', 'approve', id], io(env))).toBe(EXIT.usage);
    expect(await main(['a2a', 'connections', 'reject', other], io(env))).toBe(EXIT.ok);
    expect(await main(['a2a', 'connections', 'revoke', id], io(env))).toBe(EXIT.ok);
    const json = io(env);
    await main(['a2a', 'connections', 'list', '--json'], json);
    expect((JSON.parse(json.stdout.join('\n')) as Json[]).map((c) => c.status).sort()).toEqual(['rejected', 'revoked']);
    const peers = io(env);
    await main(['a2a', 'peers', 'list'], peers);
    expect(peers.stdout).toEqual(['No peers.']);
    expect(await main(['a2a', 'connections', 'list', '--status', 'weird'], io(env))).toBe(EXIT.usage);
  });
});

describe('bound signatures next to Python\'s (spec 14 D2, D4)', () => {
  it('D4: a registration signed for another agent is refused; with require_bound_signatures Python\'s form alone is refused', async () => {
    const x = await boot();
    const k = newIdentity();
    const card = 'https://k.example.test/.well-known/agent-card.json';
    const t = Math.floor(Date.now() / 1000);
    const forX = { ...signedRegistration(k, card, 'K', t), bound_signature: k.sign(registerBoundMessage(card, x.base, t)) };
    expect((await call(x, 'POST', '/oauth/register', { token: null, body: forX })).status).toBe(202);
    // Replayed from a registration meant for another agent (here: https://z.example.test).
    const replay = { ...signedRegistration(k, card, 'K', t), bound_signature: k.sign(registerBoundMessage(card, 'https://z.example.test', t)) };
    expect((await call(x, 'POST', '/oauth/register', { token: null, body: replay })).json).toEqual({ error: 'invalid_client_metadata', error_description: 'the registration was signed for another agent' });
    // Python's form alone still works by default...
    expect((await call(x, 'POST', '/oauth/register', { token: null, body: signedRegistration(k, card, 'K', t) })).status).toBe(202);
    // ...and is refused when the operator requires the bound form; unsigned agents are unaffected.
    const strict = await boot('    require_bound_signatures: true\n');
    expect((await call(strict, 'POST', '/oauth/register', { token: null, body: signedRegistration(k, card, 'K', t) })).json.error_description).toBe('a bound signature is required (a2a.server.require_bound_signatures)');
    expect((await call(strict, 'POST', '/oauth/register', { token: null, body: { ...signedRegistration(k, card, 'K', t), bound_signature: k.sign(registerBoundMessage(card, strict.base, t)) } })).status).toBe(202);
    expect((await call(strict, 'POST', '/oauth/register', { token: null, body: { client_name: 'plain' } })).status).toBe(202);
  });

  it('D2: the bound accept signature covers the client id and the secret, so a swapped secret is refused', async () => {
    const x = await boot();
    const y = await boot();
    const yId = y.app.kernel.services.get(IDENTITY);
    const store = x.app.kernel.services.get(A2A_CLIENTS);
    await store.putCredential({ targetUrl: y.base, clientId: 'c-1', clientSecret: '', status: 'pending' });
    const t = Math.floor(Date.now() / 1000);
    const body = { client_id: 'c-1', client_secret: 'swapped', caller_card_url: `${y.base}/.well-known/agent-card.json`, caller_pubkey: yId.pubkey, signature: yId.sign(acceptMessage(x.base, t)), signed_at: t, bound_signature: yId.sign(acceptBoundMessage(x.base, 'c-1', 'real-secret', t)) };
    const accept = (b: unknown, at = x) => call(at, 'POST', '/api/v1/a2a/connections/accept', { token: null, body: b });
    expect((await accept(body)).json).toEqual({ error: 'invalid_signature', error_description: 'the bound signature does not match these credentials' });
    expect((await store.getCredential(y.base))?.status).toBe('pending');
    expect((await accept({ ...body, client_secret: 'real-secret' })).json).toEqual({ status: 'ok' });
    expect(await store.getCredential(y.base)).toMatchObject({ clientSecret: 'real-secret', status: 'approved' });
    // Required: Python's form alone is refused.
    const strict = await boot('    require_bound_signatures: true\n');
    await strict.app.kernel.services.get(A2A_CLIENTS).putCredential({ targetUrl: y.base, clientId: 'c-9', clientSecret: '', status: 'pending' });
    const t2 = Math.floor(Date.now() / 1000);
    const plain = { client_id: 'c-9', client_secret: 's', caller_card_url: `${y.base}/.well-known/agent-card.json`, caller_pubkey: yId.pubkey, signature: yId.sign(acceptMessage(strict.base, t2)), signed_at: t2 };
    expect((await accept(plain, strict)).json.error_description).toBe('a bound signature is required (a2a.server.require_bound_signatures)');
  });

  it('two Node agents send and check the bound forms, so a strict pair still connects end to end', async () => {
    const y = await boot('    name: Agent-Y\n    require_bound_signatures: true\n    auto_connect_back: false\n');
    const x = await boot('    name: Agent-X\n    require_bound_signatures: true\n');
    const credential = await x.app.kernel.services.get(A2A_OAUTH).connect(y.base);
    expect(credential.status).toBe('pending');
    const pending = (await call(y, 'GET', '/api/v2/a2a/connections?status=pending')).json.connections as Json[];
    expect(pending).toEqual([expect.objectContaining({ name: 'Agent-X', signed: true })]);
    expect((await call(y, 'POST', `/api/v2/a2a/connections/${pending[0]?.client_id}/approve`)).json.delivered).toBe(true);
    expect((await x.app.kernel.services.get(A2A_CLIENTS).getCredential(y.base))?.status).toBe('approved');
  });
});
