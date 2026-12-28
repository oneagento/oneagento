import { randomInt } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { TelegramApi, TelegramError } from '@oneagento/channel-telegram';
import type { TgUpdate } from '@oneagento/channel-telegram';
import { EnvSecretStore, FileSecretStore, MemorySecretStore, SecretResolver, secretName, secretReference } from '@oneagento/config';
import { LlmError, systemClock } from '@oneagento/contracts';
import type { Message } from '@oneagento/contracts';
import { Registry, describeError } from '@oneagento/kernel';
import { BUILTIN_PROVIDERS, CatalogError, Gateway, ModelCatalog } from '@oneagento/llm';
import type { CatalogModel, ProviderDescriptor } from '@oneagento/llm';
import { EXIT, withApp } from './cli-io.ts';
import type { Io, Prompter } from './cli-io.ts';
import { editSection, putEntry } from './config-file.ts';
import { lockHolder, pathsFor } from './instance.ts';
import type { InstancePaths, RunMode } from './instance.ts';
import { WEB_APP } from './plugins.ts';
import { formatReport } from './report.ts';

interface Choice {
  type: string;
  label: string;
  hint: string;
  /** Where to make a key; none for a model on this computer. */
  keys?: string;
}

const CHOICES: readonly Choice[] = [
  { type: 'openrouter', label: 'OpenRouter', hint: 'many models with one key, some of them free', keys: 'https://openrouter.ai/keys' },
  { type: 'ollama', label: 'Ollama', hint: 'models on your own computer, no key' },
  { type: 'anthropic', label: 'Anthropic', hint: 'Claude', keys: 'https://console.anthropic.com/settings/keys' },
  { type: 'openai', label: 'OpenAI', hint: 'GPT', keys: 'https://platform.openai.com/api-keys' },
  { type: 'gemini', label: 'Google', hint: 'Gemini', keys: 'https://aistudio.google.com/apikey' },
  { type: 'groq', label: 'Groq', hint: 'fast open models', keys: 'https://console.groq.com/keys' },
  { type: 'nvidia', label: 'NVIDIA', hint: 'open models', keys: 'https://build.nvidia.com' },
  { type: 'xai', label: 'xAI', hint: 'Grok', keys: 'https://console.x.ai' },
  { type: 'ollama-cloud', label: 'Ollama Cloud', hint: 'open models at ollama.com', keys: 'https://ollama.com/settings/keys' },
  { type: 'openai-compatible', label: 'Another service', hint: 'any address with an OpenAI-style API' },
];
const CUSTOM = 'openai-compatible';
const CUSTOM_KEY = 'MODEL_API_KEY';
const PAGE = 10;
const TEST_MS = 90_000;
const TELEGRAM_KEY = 'TELEGRAM_BOT_TOKEN';
const TELEGRAM_WAIT_MS = 180_000;

/** The person ended the dialogue. */
class Stopped extends Error {}

export interface SetupDeps {
  fetch?: typeof fetch;
  /** Makes the instance folder and its starter files if they are missing. */
  createInstance(paths: InstancePaths): Promise<void>;
  addPlugin(name: string): Promise<number>;
  telegramWaitMs?: number;
}

export interface Picked {
  provider: { id: string; type: string; base_url?: string; api_key?: string };
  models: string[];
}

export const isFree = (m: CatalogModel): boolean => m.pricing?.input === 0 && (m.pricing.output ?? 0) === 0;

/** Models an agent can work with, free ones first. Where the provider says what a model can do, it must be able to use tools. */
export function agentModels(models: readonly CatalogModel[]): CatalogModel[] {
  const chat = models.filter((m) => m.kind === 'chat');
  const said = chat.some((m) => m.capabilities.includes('tools'));
  const able = said ? chat.filter((m) => m.capabilities.includes('tools')) : chat;
  return [...able.filter(isFree), ...able.filter((m) => !isFree(m))];
}

/** Names that stand for "whatever is newest", or a router: found by typing them, but not offered. */
const moving = (id: string) => id.startsWith('~') || id.startsWith('openrouter/');

const size = (n: number) => (n >= 1_000_000 ? `${Math.round(n / 100_000) / 10}M` : `${Math.round(n / 1000)}K`);
const dollars = (n: number) => `$${n >= 1 ? n.toFixed(2) : Number(n.toPrecision(2))}`;

export function modelLine(m: CatalogModel, width = 0): string {
  const price = isFree(m) ? 'free' : m.pricing?.input !== undefined ? `${dollars(m.pricing.input)} in, ${dollars(m.pricing.output ?? 0)} out per million tokens` : '';
  return [m.id.padEnd(width), [m.context_length ? `${size(m.context_length)} context` : '', price].filter(Boolean).join(', ')].filter(Boolean).join('   ');
}

/** The config id of a model: `main` for the first one, else a name made from the model's. */
export function modelId(model: string, taken: ReadonlySet<string>): string {
  if (!taken.has('main')) return 'main';
  const base = (model.split('/').at(-1) ?? model).replace(/:(free|latest)$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'model';
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** agento.yaml with the picked models in it; what was there stays. */
export function withModels(text: string, current: { providers: readonly { id: string; type: string }[]; models: readonly { id: string; provider: string; model: string }[] }, picked: Picked): { text: string; position: string; provider: string } {
  // The same kind of provider at another address must not take over the entry other models use.
  const taken = current.providers.find((p) => p.id === picked.provider.id);
  let providerId = picked.provider.id;
  if (taken && (taken.type !== picked.provider.type || ((taken as { base_url?: string }).base_url ?? '') !== (picked.provider.base_url ?? ''))) {
    for (let n = 2; current.providers.some((p) => p.id === providerId); n++) providerId = `${picked.provider.id}-${n}`;
  }
  let out = taken && providerId === picked.provider.id && (taken as { api_key?: string }).api_key === picked.provider.api_key ? text : putEntry(text, 'providers', { ...picked.provider, id: providerId });
  const ids = new Set(current.models.map((m) => m.id));
  const entries = picked.models.map((model) => {
    const known = current.models.find((m) => m.provider === providerId && m.model === model);
    const id = known?.id ?? modelId(model, ids);
    ids.add(id);
    return { id, model, known: known !== undefined };
  });
  const [main, ...backups] = entries;
  if (!main) throw new Error('no model was chosen');
  for (const e of entries) {
    if (e.known && (e !== main || !backups.length)) continue;
    out = putEntry(out, 'models', { id: e.id, provider: providerId, model: e.model, ...(e === main && backups.length ? { fallback: backups.map((b) => b.id) } : {}) });
  }
  out = editSection(out, 'positions', (doc) => doc.setIn(['positions', 'agent'], main.id));
  return { text: out, position: main.id, provider: providerId };
}

/** `agento setup`: from nothing to an agent that answers. Nothing is saved before a model has. */
export async function setupCommand(root: string, mode: RunMode, io: Io, p: Prompter, deps: SetupDeps): Promise<{ code: number; chat: boolean }> {
  const paths = pathsFor(root);
  const end = (code: number, chat = false) => ({ code, chat });
  const pid = lockHolder(paths);
  if (pid) {
    io.err(`agento: this agent is running (pid ${pid}). Stop it first, or change its models in the web app under Settings → Models.`);
    return end(EXIT.usage);
  }

  const ask = async (question: string, opts?: { hidden?: boolean }): Promise<string> => {
    const answer = await p.ask(question, opts);
    if (answer === undefined) throw new Stopped();
    return answer;
  };
  const yes = async (question: string, byDefault = true): Promise<boolean> => {
    for (;;) {
      const a = (await ask(`${question} ${byDefault ? '[Y/n]' : '[y/N]'} `)).toLowerCase();
      if (!a) return byDefault;
      if (a === 'y' || a === 'yes') return true;
      if (a === 'n' || a === 'no') return false;
      io.out('Please answer y or n.');
    }
  };
  const pick = async (count: number, byDefault = 1): Promise<number> => {
    for (;;) {
      const a = await ask(`Choose [${byDefault}]: `);
      const n = a ? Number(a) : byDefault;
      if (Number.isInteger(n) && n >= 1 && n <= count) return n;
      io.out(`Please type a number from 1 to ${count}.`);
    }
  };

  /** Keys typed in this dialogue. They are stored once a model has answered. */
  const typed = new MemorySecretStore();
  const secrets = new SecretResolver([typed, new EnvSecretStore(io.env), new FileSecretStore(paths.secretsFile)]);
  const askKey = async (name: string, label: string, where: string | undefined, optional: boolean): Promise<string | undefined> => {
    const had = secrets.lookup(name) !== undefined;
    if (where && !had) io.out(`Make a key at ${where}`);
    for (;;) {
      const value = await ask(had ? `${label} key (Enter keeps the one you have; it is not shown): ` : `Paste your ${label} key${optional ? ' (Enter if it needs none' : ' (it is not shown'}): `, { hidden: true });
      if (value) {
        typed.set(name, value);
        if (io.env[name] && io.env[name] !== value) io.out(`! ${name} is also set in your environment, and that one wins when the agent runs.`);
      }
      if (value || had) return name;
      if (optional) return undefined;
      io.out('A key is needed here.');
    }
  };

  const catalog = new ModelCatalog({ secrets, clock: systemClock, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  /** One short exchange, with a tool on offer as in real use. Throws what went wrong. */
  const tryModel = async (provider: Picked['provider'], model: string): Promise<string> => {
    const providers = new Registry<ProviderDescriptor>('llm-provider');
    for (const d of BUILTIN_PROVIDERS) providers.add(d.type, d, 'setup');
    const values: Record<string, unknown> = { providers: [{ headers: {}, ...provider }], models: [{ id: 'try', provider: provider.id, model, kind: 'chat', params: {}, fallback: [] }] };
    const gateway = new Gateway({ config: { get: <T>(path: string) => values[path] as T }, secrets, providers, clock: systemClock, retry: { maxAttempts: 2 }, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
    const message: Message = { id: 'm1', sessionId: 'setup', seq: 0, role: 'user', parts: [{ type: 'text', text: 'Say hello to me in one short sentence.' }], author: { kind: 'human' }, meta: {}, createdAt: systemClock.now() };
    const tools = [{ name: 'get_current_time', description: 'The current date and time', parameters: { type: 'object', properties: {} } }];
    const r = await gateway.generate({ model: { id: 'try' }, messages: [message], tools, signal: AbortSignal.timeout(TEST_MS) });
    if (!r.text.trim() && !r.toolCalls.length) throw new Error('it answered nothing');
    return r.text.trim().replace(/\s+/g, ' ').slice(0, 300);
  };

  /** A model from the provider's list, by number or by typing part of its name. */
  const pickModel = async (all: readonly CatalogModel[]): Promise<string> => {
    let shown: CatalogModel[] = [];
    const offer = (from: readonly CatalogModel[]) => {
      shown = from.slice(0, PAGE);
      const width = Math.max(...shown.map((m) => m.id.length));
      shown.forEach((m, i) => io.out(`  ${String(i + 1).padStart(2)}  ${modelLine(m, width).trimEnd()}`));
      if (from.length > PAGE) io.out(`      … and ${from.length - PAGE} more. Type part of a name to search.`);
    };
    io.out('\nWhich model?');
    offer(all.filter((m) => !moving(m.id)));
    for (;;) {
      const a = await ask(shown.length ? 'Number, or part of a name [1]: ' : 'Name of the model: ');
      if (!a && shown[0]) return shown[0].id;
      if (/^\d+$/.test(a) && shown[Number(a) - 1]) return (shown[Number(a) - 1] as CatalogModel).id;
      if (!a) continue;
      if (all.some((m) => m.id === a)) return a;
      const words = a.toLowerCase().split(/\s+/);
      const found = all.filter((m) => words.every((w) => `${m.id} ${m.name}`.toLowerCase().includes(w)));
      if (found.length) offer(found);
      else if (await yes(`No model in the list matches. Use '${a}' anyway?`, false)) return a;
    }
  };

  const pickProvider = async (): Promise<{ choice: Choice; provider: Picked['provider']; keyName?: string }> => {
    io.out('\nWhere do your models come from?');
    CHOICES.forEach((c, i) => io.out(`  ${String(i + 1).padStart(2)}  ${c.label.padEnd(16)} ${c.hint}`));
    const choice = CHOICES[(await pick(CHOICES.length)) - 1] as Choice;
    const spec = catalog.providers().find((s) => s.provider === choice.type);
    const provider: Picked['provider'] = { id: choice.type === CUSTOM ? 'custom' : choice.type, type: choice.type };
    if (choice.type === CUSTOM) {
      for (;;) {
        const url = (await ask('Its address, for example https://models.example.com/v1: ')).replace(/\/+$/, '');
        if (/^https?:\/\/[^\s/]+/.test(url)) {
          provider.base_url = url;
          break;
        }
        io.out('It starts with http:// or https://');
      }
    }
    if (choice.type === 'ollama') {
      const known = (io.env.OLLAMA_HOST && /^https?:\/\//.test(io.env.OLLAMA_HOST) ? io.env.OLLAMA_HOST : spec?.default_base_url ?? '').replace(/\/+$/, '');
      const url = await ask(`Address of Ollama [${known}]: `);
      provider.base_url = (url || known).replace(/\/+$/, '');
    }
    const keyName = choice.type === 'ollama' ? undefined : await askKey(spec?.key_env ?? CUSTOM_KEY, choice.type === CUSTOM ? 'service' : choice.label, choice.keys, choice.type === CUSTOM);
    if (keyName) provider.api_key = secretReference(keyName);
    return { choice, provider, ...(keyName ? { keyName } : {}) };
  };

  /** Provider, key and model, until one has answered or the person takes it as it is. */
  const chooseModel = async (): Promise<Picked> => {
    let from = await pickProvider();
    for (;;) {
      const { choice, provider, keyName } = from;
      let models: CatalogModel[] = [];
      try {
        io.out('Asking for its models …');
        models = agentModels((await catalog.list({ provider: choice.type === CUSTOM ? 'openai' : choice.type, ...(provider.base_url ? { base_url: provider.base_url } : {}), ...(keyName ? { api_key_env: keyName } : {}), refresh: true })).models);
        if (choice.type === 'ollama' && !models.length) {
          io.out('Ollama has no model that can use tools yet. Get one from https://ollama.com/search?c=tools with `ollama pull <name>`.');
          if (await yes('Try again?')) continue;
          from = await pickProvider();
          continue;
        }
      } catch (err) {
        const refused = err instanceof CatalogError && err.code === 'auth_failed';
        io.out(`✗ ${describeError(err)}`);
        if (choice.type === 'ollama') io.out('  Is Ollama running? Get it from https://ollama.com/download');
        if (refused || choice.type === 'ollama') {
          io.out(`   1  Try again${refused ? ' with another key' : ''}\n   2  Choose something else`);
          if ((await pick(2)) === 2) from = await pickProvider();
          else if (refused && keyName) await askKey(keyName, choice.label, choice.keys, false);
          continue;
        }
        io.out('  You can type the name of the model yourself.');
      }
      const model = await pickModel(models);
      if (choice.type === 'ollama') io.out('Ollama cuts long prompts off without saying so. Give it room for at least 16K tokens: the context length in its settings, or OLLAMA_CONTEXT_LENGTH=16384.');
      const free = models.find((m) => m.id === model);
      if (free && isFree(free)) io.out('A free model: its host may keep and use what you write.');
      let failed: string;
      try {
        io.out(`Trying ${model} …`);
        const answer = await tryModel(provider, model);
        io.out(`✓ ${answer ? `It says: ${answer}` : 'It works.'}`);
        const others = free && isFree(free) ? models.filter((m) => isFree(m) && !moving(m.id) && m.id !== model && m.id.split('/')[0] !== model.split('/')[0]).slice(0, 2).map((m) => m.id) : [];
        const backups = others.length && (await yes(`\nFree models are often busy. Use ${others.join(' and ')} when this one is?`)) ? others : [];
        return { provider, models: [model, ...backups] };
      } catch (err) {
        if (err instanceof Stopped) throw err;
        const kind = err instanceof LlmError ? err.kind : undefined;
        failed = kind === 'auth' ? 'The key was refused.' : kind === 'rate_limit' ? 'It is too busy at the moment, or your account has reached its limit.' : kind === 'cancelled' ? `It did not answer within ${TEST_MS / 1000} seconds.` : describeError(err);
      }
      io.out(`✗ ${failed}\n   1  Try another model\n   2  Enter another key\n   3  Choose another service\n   4  Use it anyway`);
      const next = await pick(4, failed === 'The key was refused.' && keyName ? 2 : 1);
      if (next === 2 && keyName) await askKey(keyName, choice.label, choice.keys, choice.type === CUSTOM);
      else if (next === 3) from = await pickProvider();
      else if (next === 4) return { provider, models: [model] };
    }
  };

  const readConfig = () => (existsSync(paths.configFile) ? readFileSync(paths.configFile, 'utf8') : '');
  /** Writes agento.yaml, and puts the old text back when the new one has an error the old one had not. */
  const saveConfig = async (change: (text: string) => string): Promise<void> => {
    const before = readConfig();
    const errors = () => withApp(root, mode, io, (app) => app.config.issues().filter((i) => i.severity === 'error').map((i) => `${i.path ?? ''}: ${i.message}`));
    const old = new Set(await errors());
    writeFileSync(paths.configFile, change(before));
    const fresh = (await errors()).filter((e) => !old.has(e));
    if (!fresh.length) return;
    writeFileSync(paths.configFile, before);
    throw new Error(`the settings could not be written (${fresh.join('; ')}); agento.yaml is as it was`);
  };

  const setUpTelegram = async (): Promise<boolean> => {
    io.out('In Telegram, write /newbot to https://t.me/BotFather and follow the steps. It gives you a token.');
    const apiRoot = await withApp(root, mode, io, (app) => app.config.get<string>('channels.telegram.api_root'));
    let api: TelegramApi;
    let me: { username?: string };
    for (;;) {
      await askKey(TELEGRAM_KEY, 'bot', undefined, false);
      api = new TelegramApi({ token: secrets.lookup(TELEGRAM_KEY) ?? '', apiRoot, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
      try {
        me = await api.call('getMe');
        break;
      } catch (err) {
        io.out(`✗ ${err instanceof TelegramError && (err.code === 401 || err.code === 404) ? 'Telegram does not know this token.' : describeError(err)}`);
        if (!(await yes('Try again?'))) return false;
      }
    }
    const hook = (await api.call<{ url?: string }>('getWebhookInfo')).url;
    if (hook) {
      if (!(await yes('This bot already works for another program. Take it over?', false))) return false;
      await api.call('deleteWebhook', { drop_pending_updates: false });
    }
    // Whoever sends this code sees this screen. Knowing the bot's name is not enough.
    const code = String(randomInt(100_000, 1_000_000));
    io.out(`\nNow open https://t.me/${me.username ?? ''} and send your bot this code: ${code}\nWaiting for it, up to 3 minutes …`);
    const until = Date.now() + (deps.telegramWaitMs ?? TELEGRAM_WAIT_MS);
    let offset = 0;
    let wrong = 0;
    let chat: number | undefined;
    while (chat === undefined && Date.now() < until && wrong < 20) {
      let updates: TgUpdate[];
      try {
        updates = await api.call<TgUpdate[]>('getUpdates', { offset, timeout: Math.min(20, Math.max(1, Math.round((until - Date.now()) / 1000))), allowed_updates: ['message'] }, { timeoutMs: 30_000, retry: false });
      } catch (err) {
        io.out(`✗ ${err instanceof TelegramError && err.code === 409 ? 'Another program is reading the messages of this bot. Stop it, then run `agento setup` again.' : describeError(err)}`);
        return false;
      }
      for (const u of updates) {
        offset = Math.max(offset, u.update_id + 1);
        if (u.message?.chat.type !== 'private') continue;
        if (u.message.text?.trim() === code) chat = u.message.chat.id;
        else if (/^\d{6}$/.test(u.message.text?.trim() ?? '')) wrong++;
      }
    }
    if (chat === undefined) {
      io.out('✗ The code did not arrive. You can run `agento setup` again.');
      return false;
    }
    // Tells Telegram that these messages are dealt with, so the agent does not take the code for a question.
    await api.call('getUpdates', { offset, timeout: 0 }, { retry: false }).catch(() => undefined);
    const alerts = await yes('✓ That is you. Send reminders and alerts to this chat too?');
    const id = chat;
    const now = await withApp(root, mode, io, (app) => ({ allowed: app.config.get<string[]>('channels.telegram.allowed_chat_ids'), routes: app.config.get<Record<string, string[]>>('notify_router.routes') }));
    await saveConfig((text) => {
      let out = editSection(text, 'channels', (doc) => {
        doc.setIn(['channels', 'telegram', 'enabled'], true);
        doc.setIn(['channels', 'telegram', 'allowed_chat_ids'], doc.createNode([...new Set([...now.allowed.map(Number), id])], { flow: true }));
      });
      if (alerts) {
        out = editSection(out, 'notify_router', (doc) => {
          doc.setIn(['notify_router', 'enabled'], true);
          doc.setIn(['notify_router', 'telegram_chat_id'], String(id));
          for (const level of ['info', 'warning', 'critical']) doc.setIn(['notify_router', 'routes', level], doc.createNode([...new Set([...(now.routes[level] ?? []), 'telegram'])], { flow: true }));
        });
      }
      return out;
    });
    await storeKey(TELEGRAM_KEY);
    await api.call('sendMessage', { chat_id: id, text: 'Connected. I answer here while `agento run` is running on your computer.' }).catch(() => undefined);
    io.out(`✓ Telegram is set up. Only your chat can use the bot.`);
    return true;
  };

  /** Stores a key typed here. One that is only in the environment stays there, and the person is told. */
  const storeKey = (name: string) => withApp(root, mode, io, (app) => {
    const value = typed.get(name);
    if (value) app.secrets.store(name, value);
    else if (!new FileSecretStore(paths.secretsFile).get(name)) io.out(`! ${name} comes from your environment. It has to be set wherever you start the agent, or store it: \`agento secrets set ${name}\``);
    return value !== undefined;
  });

  let saved = false;
  try {
    io.out('OneAgento setup\nA few questions, then your agent can answer. Ctrl+C stops at any time; nothing is saved before a model is chosen.');
    // An unreadable file would only come to light at the end, after all the questions.
    const existing = existsSync(paths.configFile) ? await withApp(root, mode, io, (app) => ({ models: app.config.get<{ id: string; provider: string; model: string; kind: string }[]>('models'), agent: app.config.get<string | undefined>('positions.agent') })) : undefined;
    if (existing) editSection(readConfig(), 'models', () => undefined);
    const current = existing?.models.find((m) => (existing.agent ? m.id === existing.agent : m.kind === 'chat'));
    io.out(existing ? `\nYour agent: ${paths.root}` : `\nYour agent will live in ${paths.root}`);
    if (!current || (await yes(`It uses the model ${current.model}. Choose another one?`, false))) {
      const picked = await chooseModel();
      if (!existing) await deps.createInstance(paths);
      const values = await withApp(root, mode, io, (app) => ({ providers: app.config.get<{ id: string; type: string }[]>('providers'), models: app.config.get<{ id: string; provider: string; model: string }[]>('models') }));
      let position = '';
      await saveConfig((text) => {
        const out = withModels(text, values, picked);
        position = out.position;
        return out.text;
      });
      const key = secretName(picked.provider.api_key);
      const stored = key ? await storeKey(key) : false;
      saved = true;
      io.out(`✓ Saved in ${paths.configFile}${stored ? `. Your key is in ${paths.secretsFile}, which only you can read` : ''}.`);
      const used = await withApp(root, mode, io, (app) => app.config.explain('positions.agent'));
      if (used.value !== position) io.out(`! Not in use yet: a change made earlier (${used.layer}) wins over the file. \`agento config unset positions.agent\` removes it.`);
    }
    saved = true;

    const state = await withApp(root, mode, io, (app) => ({ web: app.plugins.some((x) => x.spec.name === WEB_APP.plugin), telegram: app.config.get<boolean>('channels.telegram.enabled'), port: app.config.get<number>('server.port') }));
    let web = state.web;
    let telegram = state.telegram;
    if (!web && (await yes('\nUse it in the browser too? This downloads the web app (a small package from npm).'))) web = (await deps.addPlugin(WEB_APP.plugin)) === EXIT.ok;
    if (!telegram && (await yes('\nTalk to it on Telegram too?', false))) telegram = await setUpTelegram();

    const report = await withApp(root, mode, io, (app) => app.kernel.diagnostics.snapshot());
    const bad = !report.ready || report.components.some((c) => c.status === 'degraded' || c.status === 'failed');
    if (bad) io.out(`\n${formatReport(report)}`);
    const run = [web ? `the browser (http://127.0.0.1:${state.port})` : '', telegram ? 'Telegram' : '', 'reminders'].filter(Boolean);
    io.out(`\n${bad ? 'Almost ready, see above.' : 'Ready.'}\n  agento chat     talk to it here\n  agento run      keep it running, for ${run.length > 1 ? `${run.slice(0, -1).join(', ')} and ${run.at(-1)}` : run[0]}\n  agento doctor   check it\n  agento setup    change this again`);
    return end(EXIT.ok, await yes('\nStart chatting now?'));
  } catch (err) {
    if (err instanceof Stopped) {
      io.out(saved ? '\nStopped. What was saved before stays.' : '\nStopped. Nothing was changed.');
      return end(saved ? EXIT.ok : EXIT.interrupted);
    }
    io.err(`agento: ${describeError(err)}`);
    return end(EXIT.fatal);
  }
}
