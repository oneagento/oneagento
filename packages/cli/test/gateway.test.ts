import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { authFeature } from '@oneagento/auth';
import { CLOCK, SECRETS } from '@oneagento/config';
import { TOOLS, defineTool, engineFeature } from '@oneagento/engine';
import type { AgentoPlugin } from '@oneagento/kernel';
import { LLM, MODEL_CATALOG, ModelCatalog, llmFeature, registerLlmSchema } from '@oneagento/llm';
import type { Gateway } from '@oneagento/llm';
import { serverFeature } from '@oneagento/server';
import { FakeApiGateway, FakeLlm } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import { createApp } from '../src/index.ts';
import type { App } from '../src/index.ts';
import { freePorts } from './ports.ts';

/** An agent behind a company's API gateway, which signs people in and names them in a header of its own. */
const PORTS = await freePorts(12);
let nextPort = 0;
let app: App | undefined;
let base = '';
let admin = '';
let gateway: FakeApiGateway;
/** Lets the tool `look` finish. */
let release: () => void = () => undefined;

const USER = 'http://gateway.example.com/claims/enduser';
const tools: AgentoPlugin = {
  name: 'tools', requires: ['engine'],
  setup(ctx) {
    ctx.onStart(() => ctx.services.get(TOOLS).add(defineTool({
      name: 'look', description: 'look', input: z.object({}), meta: { group: 'ops', modes: ['x'], criticality: 'low', permission: 'auto' },
      execute: () => new Promise<string>((resolve) => (release = () => resolve('seen'))),
    })));
  },
};

async function boot(script: ScriptStep[] = []) {
  const port = PORTS[nextPort++ % PORTS.length] as number;
  base = `http://127.0.0.1:${port}`;
  gateway = await new FakeApiGateway().start(base);
  gateway.clients.set('key-mara', { [USER]: 'mara', role: 'Internal/everyone,gold' }).set('key-ben', { [USER]: 'ben' });
  const root = join(mkdtempSync(join(tmpdir(), 'agento-gateway-')), '.agento');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'agento.yaml'), `
server: { port: ${port}, trusted_proxies: ["127.0.0.1"], validate_responses: true }
agents: { catalog: [{ id: assistant, trust: { untrusted_tools: { names: [look] } } }] }
auth:
  authenticators:
    - { type: operator_token, role: operator }
    - { type: jwt, role: member, header: X-JWT-Assertion, jwks_url: "${gateway.url}/jwks", issuer: "${gateway.issuer}", user_claim: "${USER}", user_prefix: "gw-", roles_claim: role, role_map: { gold: gold_member } }
  roles:
    member: { scopes: ["chat:send", "sessions:own"] }
    gold_member: { scopes: ["chat:send", "sessions:own"] }
`);
  app = await createApp({
    root, mode: 'server', env: {}, logSink: () => undefined,
    features: [authFeature({ adminToken: () => admin }), {
      name: 'llm', schema: registerLlmSchema,
      plugin: {
        name: 'llm',
        setup: (ctx) => {
          ctx.services.provideValue(LLM, new FakeLlm(script) as unknown as Gateway);
          ctx.services.provide(MODEL_CATALOG, (c) => new ModelCatalog({ secrets: c.get(SECRETS), clock: c.get(CLOCK), fetch: (async () => new Response('offline', { status: 503 })) as typeof fetch }));
        },
      },
    }, engineFeature({ sessionLogDir: join(root, 'logs', 'sessions') }), serverFeature({ mode: 'server' })],
    plugins: [tools],
  });
  admin = app.adminToken.token;
  expect((await app.start()).failed).toEqual([]);
}

beforeEach(() => {
  release = () => undefined;
});
afterEach(async () => {
  release();
  gateway.stop();
  await app?.stop();
  app = undefined;
});

/** As a client of the gateway does it: with the gateway's own access token, under the path of the API. */
async function call(key: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${gateway.url}${gateway.context}${path}`, { method, headers: { connection: 'close', authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, json: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 400 && !ready(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(ready()).toBe(true);
};

describe('with its models behind an API gateway', () => {
  it('gets a short-lived token there and calls the model with it', async () => {
    const seen: { path?: string; key?: unknown; user?: unknown }[] = [];
    const part = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'x', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const model = createServer((req, res) => {
      seen.push({ path: req.url, key: req.headers.authorization, user: req.headers['x-jwt-assertion'] });
      req.resume();
      if (!req.url?.endsWith('/chat/completions')) return void res.writeHead(404).end('{}');
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`${part({ role: 'assistant', content: 'Hello from the company' })}${part({}, 'stop')}data: [DONE]\n\n`);
    });
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
    gateway = await new FakeApiGateway().start(`http://127.0.0.1:${(model.address() as AddressInfo).port}`);
    gateway.context = '/llm/1.0';
    gateway.programs.set('support-agent', 'program-secret');
    const root = join(mkdtempSync(join(tmpdir(), 'agento-gateway-')), '.agento');
    mkdirSync(root, { recursive: true });
    base = `http://127.0.0.1:${PORTS[nextPort++ % PORTS.length]}`;
    writeFileSync(join(root, 'agento.yaml'), `
server: { port: ${new URL(base).port} }
providers:
  - id: company
    type: openai-compatible
    base_url: "${gateway.url}/llm/1.0/v1"
    auth: { mode: oauth_client, token_url: "${gateway.url}/token", client_id: support-agent, client_secret: "\${secret:GATEWAY_SECRET}" }
models: [{ id: main, provider: company, model: any, context_window: 32000 }]
`);
    try {
      app = await createApp({
        root, mode: 'server', env: { GATEWAY_SECRET: 'program-secret' }, logSink: () => undefined,
        features: [authFeature({ adminToken: () => admin }), llmFeature({}), engineFeature({ sessionLogDir: join(root, 'logs', 'sessions') }), serverFeature({ mode: 'server' })],
      });
      admin = app.adminToken.token;
      expect((await app.start()).failed).toEqual([]);
      const res = await fetch(`${base}/api/v2/messages`, { method: 'POST', headers: { connection: 'close', authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hi', wait: true }) });
      expect(await res.json()).toMatchObject({ status: 'ok', text: 'Hello from the company' });
      expect(seen.find((s) => s.path?.endsWith('/chat/completions'))).toEqual({ path: '/v1/chat/completions', key: undefined, user: expect.any(String) });
    } finally {
      model.closeAllConnections();
      model.close();
    }
  });
});

describe('behind an API gateway', () => {
  it('knows each person by the signed token of the gateway, and keeps them apart', async () => {
    await boot([{ text: 'Hello Mara' }, { text: 'Hello Ben' }]);
    const mara = await call('key-mara', 'POST', '/api/v2/messages', { text: 'hi', wait: true });
    expect(mara.json).toMatchObject({ status: 'ok', text: 'Hello Mara' });
    expect((await call('key-ben', 'POST', '/api/v2/messages', { text: 'hi', wait: true })).json).toMatchObject({ text: 'Hello Ben' });
    expect((await call('key-mara', 'GET', '/api/v2/me')).json).toMatchObject({ userId: 'gw-mara', role: 'gold_member' });
    expect((await call('key-ben', 'GET', '/api/v2/me')).json).toMatchObject({ userId: 'gw-ben', role: 'member' });
    const own = `/api/v2/sessions/${mara.json.sessionId as string}/messages`;
    expect((await call('key-mara', 'GET', own)).status).toBe(200);
    expect((await call('key-ben', 'GET', own)).status).toBe(404);
    // The path of the API and the access token stay at the gateway.
    expect(gateway.passed[0]).toMatchObject({ path: '/api/v2/messages' });
    expect(gateway.passed[0]?.headers.authorization).toBeUndefined();
  });

  it('lets nobody in who only claims to come from the gateway', async () => {
    await boot();
    const direct = async (headers: Record<string, string>) => (await fetch(`${base}/api/v2/me`, { headers: { connection: 'close', ...headers } })).status;
    const other = new FakeApiGateway();
    expect(await direct({})).toBe(401);
    expect(await direct({ 'x-jwt-assertion': gateway.sign({ [USER]: 'mara' }) })).toBe(200);
    expect(await direct({ 'x-jwt-assertion': other.sign({ [USER]: 'mara' }) })).toBe(401);
    expect(await direct({ 'x-jwt-assertion': gateway.sign({ [USER]: 'mara' }, -60) })).toBe(401);
    expect(await direct({ 'x-jwt-assertion': 'mara' })).toBe(401);
    // In the usual header it is a token like any other: the entry reads its own header only.
    expect(await direct({ authorization: `Bearer ${gateway.sign({ [USER]: 'mara' })}` })).toBe(401);
    // What a client writes into the header itself does not get past the gateway.
    expect((await call('key-ben', 'GET', '/api/v2/me', undefined, { 'x-jwt-assertion': gateway.sign({ [USER]: 'mara' }) })).json).toMatchObject({ userId: 'gw-ben' });
    gateway.tamper = () => '';
    expect((await call('key-ben', 'GET', '/api/v2/me')).status).toBe(401);
  });

  it('refuses at the gateway: unknown clients and too many requests never reach the agent', async () => {
    await boot();
    expect((await call('nobody', 'GET', '/api/v2/me')).status).toBe(401);
    gateway.allowance = 1;
    expect((await call('key-mara', 'GET', '/api/v2/me')).status).toBe(200);
    expect((await call('key-mara', 'GET', '/api/v2/me')).status).toBe(429);
    expect(gateway.passed).toHaveLength(1);
  });

  it('sends an answer on while it is written', async () => {
    await boot([{ text: 'first' }, { text: 'One moment.', toolCalls: [{ name: 'look', args: {} }] }, { text: 'Found it.' }]);
    const { sessionId } = (await call('key-mara', 'POST', '/api/v2/messages', { text: 'hi', wait: true })).json as { sessionId: string };
    const stop = new AbortController();
    const res = await fetch(`${gateway.url}${gateway.context}/api/v2/sessions/${sessionId}/stream`, { headers: { authorization: 'Bearer key-mara' }, signal: stop.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    let got = '';
    const reading = (async () => {
      for await (const piece of res.body as unknown as AsyncIterable<Uint8Array>) got += Buffer.from(piece).toString();
    })().catch(() => undefined);
    await call('key-mara', 'POST', `/api/v2/sessions/${sessionId}/messages`, { text: 'look' });
    // The tool is still busy, and the beginning of the answer has arrived.
    await until(() => got.includes('event: text.delta') && got.includes('event: tool.'));
    expect(got).not.toContain('Found it.');
    release();
    await until(() => got.includes('event: turn.completed'));
    expect(got).toContain('Found it.');
    stop.abort();
    await reading;
  });

  it('keeps a live connection (WebSocket) through the gateway', async () => {
    await boot([{ text: 'Hello Mara' }]);
    const open = (key: string) => new WebSocket(`${gateway.url.replace('http', 'ws')}${gateway.context}/api/v2/ws`, ['agento.v2'], { headers: { authorization: `Bearer ${key}` } });
    const refused = open('nobody');
    expect(await new Promise((r) => refused.on('error', (e) => r(e.message)))).toContain('401');
    const ws = open('key-mara');
    const frames: Record<string, any>[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
    ws.on('message', (d) => frames.push(JSON.parse(String(d)) as Record<string, unknown>));
    await until(() => frames.some((f) => f.type === 'ready'));
    expect(frames.find((f) => f.type === 'ready')).toMatchObject({ principal: { kind: 'jwt', userId: 'gw-mara' } });
    ws.send(JSON.stringify({ type: 'message', id: '1', text: 'hi' }));
    await until(() => JSON.stringify(frames).includes('turn.completed'));
    expect(JSON.stringify(frames)).toContain('Hello Mara');
    ws.close();
  });
});
