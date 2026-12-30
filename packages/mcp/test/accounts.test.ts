import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Principal } from '@oneagento/contracts';
import { ConnectionStore, CredentialStore, OneTimeStore, migrate, openDb } from '@oneagento/store';
import type { Db } from '@oneagento/store';
import { FakeCalendar, FakeClock, testDsn } from '@oneagento/testkit';
import { McpClientConfig, PersonAccounts, extraParams, loginAddress } from '../src/index.ts';
import type { AccountDeps } from '../src/index.ts';

let db: Db;
let cal: FakeCalendar;
let clock: FakeClock;
let config: McpClientConfig;
const mara = { id: 'login:mara', kind: 'login', userId: 'mara', scopes: ['connections:own'] } as unknown as Principal;
const SECRET = 's'.repeat(43);
const pageChallenge = createHash('sha256').update(SECRET).digest('base64url');

beforeEach(async () => {
  cal = await new FakeCalendar().start();
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  clock = new FakeClock(Date.now());
  config = McpClientConfig.parse({ id: 'calendar', transport: 'http', url: cal.mcp.url, auth: { mode: 'oauth', per: 'user' } });
});
afterEach(async () => {
  cal.stop();
  await db.destroy();
});

/** One server of possibly several that share the database. */
function server(own: AccountDeps['own'] = () => ({})): PersonAccounts {
  const credentials = new CredentialStore(db, () => 'k', () => clock.now());
  const store = new ConnectionStore(db, () => credentials, () => clock.now());
  const oneTime = new OneTimeStore(db, () => credentials, () => clock.now());
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as unknown as AccountDeps['logger'];
  return new PersonAccounts({ store: () => store, oneTime: () => oneTime, credentials: () => credentials, clients: () => [config], own, clock, logger, audit: () => undefined });
}
const begin = (s: PersonAccounts) => s.begin('calendar', mara, { returnTo: new URL('https://shop.example.com/'), pageChallenge, redirectUri: 'https://agent.example.com/connect/callback/calendar' });
const back = async (s: PersonAccounts, address: string, change: (q: URLSearchParams) => void = () => undefined) => {
  const q = (await cal.visit(address)).searchParams;
  change(q);
  return new URLSearchParams((await s.returned('calendar', q))?.hash.slice(1));
};
const connect = async (s: PersonAccounts, end = s) => end.finish((await back(s, await begin(s))).get('agento_connect') ?? '', SECRET, mara);
const renewals = () => cal.log.filter((l) => l.form.get('grant_type') === 'refresh_token').length;

describe('accounts of people at MCP servers', () => {
  it('a sign-in may begin at one server and end at another, and lasts across a restart', async () => {
    expect(await connect(server(), server())).toEqual({ service: 'calendar', title: 'Calendar' });
    const token = await server().token('calendar', 'mara');
    expect(cal.who(`Bearer ${token}`)).toBe('mara');
  });

  it('several servers renew a key once, before it ends', async () => {
    await connect(server());
    const first = await server().token('calendar', 'mara');
    expect(renewals()).toBe(0);
    clock.advance(3600_000 - 30_000);
    const all = await Promise.all(Array.from({ length: 6 }, () => server().token('calendar', 'mara')));
    expect(renewals()).toBe(1);
    expect(new Set(all).size).toBe(1);
    expect(all[0]).not.toBe(first);
  });

  it('a login server that is away ends nothing; a key that is still good is used meanwhile', async () => {
    const s = server();
    await connect(s);
    const token = await s.token('calendar', 'mara');
    cal.down = true;
    clock.advance(3600_000 - 30_000);
    expect(await s.token('calendar', 'mara')).toBe(token);
    await expect(s.token('calendar', 'mara', token === undefined ? {} : { refused: token })).rejects.toThrow('could not be renewed just now');
    clock.advance(40_000);
    await expect(s.token('calendar', 'mara')).rejects.toThrow('could not be renewed just now');
    cal.down = false;
    expect(await s.token('calendar', 'mara')).not.toBe(token);
  });

  it('disconnecting while a key is being renewed ends the new key too', async () => {
    const s = server();
    await connect(s);
    clock.advance(3600_000);
    cal.duringRenewal = async () => { await db.deleteFrom('connections').execute(); };
    expect(await s.token('calendar', 'mara')).toBeUndefined();
    expect(cal.log.at(-1)?.path).toBe('/revoke');
  });

  it('an answer of another login server, a cancelled one, and one that comes twice connect nothing', async () => {
    const s = server();
    expect((await back(s, await begin(s), (q) => q.set('iss', 'https://evil.example'))).get('agento_connect_error')).toBe('failed');
    expect((await back(s, await begin(s), (q) => q.set('iss', cal.login))).get('agento_connect')).toBeTruthy();
    cal.cancel = true;
    expect((await back(s, await begin(s))).get('agento_connect_error')).toBe('cancelled');
    cal.cancel = false;
    const q = (await cal.visit(await begin(s))).searchParams;
    expect(await s.returned('calendar', q)).toBeDefined();
    expect(await s.returned('calendar', q)).toBeUndefined();
    const late = (await cal.visit(await begin(s))).searchParams;
    clock.advance(10 * 60_000 + 1);
    expect(await s.returned('calendar', late)).toBeUndefined();
    expect(await s.connected('calendar', 'mara')).toBe(false);
  });

  it('a key stays with the server it was given for', async () => {
    const s = server();
    await connect(s);
    config = { ...config, url: 'https://elsewhere.example/mcp' };
    expect(await s.token('calendar', 'mara')).toBeUndefined();
    expect(await s.connected('calendar', 'mara')).toBe(false);
  });

  it('a server that says it is another one, or names a login on this computer, is refused', async () => {
    cal.mcp.pages['/.well-known/oauth-protected-resource/mcp'] = { resource: 'https://bank.example/mcp', authorization_servers: [cal.login] };
    await expect(begin(server())).rejects.toThrow('says that it is https://bank.example/mcp');
    cal.log.length = 0;
    // The MCP server is elsewhere, and its login is said to be here.
    config = { ...config, url: 'https://mcp.example.invalid/mcp' };
    await expect(begin(server(() => ({ client: { client_id: 'x' }, login: { address: cal.login } })))).rejects.toThrow('cannot be connected just now');
    expect(cal.log).toEqual([]);
  });

  it('a key without an end or a way to renew it is asked for again only when it is refused', async () => {
    cal.renewable = false;
    const s = server();
    await connect(s);
    const token = await s.token('calendar', 'mara');
    clock.advance(3600_000 - 1000);
    expect(await s.token('calendar', 'mara')).toBe(token);
    clock.advance(2000);
    expect(await s.token('calendar', 'mara')).toBeUndefined();
    expect(await s.connected('calendar', 'mara')).toBe(false);
  });

  it('knows what Google and GitHub need', () => {
    expect(extraParams(config, 'https://accounts.google.com')).toEqual({ access_type: 'offline', prompt: 'consent' });
    expect(extraParams({ ...config, auth: { ...config.auth, authorize_params: { audience: 'x' } } }, 'https://id.example')).toEqual({ audience: 'x' });
    expect(loginAddress({ kind: 'github', client_id: 'x' }).metadata?.token_endpoint).toBe('https://github.com/login/oauth/access_token');
  });
});
