/**
 * Archetype conformance (spec 17, ISS-074): every folder in examples/ is started as it is and does
 * what its description promises. Only the model, the clock and the network are not real.
 */
import { createHmac } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Clock } from '@oneagento/contracts';
import { FaultModelServer } from '@oneagento/testkit';
import type { ModelRequest, ModelStep } from '@oneagento/testkit';
import { builtinProfiles, createApp, main } from '../src/index.ts';
import type { App } from '../src/index.ts';

const EXAMPLES = fileURLToPath(new URL('../../../examples/', import.meta.url));
const NAMES = readdirSync(EXAMPLES, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();

/** Real time, moved: starts on Monday 5 January 2026, 07:59 UTC, and can jump ahead. */
class MovedClock implements Clock {
  private ahead = Date.UTC(2026, 0, 5, 7, 59) - Date.now();
  now(): number {
    return Date.now() + this.ahead;
  }
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason as Error); }, { once: true });
    });
  }
  jump(ms: number): void {
    this.ahead += ms;
  }
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Play = (request: ModelRequest) => ModelStep;

let app: App | undefined;
let model: FaultModelServer | undefined;
let clock = new MovedClock();
let base = '';
let publicBase = '';
let home = '';
/** What left for the internet; nothing really does. */
const sent: { url: string; body: string }[] = [];

afterEach(async () => {
  await app?.stop();
  await model?.close();
  app = model = undefined;
  vi.unstubAllGlobals();
});

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

const copyOf = (name: string) => {
  const root = join(mkdtempSync(join(tmpdir(), 'agento-example-')), name);
  cpSync(join(EXAMPLES, name), root, { recursive: true });
  return root;
};
const KEYS = { OPENROUTER_API_KEY: 'example-key', MONITORING_HOOK: 'example-hook-key' };

/** Starts a copy of the example. The environment only says where the pretend model is and which ports are free. */
async function start(name: string, play: Play, env: Record<string, string> = {}): Promise<App> {
  const real = globalThis.fetch;
  sent.length = 0;
  vi.stubGlobal('fetch', (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).hostname === '127.0.0.1') return real(input, init);
    sent.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
    return new Response('{}', { status: new URL(url).hostname === 'www.example.com' ? 503 : 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch);
  model = new FaultModelServer(play);
  clock = new MovedClock();
  home = copyOf(name);
  const [port, publicPort] = [await freePort(), await freePort()];
  const started = await createApp({
    root: home, mode: 'server', clock, logSink: () => undefined,
    env: {
      ...KEYS, AGENTO__PROVIDERS__openrouter__BASE_URL: await model.listen(), AGENTO__SCHEDULER__POLL_INTERVAL_SECONDS: '1',
      AGENTO__SERVER__HOST: '127.0.0.1', AGENTO__SERVER__PORT: String(port), AGENTO__SERVER__PUBLIC__PORT: String(publicPort), AGENTO__SERVER__VALIDATE_RESPONSES: 'true', ...env,
    },
  });
  app = started;
  expect((await started.start()).failed).toEqual([]);
  base = `http://127.0.0.1:${port}`;
  publicBase = `http://127.0.0.1:${publicPort}`;
  return started;
}

async function call(method: string, path: string, opts: { token?: string | null; body?: unknown; raw?: string; headers?: Record<string, string>; at?: string } = {}) {
  const token = opts.token === undefined ? app?.adminToken.token : opts.token;
  const body = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
  const res = await fetch(`${opts.at ?? base}${path}`, {
    method, headers: { connection: 'close', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...opts.headers }, ...(body ? { body } : {}),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: (text.startsWith('{') ? JSON.parse(text) : {}) as Json };
}
const say = (text: string, token?: string) => call('POST', '/api/v2/messages', { body: { text, wait: true }, ...(token ? { token } : {}) });

const all = (r: ModelRequest) => JSON.stringify(r.messages);
const last = (r: ModelRequest) => JSON.stringify(r.messages.at(-1));
const answered = (r: ModelRequest) => r.messages.at(-1)?.role === 'tool';
const toolNames = (r: ModelRequest | undefined) => (r?.tools ?? []).map((t) => t.function.name);
const use = (name: string, args: unknown): ModelStep => ({ do: 'answer', toolCalls: [{ name, args }] });
const text = (t: string): ModelStep => ({ do: 'answer', text: t });
const requests = () => model?.requests ?? [];
const seen = (what: string) => vi.waitFor(() => {
  const found = requests().find((r) => all(r).includes(what));
  if (!found) throw new Error(`the model was never asked about '${what}'`);
  return found;
}, { timeout: 15_000, interval: 50 });

describe('every example', () => {
  it('is settings and text only, has a line in the README, and together they cover every profile', () => {
    const readme = readFileSync(join(EXAMPLES, 'README.md'), 'utf8');
    const profiles = NAMES.map((name) => {
      for (const file of readdirSync(join(EXAMPLES, name), { recursive: true, withFileTypes: true })) if (file.isFile()) expect(file.name, name).toMatch(/\.(yaml|md)$/);
      expect(readme).toContain(`(${name}/agento.yaml)`);
      return /^profile: (\w+)$/m.exec(readFileSync(join(EXAMPLES, name, 'agento.yaml'), 'utf8'))?.[1];
    });
    expect(profiles.sort()).toEqual([...builtinProfiles()].sort());
  });

  it.each(NAMES)('%s: no warnings, no security findings, nothing degraded', async (name) => {
    const root = copyOf(name);
    for (const command of [['validate', '--strict'], ['--mode', 'server', 'security', 'check'], ['doctor']]) {
      let out = '';
      const print = (s: string) => void (out += `${s}\n`);
      const code = await main([...command, '--home', root], { env: KEYS, cwd: root, out: print, err: print });
      expect(`${code}\n${out}`, command.join(' ')).toMatch(/^0\n/);
      if (command[0] === 'doctor') expect(out).toContain('All systems ready.');
      if (command.includes('security')) expect(out).toContain('No security problems found.');
    }
  });
});

describe('what each example promises', () => {
  it('personal-assistant: its own prompt, memory, a skill, and a briefing every weekday at eight', async () => {
    await start('personal-assistant', (r) => (last(r).includes('green tea') ? use('memory_save', { content: 'The owner likes green tea.', keep: 'always' }) : text('Done.')));
    expect((await say('Remember that I like green tea')).json).toMatchObject({ status: 'ok', text: 'Done.' });
    const [first] = requests();
    expect(all(first as ModelRequest)).toContain("You are a private assistant on the owner's own computer.");
    expect(all(first as ModelRequest)).toContain('weekly-review');
    expect(toolNames(first)).toEqual(expect.arrayContaining(['memory_save', 'read_file', 'write_file', 'run_command', 'load_skill']));
    expect(all(requests()[1] as ModelRequest)).not.toMatch(/not allowed|denied/i);

    const [job] = (await call('GET', '/api/v2/schedules')).json.schedules as Json[];
    expect(job).toMatchObject({ createdBy: 'config' });
    expect(requests().some((r) => all(r).includes('Write a short briefing'))).toBe(false);
    clock.jump(2 * 60_000);
    await seen('Write a short briefing for today');
  });

  it('website-chatbot: a visitor gets answers from the documents and nothing else', async () => {
    await start('website-chatbot', (r) => (answered(r) ? text('From 60 euros. [1]') : use('knowledge_search', { query: 'free delivery' })));
    await vi.waitFor(async () => {
      const [shop] = (await call('GET', '/api/v2/knowledge')).json.bases as Json[];
      expect(shop).toMatchObject({ files: 2, syncing: false });
    }, { timeout: 15_000 });

    const visitor = (await call('POST', '/api/v2/auth/visitor', { token: null })).json.token as string;
    expect((await call('GET', '/api/v2/me', { token: visitor })).json).toMatchObject({ kind: 'visitor', agentPin: 'kb_reader', memoryMode: 'read_only' });
    expect((await say('From what amount is delivery free?', visitor)).json).toMatchObject({ status: 'ok', text: 'From 60 euros. [1]' });
    const [asked, found] = requests();
    expect(all(asked as ModelRequest)).toContain('Fernleaf garden shop');
    expect(last(found as ModelRequest)).toContain('free from 60 euros');
    for (const name of ['run_command', 'read_file', 'write_file', 'send_file', 'memory_save', 'schedule_task', 'spawn_agent', 'notify_user']) expect(toolNames(asked)).not.toContain(name);

    expect((await call('GET', '/api/v2/config', { token: visitor })).status).toBe(403);
    expect((await call('GET', '/api/v2/me', { token: null })).status).toBe(401);
    const from = async (origin: string) => (await call('GET', '/health/live', { token: null, headers: { origin } })).headers.get('access-control-allow-origin');
    expect(await from('https://www.example.com')).toBe('https://www.example.com');
    expect(await from('https://other.example.net')).toBeNull();
  });

  it('server-bot: checks a site by itself without asking, alerts the phone, and takes signed events as outside text', async () => {
    await start('server-bot', (r) => {
      if (last(r).includes('Alert sent')) return text('Reported.');
      if (all(r).includes('disk 97% full')) return text('The disk is almost full; urgent.');
      if (!answered(r)) return use('http_check', { url: 'https://www.example.com' });
      return use('notify_user', { user_notify_text: 'www.example.com answers 503.', level: 'warning', agent_handover_prompt: 'It answered 503 twice.' });
      // Allowed hosts are not looked up in DNS, so the request goes to the pretend network.
    }, { AGENTO__EGRESS__ALLOW_HOSTS: '["www.example.com"]' });
    const checkIn = await seen('Check that https://www.example.com answers');
    expect(toolNames(checkIn)).toContain('http_check');
    for (const name of ['run_command', 'write_file']) expect(toolNames(checkIn)).not.toContain(name);
    await seen('GET https://www.example.com returned 503, expected 200');
    await vi.waitFor(() => expect(sent.filter((s) => s.url.startsWith('https://ntfy.sh/'))).toHaveLength(1), { timeout: 15_000 });
    expect(sent.find((s) => s.url.startsWith('https://ntfy.sh/'))?.body).toContain('www.example.com answers 503.');
    expect((await call('GET', '/api/v2/schedules')).json.schedules).toEqual([expect.objectContaining({ createdBy: 'config' })]);

    const raw = JSON.stringify({ event: 'disk 97% full' });
    const post = (key: string) => call('POST', '/api/v2/hooks/monitoring', { token: null, raw, headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', key).update(raw).digest('hex')}` } });
    expect((await post('some-other-key')).status).toBe(401);
    expect((await post(KEYS.MONITORING_HOOK)).status).toBe(202);
    const event = await seen('disk 97% full');
    expect(all(event)).toContain('how urgent it is');
    for (const name of ['run_command', 'write_file', 'notify_user', 'memory_save']) expect(toolNames(event)).not.toContain(name);
  });

  it('server-bot: a check-in on a site that is not on the list waits for a yes', async () => {
    await start('server-bot', (r) => (answered(r) ? text('It answers 503.') : use('http_check', { url: 'https://www.example.com' })), { AGENTO__EGRESS__ALLOW_HOSTS: '["www.example.com"]', AGENTO__EGRESS__AUTO_APPROVE: '[]' });
    const request = await vi.waitFor(async () => {
      const [first] = (await call('GET', '/api/v2/approvals')).json.approvals as Json[];
      expect(first).toMatchObject({ tool: 'http_check' });
      return first;
    }, { timeout: 15_000 });
    expect(sent.some((s) => s.url.includes('www.example.com'))).toBe(false);
    expect((await call('GET', '/api/v2/heartbeat')).json).toMatchObject({ running: true, checks: 0 });
    expect((await call('POST', `/api/v2/approvals/${request?.approvalId}`, { body: { decision: 'approve_once' } })).status).toBe(200);
    await seen('GET https://www.example.com returned 503, expected 200');
    await vi.waitFor(async () => expect((await call('GET', '/api/v2/heartbeat')).json).toMatchObject({ running: false, checks: 1, lastStatus: 'ok' }), { timeout: 15_000 });
  });

  it('sandbox: a paired device works in a folder of its own, approves for itself, and cannot leave it', async () => {
    await start('sandbox', (r) => {
      if (answered(r)) return text('Finished.');
      return last(r).includes('escape') ? use('read_file', { file_path: '../../../agento.yaml' }) : use('write_file', { file_path: 'hello.txt', content: 'hi' });
    });
    const pair = async (userId: string) => {
      const { code } = (await call('POST', '/api/v2/pairing/codes', { body: { userId } })).json;
      return (await call('POST', '/api/v2/pairing/exchange', { token: null, body: { code, deviceName: 'Tablet' } })).json.token as string;
    };
    const [guest, other] = [await pair('guest'), await pair('other')];
    expect((await call('GET', '/api/v2/me', { token: guest })).json).toMatchObject({ kind: 'device', role: 'sandboxed', agentPin: 'sandboxed' });

    expect((await say('write a file', guest)).json).toMatchObject({ status: 'suspended' });
    const waiting = async (token: string) => (await call('GET', '/api/v2/approvals', { token })).json.approvals as Json[];
    expect(await waiting(other)).toEqual([]);
    const [request] = await waiting(guest);
    const answer = (token: string) => call('POST', `/api/v2/approvals/${request?.approvalId}`, { token, body: { decision: 'approve_once' } });
    expect((await answer(other)).status).toBeGreaterThanOrEqual(403);
    expect((await answer(guest)).status).toBe(200);
    const file = join(home, 'workspace', 'users', 'guest', 'hello.txt');
    await vi.waitFor(() => expect(existsSync(file) && readFileSync(file, 'utf8')).toBe('hi'), { timeout: 15_000 });
    for (const name of ['run_command', 'send_file', 'schedule_task', 'spawn_agent']) expect(toolNames(requests()[0])).not.toContain(name);

    expect((await say('escape', other)).json).toMatchObject({ status: 'ok' });
    const refused = last(requests().at(-1) as ModelRequest);
    expect(refused).toContain('tool');
    expect(refused).not.toContain('kind: Instance');
    expect((await call('GET', '/api/v2/config', { token: guest })).status).toBe(403);
  });

  it('team-node: a helper searches for the owner; another agent finds it and gets answers with reading tools only', async () => {
    const sale = 'The sale starts on 20 March (notes/sale.md).';
    await start('team-node', (r) => {
      if (all(r).includes('you are sub-agent')) return text('notes/sale.md says: 20 March.');
      return answered(r) || !toolNames(r).includes('spawn_agent') ? text(sale) : use('spawn_agent', { task: 'When does the spring sale start?', name: 'finder', agent: 'researcher', mode: 'r' });
    });
    expect((await say('When does the spring sale start?')).json).toMatchObject({ status: 'ok', text: sale });
    const helper = requests()[1] as ModelRequest;
    expect(all(helper)).toContain('You find facts in the files you are pointed to.');
    expect(toolNames(helper)).toContain('read_file');
    for (const name of ['write_file', 'run_command', 'spawn_agent']) expect(toolNames(helper)).not.toContain(name);
    expect(last(requests()[2] as ModelRequest)).toContain('notes/sale.md says: 20 March.');
    expect(toolNames(requests()[0])).toContain('a2a_call_agent');

    const card = await call('GET', '/.well-known/agent-card.json', { token: null, at: publicBase });
    expect(card.json).toMatchObject({ name: 'Research desk', skills: [{ id: 'research', tags: ['research', 'writing'] }] });
    const token = (await call('POST', '/api/v2/a2a/tokens', { body: { name: 'agent-y' } })).json.token as string;
    const ask = (t: string | null) => call('POST', '/a2a', {
      token: t, at: publicBase, headers: { 'a2a-version': '1.0' },
      body: { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'And for agent-y?' }] } } },
    });
    expect((await ask(null)).status).toBe(401);
    const { task } = (await ask(token)).json.result as Json;
    expect(task).toMatchObject({ status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: [{ text: sale }] }] });
    const outside = toolNames(requests().at(-1));
    expect(outside).toContain('read_file');
    for (const name of ['write_file', 'run_command', 'spawn_agent', 'memory_save']) expect(outside).not.toContain(name);
    // The address other agents reach does not carry the owner's API.
    expect((await call('GET', '/api/v2/config', { at: publicBase })).status).toBe(404);
  });
});
