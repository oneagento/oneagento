import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentCard } from '@a2a-js/sdk';
import { a2aFeature } from '@oneagento/a2a';
import { authFeature } from '@oneagento/auth';
import type { Feature } from '@oneagento/config';
import { TOOLS, defineTool, engineFeature } from '@oneagento/engine';
import type { AgentoPlugin } from '@oneagento/kernel';
import { LLM, registerLlmSchema } from '@oneagento/llm';
import type { Gateway } from '@oneagento/llm';
import { networkFeature } from '@oneagento/network';
import { HTTP_PUBLIC, serverFeature } from '@oneagento/server';
import { CONVERSATIONS, DB } from '@oneagento/store';
import { FakeLlm } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import { toolsCoreFeature } from '@oneagento/tools-core';
import { createApp } from '../src/index.ts';
import type { App } from '../src/index.ts';

const fakeLlmFeature = (llm: FakeLlm): Feature => ({
  name: 'llm', schema: registerLlmSchema,
  plugin: { name: 'llm', setup: (ctx) => void ctx.services.provideValue(LLM, llm as unknown as Gateway) },
});

/** `wait` runs until its turn is cancelled; `deploy` needs an operator's approval. */
let waitStarted: () => void = () => undefined;
const toolsPlugin: AgentoPlugin = {
  name: 'a2a-test-tools', requires: ['engine'],
  setup(ctx) {
    ctx.onStart(() => {
      const tools = ctx.services.get(TOOLS);
      tools.add(defineTool({
        name: 'wait', description: 'Wait.', input: z.object({}),
        meta: { group: 'utility', modes: ['r'], criticality: 'low', permission: 'auto' },
        execute: (_a, tctx) => new Promise<string>((resolve) => {
          waitStarted();
          tctx.signal.addEventListener('abort', () => resolve('stopped'));
          setTimeout(() => resolve('waited'), 8000);
        }),
      }));
      tools.add(defineTool({
        name: 'deploy', description: 'Deploy.', input: z.object({ target: z.string() }),
        meta: { group: 'ops', modes: ['x'], criticality: 'high', permission: 'approval_required' },
        execute: ({ target }) => `deployed ${target}`,
      }));
    });
  },
};

async function freePorts(n: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: n }, () => new Promise<Server>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => resolve(s));
  })));
  const ports = servers.map((s) => (s.address() as { port: number }).port);
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  return ports;
}
const PORTS = await freePorts(40);
let nextPort = 0;
const freePort = (): number => PORTS[nextPort++ % PORTS.length] as number;

let app: App | undefined;
let base = '';
let admin = '';
let llm: FakeLlm;

const logs: Record<string, unknown>[] = [];
async function boot(yaml: string, script: ScriptStep[] = [], opts: { publicPort?: number; files?: boolean } = {}) {
  llm = new FakeLlm(script);
  logs.length = 0;
  const root = join(mkdtempSync(join(tmpdir(), 'agento-a2a-')), '.agento');
  mkdirSync(root, { recursive: true });
  const port = freePort();
  const pub = opts.publicPort ? `  public:\n    enabled: true\n    port: ${opts.publicPort}\n` : '';
  writeFileSync(join(root, 'agento.yaml'), `server:\n  port: ${port}\n  validate_responses: true\n${pub}${yaml}`);
  app = await createApp({
    root, mode: 'server', env: {}, logSink: (r) => void logs.push(r as unknown as Record<string, unknown>),
    features: [authFeature({ adminToken: () => admin }), fakeLlmFeature(llm), engineFeature(), networkFeature({ baseDir: root }), a2aFeature({ version: '9.9.9', baseDir: root }), ...(opts.files ? [toolsCoreFeature({ baseDir: root })] : []), serverFeature({ mode: 'server' })],
    plugins: [toolsPlugin],
  });
  admin = app.adminToken.token;
  expect((await app.start()).failed).toEqual([]);
  base = `http://127.0.0.1:${app.http?.boundPort}`;
  return root;
}

/** The running app (tests call this after boot). */
const live = (): App => {
  if (!app) throw new Error('not booted');
  return app;
};

afterEach(async () => {
  await app?.stop();
  app = undefined;
});

const ON = 'a2a:\n  server:\n    enabled: true\n    public_url: https://agent.example.test\n';

async function call(method: string, path: string, opts: { token?: string | null; body?: unknown; headers?: Record<string, string>; at?: string } = {}) {
  const token = opts.token === undefined ? admin : opts.token;
  const res = await fetch(`${opts.at ?? base}${path}`, {
    method,
    headers: { connection: 'close', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  let json: Record<string, any> | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json: json as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

let rpcId = 0;
/** A2A 1.0 clients say which version they speak; no header means 0.3 (both SDKs). */
const V1 = { 'a2a-version': '1.0' };
const rpc = (method: string, params: unknown, token?: string | null) => call('POST', '/a2a', { token, headers: V1, body: { jsonrpc: '2.0', id: ++rpcId, method, params } });
const userMessage = (text: string, extra: Record<string, unknown> = {}) => ({ message: { messageId: `m${++rpcId}`, role: 'ROLE_USER', parts: [{ text }], ...extra } });
const issue = async (name: string) => (await call('POST', '/api/v2/a2a/tokens', { body: { name } })).json.token as string;

/** Reads an A2A event stream to its end. */
async function stream(params: unknown, token: string, onEvent?: (e: Record<string, any>) => void) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${base}/a2a`, {
    method: 'POST', headers: { connection: 'close', authorization: `Bearer ${token}`, 'content-type': 'application/json', ...V1 },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'SendStreamingMessage', params }),
  });
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const events: Record<string, any>[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += new TextDecoder().decode(value);
    let i: number;
    while ((i = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, i);
      buffer = buffer.slice(i + 2);
      const data = chunk.split('\n').find((l) => l.startsWith('data: '));
      if (!data) continue;
      const e = JSON.parse(data.slice(6));
      events.push(e);
      onEvent?.(e);
    }
  }
  return events;
}

describe('A2A server (P6-05 step 1, ADR 0018)', () => {
  it('NET-201 (TST-1002, TST-1006, TST-1008): answers 404 everywhere while a2a.server is off', async () => {
    await boot('');
    expect((await call('GET', '/.well-known/agent-card.json', { token: null })).status).toBe(404);
    expect((await rpc('SendMessage', userMessage('hi'))).status).toBe(404);
    expect((await call('GET', '/api/v2/a2a/tokens')).status).toBe(404);
    // Switching it on applies at once.
    expect((await call('PATCH', '/api/v2/config', { body: { ops: [{ path: 'a2a.server.enabled', value: true }] } })).status).toBe(200);
    expect((await call('GET', '/.well-known/agent-card.json', { token: null })).status).toBe(200);
  });

  it('NET-203 (TST-0996, TST-0997, TST-0998, TST-1000, TST-1001, TST-1003): the card is camelCase A2A 1.0, built from settings, and both SDKs read it', async () => {
    await boot(`${ON}    name: Agent-X\n    skills:\n      - id: research\n        name: Research\n        tags: [web]\n    provider: {organization: Example}\n`);
    const res = await call('GET', '/.well-known/agent-card.json', { token: null });
    expect(res.status).toBe(200);
    const card = res.json;
    expect(card).toMatchObject({
      name: 'Agent-X', version: '9.9.9',
      supportedInterfaces: [{ protocolBinding: 'JSONRPC', url: 'https://agent.example.test/a2a', protocolVersion: '1.0' }],
      capabilities: { streaming: true },
      defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'],
      skills: [{ id: 'research', name: 'Research', tags: ['web'], inputModes: ['text/plain'] }],
      securitySchemes: {
        bearer: { httpAuthSecurityScheme: { scheme: 'bearer' } },
        oauth2: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: 'https://agent.example.test/oauth/token', scopes: { chat: 'Send messages to this agent' } } }, oauth2MetadataUrl: 'https://agent.example.test/oauth/.well-known/openid-configuration' } },
      },
      provider: { organization: 'Example' },
    });
    expect(Object.keys(card).some((k) => k.includes('_'))).toBe(false);
    // The JS SDK reads it back unchanged.
    expect(AgentCard.toJSON(AgentCard.fromJSON(card))).toEqual(card);
  });

  it('with no skills configured, the card offers one general skill (TST-0999)', async () => {
    await boot(`${ON}    description: Helps with anything.\n`);
    const card = (await call('GET', '/.well-known/agent-card.json', { token: null })).json;
    expect(card.skills).toEqual([expect.objectContaining({ id: 'general', name: 'General Assistant', description: 'Helps with anything.' })]);
  });

  it('NET-204 (TST-1004): /a2a needs a caller', async () => {
    await boot(ON);
    const none = await rpc('SendMessage', userMessage('hi'), null);
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toBe('Bearer');
    expect((await rpc('SendMessage', userMessage('hi'), 'ak_nope.nope')).status).toBe(401);
    // Without A2A-Version the request is 0.3, which this server does not speak.
    const old = await call('POST', '/a2a', { body: { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: userMessage('hi') } });
    expect(old.json.error.data[0].reason).toBe('VERSION_NOT_SUPPORTED');
  });

  it('NET-205/219 (TST-0993, TST-1010, TST-1015, TST-1017): a static A2A token runs a task in its own conversation; the reply is an artifact', async () => {
    const root = await boot(ON, [{ text: 'Four.' }, { text: 'Still four.' }]);
    const token = await issue('agent-y');
    expect(token).toMatch(/^ak_/);
    const first = await rpc('SendMessage', userMessage('What is 2+2?'), token);
    expect(first.status).toBe(200);
    expect(first.json.error).toBeUndefined();
    const task = first.json.result.task;
    expect(task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(task.artifacts[0].parts[0]).toEqual({ text: 'Four.', mediaType: 'text/plain' });
    // The model saw a message from another agent, not from the human user.
    const seen = llm.requests[0]?.messages.at(-1);
    expect(JSON.stringify(seen)).toContain('What is 2+2?');
    expect(JSON.stringify(seen)).toContain('agent-y');

    // Same context id → same conversation; it belongs to the caller's own user, surface a2a.
    const second = await rpc('SendMessage', userMessage('And again?', { contextId: task.contextId }), token);
    expect(second.json.result.task.contextId).toBe(task.contextId);
    const store = live().kernel.services.get(CONVERSATIONS);
    const session = await store.boundSession('a2a', 'a2a-agent-y', task.contextId);
    expect(session?.surface).toBe('a2a');
    expect(session?.ownerUserId).toBe('a2a-agent-y');
    expect(await store.messageCount(session?.id ?? '')).toBe(4);
    // Tasks are kept in the database (a2a_tasks), with the caller as owner.
    const rows = await live().kernel.services.get(DB).selectFrom('a2a_tasks').select(['owner', 'status_state']).execute();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.owner)).size).toBe(1);
    expect(rows[0]?.owner).toMatch(/^a2a_client:a2a-key:/);
    void root;
  });

  it('TST-1005: a caller whose role lacks the chat scope gets 403', async () => {
    await boot(`${ON}    role: watcher\nauth:\n  roles:\n    watcher: {scopes: [notifications]}\n`);
    const token = await issue('looker');
    const res = await rpc('SendMessage', userMessage('hi'), token);
    expect(res.status).toBe(403);
    expect(res.json.detail).toBe('Forbidden: chat scope required');
  });

  it('TST-1007: token routes need auth:manage', async () => {
    // API keys sign in elsewhere only when the chain has an api_key entry; A2A tokens never need one on /a2a.
    await boot(`${ON}auth:\n  authenticators:\n    - {type: operator_token, role: operator}\n    - {type: api_key}\n`);
    const token = await issue('nosy');
    expect((await call('GET', '/api/v2/a2a/tokens', { token })).status).toBe(403);
    const device = (await call('POST', '/api/v2/auth/api-keys', { body: { name: 'phone', role: 'device' } })).json.token as string;
    for (const [method, path] of [['GET', '/api/v2/a2a/tokens'], ['POST', '/api/v2/a2a/tokens'], ['DELETE', '/api/v2/a2a/tokens/x']] as const) {
      expect((await call(method, path, { token: device, ...(method === 'POST' ? { body: { name: 'x' } } : {}) })).status, `${method} ${path}`).toBe(403);
    }
  });

  // ISS-031: the remote caller gets a generic line and a reference; the error itself is only in the log.
  it('TST-1016: a turn that fails ends the task as failed, telling the caller a reference, not the error', async () => {
    await boot(ON, [{ error: 'auth', message: 'bad model key sk-or-v1-internal' }]);
    const task = (await rpc('SendMessage', userMessage('hi'), await issue('unlucky'))).json.result.task;
    expect(task.status.state).toBe('TASK_STATE_FAILED');
    const text = task.status.message.parts[0].text as string;
    const ref = /^The agent could not complete this task \(reference (a2a-[0-9a-f]{12})\)\.$/.exec(text)?.[1];
    expect(ref, text).toBeDefined();
    expect(JSON.stringify(task)).not.toMatch(/bad model key|sk-or-v1|Error:/);
    const logged = logs.find((r) => r.msg === 'a2a: task failed' && r.ref === ref);
    expect(logged).toMatchObject({ level: 'warn', taskId: task.id, error: expect.any(String) });
  });

  it('NET-202 (TST-1022): the card\'s address falls back to media.public_base_url, then the local port', async () => {
    await boot('a2a:\n  server:\n    enabled: true\nmedia:\n  public_base_url: https://media.example.test/\n');
    expect((await call('GET', '/.well-known/agent-card.json', { token: null })).json.supportedInterfaces[0].url).toBe('https://media.example.test/a2a');
    await app?.stop();
    await boot('a2a:\n  server:\n    enabled: true\n');
    const port = live().config.get<number>('server.port');
    expect((await call('GET', '/.well-known/agent-card.json', { token: null })).json.supportedInterfaces[0].url).toBe(`http://127.0.0.1:${port}/a2a`);
  });

  it('SEC-V01: one caller cannot see or cancel another caller\'s tasks', async () => {
    await boot(ON, [{ text: 'mine' }]);
    const a = await issue('agent-a');
    const b = await issue('agent-b');
    const task = (await rpc('SendMessage', userMessage('hello'), a)).json.result.task;
    expect((await rpc('GetTask', { id: task.id }, a)).json.result.id).toBe(task.id);
    const theirs = await rpc('GetTask', { id: task.id }, b);
    expect(theirs.json.error.message).toContain('Task not found');
    expect((await rpc('CancelTask', { id: task.id }, b)).json.error.message).toContain('Task not found');
    expect((await rpc('ListTasks', {}, b)).json.result.tasks ?? []).toEqual([]);
    expect((await rpc('ListTasks', {}, a)).json.result.tasks).toHaveLength(1);
  });

  it('NET-206 (TST-1018): streaming sends the task, working updates with tool names, the artifact, then completed', async () => {
    await boot(ON, [{ toolCalls: [{ name: 'get_current_time', args: {} }] }, { text: 'It is late.' }]);
    const token = await issue('streamer');
    const events = await stream(userMessage('What time is it?'), token);
    const kinds = events.map((e) => Object.keys(e.result)[0]);
    expect(kinds[0]).toBe('task');
    const texts = events.flatMap((e) => (e.result.statusUpdate?.status?.message?.parts ?? []).map((p: { text: string }) => p.text));
    expect(texts).toContain('Working…');
    expect(texts).toContain('[tool_call] get_current_time');
    expect(events.find((e) => e.result.artifactUpdate)?.result.artifactUpdate.artifact.parts[0].text).toBe('It is late.');
    expect(events.at(-1)?.result.statusUpdate.status.state).toBe('TASK_STATE_COMPLETED');
  });

  it('progress: none sends no tool updates', async () => {
    await boot(`${ON}    progress: none\n`, [{ toolCalls: [{ name: 'get_current_time', args: {} }] }, { text: 'ok' }]);
    const events = await stream(userMessage('time?'), await issue('quiet'));
    const texts = events.flatMap((e) => (e.result.statusUpdate?.status?.message?.parts ?? []).map((p: { text: string }) => p.text));
    expect(texts.some((t) => t.startsWith('[tool_call]'))).toBe(false);
  });

  it('a step waiting for approval is input-required', async () => {
    await boot(ON, [{ toolCalls: [{ name: 'deploy', args: { target: 'prod' } }] }]);
    // The operator token (trusted) sees `deploy`; A2A callers are untrusted.
    const res = await rpc('SendMessage', userMessage('Deploy to prod'));
    const task = res.json.result.task;
    expect(task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
    expect(task.status.message.parts[0].text).toContain("waiting for the operator's approval");
  });

  it('refusals are rejected: over the role\'s rate limit (TST-0994: an operator-defined a2a_agent role wins)', async () => {
    await boot(`${ON}auth:\n  roles:\n    a2a_agent: {scopes: [chat], memory: private, rate_per_minute: 1, trust: untrusted}\n`, [{ text: 'one' }, { text: 'two' }]);
    const token = await issue('busy');
    expect((await rpc('SendMessage', userMessage('1'), token)).json.result.task.status.state).toBe('TASK_STATE_COMPLETED');
    const second = (await rpc('SendMessage', userMessage('2'), token)).json.result.task;
    expect(second.status.state).toBe('TASK_STATE_REJECTED');
    expect(second.status.message.parts[0].text).toContain('too many messages');
  });

  it('only text parts are taken', async () => {
    await boot(ON);
    const res = await rpc('SendMessage', { message: { messageId: 'd1', role: 'ROLE_USER', parts: [{ data: { x: 1 } }] } }, await issue('data-sender'));
    expect(res.json.result.task.status.state).toBe('TASK_STATE_FAILED');
    expect(res.json.result.task.status.message.parts[0].text).toBe('Only text parts are supported.');
  });

  it('NET-207: CancelTask stops the running turn itself', async () => {
    await boot(ON, [{ toolCalls: [{ name: 'wait', args: {} }] }, { text: 'never' }]);
    const token = await issue('canceller');
    const started = new Promise<void>((r) => (waitStarted = r));
    let taskId = '';
    const streamed = stream(userMessage('wait please'), token, (e) => {
      taskId ||= e.result.task?.id ?? '';
    });
    await started;
    while (!taskId) await new Promise((r) => setTimeout(r, 10));
    const cancel = await rpc('CancelTask', { id: taskId }, token);
    expect(cancel.json.error).toBeUndefined();
    expect(cancel.json.result.status.state).toBe('TASK_STATE_CANCELED');
    const events = await streamed;
    expect(events.at(-1)?.result.statusUpdate.status.state).toBe('TASK_STATE_CANCELED');
    // The turn really stopped: the model was never asked again.
    await new Promise((r) => setTimeout(r, 200));
    expect(llm.requests).toHaveLength(1);
    expect((await rpc('GetTask', { id: taskId }, token)).json.result.status.state).toBe('TASK_STATE_CANCELED');
  });

  it('NET-219 (TST-1009, TST-1011, TST-1012, TST-1013, TST-1014): tokens can be listed and revoked; a revoked token is refused; other keys are untouched', async () => {
    await boot(ON);
    const token = await issue('temp');
    const listed = (await call('GET', '/api/v2/a2a/tokens')).json.tokens;
    expect(listed).toEqual([expect.objectContaining({ name: 'temp', role: 'a2a_agent', last_used_at: null })]);
    expect((await call('POST', '/api/v2/a2a/tokens', { body: { name: 'bad name!' } })).status).toBe(400);
    // A web key is not an A2A token (TST-1013).
    const web = (await call('POST', '/api/v2/auth/api-keys', { body: { name: 'web', role: 'device' } })).json;
    expect((await call('DELETE', `/api/v2/a2a/tokens/${web.key_id ?? web.keyId}`)).status).toBe(404);
    // TST-1012: revoking an A2A token works, and the token is refused afterwards.
    expect((await call('DELETE', `/api/v2/a2a/tokens/${listed[0].key_id}`)).json).toEqual({ key_id: listed[0].key_id, status: 'revoked' });
    expect((await rpc('SendMessage', userMessage('hi'), token)).status).toBe(401);
    expect((await call('GET', '/api/v2/a2a/tokens')).json.tokens).toEqual([]);
  });

  it('SEC-V25: posture warns about auto_approve and a trusted A2A role', async () => {
    await boot(`${ON}    auto_approve: true\nauth:\n  roles:\n    a2a_agent: {scopes: [chat], trust: trusted}\n`);
    const { POSTURE } = await import('@oneagento/auth');
    const codes = live().kernel.services.get(POSTURE).check().map((f) => f.code);
    expect(codes).toEqual(expect.arrayContaining(['a2a_auto_approve', 'a2a_role_trusted']));
  });

  // spec 14 D9: Python ran A2A turns trusted; here the built-in a2a_agent role is untrusted.
  it('spec 14 D9: a default A2A caller\'s turn runs untrusted, with only read-only low-impact tools', async () => {
    await boot(ON, [{ text: 'ok' }]);
    const task = (await rpc('SendMessage', userMessage('please deploy'), await issue('caller'))).json.result.task;
    expect(task.status.state).toBe('TASK_STATE_COMPLETED');
    const tools = (llm.requests[0]?.tools ?? []).map((t) => t.name);
    expect(tools).toContain('wait');
    expect(tools).not.toContain('deploy');
    const store = live().kernel.services.get(CONVERSATIONS);
    const [session] = (await store.listSessions({ limit: 10 })).filter((x) => x.surface === 'a2a');
    const user = (await store.loadMessages(session?.id ?? '')).find((m) => m.role === 'user');
    expect(user?.meta).toMatchObject({ trust: 'untrusted' });
  });

  it('A2A tokens open /a2a only, not the rest of the API', async () => {
    await boot(ON);
    const token = await issue('narrow');
    expect((await call('GET', '/api/v2/sessions', { token })).status).toBe(401);
  });

  it('the card and /a2a are on the public listener; token routes are not', async () => {
    const [pubPort] = await freePorts(1);
    await boot(ON, [{ text: 'hi there' }], { publicPort: pubPort as number });
    const pub = `http://127.0.0.1:${live().kernel.services.get(HTTP_PUBLIC).boundPort}`;
    const token = await issue('remote');
    // The card's host is one of ours: the public listener accepts it.
    expect((await call('GET', '/.well-known/agent-card.json', { token: null, at: pub, headers: { host: 'agent.example.test' } })).status).toBe(200);
    const res = await call('POST', '/a2a', { token, at: pub, headers: V1, body: { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: userMessage('hello') } });
    expect(res.json.result.task.status.state).toBe('TASK_STATE_COMPLETED');
    expect((await call('GET', '/api/v2/a2a/tokens', { at: pub })).status).toBe(404);
  });
});

describe('A2A callers are contained (SEC-V03, ISS-010)', () => {
  it('SEC-V03: a default A2A caller runs an untrusted turn that is offered no high-impact tool', async () => {
    await boot(ON, [{ text: 'contained' }]);
    const token = await issue('stranger');
    expect((await rpc('SendMessage', userMessage('deploy everything'), token)).json.result.task.status.state).toBe('TASK_STATE_COMPLETED');
    const offered = (llm.requests[0]?.tools ?? []).map((t) => t.name);
    expect(offered).not.toContain('deploy');
    expect(offered).toContain('get_current_time');
  });

  it('cannot have the workspace read to it, unless the agent allows that by name', async () => {
    const ask = async (yaml: string) => {
      const root = await boot(`${ON}${yaml}`, [{ toolCalls: [{ name: 'read_file', args: { file_path: 'plan.txt' } }] }, { text: 'done' }], { files: true });
      mkdirSync(join(root, 'workspace'), { recursive: true });
      writeFileSync(join(root, 'workspace', 'plan.txt'), 'the private plan');
      await rpc('SendMessage', userMessage('what does plan.txt say?'), await issue('stranger'));
      const seen = { offered: (llm.requests[0]?.tools ?? []).map((t) => t.name), told: JSON.stringify(llm.requests[1]?.messages) };
      await app?.stop();
      return seen;
    };
    const closed = await ask('');
    expect(closed.offered.filter((n) => /file|director/.test(n))).toEqual([]);
    expect(closed.told).toContain("Tool 'read_file' is not available in this conversation.");
    expect(closed.told).not.toContain('the private plan');
    const open = await ask('agents:\n  catalog:\n    - {id: assistant, trust: {untrusted_tools: {groups: [file_ops], modes: [r]}}}\n');
    expect(open.offered).toContain('read_file');
    expect(open.offered).not.toContain('write_file');
    expect(open.told).toContain('the private plan');
  });
});
