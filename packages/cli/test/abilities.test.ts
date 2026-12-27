/** `about_myself`: the agent knows what it can do, what is only switched off, and how it remembers. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTH } from '@oneagento/auth';
import type { Principal } from '@oneagento/contracts';
import { ABILITIES, AGENTS, TOOLS, abilitiesInBrief, capabilitiesBlock } from '@oneagento/engine';
import type { ToolContext } from '@oneagento/engine';
import { silentLogger } from '@oneagento/kernel';
import { CONVERSATIONS } from '@oneagento/store';
import { FakeClock } from '@oneagento/testkit';
import { OPTIONAL_PLUGINS, createApp } from '../src/index.ts';
import type { App } from '../src/index.ts';

let app: App | undefined;
afterEach(async () => {
  await app?.stop();
  app = undefined;
});

async function start(yaml = '', env: Record<string, string> = {}): Promise<App> {
  const root = mkdtempSync(join(tmpdir(), 'agento-abilities-'));
  writeFileSync(join(root, 'agento.yaml'), `profile: personal\n${yaml}`);
  app = await createApp({ root, mode: 'server', env, listen: false, logSink: () => undefined, channelsOff: ['telegram', 'discord'] });
  await app.start();
  return app;
}

/** What the tool answers, as the owner unless said otherwise. */
async function ask(a: App, as: Partial<Principal> = {}): Promise<{ text: string; status?: string }> {
  const s = a.kernel.services;
  const tool = s.get(TOOLS).get('about_myself');
  const principal = { ...s.get(AUTH).console(), ...as };
  const session = await s.get(CONVERSATIONS).createSession({ ownerUserId: principal.userId, agent: s.get(AGENTS).defaultId });
  const tools = new Map(s.get(TOOLS).list().map((t) => [t.name, t]));
  const ctx: ToolContext = { session, turnId: 'trn_1', callId: 'call_1', principal, trust: 'trusted', signal: new AbortController().signal, logger: silentLogger, clock: new FakeClock(1), inject: () => undefined, tools };
  const out = await tool?.execute({}, ctx);
  return typeof out === 'string' ? { text: out } : { text: String(out?.content), status: out?.status };
}
const line = (text: string, title: string) => text.split('\n').find((l) => l.startsWith(`- ${title}:`)) ?? '';
const [ON, OFF] = ['## On', '## Available, but off'];
const part = (text: string, head: string) => (text.split(`${head}\n`)[1] ?? '').split('\n\n')[0] ?? '';

describe('about_myself', () => {
  it('says what is on, what is only off, and the steps to turn it on', async () => {
    const { text } = await ask(await start('models: [{id: m, provider: p, model: some/model}]\nproviders: [{id: p, type: ollama}]\n'));
    expect(text).toContain("answering with the model 'some/model'");
    for (const title of ['Memory', 'Files', 'Commands', 'Reminders and schedules', 'Alerts']) expect(part(text, ON), title).toContain(`- ${title}:`);
    expect(line(text, 'Alerts')).toContain('They go to: desktop.');
    for (const title of ['Telegram bot', 'Discord bot', 'Documents', 'Regular check-ins', 'Helper agents', 'Skills']) expect(part(text, OFF), title).toContain(`- ${title}:`);
    expect(line(text, 'Telegram bot')).toMatch(/To turn it on: 1\. Make a bot with @BotFather.*agento secrets set TELEGRAM_BOT_TOKEN.*allowed_chat_ids/);
    // The optional plugins are there with the command that adds them.
    for (const o of OPTIONAL_PLUGINS) expect(part(text, OFF)).toContain(`agento plugin add ${o.name}`);
    expect(text).toContain(join(app?.paths.root ?? '', 'agento.yaml'));
  });

  it('tells the model the short version in every turn, but only a person who may know it', async () => {
    const a = await start();
    const s = a.kernel.services;
    const spec = s.get(AGENTS).get('assistant');
    const principal = s.get(AUTH).console();
    const session = await s.get(CONVERSATIONS).createSession({ ownerUserId: principal.userId, agent: spec.id });
    const brief = (await abilitiesInBrief(a.kernel.registries.of(ABILITIES).entries(), { session, principal, spec })).join('\n');
    expect(brief).toContain('Your memory: nothing is lost when a conversation ends.');
    expect(brief).toMatch(/switched off or not connected: .*Discord bot; .*Telegram bot; .*calendars, mail/);
    expect(brief).not.toMatch(/Redis|OpenTelemetry/);
    expect(brief.length).toBeLessThan(1500);
    const all = new Map(s.get(TOOLS).list().map((t) => [t.name, t]));
    const block = (permitted: typeof all) => capabilitiesBlock({ instruction: '', permitted, registry: s.get(TOOLS), abilities: [brief] });
    expect(block(all)).toContain('Telegram bot');
    all.delete('about_myself');
    expect(block(all)).not.toContain('Telegram bot');
  });

  it('explains the memory as it is for this person', async () => {
    const a = await start();
    const own = line((await ask(a)).text, 'Memory');
    expect(own).toContain('kept for ALL later conversations, also after a restart');
    expect(own).toContain('searched by words only');
    expect(line((await ask(a, { memoryMode: 'read_only' })).text, 'Memory')).toContain('save nothing');
    expect(line((await ask(a, { memoryMode: 'none' })).text, 'Memory')).toContain('may not use it');
    await a.stop();
    const { text } = await ask(await start('memory: {enabled: false}\n'));
    expect(part(text, OFF)).toContain('- Memory:');
    expect(line(text, 'Memory')).toContain('To turn it on: set memory.enabled: true.');
  });

  it('names a part that is on but does not work, with the fix, and never a secret', async () => {
    const { text } = await ask(await start('plugins: ["@oneagento/tools-imagegen"]\nchannels: {telegram: {enabled: true, allowed_chat_ids: ["5"]}}\n', { TELEGRAM_BOT_TOKEN: '123456:very-secret-token' }));
    expect(line(text, 'Pictures')).toBeDefined();
    expect(part(text, ON)).toMatch(/- Pictures: make new ones: .*PROBLEM: no image model.*Fix: add a model with kind: image/);
    expect(line(text, 'Telegram bot')).toContain('It is set up, but kept off in this run (--no-telegram).');
    expect(text).not.toContain('very-secret-token');
  });

  it('is only for those who may see how the agent is set up', async () => {
    const a = await start();
    const tool = a.kernel.services.get(TOOLS).get('about_myself');
    const spec = a.kernel.services.get(AGENTS).get('assistant');
    const visitor = { scopes: ['chat:send', 'sessions:own'] } as unknown as Principal;
    expect(tool?.when?.(spec, { trust: 'trusted', principal: a.kernel.services.get(AUTH).console() })).toBe(true);
    expect(tool?.when?.(spec, { trust: 'trusted', principal: visitor })).toBe(false);
    expect(tool?.when?.(spec, { trust: 'untrusted' })).toBe(false);
    expect(await ask(a, visitor)).toEqual({ status: 'error', text: 'How this agent is set up is only for its owner.' });
  });

  it('a part of its own adds itself, and one that fails does not hide the others', async () => {
    const a = await start();
    const abilities = a.kernel.registries.of(ABILITIES);
    abilities.add('door', { title: 'Front door', about: 'you open it.', state: () => ({ on: true }) }, 'door-plugin');
    abilities.add('oven', { title: 'Oven', about: 'you heat it.', state: () => { throw new Error('no answer'); } }, 'oven-plugin');
    const { text } = await ask(a);
    expect(part(text, ON)).toContain('- Front door: you open it.');
    expect(part(text, OFF)).toContain('- Oven: you heat it. Its state is unknown (no answer).');
  });

  it('the steps name only settings that exist', async () => {
    const a = await start();
    type Node = { properties?: Record<string, Node>; allOf?: Node[]; anyOf?: Node[] };
    const child = (n: Node | undefined, key: string): Node | undefined => n && (n.properties?.[key] ?? [...(n.allOf ?? []), ...(n.anyOf ?? [])].map((x) => child(x, key)).find(Boolean));
    const exists = (path: string) => path.split('.').reduce<Node | undefined>(child, a.config.jsonSchema() as Node) !== undefined;
    const named = a.kernel.registries.of(ABILITIES).entries().flatMap((e) => [...(e.value.setup ?? '').matchAll(/\b[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+\b(?=[:, ]|$)/g)].map((m) => m[0]));
    expect(named.length).toBeGreaterThan(8);
    for (const path of named) expect(exists(path), path).toBe(true);
  });
});
