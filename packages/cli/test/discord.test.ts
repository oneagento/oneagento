import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { POSTURE, authFeature } from '@oneagento/auth';
import { discordFeature } from '@oneagento/channel-discord';
import { channelsFeature } from '@oneagento/channels';
import { CLOCK, SECRETS } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { TOOLS, defineTool, engineFeature } from '@oneagento/engine';
import { DIAGNOSTICS } from '@oneagento/kernel';
import type { AgentoPlugin } from '@oneagento/kernel';
import { LLM, MODEL_CATALOG, ModelCatalog, registerLlmSchema } from '@oneagento/llm';
import type { Gateway } from '@oneagento/llm';
import { serverFeature } from '@oneagento/server';
import { CONVERSATIONS } from '@oneagento/store';
import { FakeLlm } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import { NOTIFICATIONS, NOTIFIER, heartbeatFeature, notifierFeature, triggersFeature } from '@oneagento/triggers';
import { createApp } from '../src/index.ts';
import type { App } from '../src/index.ts';
import { FakeDiscord, until } from '../../channel-discord/test/fake-discord.ts';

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
let dc: FakeDiscord;
let llm: FakeLlm;

const CONFIG = `
channels:
  discord:
    enabled: true
    owner_ids: [100]
    api_root: https://discord.test/api/v10
notify_router:
  enabled: true
  discord_channel_id: alerts
  routes: {critical: [discord]}
`;

async function boot(yaml = CONFIG, script: ScriptStep[] = [], root = join(mkdtempSync(join(tmpdir(), 'agento-dc-')), '.agento')) {
  ran.length = 0;
  llm = new FakeLlm(script);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'agento.yaml'), yaml);
  app = await createApp({
    root, mode: 'server', listen: false, env: { DISCORD_BOT_TOKEN: dc.token }, logSink: () => undefined,
    features: [
      authFeature({ adminToken: () => 'admin' }), fakeLlmFeature(llm), engineFeature({ sessionLogDir: join(root, 'logs', 'sessions') }), serverFeature({ mode: 'server', listen: false }),
      triggersFeature(), heartbeatFeature(), notifierFeature(), channelsFeature(), discordFeature({ fetch: dc.fetch, backoffMs: () => 10 }),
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
  await dc.close();
});

const services = () => {
  if (!app) throw new Error('not booted');
  return app.kernel.services;
};

async function fake(): Promise<FakeDiscord> {
  dc = new FakeDiscord();
  await dc.listen();
  return dc;
}

describe('Discord end to end (P6-02)', () => {
  // CH-133 CH-136 CH-138
  it('a direct message from an owner is answered there; a stranger gets nothing', async () => {
    await fake();
    await boot(CONFIG, [{ text: 'Hi, **owner**.' }]);
    await until(() => dc.connected === 1);
    dc.message('hello', { author: '100' });
    dc.message('let me in', { author: '999' });
    await until(() => dc.texts('dm-100').length === 1);
    expect(dc.posted('dm-100')[0]?.body).toMatchObject({ content: 'Hi, **owner**.', allowed_mentions: { parse: [] } });
    expect(dc.calls.some((c) => c.path === '/channels/dm-100/typing')).toBe(true);
    const sessions = await services().get(CONVERSATIONS).listSessions({ ownerUserId: 'owner' });
    expect(sessions.map((s) => s.title)).toEqual(['hello']);
    await new Promise((r) => setTimeout(r, 60));
    expect(dc.texts('dm-999')).toEqual([]);
    expect(llm.requests).toHaveLength(1);
  });

  // #48
  it('the bot\'s commands are in Discord\'s / menu, set once; a command chosen there is answered in place', async () => {
    await fake();
    await boot(CONFIG, [{ text: 'first answer' }, { text: 'fresh start' }]);
    await until(() => dc.connected === 1);
    await until(() => dc.menu.length > 0);
    expect(dc.menu.map((c) => c.name)).toEqual(['help', 'new', 'cancel', 'link', 'continue', 'heartbeat', 'rebuild', 'approve', 'deny']);
    expect(dc.menu.find((c) => c.name === 'link')).toMatchObject({ type: 1, contexts: [0, 1], options: [{ type: 3, name: 'code', required: true }] });
    expect(dc.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);

    dc.message('remember 7', { author: '100' });
    await until(() => dc.texts('dm-100').length === 1);
    const id = dc.command('new', { user: '100' });
    await until(() => dc.replies(id).length === 1);
    expect(dc.calls.find((c) => c.path === `/interactions/${id}/itoken-${id}/callback`)?.body).toEqual({ type: 5, data: { flags: 64 } });
    expect(dc.replies(id)[0]).toMatchObject({ method: 'PATCH', path: `/webhooks/${dc.appId}/itoken-${id}/messages/@original`, body: { content: 'Started a new conversation.' } });
    // The chat is on a new conversation, and the reply was not posted to the chat itself.
    dc.message('what was the number?', { author: '100' });
    await until(() => dc.texts('dm-100').length === 2);
    expect(JSON.stringify(llm.requests.at(-1)?.messages)).not.toContain('remember 7');

    // An argument comes through as typed text would.
    const link = dc.command('link', { user: '100', arg: { name: 'code', value: 'NOPE42' } });
    await until(() => dc.replies(link).length === 1);
    expect(dc.replies(link)[0]?.body.content).toBe('That link code is invalid, already used, or expired.');

    // A stranger's "thinking…" is withdrawn: no answer.
    const stranger = dc.command('help', { user: '999' });
    await until(() => dc.replies(stranger).length === 1);
    expect(dc.replies(stranger)[0]?.method).toBe('DELETE');

    // A restart finds the same menu and leaves it alone.
    await app?.stop();
    await boot(CONFIG);
    await until(() => dc.identifies === 2 && dc.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/commands')).length === 2);
    expect(dc.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });

  it('an approval is answered with a button; the prompt then shows the decision without buttons', async () => {
    await fake();
    await boot(CONFIG, [{ toolCalls: [{ name: 'deploy', args: { target: 'prod' } }] }, { text: 'Deployed.' }]);
    await until(() => dc.connected === 1);
    dc.message('deploy prod', { author: '100' });
    await until(() => dc.posted('dm-100').some((c) => c.body.components !== undefined));
    const prompt = dc.posted('dm-100').find((c) => c.body.components);
    const once = (prompt?.body.components as { components: { custom_id: string }[] }[])[0]?.components[0]?.custom_id ?? '';
    expect(once).toMatch(/^ap:apr_[a-z0-9]+:o$/);
    // Someone who is not an owner cannot answer it.
    dc.press(once, 'm1', { user: '999', channel: 'dm-100' });
    await until(() => dc.calls.some((c) => c.path.startsWith('/webhooks/')));
    expect(ran).toEqual([]);
    dc.press(once, 'm1', { user: '100' });
    await until(() => dc.texts('dm-100').includes('Deployed.'));
    expect(ran).toEqual(['prod']);
    await until(() => dc.calls.some((c) => c.method === 'PATCH'));
    expect(dc.calls.find((c) => c.method === 'PATCH')?.body).toEqual({ content: '🔐 deploy: ✅ Approved once', components: [] });
  });

  // TST-1100
  it('a critical alert reaches the alert channel with /continue, which opens the incident (TST-1100)', async () => {
    await fake();
    await boot(CONFIG, [{ text: 'Disk is 95% full on db-1.' }]);
    await until(() => dc.connected === 1);
    const r = await services().get(NOTIFIER).notify({ userId: 'owner', source: 'monitor', level: 'critical', text: 'Disk almost full on db-1', handover: 'db-1 disk 95%' });
    expect(r.sent).toEqual(['discord']);
    const alert = dc.texts('alerts').at(-1) ?? '';
    expect(alert).toContain('Disk almost full on db-1');
    expect(alert).toContain(`/continue ${r.notification.id}`);
    dc.message(`/continue ${r.notification.id}`, { author: '100' });
    await until(() => dc.texts('dm-100').some((t) => t.startsWith('Disk is 95% full')));
    expect((await services().get(NOTIFICATIONS).get(r.notification.id))?.sessionId).toBeDefined();
  });

  // TST-1101
  it('a failed alert delivery is reported, not counted as sent (TST-1101)', async () => {
    await fake();
    await boot();
    dc.failures.set('POST /channels/alerts/messages', [[404, 'Unknown Channel']]);
    const r = await services().get(NOTIFIER).notify({ userId: 'owner', source: 'monitor', level: 'critical', text: 'x' });
    expect(r.sent).toEqual([]);
    expect(r.failed).toEqual([{ sink: 'discord', error: expect.stringContaining('Unknown Channel') }]);
    await app?.stop();
    app = undefined;
    await boot(CONFIG.replace('discord_channel_id: alerts', 'discord_channel_id: ""'));
    const none = await services().get(NOTIFIER).notify({ userId: 'owner', source: 'monitor', level: 'critical', text: 'x' });
    expect(none.failed).toEqual([{ sink: 'discord', error: expect.stringContaining('no channel_id for the discord sink') }]);
  });

  // TST-0832
  it('"all" without an auth chain entry is refused: the bot does not connect, and the posture says why (TST-0832)', async () => {
    await fake();
    await boot(CONFIG.replace('owner_ids: [100]', 'owner_ids: [all]'));
    expect(services().get(POSTURE).check().map((f) => f.code)).toContain('discord_open_as_owner');
    expect(dc.identifies).toBe(0);
    expect(services().get(DIAGNOSTICS).get('plugin:channel-discord')?.summary).toMatch(/would answer anyone as the owner/);
  });

  it('a refused message intent stops the bot and says how to fix it', async () => {
    await fake();
    dc.refuseIdentify = 4014;
    await boot();
    await until(() => /Message Content Intent/.test(services().get(DIAGNOSTICS).get('plugin:channel-discord')?.summary ?? ''));
  });
});
