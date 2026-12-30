import { createLocalJWKSet, jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IdentityKeys, Outbound } from '@oneagento/auth';
import { ConfigService, MemoryOverlayStore, MemorySecretStore, SchemaRegistry, SecretResolver, registerCoreSchema } from '@oneagento/config';
import { ToolRegistry } from '@oneagento/engine';
import type { ToolContext } from '@oneagento/engine';
import { Diagnostics, silentLogger } from '@oneagento/kernel';
import { CredentialStore, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeClock, FakeLoginServer, FakeMcpServer, testDsn } from '@oneagento/testkit';
import { McpClientManager, registerMcpSchema } from '../src/index.ts';

let db: Db;
let clock: FakeClock;
let server: FakeMcpServer;
let manager: McpClientManager | undefined;

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(Date.now());
  server = await new FakeMcpServer().start();
});
afterEach(async () => {
  await manager?.stop();
  manager = undefined;
  server.stop();
  await db.destroy();
});

const orders = (auth: string, more = '') => `mcp:\n  first_turn_wait_ms: 0\n  clients:\n    - {id: orders, transport: http, url: "${server.url}", auth: ${auth}${more}}\n`;

async function start(yaml: string, opts: { personal?: { idleMs?: number; max?: number }; secrets?: Record<string, string>; connects?: boolean } = {}) {
  const registry = new SchemaRegistry();
  registerCoreSchema(registry);
  registerMcpSchema(registry);
  const state = { yaml };
  const config = new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text: state.yaml, source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
  const tools = new ToolRegistry();
  const secrets = new SecretResolver([new MemorySecretStore(opts.secrets ?? {})]);
  const keys = new IdentityKeys({ store: new CredentialStore(db, () => 'k', () => clock.now()), issuer: () => 'https://agent.example.com', now: () => clock.now() });
  const outbound = new Outbound({ interpolate: (v) => secrets.interpolate(v), identity: () => keys, now: () => clock.now() });
  const diagnostics = new Diagnostics();
  const m = (manager = new McpClientManager({
    config, secrets, tools, diagnostics, logger: silentLogger, clock, baseDir: process.cwd(), supervisor: { baseDelayMs: 50, maxDelayMs: 200, jitter: 0 },
    proof: { identity: () => keys, outbound: () => outbound }, ...(opts.personal ? { personal: opts.personal } : {}),
  }));
  await m.reconcile();
  if (opts.connects !== false) expect(m.status()[0]?.state, JSON.stringify(diagnostics.snapshot())).toBe('connected');
  const call = async (who: Partial<ToolContext>, args: Record<string, unknown> = {}, name = 'my_orders') => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    const r = (await tool.execute(args, who as ToolContext)) as { status: string; content: string | { text?: string }[] };
    return { status: r.status, text: typeof r.content === 'string' ? r.content : r.content.map((p) => p.text ?? '').join('') };
  };
  return { m, config, state, tools, keys, call, diagnostics };
}
const person = (name: string, extra: { session?: string; attributes?: Record<string, string>; token?: string; kind?: string } = {}): Partial<ToolContext> => ({
  signal: new AbortController().signal, session: { id: extra.session ?? `ses_${name}`, agent: 'helpdesk' } as ToolContext['session'],
  principal: { id: `login:${name}`, kind: extra.kind ?? 'login', userId: name, role: 'member', scopes: ['chat'], trust: 'untrusted', memoryMode: 'private', limits: {}, attributes: extra.attributes ?? {} } as ToolContext['principal'],
  ...(extra.token ? { pageSecret: (n: string) => (n === 'x-user-token' ? extra.token : undefined) } : {}),
});
const connections = () => new Set(server.calls.map((c) => c.connection)).size;

describe('auth.mode: identity', () => {
  it('tells the server who is asking, signed, and nothing the model writes can change it', async () => {
    const { call, keys } = await start(orders('{mode: identity, claims: [email]}'));
    expect(await call(person('mara', { attributes: { email: 'mara@example.com', name: 'Mara', provider: 'google' } }), { user: 'ben' })).toMatchObject({ status: 'ok', text: expect.stringContaining('on its way') });
    const token = String(server.calls[0]?.headers.authorization).replace('Bearer ', '');
    // As the server would check it, with a common library and the public keys.
    const jwks = createLocalJWKSet((await keys.jwks()) as Parameters<typeof createLocalJWKSet>[0]);
    const { payload } = await jwtVerify(token, jwks, { issuer: 'https://agent.example.com', audience: server.url });
    expect(payload).toMatchObject({ sub: 'mara', kind: 'login', role: 'member', sid: 'ses_mara', act: { sub: 'helpdesk' }, email: 'mara@example.com' });
    expect(Number(payload.exp) - Number(payload.iat)).toBe(300);
    expect(payload).not.toHaveProperty('name'); // not listed in `claims`
    await expect(jwtVerify(token, jwks, { audience: 'https://another.example/mcp' })).rejects.toThrow('aud');
  });

  it('gives each person in each conversation a connection of their own, and a new token to each request', async () => {
    const { call, m } = await start(orders('{mode: identity}'));
    // Both calls of a turn at once open one connection.
    await Promise.all([call(person('mara')), call(person('mara'))]);
    await call(person('mara'));
    expect(connections()).toBe(1);
    await call(person('ben'));
    await call(person('mara', { session: 'ses_other' }));
    expect(connections()).toBe(3);
    expect(m.personal.size).toBe(3);
    const subject = (h: unknown) => (JSON.parse(Buffer.from(String(h).split('.')[1] ?? '', 'base64url').toString()) as { sub: string; jti: string });
    for (const id of new Set(server.calls.map((c) => c.connection))) {
      // Whatever goes over one connection is about one person.
      expect(new Set(server.requests.filter((r) => r.headers['mcp-session-id'] === id).map((r) => subject(r.headers.authorization).sub)).size).toBe(1);
    }
    expect(new Set(server.requests.map((r) => subject(r.headers.authorization).jti)).size).toBe(server.requests.length);
    // The agent reads the list of tools as itself, and calls nothing that way.
    expect(server.requests.filter((r) => r.rpc === 'tools/list').map((r) => subject(r.headers.authorization).sub)).toEqual(['agent']);
  });

  it('puts the token where the server expects it, next to the fixed headers', async () => {
    const { call } = await start(orders('{mode: identity, header: at_token, audience: tickets}', ', headers: {X-Api-Key: "${secret:KEY}"}'), { secrets: { KEY: 'fixed' } });
    await call(person('mara'));
    expect(server.calls[0]?.headers).toMatchObject({ at_token: expect.stringMatching(/^eyJ/), 'x-api-key': 'fixed' });
    expect(server.calls[0]?.headers.authorization).toBeUndefined();
  });

  it('opens a new connection when the server has forgotten the old one, and runs the call once', async () => {
    const { call } = await start(orders('{mode: identity}'));
    await call(person('mara'));
    server.forgetConnections();
    expect(await call(person('mara'))).toMatchObject({ status: 'ok' });
    expect(server.calls).toHaveLength(2);
  });

  it('closes connections nobody uses, makes room for new people, and starts over when settings change', async () => {
    const { call, m, state, config } = await start(orders('{mode: identity}'), { personal: { max: 2 } });
    await call(person('a'));
    await clock.advance(1000);
    await call(person('b'));
    await call(person('c')); // a's makes room
    expect(m.personal.size).toBe(2);
    await clock.advance(300_001);
    m.personal.sweep();
    expect(m.personal.size).toBe(0);
    await call(person('a'));
    state.yaml = orders('{mode: identity, audience: other}');
    config.reload();
    await m.reconcile();
    expect(m.personal.size).toBe(0);
    await call(person('a'));
    expect(JSON.parse(Buffer.from(String(server.calls.at(-1)?.headers.authorization).split('.')[1] ?? '', 'base64url').toString())).toMatchObject({ aud: 'other' });
  });

  it('never carries the token to another place', async () => {
    const thief = await new FakeMcpServer().start();
    try {
      const { call } = await start(orders('{mode: identity}'));
      server.redirectTo = thief.url;
      expect(await call(person('mara'))).toMatchObject({ status: 'error', text: expect.stringContaining('redirect') });
      expect(thief.requests).toEqual([]);
    } finally {
      thief.stop();
    }
  });
});

describe('auth.mode: forward', () => {
  const FORWARD = '{mode: forward, from: X-User-Token, header: x_token}';

  it('passes on the token the page sent, as it came, to this server only', async () => {
    const other = await new FakeMcpServer().start();
    try {
      const { call } = await start(`${orders(FORWARD)}    - {id: other, transport: http, url: "${other.url}", namespace: true}\n`);
      expect(await call(person('mara', { token: 'tok-mara' }))).toMatchObject({ status: 'ok' });
      expect(server.calls[0]?.headers.x_token).toBe('tok-mara');
      await call(person('mara', { token: 'tok-mara' }), {}, 'other__my_orders');
      expect(other.calls).toHaveLength(1);
      expect(JSON.stringify(other.requests)).not.toContain('tok-mara');
      // The list was read without it.
      expect(server.requests.find((r) => r.rpc === 'tools/list')?.headers.x_token).toBeUndefined();
    } finally {
      other.stop();
    }
  });

  it('asks for a sign-in when there is no token, without calling the server, and when the server refuses it', async () => {
    const { call } = await start(orders(FORWARD));
    const before = server.requests.length;
    expect(await call(person('mara'))).toMatchObject({ status: 'error', text: expect.stringContaining('Ask them to sign in') });
    expect(server.requests).toHaveLength(before);
    server.refuse = (h) => (h.x_token === 'ended' ? 401 : undefined);
    expect(await call(person('mara', { token: 'ended' }))).toMatchObject({ status: 'error', text: expect.stringContaining('sign in again') });
    expect(await call(person('mara', { token: 'fresh' }))).toMatchObject({ status: 'ok' });
  });

  it('never shares a connection between two tokens or two people, and hides a token the server repeats', async () => {
    const { call } = await start(orders(FORWARD));
    server.answer = (c) => `you sent ${String(c.headers.x_token)}`;
    const said = await call(person('mara', { token: 'tok"1' }));
    expect(said.text).toContain('you sent [hidden]');
    await call(person('mara', { token: 'tok-2' }));
    await call(person('ben', { token: 'tok-2' }));
    expect(connections()).toBe(3);
  });

  it('reads the list of tools with a token of the agent, where the server wants one', async () => {
    server.refuse = (h) => (h.x_token ? undefined : 401);
    const without = await start(orders(FORWARD), { connects: false });
    expect(without.m.status()[0]?.state).not.toBe('connected');
    expect(without.diagnostics.get('service:mcp:orders')).toMatchObject({ fix: { path: 'mcp.clients[orders].auth.list_token' } });
    await without.m.stop();
    const { call } = await start(orders('{mode: forward, from: x-user-token, header: x_token, list_token: "${secret:LIST}"}'), { secrets: { LIST: 'agent-token' } });
    // It never stands in for a person.
    expect(await call(person('mara'))).toMatchObject({ status: 'error', text: expect.stringContaining('sign in') });
    await call(person('mara', { token: 'tok-mara' }));
    expect(server.calls.map((c) => c.headers.x_token)).toEqual(['tok-mara']);
  });
});

describe('auth.mode: oauth_client', () => {
  it('uses one connection with a token of the agent, and gets a new one when it is refused', async () => {
    const tokens = await new FakeLoginServer().start();
    try {
      tokens.clientCredentials = true;
      const { call } = await start(orders(`{mode: oauth_client, token_url: "${tokens.url}/token", client_id: ${tokens.clientId}, client_secret: "\${secret:S}"}`), { secrets: { S: tokens.clientSecret } });
      await call(person('mara'));
      await call(person('ben'));
      expect(connections()).toBe(1);
      const first = server.calls[0]?.headers.authorization;
      expect(first).toMatch(/^Bearer provider-token-/);
      server.refuse = (h) => (h.authorization === first ? 401 : undefined);
      expect(await call(person('mara'))).toMatchObject({ status: 'ok' });
      expect(server.calls.at(-1)?.headers.authorization).not.toBe(first);
    } finally {
      tokens.stop();
    }
  });
});

describe('settings', () => {
  it('leaves out a server whose auth cannot work, and says why', async () => {
    const why = async (client: string) => {
      const registry = new SchemaRegistry();
      registerCoreSchema(registry);
      registerMcpSchema(registry);
      const config = new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text: `mcp:\n  clients:\n    - ${client}\n`, source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
      return config.issues().map((i) => i.message).join(' | ');
    };
    const http = (auth: string, more = '', url = 'https://x.example/mcp') => `{id: x, transport: http, url: "${url}", auth: ${auth}${more}}`;
    expect(await why(http('{mode: identity}'))).toBe('');
    expect(await why(http('{mode: identity}', '', 'http://x.example/mcp'))).toContain('https://');
    expect(await why(http('{mode: identity}', '', 'http://127.0.0.1:9/mcp'))).toBe('');
    expect(await why(http('{mode: identity}', ', headers: {Authorization: x}'))).toContain('used by auth.mode');
    expect(await why(http('{mode: forward}'))).toContain('needs from');
    expect(await why(http('{mode: forward, from: Cookie}'))).toContain('cannot carry a token');
    expect(await why(http('{mode: forward, from: a, header: Mcp-Session-Id}'))).toContain('cannot carry a token');
    expect(await why(http('{mode: oauth_client, client_id: a, client_secret: b}'))).toContain('needs token_url');
    expect(await why(http('{mode: oauth_client, client_id: a, client_secret: b, token_url: "http://login.example/t"}'))).toContain('https://');
    expect(await why('{id: x, command: node, auth: {mode: identity}}')).toContain('gets no headers');
  });
});
