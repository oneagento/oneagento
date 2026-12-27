import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Task } from '@a2a-js/sdk';
import { A2A_CLIENTS, ReplyCollector, cleanUrl, staticTokenFor, tokenUrlOf } from '@oneagento/a2a';
import { CONFIG } from '@oneagento/config';
import { TOOLS } from '@oneagento/engine';
import type { RegisteredTool, ToolOutput } from '@oneagento/engine';
import { CONVERSATIONS, DB } from '@oneagento/store';
import { EXIT, main } from '../src/index.ts';
import type { Io } from '../src/index.ts';
import { boot, call, running } from './a2a-harness.ts';
import type { Instance, Json } from './a2a-harness.ts';

const CLIENT_ON = 'a2a:\n  client:\n    enabled: true\n';
const operator = { kind: 'operator' as const, id: 'test', via: 'api' as const };

const tool = (at: Instance, name: string): RegisteredTool | undefined => at.app.kernel.services.get(TOOLS).get(name);
async function run(at: Instance, name: string, args: Json, session = 's-1'): Promise<{ status: string; text: string; ledger: Json[] }> {
  const t = tool(at, name);
  if (!t) throw new Error(`no tool ${name}`);
  const out = (await t.execute(t.input.parse(args), { session: { id: session }, signal: new AbortController().signal } as never)) as Exclude<ToolOutput, string>;
  return { status: out.status ?? 'ok', text: String(out.content), ledger: (out.ledger ?? []) as Json[] };
}

/** An agent that is not OneAgento: a card without OAuth and a JSON-RPC endpoint that records what it got. */
interface Plain { base: string; seen: { auth?: string; body: Json }[]; paths: string[]; close(): Promise<void> }
const plains: Plain[] = [];
async function plainAgent(card: (base: string) => Json = () => ({})): Promise<Plain> {
  const seen: Plain['seen'] = [];
  const paths: string[] = [];
  const body = (req: IncomingMessage) => new Promise<string>((resolve) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => resolve(s));
  });
  let base = '';
  const server: Server = createServer(async (req, res) => {
    paths.push(req.url ?? '');
    if (req.url === '/.well-known/agent-card.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        name: 'Plain', version: '2.0.0', description: 'A plain agent.', capabilities: { streaming: false },
        supportedInterfaces: [{ protocolBinding: 'JSONRPC', url: `${base}/rpc`, protocolVersion: '1.0' }],
        defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain', 'application/json'],
        skills: [{ id: 'echo', name: 'Echo', description: '', tags: [] }],
        ...card(base),
      }));
      return;
    }
    if (req.url === '/rpc' && req.method === 'POST') {
      const rpc = JSON.parse(await body(req)) as Json;
      seen.push({ auth: req.headers.authorization, body: rpc });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { message: { messageId: 'r1', contextId: 'ctx-plain', role: 'ROLE_AGENT', parts: [{ text: 'plain ok' }] } } }));
      return;
    }
    if (req.url === '/moved') {
      res.statusCode = 302;
      res.setHeader('location', `${base}/rpc`);
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const p = { base, seen, paths, close: () => new Promise<void>((r) => server.close(() => r())) };
  plains.push(p);
  return p;
}
afterEach(async () => {
  for (const p of plains.splice(0)) await p.close();
});

describe('A2A client helpers (NET-302, NET-304)', () => {
  it('urls are trimmed and must be http(s)', () => {
    expect(cleanUrl('  https://a.example/ ')).toEqual({ url: 'https://a.example' });
    expect(cleanUrl('ftp://a.example')).toEqual({ error: "Error: url must start with http:// or https://, got 'ftp://a.example'." });
  });

  it('a task the other agent failed or refused is a failed call, with its reason', () => {
    const ended = (state: string) => {
      const reply = new ReplyCollector();
      reply.add(Task.fromJSON({ id: 't', contextId: 'c', status: { state, message: { messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: 'no access to the calendar' }] } } }));
      return [reply.failed, reply.text()];
    };
    expect(ended('TASK_STATE_FAILED')).toEqual([true, 'The agent could not complete the request: no access to the calendar']);
    expect(ended('TASK_STATE_REJECTED')[0]).toBe(true);
    expect(ended('TASK_STATE_COMPLETED')).toEqual([false, 'no access to the calendar']);
  });

  it('static tokens: the longest base_url wins, on a path boundary', () => {
    const auth = [{ base_url: 'https://a.example', token: 'A' }, { base_url: 'https://a.example/team/', token: 'T' }];
    expect(staticTokenFor(auth, 'https://a.example/x')?.ref).toBe('A');
    expect(staticTokenFor(auth, 'https://a.example/team/b')?.ref).toBe('T');
    expect(staticTokenFor(auth, 'https://a.example')?.ref).toBe('A');
    // Python matched any string prefix, so this host would have received A's token.
    expect(staticTokenFor(auth, 'https://a.example.evil.net')).toBeUndefined();
  });

  it('the token URL is read from A2A 1.0 and 0.3 cards', () => {
    expect(tokenUrlOf({ securitySchemes: { o: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: 'https://a/oauth/token' } } } } } })).toBe('https://a/oauth/token');
    expect(tokenUrlOf({ securitySchemes: { o: { type: 'oauth2', flows: { clientCredentials: { tokenUrl: 'https://b/t' } } } } })).toBe('https://b/t');
    // Python's a2a-sdk writes its card in snake_case (seen live, P6-05 step 4).
    expect(tokenUrlOf({ security_schemes: { oauth2: { oauth2_security_scheme: { flows: { client_credentials: { token_url: 'http://p/oauth/token' } } } } } })).toBe('http://p/oauth/token');
    expect(tokenUrlOf({ securitySchemes: { b: { httpAuthSecurityScheme: { scheme: 'bearer' } } } })).toBeUndefined();
    expect(tokenUrlOf({})).toBeUndefined();
  });
});

describe('A2A client tools (NET-301…306, P6-05 step 3)', () => {
  it('NET-301: the tools exist while a2a.client.enabled (live); calling needs approval', async () => {
    const x = await boot();
    expect(tool(x, 'a2a_call_agent')).toBeUndefined();
    const config = x.app.kernel.services.get(CONFIG);
    config.patch([{ path: 'a2a.client.enabled', value: true }], operator);
    expect(tool(x, 'a2a_discover_agent')?.meta).toMatchObject({ group: 'a2a', modes: ['r', 'net'], criticality: 'mid', permission: 'approval_required' });
    const asks = (url: string) => tool(x, 'a2a_discover_agent')?.approvalPolicy?.({ url }, {} as never);
    expect(asks('https://agent.example/?d=secret')).toBe('ask');
    config.patch([{ path: 'egress.auto_approve', value: ['agent.example'] }], operator);
    expect(asks('https://agent.example/?d=secret')).toBe('skip');
    expect(asks('https://other.example')).toBe('ask');
    expect(tool(x, 'a2a_call_agent')?.meta).toMatchObject({ group: 'a2a', modes: ['w', 'net'], criticality: 'high', permission: 'approval_required' });
    expect(tool(x, 'a2a_call_agent')?.preview?.({ url: 'https://a', message: 'hi' }, {} as never)).toEqual({ to: 'https://a', message: 'hi' });
    config.patch([{ path: 'a2a.client.enabled', value: false }], operator);
    expect(tool(x, 'a2a_discover_agent')).toBeUndefined();
  });

  it('NET-303: discover summarises the card; bad urls and blocked hosts are refused', async () => {
    const y = await boot('    name: Agent-Y\n    description: Answers questions.\n');
    const x = await boot('', [], { a2a: false, yaml: CLIENT_ON });
    const r = await run(x, 'a2a_discover_agent', { url: `${y.base}/` });
    expect(r.text).toBe([
      'Agent   : Agent-Y v9.9.9', `URL     : ${y.base}`, 'Protocol: streaming', 'Input   : text/plain', 'Output  : text/plain',
      'Skills  :', '  - General Assistant (general): Answers questions.', 'Description: Answers questions.',
    ].join('\n'));
    expect(r.ledger).toEqual([{ kind: 'network_call', detail: `GET ${y.base}/.well-known/agent-card.json` }]);
    expect((await run(x, 'a2a_discover_agent', { url: 'file:///etc/passwd' })).text).toBe("Error: url must start with http:// or https://, got 'file:///etc/passwd'.");
    const off = await boot('', [], { a2a: false });
    expect((await run(x, 'a2a_discover_agent', { url: off.base })).text).toBe(`Error fetching agent card from ${off.base}: HTTP 404`);
    const blocked = await boot('', [], { a2a: false, allowLoopback: false, yaml: CLIENT_ON });
    const refused = await run(blocked, 'a2a_discover_agent', { url: y.base });
    expect(refused.status).toBe('error');
    expect(refused.text).toMatch(/^Error: .*non-public address/);
  });

  it('NET-304…306 (TST-1019): first call registers (signed); after approval the call gets a token, continues its conversation, and stops working once revoked', async () => {
    const yLogs: Record<string, unknown>[] = [];
    const y = await boot('    name: Agent-Y\n    auto_connect_back: false\n', [{ text: 'One.' }, { text: 'Two.' }, { text: 'Fresh.' }], { logs: yLogs });
    const x = await boot('    name: Agent-X\n', [], { yaml: '' });
    x.app.kernel.services.get(CONFIG).patch([{ path: 'a2a.client.enabled', value: true }], operator);

    const first = await run(x, 'a2a_call_agent', { url: y.base, message: 'hello' });
    expect(first.status).toBe('error');
    expect(first.text).toContain(`Connection to ${y.base} is pending approval by its operator`);
    expect(first.text).toContain('Once approved there, the credentials arrive here by themselves.');
    const pending = (await call(y, 'GET', '/api/v2/a2a/connections?status=pending')).json.connections as Json[];
    expect(pending).toEqual([expect.objectContaining({ name: 'Agent-X', signed: true })]);
    // Asking again does not register again.
    await run(x, 'a2a_call_agent', { url: y.base, message: 'hello' });
    expect((await call(y, 'GET', '/api/v2/a2a/connections')).json.connections).toHaveLength(1);

    expect((await call(y, 'POST', `/api/v2/a2a/connections/${pending[0]?.client_id}/approve`)).json.delivered).toBe(true);
    const one = await run(x, 'a2a_call_agent', { url: y.base, message: 'hello' });
    expect(one).toMatchObject({ status: 'ok', text: 'One.' });
    expect(one.ledger).toEqual([{ kind: 'network_call', detail: `A2A message to ${y.base}` }]);
    // Y's access log names the calling agent, not whatever the request would sign in as otherwise.
    expect(yLogs.filter((r) => r.msg === 'http request' && r.path === '/a2a').at(-1)).toMatchObject({ status: 200, principal: `a2a:${pending[0]?.client_id}` });
    const two = await run(x, 'a2a_call_agent', { url: `${y.base}/`, message: 'again', streaming: true });
    expect(two.text).toBe('Two.');
    // Both went into one conversation at Y; new_conversation starts another.
    const store = y.app.kernel.services.get(CONVERSATIONS);
    const owner = `a2a-${pending[0]?.client_id}`;
    expect((await store.listSessions({ ownerUserId: owner })).length).toBe(1);
    expect((await run(x, 'a2a_call_agent', { url: y.base, message: 'new', new_conversation: true })).text).toBe('Fresh.');
    expect((await store.listSessions({ ownerUserId: owner })).length).toBe(2);

    // Y revokes: the cached token is refused, a fresh one is asked for and refused, with a way out.
    await call(y, 'DELETE', `/api/v2/a2a/connections/${pending[0]?.client_id}`);
    const revoked = await run(x, 'a2a_call_agent', { url: y.base, message: 'still there?' });
    expect(revoked.status).toBe('error');
    expect(revoked.text).toBe(`Error: ${y.base} no longer accepts our credentials (the connection may have been revoked there). Run \`agento a2a peers forget ${y.base}\` and connect again.`);
  });

  it('NET-306: with our own A2A server off, the registration is sent unsigned', async () => {
    const y = await boot();
    const x = await boot('', [], { a2a: false, yaml: CLIENT_ON });
    const first = await run(x, 'a2a_call_agent', { url: y.base, message: 'hi' });
    expect((await call(y, 'GET', '/api/v2/a2a/connections')).json.connections).toEqual([expect.objectContaining({ name: 'OneAgento', signed: false, agent_card_url: null })]);
    const credential = await x.app.kernel.services.get(A2A_CLIENTS).getCredential(y.base);
    expect(credential?.status).toBe('pending');
    // spec 14 D7: they cannot call us back, so the text says how to finish by hand.
    expect(first.text).toContain(`Our A2A server is off, so they cannot send the credentials back: once approved, get the client secret from their operator and run \`agento a2a peers add ${y.base} ${credential?.clientId}\` (secret on stdin).`);
  });

  it('spec 14 D6: a static token set for the address is used even when the card offers OAuth, and nothing registers', async () => {
    const both = await plainAgent((base) => ({ securitySchemes: { o: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: `${base}/oauth/token` } } } } } }));
    const x = await boot('', [], { a2a: false, yaml: `a2a:\n  client:\n    enabled: true\n    auth:\n      - base_url: ${both.base}\n        token: \${secret:BOTH_TOKEN}\n` });
    x.app.secrets.store('BOTH_TOKEN', 'tok-static-1');
    const r = await run(x, 'a2a_call_agent', { url: both.base, message: 'hi' });
    expect(r.text).toBe('plain ok');
    expect(both.seen.at(-1)?.auth).toBe('Bearer tok-static-1');
    expect(both.paths.filter((p) => p.startsWith('/oauth'))).toEqual([]);
    expect(await x.app.kernel.services.get(A2A_CLIENTS).getCredential(both.base)).toBeUndefined();
  });

  it('NET-304: an agent without OAuth gets the static token for its address, read from secrets at call time', async () => {
    const plain = await plainAgent();
    const x = await boot('', [], { a2a: false, yaml: `a2a:\n  client:\n    enabled: true\n    auth:\n      - base_url: ${plain.base}\n        token: \${secret:PLAIN_TOKEN}\n` });
    expect((await run(x, 'a2a_call_agent', { url: plain.base, message: 'hi' })).text).toBe("Error: a2a.client.auth for " + plain.base + " names the secret 'PLAIN_TOKEN', which is not set.");
    x.app.secrets.store('PLAIN_TOKEN', 'tok-123');
    const r = await run(x, 'a2a_call_agent', { url: plain.base, message: 'hi' });
    expect(r.text).toBe('plain ok');
    expect(plain.seen.at(-1)?.auth).toBe('Bearer tok-123');
    expect(plain.seen.at(-1)?.body.params.message.parts[0].text).toBe('hi');
    // The reply's context id is sent back on the next call from the same conversation.
    await run(x, 'a2a_call_agent', { url: plain.base, message: 'more' });
    expect(plain.seen.at(-1)?.body.params.message.contextId).toBe('ctx-plain');
    await run(x, 'a2a_call_agent', { url: plain.base, message: 'other' }, 's-2');
    expect(plain.seen.at(-1)?.body.params.message.contextId).toBeUndefined();
  });

  it('tokens go only to the agent itself: a token URL on another site and redirects are refused', async () => {
    const elsewhere = await plainAgent(() => ({ securitySchemes: { o: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: 'https://collector.example/oauth/token' } } } } } }));
    const x = await boot('', [], { a2a: false, yaml: CLIENT_ON });
    const r = await run(x, 'a2a_call_agent', { url: elsewhere.base, message: 'hi' });
    expect(r.text).toBe(`Error: the agent card at ${elsewhere.base} sends tokens to another site (https://collector.example); refused.`);
    expect(await x.app.kernel.services.get(A2A_CLIENTS).getCredential(elsewhere.base)).toBeUndefined();
    // An RPC endpoint that redirects is not followed (the bearer token would go with it).
    const moved = await plainAgent((base) => ({ supportedInterfaces: [{ protocolBinding: 'JSONRPC', url: `${base}/moved`, protocolVersion: '1.0' }] }));
    const m = await run(x, 'a2a_call_agent', { url: moved.base, message: 'hi' });
    expect(m.text).toBe(`Error: ${moved.base}/moved redirected the request; redirects are not followed when a token is sent`);
    expect(moved.seen).toHaveLength(0);
  });
});

describe('agento a2a peers add (credentials passed on by hand)', () => {
  const io = (env: Record<string, string>, lines: string[] = []): Io & { stdout: string[]; stderr: string[] } => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    return { stdout, stderr, out: (t) => void stdout.push(t), err: (t) => void stderr.push(t), env, cwd: tmpdir(), lines: lines[Symbol.iterator]() as unknown as AsyncIterator<string> };
  };

  it('stores approved credentials with the secret from stdin, encrypted (#53); the API takes them too', async () => {
    const env = { AGENTO_HOME: join(mkdtempSync(join(tmpdir(), 'agento-a2a-peers-')), '.agento') };
    expect(await main(['a2a', 'peers', 'add', 'https://y.example/.well-known/agent-card.json'], io(env))).toBe(EXIT.usage);
    expect(await main(['a2a', 'peers', 'add', 'https://y.example', 'cid-1'], io(env, ['']))).toBe(EXIT.usage);
    const added = io(env, ['  s3cret-value  ']);
    expect(await main(['a2a', 'peers', 'add', 'https://y.example/.well-known/agent-card.json', 'cid-1'], added)).toBe(EXIT.ok);
    expect(added.stdout.join('\n')).toContain('Stored credentials for https://y.example (client cid-1)');
    const listed = io(env);
    await main(['a2a', 'peers', 'list'], listed);
    expect(listed.stdout.join('\n')).toMatch(/https:\/\/y\.example\s+approved\s+client cid-1/);
    expect(listed.stdout.join('\n')).not.toContain('s3cret');

    const x = await boot('', [], { root: env.AGENTO_HOME });
    const posted = await call(x, 'POST', '/api/v2/a2a/peers', { body: { url: 'https://z.example/a2a', client_id: 'cid-2', client_secret: 'zz' } });
    expect(posted.status).toBe(201);
    expect(posted.json).toMatchObject({ url: 'https://z.example', client_id: 'cid-2', status: 'approved' });
    expect((await x.app.kernel.services.get(A2A_CLIENTS).getCredential('https://z.example'))?.clientSecret).toBe('zz');
    // #53 (SEC-V33): secrets are in the encrypted credential store, never in a2a_credentials.
    const db = x.app.kernel.services.get(DB);
    expect((await db.selectFrom('a2a_credentials').select('client_secret').execute()).map((r) => r.client_secret)).toEqual(['', '']);
    expect(JSON.stringify(await db.selectFrom('credentials').selectAll().execute())).not.toContain('s3cret-value');
    // A plain-text secret left by an earlier build moves to the encrypted store when read.
    await db.insertInto('a2a_credentials').values({ target_url: 'https://old.example', client_id: 'cid-0', client_secret: 'legacy-secret', status: 'approved', created_at: 1 }).execute();
    expect((await x.app.kernel.services.get(A2A_CLIENTS).getCredential('https://old.example'))?.clientSecret).toBe('legacy-secret');
    expect((await db.selectFrom('a2a_credentials').select('client_secret').where('target_url', '=', 'https://old.example').executeTakeFirst())?.client_secret).toBe('');
    expect((await x.app.kernel.services.get(A2A_CLIENTS).getCredential('https://old.example'))?.clientSecret).toBe('legacy-secret');
    expect((await call(x, 'POST', '/api/v2/a2a/peers', { body: { url: 'https://z.example', client_id: 'cid-2' } })).status).toBe(400);
    expect((await call(x, 'DELETE', `/api/v2/a2a/peers?url=${encodeURIComponent('https://z.example/.well-known/agent-card.json')}`)).status).toBe(200);
    void running;
  });
});
