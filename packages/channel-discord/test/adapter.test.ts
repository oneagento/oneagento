import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChannelAction, ChannelInbound } from '@oneagento/channels';
import { silentLogger } from '@oneagento/kernel';
import { DiscordAdapter, escapeMarkdown } from '../src/adapter.ts';
import { DiscordApi } from '../src/api.ts';
import { FakeDiscord, until } from './fake-discord.ts';

let dc: FakeDiscord;
let adapter: DiscordAdapter;
let messages: ChannelInbound[];
let actions: ChannelAction[];
let fatal: string[];
let guilds: string[];
let allowDms: boolean;

function make(token = dc.token): DiscordAdapter {
  return new DiscordAdapter({
    api: new DiscordApi({ token, apiRoot: 'https://discord.test/api/v10', fetch: dc.fetch }), logger: silentLogger,
    guildIds: () => guilds, allowDms: () => allowDms, onFatal: (m) => fatal.push(m), backoffMs: () => 10,
  });
}
const handlers = () => ({ message: async (m: ChannelInbound) => void messages.push(m), action: async (a: ChannelAction) => void actions.push(a) });

beforeEach(async () => {
  dc = new FakeDiscord();
  await dc.listen();
  messages = [];
  actions = [];
  fatal = [];
  guilds = [];
  allowDms = false;
  adapter = make();
  await adapter.start(handlers());
});
afterEach(async () => {
  await adapter.stop();
  await dc.close();
});

describe('receiving (spec 10 §4.9)', () => {
  // CH-130 CH-133 CH-136
  it('identifies with the message intents and turns messages into channel messages', async () => {
    expect(dc.identifies).toBe(1);
    expect(adapter.me?.id).toBe(dc.botId);
    const id = dc.message('hello there', { author: '100' });
    await until(() => messages.length === 1);
    expect(messages[0]).toEqual({ updateId: `${dc.botId}:${id}`, chatId: 'dm-100', senderId: '100', senderName: 'User 100', isGroup: false, text: 'hello there', files: [] });
    // Bots (itself included), system messages and empty messages are not answered; a mention of the bot is not part of the text.
    dc.message('from a bot', { bot: true });
    dc.message('joined', { type: 7 });
    dc.message('   ');
    dc.message(`<@${dc.botId}> what time is it?`, { author: '200', channel: 'c1', guild: 'g1' });
    await until(() => messages.length === 2);
    expect(messages[1]).toMatchObject({ chatId: 'c1', senderId: '200', isGroup: true, text: 'what time is it?' });
  });

  // CH-133
  it('answers only in the listed servers when a list is set (direct messages then too are ignored)', async () => {
    guilds = ['g1'];
    dc.message('dm');
    dc.message('other server', { guild: 'g2', channel: 'c2' });
    dc.message('listed', { guild: 'g1', channel: 'c1' });
    await until(() => messages.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(messages.map((m) => m.text)).toEqual(['listed']);
  });

  it('passes attachments on, fetched only when asked', async () => {
    dc.message('see file', { attachments: [{ filename: 'notes.txt', data: new TextEncoder().encode('abc'), type: 'text/plain' }, { filename: 'pic.png', data: new Uint8Array([1, 2]), type: 'image/png' }] });
    await until(() => messages.length === 1);
    const files = messages[0]?.files ?? [];
    expect(files.map((f) => [f.kind, f.filename, f.mime, f.size])).toEqual([['file', 'notes.txt', 'text/plain', 3], ['image', 'pic.png', 'image/png', 2]]);
    expect(new TextDecoder().decode(await files[0]?.fetch())).toBe('abc');
  });

  it('answers a button press at once, then hands it on; a notice goes only to the presser', async () => {
    dc.press('ap:apr_1:o', 'm55', { user: '100' });
    await until(() => actions.length === 1);
    const press = actions[0];
    expect(press).toMatchObject({ chatId: 'dm-100', senderId: '100', messageRef: 'm55', data: 'ap:apr_1:o' });
    expect(dc.calls.find((c) => c.path.endsWith('/callback'))?.body).toEqual({ type: 6 });
    // A press that worked is shown by the edited prompt: no extra note.
    const before = dc.calls.length;
    await adapter.ack(press as ChannelAction, '✅ Approved once', 'done');
    expect(dc.calls.length).toBe(before);
    await adapter.ack(press as ChannelAction, 'Only the owner can answer this.', 'refused');
    expect(dc.calls.at(-1)).toMatchObject({ path: `/webhooks/${dc.appId}/itoken-${press?.actionId.split(':')[0]}`, body: { content: 'Only the owner can answer this.', flags: 64 } });
  });
});

describe('staying connected (CH-137)', () => {
  it('resumes after a dropped connection and gets what it missed exactly once', async () => {
    dc.message('before');
    await until(() => messages.length === 1);
    dc.cut();
    await new Promise((r) => setTimeout(r, 5));
    dc.message('while away'); // stored: no connection is open
    await until(() => dc.resumes === 1 && messages.length === 2);
    dc.message('after');
    await until(() => messages.length === 3);
    expect(messages.map((m) => m.text)).toEqual(['before', 'while away', 'after']);
    expect(dc.identifies).toBe(1);
  });

  it('reconnects when Discord asks, and when heartbeats go unanswered', async () => {
    dc.requestReconnect();
    await until(() => dc.resumes === 1 && dc.connected === 1);
    dc.silent = true;
    await until(() => dc.resumes >= 2, 3000);
    dc.silent = false;
    dc.message('still here');
    await until(() => messages.some((m) => m.text === 'still here'));
  });

  it('identifies afresh when the session cannot be resumed', async () => {
    dc.closeWith(4009);
    await until(() => dc.identifies === 2 && dc.connected === 1);
    expect(dc.resumes).toBe(0);
  });

  it('stops for good when Discord refuses the token or the message intent, and says why', async () => {
    dc.closeWith(4004);
    await until(() => fatal.length === 1);
    expect(fatal[0]).toMatch(/refused the bot token/);
    await adapter.stop();

    dc.refuseIdentify = 4014;
    adapter = make();
    await expect(adapter.start(handlers())).rejects.toThrow(/Message Content Intent/);
    dc.refuseIdentify = undefined;
    await expect(make('wrong-token').start(handlers())).rejects.toThrow(/401/);
  });
});

describe('sending (CH-138)', () => {
  const chat = { chatId: 'c9' };

  it('sends Markdown as is, in pieces Discord accepts, and never pings anyone', async () => {
    const long = `# Title\n${'word '.repeat(900)}`;
    await adapter.deliver(chat, { kind: 'text', text: long });
    const posts = dc.posted('c9');
    expect(posts.length).toBe(3);
    for (const p of posts) {
      expect(String(p.body.content).length).toBeLessThanOrEqual(2000);
      expect(p.body.allowed_mentions).toEqual({ parse: [] });
    }
    expect(String(posts[0]?.body.content)).toMatch(/^# Title/);
  });

  it('shows progress quietly, errors escaped, and approvals with buttons', async () => {
    await adapter.deliver(chat, { kind: 'progress', text: '🔧 read_file…' });
    await adapter.deliver(chat, { kind: 'error', text: 'bad *thing*' });
    const ref = await adapter.deliver(chat, { kind: 'approval', approvalId: 'apr_7', tool: 'run_command', preview: '{"command":"ls ```"}' });
    const [progress, error, approval] = dc.posted('c9');
    expect(progress?.body).toMatchObject({ content: '-# 🔧 read\\_file…', flags: 4096 });
    expect(error?.body.content).toBe('❌ bad \\*thing\\*');
    expect(String(approval?.body.content)).toContain('🔐 **Approval needed**: `run_command`');
    expect(String(approval?.body.content)).not.toContain('ls ```');
    const buttons = (approval?.body.components as { components: { custom_id: string; style: number }[] }[])[0]?.components ?? [];
    expect(buttons.map((b) => [b.custom_id, b.style])).toEqual([['ap:apr_7:o', 3], ['ap:apr_7:s', 1], ['ap:apr_7:d', 4]]);
    await adapter.edit(chat, ref ?? '', '✅ Approved once');
    expect(dc.calls.at(-1)).toMatchObject({ method: 'PATCH', path: `/channels/c9/messages/${ref}`, body: { content: '✅ Approved once', components: [] } });
    // An id too long for a button is answered with the text commands.
    await adapter.deliver(chat, { kind: 'approval', approvalId: 'x'.repeat(120), tool: 't', preview: '' });
    expect(dc.texts('c9').at(-1)).toContain('/approve xxx');
  });

  it('uploads files, refuses ones over the upload limit, and retries once after a rate limit', async () => {
    await adapter.deliver(chat, { kind: 'file', mediaId: 'm1', media: 'file', filename: 'report.csv', mime: 'text/csv', load: async () => new TextEncoder().encode('a,b\n1,2\n') });
    expect(dc.posted('c9').at(-1)?.file).toEqual({ filename: 'report.csv', size: 8, type: 'text/csv' });
    await adapter.deliver(chat, { kind: 'file', mediaId: 'm2', media: 'video', filename: 'big.mp4', mime: 'video/mp4', load: async () => new Uint8Array(11 * 1_048_576) });
    expect(dc.texts('c9').at(-1)).toBe('❌ big.mp4 is too large for Discord (11.0 MB; the limit is 10 MB).');
    dc.failures.set('POST /channels/c9/messages', [[429, 'You are being rate limited.', 0.01]]);
    await adapter.deliver(chat, { kind: 'text', text: 'after the limit' });
    expect(dc.texts('c9').slice(-2)).toEqual(['after the limit', 'after the limit']);
  });

  it('escapes only what Discord would format', () => {
    expect(escapeMarkdown('a_b *c* `d` ~e~ |f| (g) [h]\n# head\n- item')).toBe('a\\_b \\*c\\* \\`d\\` \\~e\\~ \\|f\\| (g) [h]\n\\# head\n\\- item');
  });
});

describe('direct messages with a server list (spec 10 D-17)', () => {
  it('allow_dms takes direct messages and DM commands while guild_ids still limits the servers', async () => {
    guilds = ['g1'];
    allowDms = true;
    dc.message('a dm', { author: '100' });
    dc.message('other server', { guild: 'g2', channel: 'c2' });
    dc.message('listed', { guild: 'g1', channel: 'c1' });
    dc.command('new', { user: '100' });
    await until(() => messages.length === 3);
    await new Promise((r) => setTimeout(r, 30));
    expect(messages.map((m) => [m.text, m.isGroup]).sort()).toEqual([['/new', false], ['a dm', false], ['listed', true]]);
    // Switched off again (live): direct messages are ignored, as in Python.
    allowDms = false;
    dc.message('ignored dm', { author: '100' });
    dc.message('listed again', { guild: 'g1', channel: 'c1' });
    await until(() => messages.length === 4);
    await new Promise((r) => setTimeout(r, 30));
    expect(messages.at(-1)?.text).toBe('listed again');
  });
});
