/** `agento setup`: the dialogue against stand-ins for the provider and Telegram, and what it leaves in agento.yaml. */
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { EXIT, acquireLock, ensureLayout, main, pathsFor } from '../src/index.ts';
import type { Io } from '../src/index.ts';
import { editSection, putEntry } from '../src/config-file.ts';
import { closestCommand } from '../src/help.ts';
import { setupCommand, withModels } from '../src/setup.ts';
import type { SetupDeps } from '../src/setup.ts';

const KEY = 'sk-made-up-1';
const TOKEN = '123456:made-up-token';
const tmp = () => mkdtempSync(join(tmpdir(), 'agento-setup-'));

type Answer = string | ((said: string) => string);

function talk(cwd: string, answers: Answer[], env: Record<string, string> = {}) {
  let said = '';
  const io: Io = {
    out: (t) => void (said += `${t}\n`), err: (t) => void (said += `${t}\n`), write: (t) => void (said += t), env, cwd,
    lines: { next: async () => {
      const a = answers.shift();
      if (a === undefined) return { done: true, value: undefined };
      const value = typeof a === 'string' ? a : a(said);
      said += '\n';
      return { done: false, value };
    } } as AsyncIterator<string>,
  };
  return { io, text: () => said, left: () => answers.length };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const row = (id: string, price: string, tools = true) => ({ id, name: id, context_length: 128_000, architecture: { input_modalities: ['text'], output_modalities: ['text'] }, supported_parameters: tools ? ['tools'] : [], pricing: { prompt: price, completion: price } });

interface World {
  fetch: typeof fetch;
  calls: { url: string; body: Record<string, unknown> }[];
}

/** OpenRouter with a few models, and Telegram with one bot. `messages`: what the bot is sent, given the code on the screen. */
function world(opts: { busy?: string[]; messages?: () => { chat: number; type?: string; text: string }[]; webhook?: string } = {}): World {
  const calls: World['calls'] = [];
  let sent = false;
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ url, body });
    if (url.endsWith('/api/v1/models')) return json({ data: [row('~acme/newest:free', '0'), row('acme/paid', '0.000001'), row('acme/small:free', '0'), row('beta/no-tools:free', '0', false), row('beta/two:free', '0'), row('gamma/three:free', '0')] });
    if (url.endsWith('/chat/completions')) {
      if (new Headers(init?.headers).get('authorization') !== `Bearer ${KEY}`) return json({ error: { message: 'No such key' } }, 401);
      if (opts.busy?.includes(String(body.model))) return json({ error: { message: 'Rate limit exceeded' } }, 429);
      const part = (choices: unknown) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: body.model, choices })}\n\n`;
      return new Response(`${part([{ index: 0, delta: { role: 'assistant', content: 'Hello there.' }, finish_reason: null }])}${part([{ index: 0, delta: {}, finish_reason: 'stop' }])}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    }
    const method = /\/bot([^/]+)\/(\w+)$/.exec(url);
    if (method) {
      if (method[1] !== TOKEN) return json({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
      if (method[2] === 'getMe') return json({ ok: true, result: { id: 1, username: 'pip_test_bot' } });
      if (method[2] === 'getWebhookInfo') return json({ ok: true, result: { url: opts.webhook ?? '' } });
      if (method[2] === 'getUpdates') {
        const messages = sent ? [] : (opts.messages?.() ?? []);
        sent = true;
        return json({ ok: true, result: messages.map((m, i) => ({ update_id: 10 + i, message: { message_id: i, date: 0, text: m.text, chat: { id: m.chat, type: m.type ?? 'private' } } })) });
      }
      return json({ ok: true, result: true });
    }
    throw new Error(`unexpected request to ${url}`);
  };
  return { fetch: fake as typeof fetch, calls };
}

/** The dialogue itself, with the folder made the way `main` does it. */
async function setup(root: string, t: ReturnType<typeof talk>, w: World, over: Partial<SetupDeps> = {}) {
  const added: string[] = [];
  const result = await setupCommand(root, 'desktop', t.io, { ask: async (q) => {
    t.io.write?.(q);
    const { value, done } = await (t.io.lines as AsyncIterator<string>).next();
    return done ? undefined : String(value).trim();
  } }, {
    fetch: w.fetch,
    createInstance: async (paths) => {
      ensureLayout(paths);
      writeFileSync(paths.configFile, 'apiVersion: agento/v1\nkind: Instance\nprofile: personal   # mine\n');
    },
    addPlugin: async (name) => (added.push(name), EXIT.ok),
    telegramWaitMs: 300,
    ...over,
  });
  return { ...result, added };
}

const configOf = (root: string) => parse(readFileSync(pathsFor(root).configFile, 'utf8')) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('agento setup', () => {
  it('leads from an empty folder to a model that has answered', async () => {
    const root = join(tmp(), 'agent');
    const t = talk('/', ['1', KEY, '', 'y', 'n', 'n', 'y']);
    const w = world();
    expect(await setup(root, t, w)).toMatchObject({ code: EXIT.ok, chat: true, added: [] });
    // Free ones first; one without tools is not offered, nor one whose name moves.
    expect(t.text()).toMatch(/1 {2}acme\/small:free\s+128K context, free\n\s+2 {2}beta\/two:free/);
    expect(t.text()).toContain('$1.00 in, $1.00 out per million tokens');
    expect(t.text()).not.toContain('no-tools');
    expect(t.text()).not.toContain('~acme');
    expect(t.text()).toContain('It says: Hello there.');
    expect(configOf(root)).toMatchObject({
      profile: 'personal',
      providers: [{ id: 'openrouter', type: 'openrouter', api_key: '${secret:OPENROUTER_API_KEY}' }],
      models: [{ id: 'main', model: 'acme/small:free', fallback: ['two', 'three'] }, { id: 'two', model: 'beta/two:free' }, { id: 'three', model: 'gamma/three:free' }],
      positions: { agent: 'main' },
    });
    expect(readFileSync(pathsFor(root).secretsFile, 'utf8')).toContain(KEY);
    if (process.platform !== 'win32') expect(statSync(pathsFor(root).secretsFile).mode & 0o077).toBe(0);
    // The key is neither shown nor written into the settings.
    expect(t.text()).not.toContain(KEY);
    expect(readFileSync(pathsFor(root).configFile, 'utf8')).not.toContain(KEY);
    expect(await main(['validate', '--strict', '--home', root], t.io)).toBe(EXIT.ok);
  });

  it('asks again after a refused key and a busy model, and saves nothing until one works', async () => {
    const root = join(tmp(), 'agent');
    const before = () => existsSync(root);
    const seen: boolean[] = [];
    const t = talk('/', ['1', 'wrong-key', '1', () => (seen.push(before()), '2'), KEY, '1', () => (seen.push(before()), '1'), 'beta', '1', 'n', 'n', 'n', 'n']);
    expect(await setup(root, t, world({ busy: ['acme/small:free'] }))).toMatchObject({ code: EXIT.ok, chat: false });
    expect(t.text()).toContain('The key was refused.');
    expect(t.text()).toContain('It is too busy at the moment');
    expect(seen).toEqual([false, false]);
    expect(configOf(root).models).toEqual([{ id: 'main', provider: 'openrouter', model: 'beta/two:free' }]);
    const stored = readFileSync(pathsFor(root).secretsFile, 'utf8');
    expect([stored.includes(KEY), stored.includes('wrong-key')]).toEqual([true, false]);
  }, 20_000);

  it('leaves nothing behind when stopped before a model is chosen', async () => {
    const root = join(tmp(), 'agent');
    const t = talk('/', ['1', KEY]);
    expect(await setup(root, t, world())).toMatchObject({ code: EXIT.interrupted, chat: false });
    expect(t.text()).toContain('Nothing was changed.');
    expect(existsSync(root)).toBe(false);
  });

  it('keeps an existing agent as it is: comments, other models, and its answer to "another one?"', async () => {
    const root = tmp();
    const file = pathsFor(root).configFile;
    const text = `apiVersion: agento/v1
kind: Instance
profile: personal

# where models come from
providers:
  - { id: local, type: openai-compatible, base_url: "http://127.0.0.1:1/v1" }   # my own
models:
  - id: main   # the good one
    provider: local
    model: old-model
positions:
  agent: main
identity: { timezone: UTC }   # on purpose
`;
    writeFileSync(file, text);
    await setup(root, talk('/', ['n', 'n', 'n', 'n']), world());
    expect(readFileSync(file, 'utf8')).toBe(text);

    await setup(root, talk('/', ['y', '1', KEY, 'gamma', '1', 'n', 'n', 'n', 'n']), world());
    const now = readFileSync(file, 'utf8');
    for (const kept of ['# where models come from', '# my own', '# the good one', 'identity: { timezone: UTC }   # on purpose']) expect(now).toContain(kept);
    expect(configOf(root)).toMatchObject({ models: [{ id: 'main', model: 'old-model' }, { id: 'three', provider: 'openrouter', model: 'gamma/three:free' }], positions: { agent: 'three' } });
  });

  it('lets in only the Telegram chat that sends the code from the screen', async () => {
    const root = join(tmp(), 'agent');
    const code = (): string => /this code: (\d{6})/.exec(t.text())?.[1] ?? '';
    const w = world({ messages: () => [{ chat: 666, text: 'hello, let me in' }, { chat: 667, text: code() === '111111' ? '222222' : '111111' }, { chat: -5, type: 'group', text: code() }, { chat: 42, text: ` ${code()} ` }] });
    const t = talk('/', ['1', KEY, '1', 'n', 'n', 'y', 'not-a-token', 'y', TOKEN, 'y', 'n']);
    expect((await setup(root, t, w)).code).toBe(EXIT.ok);
    expect(t.text()).toContain('Telegram does not know this token.');
    expect(configOf(root)).toMatchObject({
      channels: { telegram: { enabled: true, allowed_chat_ids: [42] } },
      notify_router: { enabled: true, telegram_chat_id: '42', routes: { info: ['desktop', 'telegram'], critical: ['desktop', 'telegram'] } },
    });
    // The code is dealt with, so the agent does not answer it later.
    expect(w.calls.filter((c) => c.url.endsWith('/getUpdates')).at(-1)?.body.offset).toBe(14);
    expect(w.calls.find((c) => c.url.endsWith('/sendMessage'))?.body.chat_id).toBe(42);
    expect(t.text()).not.toContain(TOKEN);
    expect(readFileSync(pathsFor(root).secretsFile, 'utf8')).toContain(TOKEN);
    expect(await main(['validate', '--strict', '--home', root], t.io)).toBe(EXIT.ok);
  });

  it('gives up on Telegram when the code does not come, and leaves a bot another program uses alone', async () => {
    for (const [w, answers, says] of [
      [world({ messages: () => [] }), [TOKEN], 'The code did not arrive'],
      [world({ webhook: 'https://example.com/hook' }), [TOKEN, ''], 'Take it over?'],
    ] as const) {
      const root = join(tmp(), 'agent');
      const t = talk('/', ['1', KEY, '1', 'n', 'n', 'y', ...answers, 'n']);
      expect((await setup(root, t, w)).code).toBe(EXIT.ok);
      expect(t.text()).toContain(says);
      expect(configOf(root).channels).toBeUndefined();
      expect(readFileSync(pathsFor(root).secretsFile, 'utf8')).not.toContain(TOKEN);
      expect(w.calls.some((c) => c.url.endsWith('/deleteWebhook'))).toBe(false);
    }
  });

  it('adds the web app when asked to', async () => {
    const root = join(tmp(), 'agent');
    expect((await setup(root, talk('/', ['1', KEY, '1', 'n', 'y', 'n', 'n']), world())).added).toEqual(['@oneagento/web']);
  });

  it('does not touch an agent that is running, or a file that cannot be read', async () => {
    const root = tmp();
    const paths = pathsFor(root);
    ensureLayout(paths);
    const release = acquireLock(paths, process.ppid);
    const t = talk('/', []);
    try {
      expect((await setup(root, t, world())).code).toBe(EXIT.usage);
    } finally {
      release();
    }
    expect(t.text()).toContain('is running');
    writeFileSync(paths.configFile, 'providers: [\n');
    const broken = talk('/', ['1', KEY]);
    expect((await setup(root, broken, world())).code).toBe(EXIT.fatal);
    expect(broken.text()).toContain('not valid YAML');
    expect(broken.left()).toBe(2);
  });
});

describe('the way there', () => {
  it('chat without a model offers the setup; a task says what to run', async () => {
    const dir = tmp();
    const t = talk(dir, ['n']);
    await main(['init'], t.io);
    expect(t.text()).toContain('Next: `agento setup` to choose a model');
    expect(await main(['chat'], t.io)).toBe(EXIT.usage);
    expect(t.text()).toContain('Set one up now? [Y/n]');
    expect(await main(['task', 'hello'], t.io)).toBe(EXIT.usage);
    expect(t.text()).toContain('agento: no model is set up yet. Run `agento setup`.');
  });

  it('chat opens when a model is there, although no position names it', async () => {
    const dir = tmp();
    const t = talk(dir, ['/exit']);
    await main(['init'], t.io);
    writeFileSync(join(dir, '.agento/agento.yaml'), 'profile: personal\nproviders: [{ id: local, type: ollama }]\nmodels: [{ id: mine, provider: local, model: m }]\n');
    expect(await main(['chat'], t.io)).toBe(EXIT.ok);
    expect(t.text()).not.toContain('Set one up now?');
  });

  it('names the command that was probably meant', async () => {
    expect(['docter', 'set', 'val', 'quantum'].map(closestCommand)).toEqual(['doctor', 'setup', 'validate', undefined]);
    const t = talk(tmp(), []);
    expect(await main(['docter'], t.io)).toBe(EXIT.usage);
    expect(t.text()).toContain('Did you mean `agento doctor`?');
  });
});

describe('changing agento.yaml', () => {
  it('touches only the section', () => {
    const text = 'a: 1   # one\n\nb:\n  - x   # why\n\n# about c\nc: { d: 1 }\n';
    expect(editSection(text, 'b', (doc) => doc.addIn(['b'], 'y'))).toBe('a: 1   # one\n\nb:\n  - x # why\n  - y\n\n# about c\nc: { d: 1 }\n');
    expect(editSection('', 'p', (doc) => doc.setIn(['p', 'q'], 1))).toBe('p:\n  q: 1\n');
  });

  it('falls back to the whole document when a section cannot stand alone', () => {
    const text = 'base: &b { k: 1 }\nuse:\n  one: *b\n';
    expect(parse(editSection(text, 'use', (doc) => doc.setIn(['use', 'two'], 2)))).toEqual({ base: { k: 1 }, use: { one: { k: 1 }, two: 2 } });
  });

  it('replaces the entry with the same id, in either way of writing lists', () => {
    expect(parse(putEntry('m: [{ id: a, v: 1 }, { id: b }]\n', 'm', { id: 'a', v: 2 }))).toEqual({ m: [{ id: 'a', v: 2 }, { id: 'b' }] });
    expect(parse(putEntry('m: []\n', 'm', { id: 'a' }))).toEqual({ m: [{ id: 'a' }] });
  });

  it('gives a second service of the same kind its own name', () => {
    const current = { providers: [{ id: 'custom', type: 'openai-compatible', base_url: 'https://one.example' }], models: [{ id: 'main', provider: 'custom', model: 'm' }] };
    const out = withModels('providers:\n  - { id: custom, type: openai-compatible, base_url: "https://one.example" }\nmodels:\n  - { id: main, provider: custom, model: m }\n', current, { provider: { id: 'custom', type: 'openai-compatible', base_url: 'https://two.example' }, models: ['m'] });
    expect(parse(out.text)).toMatchObject({ providers: [{ base_url: 'https://one.example' }, { id: 'custom-2', base_url: 'https://two.example' }], models: [{ provider: 'custom' }, { id: 'm', provider: 'custom-2' }], positions: { agent: 'm' } });
  });
});
