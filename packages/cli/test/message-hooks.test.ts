import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { authFeature } from '@oneagento/auth';
import { CLOCK, SECRETS } from '@oneagento/config';
import { textOf } from '@oneagento/contracts';
import type { EngineEvent } from '@oneagento/contracts';
import { APPROVALS, ENGINE, EVENT_BUS, HOUSEKEEPING, HUB, MESSAGE_CHECKS, MESSAGE_HOOKS, TOOLS, defineTool, engineFeature } from '@oneagento/engine';
import { DIAGNOSTICS } from '@oneagento/kernel';
import type { AgentoPlugin } from '@oneagento/kernel';
import { LLM, MODEL_CATALOG, ModelCatalog, registerLlmSchema } from '@oneagento/llm';
import type { Gateway } from '@oneagento/llm';
import { mcpFeature } from '@oneagento/mcp';
import { serverFeature } from '@oneagento/server';
import { CONVERSATIONS, DB, JOBS } from '@oneagento/store';
import { FakeLlm, HookReceiver, operator, testDsn, testingPostgres } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import { createApp } from '../src/index.ts';
import type { App } from '../src/index.ts';
import { freePorts } from './ports.ts';

const PORTS = await freePorts(40);
let nextPort = 0;
let app: App | undefined;
let base = '';
let admin = '';
let root = '';
let llm: FakeLlm;
let company: HookReceiver;
let logs: string[] = [];
let dsn = '';

const tools: AgentoPlugin = {
  name: 'tools', requires: ['engine'],
  setup(ctx) {
    ctx.onStart(() => {
      const add = (name: string, ask: boolean) => ctx.services.get(TOOLS).add(defineTool({
        name, description: name, input: z.object({ target: z.string() }), meta: { group: 'ops', modes: ['x'], criticality: 'low', permission: ask ? 'approval_required' : 'auto' },
        execute: ({ target }) => `${name}: ${target} done`,
      }));
      add('look', false);
      add('deploy', true);
    });
  },
};

const hook = (over: Record<string, unknown> = {}) => ({ name: 'company', when: 'before_store', url: company.url, auth: { mode: 'signature', secret: HookReceiver.secret }, ...(String(over.when ?? '').startsWith('after') ? {} : { on_error: 'refuse' }), ...over });

async function boot(hooks: unknown[], script: ScriptStep[] = [], opts: { yaml?: string; plugins?: AgentoPlugin[]; again?: string } = {}) {
  llm = new FakeLlm(script);
  logs = [];
  root = opts.again ?? join(mkdtempSync(join(tmpdir(), 'agento-hooks-')), '.agento');
  mkdirSync(root, { recursive: true });
  if (!opts.again) dsn = testingPostgres() ? `storage: {dsn: "${testDsn()}"}\n` : '';
  writeFileSync(join(root, 'agento.yaml'), `server: {port: ${PORTS[nextPort++ % PORTS.length]}, validate_responses: true}\n${dsn}message_hooks: ${JSON.stringify(hooks)}\n${opts.yaml ?? ''}`);
  app = await createApp({
    root, mode: 'server', env: {}, logSink: (line: unknown) => void logs.push(typeof line === 'string' ? line : JSON.stringify(line)),
    features: [authFeature({ adminToken: () => admin }), {
      name: 'llm', schema: registerLlmSchema,
      plugin: {
        name: 'llm',
        setup: (ctx) => {
          ctx.services.provideValue(LLM, llm as unknown as Gateway);
          ctx.services.provide(MODEL_CATALOG, (c) => new ModelCatalog({ secrets: c.get(SECRETS), clock: c.get(CLOCK), fetch: (async () => new Response('offline', { status: 503 })) as typeof fetch }));
        },
      },
    }, engineFeature({ sessionLogDir: join(root, 'logs', 'sessions') }), mcpFeature({ baseDir: root }), serverFeature({ mode: 'server' })],
    plugins: [tools, ...(opts.plugins ?? [])],
  });
  admin = app.adminToken.token;
  expect((await app.start()).failed).toEqual([]);
  base = `http://127.0.0.1:${app.http?.boundPort}`;
}
const services = () => (app as App).kernel.services;
const store = () => services().get(CONVERSATIONS);

beforeEach(async () => {
  company = await new HookReceiver().start();
});
afterEach(async () => {
  await app?.stop();
  app = undefined;
  company.stop();
});

async function call(method: string, path: string, body?: unknown, raw?: string) {
  const res = await fetch(`${base}${path}`, {
    method, headers: { connection: 'close', authorization: `Bearer ${admin}`, ...(body !== undefined ? { 'content-type': 'application/json' } : raw !== undefined ? { 'content-type': 'text/plain' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : raw !== undefined ? { body: raw } : {}),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: (text ? JSON.parse(text) : undefined) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const say = (text: string, more: Record<string, unknown> = {}) => call('POST', '/api/v2/messages', { text, wait: true, ...more });
const until = async (ready: () => boolean | Promise<boolean>, what = 'it') => {
  for (let i = 0; i < 400; i++) {
    if (await ready()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`${what} did not happen`);
};
/** Everything the agent wrote to disk, and its log. */
const onDisk = (): string => {
  const out: string[] = [logs.join('\n')];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else out.push(readFileSync(join(dir, e.name)).toString('latin1'));
    }
  };
  walk(root);
  return out.join('\n');
};
const texts = async (sessionId: string) => (await store().loadMessages(sessionId)).filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => `${m.role}: ${textOf(m.parts)}`);

describe('before_store', () => {
  it('sees a message before anything of it is kept, and may change it', async () => {
    company.answer = (b) => ({ action: 'replace', text: (b.message.text as string).replace(/\d{4,}/, '[number]') });
    await boot([hook()], [{ text: 'fine' }, { text: 'again' }]);
    const first = await say('my card is 99887766 ok');
    expect(first.json).toMatchObject({ status: 'ok', text: 'fine' });
    expect(company.got[0]?.body).toEqual({
      type: 'message.before_store', id: expect.stringMatching(/^msg_/), agent: 'assistant', surface: 'api', user: { id: expect.any(String), kind: 'operator', role: expect.any(String) }, message: { from: 'user', text: 'my card is 99887766 ok' },
    });
    const sid = first.json.sessionId as string;
    await call('POST', `/api/v2/sessions/${sid}/messages`, { text: 'and 55443322 too', wait: true });
    expect((await store().getSession(sid))?.title).toBe('my card is [number] ok');
    expect(await texts(sid)).toContain('user: and [number] too');
    expect(company.got.at(-1)?.body.session_id).toBe(sid);
    expect(JSON.stringify(llm.requests)).not.toMatch(/99887766|55443322/);
    expect(onDisk()).not.toMatch(/99887766|55443322/);
    // The id it was asked about is the id the message is stored with.
    expect(await store().getMessage(company.got[0]?.body.id as string)).toBeDefined();
  });

  it('keeps nothing of a refused message: no conversation, no text on disk or in the log', async () => {
    company.answer = () => ({ action: 'refuse', reason: 'Please do not\nsend names.' });
    await boot([hook()]);
    const no = await say('unspeakablesecret');
    expect([no.status, no.json.code, no.json.detail]).toEqual([422, 'refused', 'Please do not send names.']);
    expect(await store().listSessions({ limit: 10 })).toEqual([]);
    expect(llm.requests).toEqual([]);
    // Written behind the answer, so a slow database has it a moment later.
    const refusals = () => services().get(DB).selectFrom('security_events').selectAll().where('kind', '=', 'message.refused').execute();
    await until(async () => (await refusals()).length > 0, 'the record of the refusal');
    const rows = await refusals();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.detail as string)).toMatchObject({ hook: 'company', when: 'before_store', agent: 'assistant' });
    await app?.stop();
    app = undefined;
    expect(onDisk()).not.toContain('unspeakablesecret');
  });

  it('deletes the files of a refused message, but not those of an earlier one', async () => {
    await boot([hook()], [{ text: 'hello' }, { text: 'seen' }]);
    const sid = (await say('start')).json.sessionId as string;
    const put = async (name: string) => {
      const up = await call('POST', `/api/v2/sessions/${sid}/media?filename=${name}`, undefined, `content of ${name}`);
      expect(up.status, JSON.stringify(up.json)).toBe(201);
      return up.json.mediaId as string;
    };
    const [kept, gone] = [await put('kept.txt'), await put('gone.txt')];
    const send = (...ids: string[]) => call('POST', `/api/v2/sessions/${sid}/messages`, { content: [{ type: 'text', text: 'look' }, ...ids.map((mediaId) => ({ type: 'media', mediaId, mime: 'text/plain', kind: 'file' }))], wait: true });
    expect((await send(kept)).json).toMatchObject({ status: 'ok' });
    company.answer = () => ({ action: 'refuse' });
    const no = await send(kept, gone);
    expect([no.status, no.json.detail]).toEqual([422, 'this message was not accepted']);
    expect((await call('GET', `/api/v2/sessions/${sid}/media`)).json.media.map((m: { mediaId: string }) => m.mediaId)).toEqual([kept]);
    expect(company.got.at(-1)?.body.message.files).toHaveLength(2);
  });

  it('refuse or allow while the address does not work, by on_error, for every kind of wrong answer', async () => {
    await boot([hook({ timeout_seconds: 0.2 })], []);
    for (const wrong of ['hang', 500, 302, 'not json', {}, { action: 'maybe' }, { action: 'replace' }, { action: 'replace', text: ' ' }]) {
      company.answer = () => wrong;
      const no = await say('hello');
      expect([no.status, no.json.code], JSON.stringify(wrong)).toEqual([503, 'unavailable']);
      expect(no.headers.get('retry-after')).toBe('30');
    }
    const sick = () => services().get(DIAGNOSTICS).snapshot().components.find((c) => c.component === 'message-hook:company');
    expect(sick()?.status).toBe('degraded');
    company.answer = () => ({ action: 'allow' });
    llm.push({ text: 'hi' });
    expect((await say('hello')).json.text).toBe('hi');
    expect(sick()).toBeUndefined();
    await app?.stop();
    await boot([hook({ timeout_seconds: 0.2, on_error: 'allow' })], [{ text: 'hi' }]);
    company.answer = () => 'hang';
    expect((await say('hello')).json.text).toBe('hi');
  });

  it('asks several in order, each with the text the one before left, and only for its agents', async () => {
    company.answer = (b) => ({ action: 'replace', text: `${b.message.text}+` });
    await boot([hook({ name: 'one' }), hook({ name: 'two' }), hook({ name: 'other', agents: ['shop'] })], [{ text: 'a' }, { text: 'b' }], { yaml: 'agents: {catalog: [{id: shop, instruction: Sell.}]}' });
    const sid = (await say('x')).json.sessionId as string;
    expect(await texts(sid)).toEqual(['user: x++', 'assistant: a']);
    expect(company.got.map((g) => g.body.message.text)).toEqual(['x', 'x+']);
    expect(await texts((await say('y', { agent: 'shop' })).json.sessionId as string)).toEqual(['user: y+++', 'assistant: b']);
  });

  // While one entry is wrong, nothing may pass unchecked.
  it.each<[string, Record<string, unknown>, RegExp]>([
    ['no choice for on_error', { on_error: undefined }, /choose what happens/], ['no https', { url: 'http://company.example/x' }, /https/],
    ['no proof to another computer', { auth: { mode: 'none' }, url: 'https://company.example/x' }, /only for this computer/], ['an agent that does not exist', { agents: ['nobody'] }, /no agent 'nobody'/],
    ['no such moment', { when: 'sometimes' }, /left out/], ['on_error for copies', { when: 'after_store', on_error: 'allow' }, /no meaning/],
  ])('a mistake in an entry refuses every message: %s', async (_name, over, why) => {
    await boot([hook(over)]);
    expect((await say('hello')).status).toBe(503);
    expect(services().get(DIAGNOSTICS).snapshot().components.find((c) => c.component === 'message-hooks')).toMatchObject({ status: 'failed', summary: expect.stringMatching(why) });
  });

  it('cannot be changed by the agent, not even with approval', async () => {
    await boot([hook()]);
    const { CONFIG } = await import('@oneagento/config');
    const config = services().get(CONFIG);
    const result = config.patch([{ path: 'message_hooks', value: [] }], { kind: 'agent', id: 'assistant', approved: true });
    expect(result.rejected).toMatchObject([{ path: 'message_hooks' }]);
    expect(config.get<unknown[]>('message_hooks')).toHaveLength(1);
  });

  it('keeps messages of a conversation in order, and holds up no other conversation', async () => {
    await boot([hook({ timeout_seconds: 5 })], [{ text: 'start' }]);
    const sid = (await say('start')).json.sessionId as string;
    company.answer = (b) => (b.message.text === 'slow' ? 'hang' : { action: 'allow' });
    llm.push({ text: 'r1' }, { text: 'r2' }, { text: 'r3' });
    const slow = call('POST', `/api/v2/sessions/${sid}/messages`, { text: 'slow' });
    await until(() => company.of('message.before_store').some((b) => b.message.text === 'slow'));
    const quick = call('POST', `/api/v2/sessions/${sid}/messages`, { text: 'quick' });
    expect((await say('elsewhere')).json.status).toBe('ok');
    let through = false;
    void quick.then(() => { through = true; });
    expect(through).toBe(false);
    expect((await slow).status).toBe(503);
    expect((await quick).status).toBe(202);
  }, 15_000);

  it('checks what the older web page and MCP callers send too, before it names a conversation', async () => {
    company.answer = (b) => ((b.message.text as string).includes('bad') ? { action: 'refuse', reason: 'No.' } : { action: 'allow' });
    await boot([hook()], [{ text: 'one' }, { text: 'two' }]);
    expect((await call('POST', '/engine/send', { channel_id: 'tab', message: 'bad words' })).status).toBe(422);
    expect(await store().listSessions({ limit: 10 })).toEqual([]);
    const ws = new WebSocket(`${base.replace('http', 'ws')}/engine/ws/tab2`, ['agento.v1', `agento.admin.${encodeURIComponent(admin)}`]);
    const frames: { type: string; content?: string; session_id?: string }[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(String(d)) as (typeof frames)[number]));
    await until(() => frames.some((f) => f.type === 'session_ready'));
    ws.send(JSON.stringify({ message: 'bad words' }));
    await until(() => frames.some((f) => f.type === 'error'));
    expect(frames.find((f) => f.type === 'error')?.content).toBe('No.');
    expect(await store().listSessions({ limit: 10 })).toEqual([]);
    ws.send(JSON.stringify({ message: 'good words' }));
    await until(() => frames.some((f) => f.type === 'done'));
    const made = await store().listSessions({ limit: 10 });
    expect(made.map((s) => [s.id, s.title])).toEqual([[frames.find((f) => f.type === 'session_ready')?.session_id, 'good words']]);
    ws.close();
  });

  it('leaves what other agents wrote out of the protocol records, while messages are checked', async () => {
    const { withoutUnchecked } = await import('@oneagento/a2a');
    const { Role } = await import('@a2a-js/sdk');
    let checked = true;
    const kept: { history?: { role: number }[] }[] = [];
    const tasks = withoutUnchecked({ save: async (t: never) => void kept.push(t) } as never, () => checked);
    const task = { id: 't', history: [{ role: Role.ROLE_USER }, { role: Role.ROLE_AGENT }] };
    await tasks.save(task as never, {} as never);
    checked = false;
    await tasks.save(task as never, {} as never);
    expect(kept.map((t) => t.history?.map((m) => m.role))).toEqual([[Role.ROLE_AGENT], [Role.ROLE_USER, Role.ROLE_AGENT]]);
  });

  it('checks the words somebody denies a step with', async () => {
    company.answer = (b) => ((b.message.text as string).includes('damn') ? { action: 'refuse', reason: 'Mind your words.' } : { action: 'replace', text: (b.message.text as string).toUpperCase() });
    await boot([hook()], [{ toolCalls: [{ name: 'deploy', args: { target: 'x' } }] }, { text: 'as you like' }]);
    const sid = (await say('deploy it')).json.sessionId as string;
    const approvals = services().get(APPROVALS);
    const [waiting] = await approvals.list(operator(), sid);
    await expect(approvals.resolve(waiting?.ref as string, 'deny', operator(), 'damn no')).rejects.toMatchObject({ code: 'refused', message: 'Mind your words.' });
    await approvals.resolve(waiting?.ref as string, 'deny', operator(), 'not now');
    await services().get(HUB).idle(sid);
    expect(JSON.stringify(llm.requests.at(-1)?.messages)).toContain('NOT NOW');
    expect(JSON.stringify(llm.requests)).not.toMatch(/not now|damn/);
  });
});

describe('before_answer', () => {
  const during = async (run: () => Promise<unknown>) => {
    const seen: EngineEvent[] = [];
    const stop = services().get(EVENT_BUS).subscribeAll((e) => seen.push(e));
    await run();
    stop();
    return seen;
  };

  it('holds an answer until it is checked, and shows and stores only what it became', async () => {
    company.answer = (b) => ({ action: 'replace', text: (b.message.text as string).replace('4711', '****') });
    await boot([hook({ when: 'before_answer' })], [{ text: 'the code is 4711, keep it' }]);
    let reply: Record<string, unknown> = {};
    const seen = await during(async () => { reply = (await say('code?')).json; });
    expect(reply.text).toBe('the code is ****, keep it');
    expect(seen.filter((e) => e.type === 'text.delta' || e.type === 'reasoning.delta')).toEqual([]);
    expect(company.of('message.before_answer')).toMatchObject([{ session_id: reply.sessionId, agent: 'assistant', surface: 'api', message: { from: 'assistant', text: 'the code is 4711, keep it' } }]);
    const last = (await store().recentMessages(reply.sessionId as string, 1))[0];
    expect(last?.meta.hook).toBe('replaced');
    await app?.stop();
    app = undefined;
    expect(onDisk()).not.toContain('4711');
  });

  it('gives the text of the settings instead of a refused answer, and leaves refused words beside a tool call out', async () => {
    company.answer = (b) => ((b.message.text as string).includes('hidden') ? { action: 'refuse', reason: 'internal' } : { action: 'allow' });
    await boot([hook({ when: 'before_answer', refused_text: 'Ask our office.' })], [{ text: 'hidden thought', toolCalls: [{ name: 'look', args: { target: 'shelf' } }] }, { text: 'hidden result' }, { text: 'plain' }]);
    const first = (await say('go')).json;
    expect(first.text).toBe('Ask our office.');
    const all = await store().loadMessages(first.sessionId as string);
    expect(all.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(all[1]?.parts.map((p) => p.type)).toEqual(['tool_call']);
    expect(all[3]?.meta.hook).toBe('refused');
    expect(JSON.stringify(all)).not.toContain('hidden');
    // The reason is for the company, not for the person.
    expect(JSON.stringify(all)).not.toContain('internal');
    expect((await say('again')).json.text).toBe('plain');
  });

  it('does not show an unchecked answer when the check does not work', async () => {
    company.answer = () => 500;
    await boot([hook({ when: 'before_answer' })], [{ text: 'unchecked' }]);
    const reply = (await say('go')).json;
    expect(reply).toMatchObject({ status: 'ok', text: 'I cannot give this answer.' });
  });

  it('checks what had been written when somebody stops the answer, also while the check runs', async () => {
    company.answer = () => 'hang';
    await boot([hook({ when: 'before_answer', timeout_seconds: 1 })], [{ text: 'half a secret' }]);
    const sent = await call('POST', '/api/v2/messages', { text: 'go' });
    const sid = sent.json.sessionId as string;
    await until(() => company.got.length === 1);
    company.answer = () => ({ action: 'replace', text: 'half' });
    const started = Date.now();
    await services().get(HUB).requestCancel(sid);
    await services().get(HUB).idle(sid);
    expect(Date.now() - started).toBeLessThan(900);
    expect(await texts(sid)).toEqual(['user: go', 'assistant: half']);
  });
});

describe('after_store', () => {
  it('sends each message once, signed, with a number for the order', async () => {
    await boot([hook({ when: 'after_store', messages: ['user', 'assistant', 'tool'] })], [{ toolCalls: [{ name: 'look', args: { target: 'shelf' } }] }, { text: 'found' }]);
    const sid = (await say('where?')).json.sessionId as string;
    await until(() => company.got.length === 3);
    const sent = company.of('message.after_store').sort((a, b) => a.number - b.number);
    expect(sent.map((b) => [b.message.from, b.message.text])).toEqual([['user', 'where?'], ['tool', ''], ['assistant', 'found']]);
    expect(sent[1]?.message.tools).toEqual([{ name: 'look', status: 'ok', text: 'look: shelf done' }]);
    expect(sent[0]).toMatchObject({ session_id: sid, at: expect.stringMatching(/^\d{4}-.*Z$/), user: { kind: 'operator' } });
    expect(new Set(company.got.map((g) => g.id)).size).toBe(3);
    // Not a word of a message lies in the queue.
    expect(JSON.stringify(await services().get(JOBS).list())).not.toMatch(/where|found|shelf/);
  });

  it('sends the result of a call that waited, once it is in', async () => {
    await boot([hook({ when: 'after_store', messages: ['tool'] })], [{ toolCalls: [{ name: 'deploy', args: { target: 'x' } }] }, { text: 'live' }]);
    const sid = (await say('deploy')).json.sessionId as string;
    await until(() => company.got.length === 1);
    const [waiting] = await services().get(APPROVALS).list(operator(), sid);
    await services().get(APPROVALS).resolve(waiting?.ref as string, 'approve_once', operator());
    await until(() => company.got.length === 2);
    const [before, after] = company.of('message.after_store');
    expect([before?.message.tools[0].status, after?.message.tools[0]]).toEqual(['pending', { name: 'deploy', status: 'ok', text: 'deploy: x done' }]);
    expect([after?.id === before?.id, after?.message.resolved, company.got[0]?.id === company.got[1]?.id]).toEqual([true, waiting?.callId, false]);
  });

  it('keeps copies while the address is down, also over a restart, and never slows an answer', async () => {
    company.answer = () => 503;
    await boot([hook({ when: 'after_store' })], [{ text: 'one' }]);
    const sid = (await say('hello')).json.sessionId as string;
    await until(async () => (await services().get(JOBS).list()).filter((j) => j.attempts === 1 && j.status === 'pending').length === 2);
    expect(services().get(DIAGNOSTICS).snapshot().components.find((c) => c.component === 'message-hook:company')?.summary).toMatch(/HTTP 503; copies wait/);
    await app?.stop();
    company.answer = () => ({});
    const before = company.got.map((g) => g.id).sort();
    await boot([hook({ when: 'after_store' })], [], { again: root });
    await services().get(DB).updateTable('jobs').set({ run_at: 0 }).where('status', '=', 'pending').execute();
    company.got.length = 0;
    services().get(MESSAGE_CHECKS).kick();
    await until(() => company.got.length === 2);
    // The same id again, so that the other side can tell.
    expect(company.got.map((g) => g.id).sort()).toEqual([...new Set(before)]);
    expect(company.of('message.after_store').every((b) => b.session_id === sid)).toBe(true);
  });

  it('says when a conversation or a user was erased, and why; what waits is not sent any more', async () => {
    company.answer = () => 503;
    await boot([hook({ when: 'after_store' })], [{ text: 'one' }, { text: 'two' }]);
    const [a, b] = [(await say('first')).json.sessionId as string, (await say('second')).json.sessionId as string];
    await until(async () => (await services().get(JOBS).list()).filter((j) => j.attempts === 1 && j.status === 'pending').length === 4);
    company.answer = () => ({});
    company.got.length = 0;
    expect((await call('DELETE', `/api/v2/sessions/${a}`)).status).toBeLessThan(300);
    await until(() => company.of('conversation.erased').length === 1);
    expect(company.got[0]?.body).toEqual({ type: 'conversation.erased', id: company.got[0]?.id, session_id: a, user: { id: expect.any(String) }, reason: 'request' });
    const session = await store().getSession(b);
    if (!session) throw new Error('gone');
    await services().get(HOUSEKEEPING).eraseSession(session, undefined, 'retention');
    await until(() => company.of('conversation.erased').length === 2);
    expect(company.of('conversation.erased')[1]).toMatchObject({ session_id: b, reason: 'retention' });
    await services().get(HOUSEKEEPING).eraseUser(session.ownerUserId);
    await services().get(DB).updateTable('jobs').set({ run_at: 0 }).where('status', '=', 'pending').execute();
    services().get(MESSAGE_CHECKS).kick();
    await until(() => company.of('user.erased').length === 1);
    expect(company.of('user.erased')[0]).toMatchObject({ user: { id: session.ownerUserId }, reason: 'request' });
    expect(company.of('message.after_store')).toEqual([]);
  });

  it('a wrong secret is refused by the other side and reported here', async () => {
    await boot([hook({ when: 'after_store', auth: { mode: 'signature', secret: `whsec_${Buffer.from('another secret, not that one').toString('base64')}` } })], [{ text: 'one' }]);
    await say('hello');
    await until(() => company.refused >= 2);
    expect(company.got).toEqual([]);
    await until(() => services().get(DIAGNOSTICS).snapshot().components.some((c) => c.component === 'message-hook:company' && /401/.test(c.summary)));
  });
});

describe('hooks of a plugin', () => {
  it('see the same moments; one that fails lets nothing pass', async () => {
    const copies: string[] = [];
    let broken = false;
    await boot([], [{ text: 'hello you' }], {
      plugins: [{
        name: 'in-house',
        setup(ctx) {
          ctx.register(MESSAGE_HOOKS, 'in-house', {
            beforeStore: async (m) => {
              if (broken) throw new Error('no connection');
              return m.text.includes('no') ? { action: 'refuse', reason: 'not that' } : undefined;
            },
            beforeAnswer: async (m) => ({ action: 'replace', text: `${m.text}!` }),
            afterStore: async (m) => void copies.push(`${m.from}: ${m.text}`),
          });
        },
      }],
    });
    expect((await say('hi')).json.text).toBe('hello you!');
    await until(() => copies.length === 2);
    expect(copies.sort()).toEqual(['assistant: hello you!', 'user: hi']);
    expect((await say('no')).json.detail).toBe('not that');
    broken = true;
    expect((await say('hi')).status).toBe(503);
  });
});

describe('many at once', () => {
  it('a thousand messages against an address that hangs: all are answered in time, none is kept', async () => {
    company.answer = () => 'hang';
    await boot([hook({ timeout_seconds: 1 })]);
    const engine = services().get(ENGINE);
    const started = Date.now();
    const out = await Promise.allSettled(Array.from({ length: 1000 }, (_, i) => engine.send({ surface: 'api', principal: operator(), content: [{ type: 'text', text: `m${i}` }] })));
    expect(out.every((o) => o.status === 'rejected' && (o.reason as { code: string }).code === 'unavailable')).toBe(true);
    expect(Date.now() - started).toBeLessThan(8000);
    expect(await store().listSessions({ limit: 10 })).toEqual([]);
  }, 20_000);
});
