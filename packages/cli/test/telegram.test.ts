import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { POSTURE, authFeature } from '@oneagento/auth';
import { WEBHOOK_PATH, telegramFeature, webhookSecret } from '@oneagento/channel-telegram';
import { LINK_CODES, channelsFeature, startRetryDelay } from '@oneagento/channels';
import { CLOCK, CONFIG as CONFIG_SERVICE, SECRETS } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { ENGINE, HUB, TOOLS, defineTool, engineFeature } from '@oneagento/engine';
import { DIAGNOSTICS } from '@oneagento/kernel';
import type { AgentoPlugin } from '@oneagento/kernel';
import { LLM, MODEL_CATALOG, ModelCatalog, registerLlmSchema } from '@oneagento/llm';
import type { Gateway } from '@oneagento/llm';
import { HTTP_PUBLIC, serverFeature } from '@oneagento/server';
import { CONVERSATIONS } from '@oneagento/store';
import { FakeLlm, operator } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import { NOTIFICATIONS, NOTIFIER, heartbeatFeature, notifierFeature, triggersFeature } from '@oneagento/triggers';
import { createApp } from '../src/index.ts';
import type { App } from '../src/index.ts';
import { FakeTelegram, until } from '../../channel-telegram/test/fake-telegram.ts';

const ran: string[] = [];
const fakeLlmFeature = (llm: FakeLlm): Feature => ({
  name: 'llm', schema: registerLlmSchema,
  plugin: {
    name: 'llm',
    setup: (ctx) => {
      ctx.services.provideValue(LLM, llm as unknown as Gateway);
      ctx.services.provide(MODEL_CATALOG, (c) => new ModelCatalog({ secrets: c.get(SECRETS), clock: c.get(CLOCK), fetch: (async () => new Response('offline', { status: 503 })) as typeof fetch }));
    },
  },
});
const deployPlugin: AgentoPlugin = {
  name: 'deploy-tool', requires: ['engine'],
  setup(ctx) {
    ctx.onStart(() => {
      ctx.services.get(TOOLS).add(defineTool({
        name: 'deploy', description: 'Deploy.', input: z.object({ target: z.string() }),
        meta: { group: 'ops', modes: ['x'], criticality: 'high', permission: 'approval_required' },
        preview: ({ target }) => ({ target }),
        execute: ({ target }) => (ran.push(target), `deployed ${target}`),
      }));
    });
  },
};

let app: App | undefined;
let tg: FakeTelegram;
let llm: FakeLlm;

const CONFIG = `
channels:
  telegram:
    enabled: true
    allowed_chat_ids: [100]
notify_router:
  enabled: true
  telegram_chat_id: "100"
  routes: {critical: [telegram]}
`;

/** The settings refuse port 0 and would use the default, which a running agent may hold. */
const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address() as AddressInfo;
    s.close(() => resolve(port));
  });
});

async function boot(yaml = CONFIG, script: ScriptStep[] = [], root = join(mkdtempSync(join(tmpdir(), 'agento-tg-')), '.agento'), run: { env?: Record<string, string>; offForRun?: string; listen?: boolean; stopBudgetMs?: number; startRetry?: { firstMs: number; maxMs: number }; log?: (msg: string) => void } = {}) {
  ran.length = 0;
  llm = new FakeLlm(script);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'agento.yaml'), yaml);
  app = await createApp({
    root, mode: 'server', listen: run.listen ?? false, env: run.env ?? { TELEGRAM_BOT_TOKEN: tg.token }, logSink: (r) => run.log?.(r.msg),
    features: [
      authFeature({ adminToken: () => 'admin' }), fakeLlmFeature(llm), engineFeature({ sessionLogDir: join(root, 'logs', 'sessions') }), serverFeature({ mode: 'server', listen: run.listen ?? false }),
      triggersFeature(), heartbeatFeature(), notifierFeature(), channelsFeature(), telegramFeature({ fetch: tg.fetch, ...(run.offForRun ? { offForRun: run.offForRun } : {}), ...(run.stopBudgetMs ? { stopBudgetMs: run.stopBudgetMs } : {}), ...(run.startRetry ? { startRetry: run.startRetry } : {}) }),
    ],
    plugins: [deployPlugin],
  });
  const result = await app.start();
  expect(result.failed).toEqual([]);
  return root;
}

afterEach(async () => {
  await app?.stop();
  app = undefined;
});

const services = () => {
  if (!app) throw new Error('not booted');
  return app.kernel.services;
};

describe('Telegram end to end (P6-01)', () => {
  it('a message from an allowed chat is answered there; a stranger gets nothing', async () => {
    tg = new FakeTelegram();
    await boot(CONFIG, [{ text: 'Hi, **owner**.' }]);
    tg.text('hello');
    tg.text('let me in', 999);
    await until(() => tg.texts().length === 1);
    expect(tg.sent().at(-1)?.params).toMatchObject({ chat_id: '100', text: 'Hi, <b>owner</b>.', parse_mode: 'HTML' });
    expect(tg.sent('sendChatAction').length).toBeGreaterThan(0);
    const sessions = await services().get(CONVERSATIONS).listSessions({ ownerUserId: 'owner' });
    expect(sessions.map((s) => s.title)).toEqual(['hello']);
    await new Promise((r) => setTimeout(r, 60));
    expect(tg.texts()).toHaveLength(1);
    expect(llm.requests).toHaveLength(1);
  });

  it('an approval is answered with a button, as the person who pressed it', async () => {
    tg = new FakeTelegram();
    await boot(CONFIG, [{ toolCalls: [{ name: 'deploy', args: { target: 'prod' } }] }, { text: 'Deployed.' }]);
    tg.text('deploy prod');
    await until(() => tg.sent().some((c) => (c.params.reply_markup as object | undefined) !== undefined));
    const prompt = tg.sent().find((c) => c.params.reply_markup);
    const buttons = (prompt?.params.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard.flat();
    const once = buttons[0]?.callback_data ?? '';
    expect(once).toMatch(/^ap:apr_[a-z0-9]+:o$/);
    tg.push({ callback_query: { id: 'cb1', from: { id: 100, is_bot: false, first_name: 'Owner' }, message: { message_id: 1, date: 0, chat: { id: 100, type: 'private' } }, data: once } });
    await until(() => tg.texts().includes('Deployed.'));
    expect(ran).toEqual(['prod']);
    expect(tg.sent('answerCallbackQuery')[0]?.params).toEqual({ callback_query_id: 'cb1', text: '✅ Approved once' });
    await until(() => tg.sent('editMessageText').length === 1);
    expect(tg.sent('editMessageText')[0]?.params.text).toBe('🔐 deploy: ✅ Approved once');
  });

  it('after a restart the chat continues the same conversation (D2)', async () => {
    tg = new FakeTelegram();
    const root = await boot(CONFIG, [{ text: 'first' }]);
    tg.text('remember the word kiwi');
    await until(() => tg.texts().includes('first'));
    await app?.stop();
    app = undefined;
    await boot(CONFIG, [{ text: 'second' }], root);
    tg.text('what was the word?');
    await until(() => tg.texts().includes('second'));
    const seen = JSON.stringify(llm.requests[0]?.messages);
    expect(seen).toContain('remember the word kiwi');
  });

  // TST-1098
  it('a critical alert reaches the chat with /continue; /continue opens the incident there (TST-1098..1101)', async () => {
    tg = new FakeTelegram();
    await boot(CONFIG, [{ text: 'Disk is 95% full on db-1; clearing logs is the fix.' }, { text: 'Cleared.' }]);
    const r = await services().get(NOTIFIER).notify({ userId: 'owner', source: 'monitor', level: 'critical', text: 'Disk almost full on db-1', handover: 'db-1 disk 95%' });
    expect(r.sent).toEqual(['telegram']);
    const alert = tg.texts().at(-1) ?? '';
    expect(alert).toContain('[CRITICAL] Disk almost full on db-1');
    expect(alert).toContain(`<code>/continue ${r.notification.id}</code>`);

    tg.text(`/continue ${r.notification.id}`);
    await until(() => tg.texts().some((t) => t.startsWith('Disk is 95% full')));
    expect(tg.texts()).toContain('Opening the incident; the agent is on it.');
    tg.text('do it');
    await until(() => tg.texts().includes('Cleared.'));
    const incident = (await services().get(NOTIFICATIONS).get(r.notification.id))?.sessionId;
    expect(incident).toBeDefined();
    // The chat is now bound to the incident: the follow-up landed in it.
    const followUp = llm.requests.at(-1);
    expect(JSON.stringify(followUp?.messages)).toContain('db-1 disk 95%');
    expect(JSON.stringify(followUp?.messages)).toContain('do it');
  });

  it('webhook mode: Telegram posts to the public listener with the bot\'s secret; switching back to polling removes the webhook', async () => {
    tg = new FakeTelegram();
    await boot(`
server: {port: ${await freePort()}, public: {enabled: true, port: ${await freePort()}}}
channels:
  telegram: {enabled: true, allowed_chat_ids: [100], mode: webhook, webhook_url: "https://bot.example.test/"}
`, [{ text: 'Hi over a webhook.' }], undefined, { listen: true });
    const secret = webhookSecret(tg.token);
    expect(tg.sent('setWebhook')[0]?.params).toEqual({ url: `https://bot.example.test${WEBHOOK_PATH}`, secret_token: secret, allowed_updates: ['message', 'callback_query'] });
    expect(tg.sent('deleteWebhook')).toEqual([]);
    expect(tg.polls).toBe(0);

    const port = services().get(HTTP_PUBLIC).boundPort;
    const post = (body: unknown, token?: string) => fetch(`http://127.0.0.1:${port}${WEBHOOK_PATH}`, {
      method: 'POST', headers: { connection: 'close', 'content-type': 'application/json', ...(token !== undefined ? { 'x-telegram-bot-api-secret-token': token } : {}) }, body: JSON.stringify(body),
    });
    // Through a tunnel the Host is the public name: the webhook's own host is accepted, others are not.
    const viaHost = (host: string) => new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: WEBHOOK_PATH, method: 'POST', headers: { host, 'content-type': 'application/json' } }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
      req.on('error', reject);
      req.end('{"update_id":1}');
    });
    expect(await viaHost('bot.example.test')).toBe(401);
    expect(await viaHost('other.example.test')).toBe(421);
    const update = tg.update('hello');
    expect((await post(update)).status).toBe(401);
    expect((await post(update, 'wrong')).status).toBe(401);
    const ok = await post(update, secret);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    await until(() => tg.texts().length === 1);
    expect(tg.texts()[0]).toBe('Hi over a webhook.');
    // Telegram posts again when unsure the first one arrived: it is answered once.
    expect((await post(update, secret)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(llm.requests).toHaveLength(1);

    // Back to polling: the webhook goes, polling starts, and posts are no longer taken.
    services().get(CONFIG_SERVICE).patch([{ path: 'channels.telegram.mode', value: 'polling' }], { kind: 'operator', id: 'op', via: 'api' });
    await until(() => tg.sent('deleteWebhook').length >= 2 && tg.polls > 0);
    expect((await post(tg.update('again'), secret)).status).toBe(404);
  });

  it('webhook mode without a public https address does not start, and says what to set', async () => {
    tg = new FakeTelegram();
    await boot(CONFIG.replace('allowed_chat_ids: [100]', 'allowed_chat_ids: [100]\n    mode: webhook'));
    expect(services().get(DIAGNOSTICS).get('plugin:channel-telegram')).toMatchObject({ status: 'failed', summary: 'webhook mode needs the public address Telegram can reach', fix: { path: 'channels.telegram.webhook_url' } });
    services().get(CONFIG_SERVICE).patch([{ path: 'media.public_base_url', value: 'http://plain.example.test' }], { kind: 'operator', id: 'op', via: 'api' });
    await until(() => /only posts to https/.test(services().get(DIAGNOSTICS).get('plugin:channel-telegram')?.summary ?? ''));
    expect(tg.sent('getMe')).toEqual([]);
    // media.public_base_url is the fallback address.
    services().get(CONFIG_SERVICE).patch([{ path: 'media.public_base_url', value: 'https://media.example.test' }], { kind: 'operator', id: 'op', via: 'api' });
    await until(() => tg.sent('setWebhook').length === 1);
    expect(tg.sent('setWebhook')[0]?.params.url).toBe(`https://media.example.test${WEBHOOK_PATH}`);
  });

  // ENG-102, CH-151
  it('a bot that cannot start degrades only itself; the agent keeps answering elsewhere', async () => {
    tg = new FakeTelegram();
    tg.failures.set('getMe', [[502, 'Bad Gateway']]);
    await boot(CONFIG, [{ text: 'still here' }]);
    expect(services().get(DIAGNOSTICS).get('plugin:channel-telegram')).toMatchObject({ status: 'failed', summary: expect.stringMatching(/^could not start: .*Bad Gateway/) });
    expect(services().get(DIAGNOSTICS).get('plugin:engine')?.status).toBe('ok');
    const reply = await services().get(ENGINE).ask({ surface: 'api', principal: operator(), content: [{ type: 'text', text: 'are you there?' }] });
    expect(reply).toMatchObject({ status: 'ok', text: 'still here' });
  });

  // CH-154, ENG-103
  it('shutdown stops the bot before closing conversations, and does not wait forever for a stuck one', async () => {
    tg = new FakeTelegram();
    const order: string[] = [];
    await boot(CONFIG, [{ text: 'an answer that never gets out' }], undefined, { stopBudgetMs: 100, log: (msg) => { if (/bot stopped|did not stop/.test(msg)) order.push(msg); } });
    const hub = services().get(HUB);
    const stopHub = hub.stop.bind(hub);
    hub.stop = async () => (order.push('hub stopped'), stopHub());
    tg.hang.add('sendMessage');
    tg.text('hello');
    await until(() => tg.sent().length === 1);
    const began = Date.now();
    await app?.stop();
    app = undefined;
    expect(Date.now() - began).toBeLessThan(3000);
    expect(order).toEqual(['the Telegram bot did not stop within 0.1 s; going on without it', 'telegram bot stopped', 'hub stopped']);
  });

  // CLI-150
  it('--no-telegram keeps the bot off for the run, whatever the config says; alerts still go out', async () => {
    tg = new FakeTelegram();
    await boot(CONFIG, [], undefined, { offForRun: '--no-telegram' });
    expect(services().get(DIAGNOSTICS).get('plugin:channel-telegram')).toMatchObject({ status: 'ok', summary: 'off for this run (--no-telegram)' });
    services().get(CONFIG_SERVICE).patch([{ path: 'channels.telegram.allowed_chat_ids', value: [100, 200] }], { kind: 'operator', id: 'op', via: 'api' });
    const r = await services().get(NOTIFIER).notify({ userId: 'owner', source: 'monitor', level: 'critical', text: 'Disk almost full on db-1' });
    expect(r.sent).toEqual(['telegram']);
    expect(tg.texts().at(-1)).toContain('Disk almost full on db-1');
    expect(tg.sent('getMe')).toEqual([]);
    expect(tg.sent('getUpdates')).toEqual([]);
  });

  // CLI-151
  // TST-0702 TST-0703
  it('/link with a code from the web app makes the chat speak as that person, in their own conversations', async () => {
    tg = new FakeTelegram();
    await boot(`${CONFIG}
auth:
  authenticators:
    - {type: operator_token, role: operator}
    - {type: channel_allowlist, channel: telegram, ids: ["100"], role: member, per_user: true}
  roles:
    member: {scopes: [chat:send, sessions:own], agent: assistant, rate_per_minute: 10, tokens_per_day: 10000}
`, [{ text: 'Hello, stranger.' }, { text: 'Hello, Alice.' }]);
    const owned = async (userId: string) => (await services().get(CONVERSATIONS).listSessions({ ownerUserId: userId })).length;
    tg.text('hi');
    await until(() => tg.texts().length === 1);
    expect(await owned('alice')).toBe(0);
    const { code } = services().get(LINK_CODES).mint('alice');
    tg.text(`/link ${code}`);
    await until(() => tg.texts().length === 2);
    expect(tg.texts().at(-1)).toBe('✓ This chat is now linked to your account.');
    tg.text('and now?');
    await until(() => tg.texts().length === 3);
    expect(tg.texts().at(-1)).toBe('Hello, Alice.');
    expect(await owned('alice')).toBe(1);
    // The code is used up.
    tg.text(`/link ${code}`);
    await until(() => tg.texts().length === 4);
    expect(tg.texts().at(-1)).toBe('That link code is invalid, already used, or expired.');
    await app?.stop();

    // Listed without per_user the chat is the owner's, whatever it is linked to: the reply says so.
    tg = new FakeTelegram();
    await boot(`${CONFIG}
auth:
  authenticators:
    - {type: operator_token, role: operator}
    - {type: channel_allowlist, channel: telegram, ids: ["100"], role: operator}
`);
    tg.text(`/link ${services().get(LINK_CODES).mint('alice').code}`);
    await until(() => tg.texts().length === 1);
    expect(tg.texts().at(-1)).toMatch(/^✓ Linked\. It takes effect once .* per_user: true/);
  });

  // TST-0692
  it('without a token the bot is skipped with a warning; everything else starts', async () => {
    tg = new FakeTelegram();
    await boot(CONFIG, [], undefined, { env: {} });
    expect(services().get(DIAGNOSTICS).get('plugin:channel-telegram')).toMatchObject({ status: 'degraded', summary: 'no bot token: the Telegram bot is skipped; everything else starts normally' });
    expect(tg.sent()).toEqual([]);
  });

  it('the sink says what is missing when there is no chat id', async () => {
    tg = new FakeTelegram();
    await boot(CONFIG.replace('telegram_chat_id: "100"', 'telegram_chat_id: ""'));
    const r = await services().get(NOTIFIER).notify({ userId: 'owner', source: 'monitor', level: 'critical', text: 'x' });
    expect(r.failed).toEqual([{ sink: 'telegram', error: expect.stringContaining('no chat_id for the telegram sink') }]);
  });

  // TST-0832
  it('"all" without an auth chain entry is refused: the bot does not start, and the posture says why (TST-0832)', async () => {
    tg = new FakeTelegram();
    await boot(CONFIG.replace('allowed_chat_ids: [100]', 'allowed_chat_ids: [all]'));
    expect(services().get(POSTURE).check().map((f) => f.code)).toContain('telegram_open_as_owner');
    expect(tg.sent('getMe')).toEqual([]);
    const report = services().get(DIAGNOSTICS).get('plugin:channel-telegram');
    expect(report?.summary).toMatch(/would answer anyone as the owner/);
    await app?.stop();

    // An auth chain entry for telegram decides who may speak, and clears the finding.
    tg = new FakeTelegram();
    await boot(`${CONFIG.replace('allowed_chat_ids: [100]', 'allowed_chat_ids: [all]')}
auth:
  authenticators:
    - {type: operator_token, role: operator}
    - {type: channel_allowlist, channel: telegram, ids: ["all"], role: member}
  roles:
    member: {scopes: [chat:send, sessions:own], agent: assistant, rate_per_minute: 10, tokens_per_day: 10000}
`);
    expect(services().get(POSTURE).check().map((f) => f.code)).not.toContain('telegram_open_as_owner');
    await until(() => tg.sent('getMe').length === 1);
  });

  // TST-0689
  it('turning the bot off in config stops it at once; on again starts it (no restart)', async () => {
    tg = new FakeTelegram();
    await boot();
    await until(() => tg.sent('getMe').length === 1);
    const config = services().get(CONFIG_SERVICE);
    config.patch([{ path: 'channels.telegram.enabled', value: false }], { kind: 'operator', id: 'test' });
    await until(() => services().get(DIAGNOSTICS).get('plugin:channel-telegram')?.summary.startsWith('off') === true);
    config.patch([{ path: 'channels.telegram.enabled', value: true }], { kind: 'operator', id: 'test' });
    await until(() => tg.sent('getMe').length === 2);
    expect(services().get(HUB)).toBeDefined();
  });
});

describe('restart with backoff (spec 10 D-20)', () => {
  it('a bot that could not start tries again by itself, waiting longer each time, until it runs', async () => {
    tg = new FakeTelegram();
    tg.failures.set('getMe', [[502, 'Bad Gateway'], [502, 'Bad Gateway'], [502, 'Bad Gateway']]);
    const logged: string[] = [];
    await boot(CONFIG, [{ text: 'back' }], undefined, { startRetry: { firstMs: 20, maxMs: 40 }, log: (m) => logged.push(m) });
    expect(services().get(DIAGNOSTICS).get('plugin:channel-telegram')).toMatchObject({ status: 'failed', summary: expect.stringMatching(/Bad Gateway \(trying again in 20 ms\)$/) });
    await until(() => services().get(DIAGNOSTICS).get('plugin:channel-telegram')?.status === 'ok');
    expect(tg.sent('getMe!')).toHaveLength(3);
    expect(tg.sent('getMe')).toHaveLength(1);
    expect(logged.filter((m) => m.includes('could not start'))).toEqual([
      'the Telegram bot could not start; trying again in 20 ms', 'the Telegram bot could not start; trying again in 40 ms', 'the Telegram bot could not start; trying again in 40 ms',
    ]);
    tg.text('hello');
    await until(() => tg.texts().length === 1);
    expect(tg.texts()).toEqual(['back']);
  });

  it('no retry is left behind once the instance stops', async () => {
    tg = new FakeTelegram();
    tg.failures.set('getMe', [[502, 'Bad Gateway']]);
    await boot(CONFIG, [], undefined, { startRetry: { firstMs: 50, maxMs: 50 } });
    await app?.stop();
    app = undefined;
    await new Promise((r) => setTimeout(r, 120));
    expect(tg.sent('getMe')).toEqual([]);
  });

  it('waits 5 s, then twice as long each time, up to 5 min', () => {
    expect([1, 2, 3, 4, 7, 8, 20].map((n) => startRetryDelay(n))).toEqual([5_000, 10_000, 20_000, 40_000, 300_000, 300_000, 300_000]);
  });
});

describe('strangers (ISS-133)', () => {
  it('channels.telegram.unknown_chat_reply: hint tells a stranger its chat id, once; the agent never sees it', async () => {
    tg = new FakeTelegram();
    await boot(CONFIG.replace('allowed_chat_ids: [100]', 'allowed_chat_ids: [100]\n    unknown_chat_reply: hint'));
    tg.text('let me in', 999);
    tg.text('please', 999);
    await until(() => tg.texts().length === 1);
    await new Promise((r) => setTimeout(r, 80));
    expect(tg.sent().map((c) => [c.params.chat_id, c.params.text])).toEqual([['999', expect.stringContaining('chat id 999')]]);
    expect(llm.requests).toHaveLength(0);
  });
});
