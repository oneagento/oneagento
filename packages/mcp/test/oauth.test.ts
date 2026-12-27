import { afterEach, describe, expect, it } from 'vitest';
import { ConfigService, MemoryOverlayStore, MemorySecretStore, SchemaRegistry, SecretResolver, registerCoreSchema } from '@oneagento/config';
import { systemClock } from '@oneagento/contracts';
import { ToolRegistry } from '@oneagento/engine';
import type { ToolContext } from '@oneagento/engine';
import { Diagnostics, silentLogger } from '@oneagento/kernel';
import { CredentialStore, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { McpClientManager, registerMcpSchema } from '../src/index.ts';
import { OAUTH_KIND, OAuthFlows, SignInRequired, StoredOAuthProvider } from '../src/oauth.ts';
import type { ProviderOptions } from '../src/oauth.ts';
import type { OAuthFlow, OAuthRecord } from '../src/oauth.ts';
import { startOAuthMcpServer } from './fixtures/oauth-server.ts';
import type { OAuthFixture } from './fixtures/oauth-server.ts';
import { testDsn } from '@oneagento/testkit';

let db: Db | undefined;
let fixture: OAuthFixture | undefined;
const managers: McpClientManager[] = [];

afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
  await fixture?.close();
  fixture = undefined;
  await db?.destroy();
  db = undefined;
});

async function newDb(): Promise<Db> {
  db = openDb({ dsn: testDsn() });
  expect((await migrate(db)).error).toBeUndefined();
  return db;
}

async function until(check: () => boolean | Promise<boolean>, ms = 8000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('credential store', () => {
  it('keeps values encrypted, bound to their row, and unreadable under another key', async () => {
    const database = await newDb();
    const store = new CredentialStore(database, () => 'key-one');
    await store.put('mcp_oauth', 'remote', { tokens: { access_token: 'very-secret-token' } });
    expect(await store.get('mcp_oauth', 'remote')).toEqual({ tokens: { access_token: 'very-secret-token' } });

    const row = await database.selectFrom('credentials').selectAll().executeTakeFirstOrThrow();
    expect(row.data).not.toContain('very-secret-token');
    expect(row.data.startsWith('v1.')).toBe(true);

    // Copying the ciphertext to another row does not make it readable there.
    await database.insertInto('credentials').values({ kind: 'mcp_oauth', name: 'other', data: row.data, updated_at: 0 }).execute();
    expect(await store.get('mcp_oauth', 'other')).toBeUndefined();
    expect(await new CredentialStore(database, () => 'key-two').get('mcp_oauth', 'remote')).toBeUndefined();

    expect(await store.names('mcp_oauth')).toEqual(['other', 'remote']);
    expect(await store.delete('mcp_oauth', 'remote')).toBe(true);
    expect(await store.get('mcp_oauth', 'remote')).toBeUndefined();
    await expect(new CredentialStore(database, () => undefined).put('k', 'n', 1)).rejects.toThrow(/no writable secret store/);
  });
});

describe('sign-in flows', () => {
  const at = { now: 1_000 };
  const flows = () => new OAuthFlows({ now: () => at.now, ttlMs: () => 60_000 });
  const authorize = (state: string) => new URL(`https://as.example/authorize?state=${state}`);

  it('finds a flow by its state only, once (TST-0976, TST-0977, TST-0979)', async () => {
    const f = flows();
    const flow = f.create('remote');
    f.bind(flow, authorize('s1'));
    expect(f.callback('nope', { code: 'c' })).toBeUndefined();
    const waiting = f.waitForCode(flow);
    expect(f.callback('s1', { code: 'the-code' })?.id).toBe(flow.id);
    await expect(waiting).resolves.toBe('the-code');
    expect(f.callback('s1', { code: 'again' })).toBeUndefined();
    expect(f.get(flow.id)?.authorizeUrl).toContain('state=s1');
  });

  it('passes on an error from the server, and keeps a code that arrives before anyone waits (TST-0978)', async () => {
    const f = flows();
    const a = f.create('a');
    f.bind(a, authorize('sa'));
    const waiting = f.waitForCode(a);
    f.callback('sa', { error: 'access_denied: no' });
    await expect(waiting).rejects.toThrow('access_denied: no');

    const b = f.create('b');
    f.bind(b, authorize('sb'));
    f.callback('sb', { code: 'early' });
    await expect(f.waitForCode(b)).resolves.toBe('early');
  });

  it('abandons an older sign-in to the same server, and expires old flows', async () => {
    const f = flows();
    const first = f.create('remote');
    const firstWait = f.waitForCode(first);
    const second = f.create('remote');
    await expect(firstWait).rejects.toThrow(/newer sign-in/);
    expect(f.get(first.id)?.status).toBe('error');

    at.now += 61_000;
    expect(f.get(second.id)?.status).toBe('error');
    expect(f.get(second.id)?.error).toMatch(/not finished in time/);
    at.now += 61_000;
    expect(f.get(second.id)).toBeUndefined();
  });

  it('forgets the state of a flow that ended, and finds a flow by its id (TST-0980, TST-0981)', () => {
    const f = flows();
    const old = f.create('remote');
    f.bind(old, authorize('s-old'));
    const current = f.create('remote'); // abandons the older one
    expect(f.callback('s-old', { code: 'x' })).toBeUndefined();
    expect(f.get(old.id)).toBe(old);
    expect(f.get(current.id)).toBe(current);
    expect(f.get('does-not-exist')).toBeUndefined();
  });
});

describe('stored sign-in for one MCP server', () => {
  const CALLBACK = 'http://localhost:9003/oauth/callback';
  const provider = (store: CredentialStore, opts: Partial<ProviderOptions> = {}) => new StoredOAuthProvider({ client: 'my-connector', store, redirectUrl: CALLBACK, ...opts });
  const interactive = { onAuthorize: () => undefined };

  it('keeps tokens and the client registration per server, readable after a restart (TST-0971, TST-0972, TST-0973)', async () => {
    const store = new CredentialStore(await newDb(), () => 'test-key');
    const a = provider(store, { client: 'connector-a', ...interactive });
    expect(await a.tokens()).toBeUndefined();
    expect(await a.clientInformation()).toBeUndefined();
    await a.saveTokens({ access_token: 'abc123', token_type: 'Bearer', expires_in: 3600, refresh_token: 'r1' });
    await a.saveClientInformation({ client_id: 'client-xyz', client_secret: 's3cr3t', redirect_uris: [CALLBACK] });

    const restarted = provider(store, { client: 'connector-a' });
    expect(await restarted.tokens()).toMatchObject({ access_token: 'abc123', refresh_token: 'r1' });
    expect(await restarted.clientInformation()).toMatchObject({ client_id: 'client-xyz', client_secret: 's3cr3t' });
    expect(await provider(store, { client: 'connector-b' }).tokens()).toBeUndefined();
  });

  it('fails at once when a sign-in would be needed and nobody is there to do it (TST-0982, TST-0983)', async () => {
    const store = new CredentialStore(await newDb(), () => 'test-key');
    const p = provider(store);
    expect(() => p.redirectToAuthorization(new URL('https://example.com/authorize?state=x'))).toThrow(SignInRequired);
    expect(p.signInRequired).toBe(true);
    // No browser sign-in is waiting for a callback, so there is no code to exchange.
    expect(() => p.codeVerifier()).toThrow(/no sign-in is in progress/);
    // Nor does it register a client of its own.
    await expect(provider(store).clientInformation()).rejects.toThrow(SignInRequired);
  });

  it('calls back to the given address, sending a client secret only when there is one (TST-0985)', async () => {
    const store = new CredentialStore(await newDb(), () => 'test-key');
    expect(provider(store).clientMetadata).toMatchObject({ redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' });
    expect(provider(store, { ownClient: { clientId: 'c' } }).clientMetadata.token_endpoint_auth_method).toBe('none');
    expect(provider(store, { ownClient: { clientId: 'c', clientSecret: 's3cr3t' } }).clientMetadata.token_endpoint_auth_method).toBe('client_secret_post');
  });

  it('offers a configured client id before any sign-in, and leaves a stored registration alone (TST-0986, TST-0987)', async () => {
    const store = new CredentialStore(await newDb(), () => 'test-key');
    expect(await provider(store, { ownClient: { clientId: 'preconfigured-client' } }).clientInformation()).toMatchObject({ client_id: 'preconfigured-client', redirect_uris: [CALLBACK] });

    const registered = { client_id: 'already-registered-via-dcr', redirect_uris: [CALLBACK], grant_types: ['authorization_code'], response_types: ['code'] };
    await provider(store, interactive).saveClientInformation(registered);
    await provider(store, { ownClient: { clientId: 'ignored-if-already-stored' } }).clientInformation();
    expect((await store.get<OAuthRecord>(OAUTH_KIND, 'my-connector'))?.client).toEqual(registered);
  });
});

function setup(database: Db, yaml: string, secrets: Record<string, string> = {}) {
  const registry = new SchemaRegistry();
  registerCoreSchema(registry);
  registerMcpSchema(registry);
  const config = new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text: yaml, source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
  const tools = new ToolRegistry();
  const diagnostics = new Diagnostics();
  const store = new CredentialStore(database, () => 'test-key');
  const events: { sessionId: string; type: string; payload: unknown }[] = [];
  const manager = new McpClientManager({
    config, secrets: new SecretResolver([new MemorySecretStore(secrets)]), tools, diagnostics, logger: silentLogger, clock: systemClock, baseDir: process.cwd(),
    supervisor: { baseDelayMs: 50, maxDelayMs: 200, jitter: 0 },
    oauth: { store: () => store, defaultRedirectUrl: () => 'http://localhost:14014/oauth/callback', flowTtlMs: () => 60_000, notify: (sessionId, type, payload) => events.push({ sessionId, type, payload }) },
  });
  managers.push(manager);
  return { manager, tools, diagnostics, store, events };
}

/** What the user's browser does: open the sign-in address and follow the redirect back. */
async function browserSignIn(manager: McpClientManager, flow: OAuthFlow) {
  await until(() => flow.authorizeUrl !== undefined || flow.status !== 'pending');
  const res = await fetch(flow.authorizeUrl as string, { redirect: 'manual' });
  const back = new URL(res.headers.get('location') as string);
  expect(back.pathname).toBe('/oauth/callback');
  const state = back.searchParams.get('state') as string;
  const error = back.searchParams.get('error');
  return manager.flows.callback(state, error ? { error } : { code: back.searchParams.get('code') as string });
}

const run = (tools: ToolRegistry, name: string) => (tools.get(name) as NonNullable<ReturnType<ToolRegistry['get']>>).execute({}, { signal: new AbortController().signal } as unknown as ToolContext);

describe('MCP server behind OAuth', () => {
  it('waits for a sign-in instead of retrying, then signs in through the browser and stays signed in', async () => {
    fixture = await startOAuthMcpServer();
    const database = await newDb();
    const yaml = `mcp:\n  clients:\n    - {id: remote, transport: http, url: "${fixture.url}", trust: reviewed, auth: {mode: oauth}}\n`;
    const { manager, tools, diagnostics, store, events } = setup(database, yaml);

    await manager.reconcile();
    await until(() => manager.status()[0]?.state === 'sign_in_required');
    expect(manager.status()[0]).toMatchObject({ auth: 'oauth', tools: [] });
    // Without a person to sign in, nothing is registered with the server.
    expect(fixture.registrations).toEqual([]);
    expect(diagnostics.get('mcp:remote:sign-in')?.status).toBe('degraded');
    expect(await manager.signInState('remote')).toEqual({ signedIn: false });

    const flow = manager.startSignIn('remote', { redirectUrl: 'http://127.0.0.1:9999/oauth/callback', sessionId: 'ses_1' });
    expect(flow.status).toBe('pending');
    expect((await browserSignIn(manager, flow))?.id).toBe(flow.id);
    await until(() => flow.status !== 'pending');
    expect(flow).toMatchObject({ status: 'connected', tools: ['whoami'] });
    expect(fixture.registrations).toEqual([{ client_id: 'dcr-1', redirect_uris: ['http://127.0.0.1:9999/oauth/callback'] }]);
    expect(events.map((e) => e.type)).toEqual(['mcp.sign_in', 'mcp.connected']);
    expect(events[0]).toMatchObject({ sessionId: 'ses_1', payload: { client: 'remote', flowId: flow.id } });

    await until(() => tools.get('whoami') !== undefined);
    expect(manager.status()[0]?.state).toBe('connected');
    expect(await run(tools, 'whoami')).toMatchObject({ status: 'ok', content: [{ type: 'text', text: 'signed in' }] });
    const record = await store.get<OAuthRecord>(OAUTH_KIND, 'remote');
    expect(record).toMatchObject({ redirectUrl: 'http://127.0.0.1:9999/oauth/callback', client: { client_id: 'dcr-1' } });
    expect(record?.tokens?.refresh_token).toBeTruthy();
    expect(await manager.signInState('remote')).toMatchObject({ signedIn: true });

    // A restart reuses the stored tokens; an expired access token is refreshed without anyone.
    await manager.stop();
    fixture.expireAccessTokens();
    const again = setup(database, yaml);
    await again.manager.reconcile();
    await until(() => again.tools.get('whoami') !== undefined);
    expect(fixture.tokenRequests.map((r) => r.grant_type)).toEqual(['authorization_code', 'refresh_token']);
    expect(fixture.registrations).toHaveLength(1);

    // Signing out forgets the tokens; the server waits for a sign-in again.
    expect(await again.manager.signOut('remote')).toBe(true);
    expect(await again.manager.signInState('remote')).toEqual({ signedIn: false }); // TST-0975
    await until(() => again.manager.status()[0]?.state === 'sign_in_required');
    expect(again.tools.get('whoami')).toBeUndefined();
  });

  it('uses your own OAuth client without registering one, sending its secret', async () => {
    fixture = await startOAuthMcpServer();
    fixture.preRegister('my-client', 'my-secret');
    const database = await newDb();
    const { manager, tools } = setup(database, `mcp:\n  clients:\n    - {id: own, transport: http, url: "${fixture.url}", trust: reviewed, auth: {mode: oauth, client_id: my-client, client_secret: "\${secret:OWN_SECRET}"}}\n`, { OWN_SECRET: 'my-secret' });
    expect(manager.referencedSecrets()).toEqual(['OWN_SECRET']);
    const flow = manager.startSignIn('own', { redirectUrl: 'http://localhost:1/oauth/callback' });
    await browserSignIn(manager, flow);
    await until(() => flow.status !== 'pending');
    expect(flow.status).toBe('connected');
    expect(fixture.registrations).toEqual([]);
    expect(fixture.tokenRequests[0]).toMatchObject({ grant_type: 'authorization_code', client_id: 'my-client', client_secret: 'my-secret' });
    await until(() => tools.get('whoami') !== undefined);
  });

  it('reports a refused sign-in to the conversation, and refuses to sign in to a server that does not use OAuth', async () => {
    fixture = await startOAuthMcpServer();
    const database = await newDb();
    const { manager, events } = setup(database, `mcp:\n  clients:\n    - {id: remote, transport: http, url: "${fixture.url}", auth: {mode: oauth}, enabled: false}\n    - {id: plain, transport: http, url: "${fixture.url}", enabled: false}\n`);
    fixture.denyNext('access_denied', 'the user said no');
    const flow = manager.startSignIn('remote', { redirectUrl: 'http://localhost:1/oauth/callback', sessionId: 'ses_2' });
    await browserSignIn(manager, flow);
    await until(() => flow.status !== 'pending');
    expect(flow.status).toBe('error');
    expect(flow.error).toContain('access_denied');
    expect(events.at(-1)).toMatchObject({ sessionId: 'ses_2', type: 'mcp.sign_in_failed', payload: { client: 'remote' } });

    expect(() => manager.startSignIn('plain', { redirectUrl: 'x' })).toThrow(/does not use OAuth/);
    expect(() => manager.startSignIn('missing', { redirectUrl: 'x' })).toThrow(/no MCP server named/);
  });

  it('only allows OAuth on http and sse servers', () => {
    const registry = new SchemaRegistry();
    registerCoreSchema(registry);
    registerMcpSchema(registry);
    const config = new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text: 'mcp:\n  clients:\n    - {id: s, command: x, auth: {mode: oauth}}\n', source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
    expect(config.issues().some((i) => /OAuth sign-in only works/.test(i.message))).toBe(true);
  });
});
