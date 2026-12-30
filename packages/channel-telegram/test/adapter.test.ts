import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChannelAction, ChannelInbound } from '@oneagento/channels';
import { memoryLogger, silentLogger } from '@oneagento/kernel';
import { TelegramAdapter } from '../src/adapter.ts';
import { TelegramApi, TelegramError } from '../src/api.ts';
import { FakeTelegram, until } from './fake-telegram.ts';

let tg: FakeTelegram;
let adapter: TelegramAdapter;
let messages: ChannelInbound[];
let actions: ChannelAction[];
let fatal: string[];
let logged: string[];
const logger = { ...silentLogger, info: (msg: string) => void logged.push(msg), warn: (msg: string) => void logged.push(msg), child: () => logger };

function make(token = tg.token): TelegramAdapter {
  return new TelegramAdapter({
    api: new TelegramApi({ token, fetch: tg.fetch }), logger, backoffMs: () => 10,
    commands: [{ command: 'new', description: 'Start a new conversation' }], onFatal: (m) => fatal.push(m),
  });
}

beforeEach(async () => {
  tg = new FakeTelegram();
  messages = [];
  actions = [];
  fatal = [];
  logged = [];
  adapter = make();
  await adapter.start({ message: async (m) => void messages.push(m), action: async (a) => void actions.push(a) });
});
afterEach(async () => {
  await adapter.stop();
});

describe('receiving (spec 10 §4.8)', () => {
  it('starts with getMe, removes a webhook, sets the command menu', () => {
    expect(tg.calls.slice(0, 3).map((c) => c.method)).toEqual(['getMe', 'deleteWebhook', 'setMyCommands']);
    expect(tg.calls[2]?.params.commands).toEqual([{ command: 'new', description: 'Start a new conversation' }]);
  });

  it('turns updates into messages, once each; groups say so; edits and bots are skipped', async () => {
    const id = tg.text('hello');
    tg.text('in a group', 7, -50);
    tg.push({ edited_message: { message_id: 1, date: 0, from: { id: 100, is_bot: false, first_name: 'A' }, chat: { id: 100, type: 'private' }, text: 'edited' } });
    tg.push({ message: { message_id: 2, date: 0, from: { id: 9, is_bot: true, first_name: 'Bot' }, chat: { id: 100, type: 'private' }, text: 'beep' } });
    tg.text('last');
    await until(() => messages.length === 3);
    expect(messages[0]).toMatchObject({ updateId: `4242:${id}`, chatId: '100', senderId: '100', senderName: 'User100', isGroup: false, text: 'hello', files: [] });
    expect(messages[1]).toMatchObject({ chatId: '-50', senderId: '7', isGroup: true });
    expect(messages.map((m) => m.text)).toEqual(['hello', 'in a group', 'last']);
    await new Promise((r) => setTimeout(r, 80));
    expect(messages).toHaveLength(3); // acknowledged: not delivered again
  });

  it('files come with their kind, name and size, and are downloaded only when asked', async () => {
    tg.files.set('files/ph2', new Uint8Array([1, 2, 3]));
    tg.text('', 100, 100, { text: undefined, caption: 'look', photo: [{ file_id: 'ph1', file_unique_id: 'u1', width: 90, height: 90 }, { file_id: 'ph2', file_unique_id: 'u2', width: 800, height: 800, file_size: 3 }] });
    tg.text('', 100, 100, { text: undefined, document: { file_id: 'd1', file_unique_id: 'u3', file_name: 'report.pdf', mime_type: 'application/pdf', file_size: 9 }, voice: { file_id: 'v1', file_unique_id: 'u4' } });
    await until(() => messages.length === 2);
    expect(messages[0]?.text).toBe('look');
    expect(messages[0]?.files.map((f) => [f.kind, f.filename, f.mime, f.size])).toEqual([['image', 'photo-u2.jpg', 'image/jpeg', 3]]);
    expect(messages[1]?.files.map((f) => [f.kind, f.filename, f.mime])).toEqual([['file', 'report.pdf', 'application/pdf'], ['audio', 'voice-u4.ogg', 'audio/ogg']]);
    expect(tg.sent('getFile')).toEqual([]);
    expect(await messages[0]?.files[0]?.fetch()).toEqual(new Uint8Array([1, 2, 3]));
    expect(tg.sent('getFile').map((c) => c.params.file_id)).toEqual(['ph2']);
  });

  it('button presses become actions', async () => {
    tg.push({ callback_query: { id: 'cb9', from: { id: 100, is_bot: false, first_name: 'A' }, message: { message_id: 55, date: 0, chat: { id: 100, type: 'private' } }, data: 'ap:apr_1:o' } });
    await until(() => actions.length === 1);
    expect(actions[0]).toEqual({ actionId: 'cb9', chatId: '100', senderId: '100', messageRef: '55', data: 'ap:apr_1:o' });
  });

  it('a refused token stops polling and says so; a busy or failing poll is retried', async () => {
    await adapter.stop();
    tg.failures.set('getUpdates', [[409, 'Conflict: terminated by other getUpdates request'], [502, 'Bad Gateway']]);
    adapter = make();
    await adapter.start({ message: async (m) => void messages.push(m), action: async () => undefined });
    tg.text('still works');
    await until(() => messages.length === 1);
    expect(tg.calls.filter((c) => c.method === 'getUpdates!')).toHaveLength(2);
    // #46: the log says when polling is back, so a warning is not the last word.
    expect(logged.slice(-3)).toEqual([expect.stringContaining('another process'), 'telegram poll failed', 'telegram polling recovered']);

    await adapter.stop();
    tg.failures.set('getUpdates', [[401, 'Unauthorized']]);
    adapter = make();
    await adapter.start({ message: async () => undefined, action: async () => undefined });
    await until(() => fatal.length === 1);
    expect(fatal[0]).toMatch(/refused the bot token/);
  });
});

describe('sending', () => {
  const chat = { chatId: '100' };

  it('Markdown as HTML; long answers in several messages; plain text when the markup is refused', async () => {
    await adapter.deliver(chat, { kind: 'text', text: 'Hi **you** & `x<y>`' });
    expect(tg.sent()[0]?.params).toMatchObject({ chat_id: '100', text: 'Hi <b>you</b> &amp; <code>x&lt;y&gt;</code>', parse_mode: 'HTML' });

    await adapter.deliver(chat, { kind: 'text', text: Array.from({ length: 400 }, (_, i) => `line ${i} of a long answer`).join('\n') });
    const pieces = tg.texts().slice(1);
    expect(pieces.length).toBeGreaterThan(2);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(4096);

    tg.calls = [];
    // The fake refuses HTML containing "refuse-markup", as Telegram refuses markup it cannot read.
    await adapter.deliver(chat, { kind: 'text', text: 'refuse-markup **still** readable' });
    expect(tg.calls.map((c) => c.params.parse_mode ?? 'plain')).toEqual(['HTML', 'plain']);
    expect(tg.calls[1]?.params).toEqual({ chat_id: '100', text: 'refuse-markup **still** readable' });
  });

  it('tool lines are quiet italics, errors are marked, typing is a chat action', async () => {
    await adapter.deliver(chat, { kind: 'progress', text: '🔧 web_search…' });
    await adapter.deliver(chat, { kind: 'error', text: 'model <down>' });
    await adapter.deliver(chat, { kind: 'typing' });
    expect(tg.sent()[0]?.params).toMatchObject({ text: '<i>🔧 web_search…</i>', disable_notification: true });
    expect(tg.sent()[1]?.params.text).toBe('❌ model &lt;down&gt;');
    expect(tg.sent('sendChatAction')[0]?.params).toEqual({ chat_id: '100', action: 'typing' });
  });

  it('approval prompts carry three buttons; an id too long for button data falls back to commands', async () => {
    const ref = await adapter.deliver(chat, { kind: 'approval', approvalId: 'apr_01abc', tool: 'run_command', preview: '{"command":"ls"}' });
    const p = tg.sent()[0]?.params as { text: string; reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] } };
    expect(p.text).toContain('<code>run_command</code>');
    expect(p.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toEqual(['ap:apr_01abc:o', 'ap:apr_01abc:s', 'ap:apr_01abc:d']);
    expect(ref).toMatch(/^\d+$/);
    await adapter.edit(chat, ref ?? '', '🔐 run_command: ✅ Approved once');
    expect(tg.sent('editMessageText')[0]?.params).toMatchObject({ chat_id: '100', message_id: Number(ref), text: '🔐 run_command: ✅ Approved once' });

    await adapter.deliver(chat, { kind: 'approval', approvalId: `apr_${'x'.repeat(70)}`, tool: 't', preview: '' });
    expect(tg.sent().at(-1)?.params.reply_markup).toBeUndefined();
    expect(String(tg.sent().at(-1)?.params.text)).toContain('/approve apr_');
  });

  it('images go as photos, MP4 videos as videos (they play in the chat), anything else as documents', async () => {
    const load = async () => new Uint8Array(10);
    await adapter.deliver(chat, { kind: 'file', mediaId: 'm1', media: 'image', filename: 'chart.png', mime: 'image/png', load });
    await adapter.deliver(chat, { kind: 'file', mediaId: 'm2', media: 'file', filename: 'data.csv', mime: 'text/csv', load });
    await adapter.deliver(chat, { kind: 'file', mediaId: 'm3', media: 'video', filename: 'video_0.mp4', mime: 'video/mp4', load });
    await adapter.deliver(chat, { kind: 'file', mediaId: 'm4', media: 'video', filename: 'clip.webm', mime: 'video/webm', load });
    expect(tg.sent('sendVideo')).toHaveLength(1);
    expect(tg.sent('sendVideo')[0]).toMatchObject({ file: { field: 'video', filename: 'video_0.mp4', type: 'video/mp4' } });
    expect(tg.sent('sendDocument')[1]).toMatchObject({ file: { field: 'document', filename: 'clip.webm' } });
    expect(tg.sent('sendPhoto')[0]).toMatchObject({ params: { chat_id: '100' }, file: { field: 'photo', filename: 'chart.png', size: 10, type: 'image/png' } });
    expect(tg.sent('sendDocument')[0]).toMatchObject({ file: { field: 'document', filename: 'data.csv' } });
  });

  it('OGG audio goes as a voice note, MP3/M4A as audio, other audio as a document', async () => {
    const load = async () => new Uint8Array(10);
    await adapter.deliver(chat, { kind: 'file', mediaId: 'a1', media: 'audio', filename: 'speech.ogg', mime: 'audio/ogg', load });
    await adapter.deliver(chat, { kind: 'file', mediaId: 'a2', media: 'audio', filename: 'speech.mp3', mime: 'audio/mpeg', load });
    await adapter.deliver(chat, { kind: 'file', mediaId: 'a3', media: 'audio', filename: 'speech.wav', mime: 'audio/wav', load });
    expect(tg.sent('sendVoice')[0]).toMatchObject({ file: { field: 'voice', filename: 'speech.ogg', type: 'audio/ogg' } });
    expect(tg.sent('sendAudio')[0]).toMatchObject({ file: { field: 'audio', filename: 'speech.mp3', type: 'audio/mpeg' } });
    expect(tg.sent('sendDocument')[0]).toMatchObject({ file: { field: 'document', filename: 'speech.wav' } });
  });

  it('waits out one rate limit; the token never appears in an error', async () => {
    tg.failures.set('sendMessage', [[429, 'Too Many Requests: retry after 0', 0]]);
    await adapter.deliver(chat, { kind: 'progress', text: 'x' });
    expect(tg.calls.map((c) => c.method).slice(-2)).toEqual(['sendMessage!', 'sendMessage']);

    const api = new TelegramApi({ token: tg.token, fetch: async () => { throw new Error(`connect failed for https://api.telegram.org/bot${tg.token}/getMe`); } });
    const err = (await api.call('getMe').catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(tg.token);
    expect(err.message).toContain('123456:T…');
    const refused = await new TelegramApi({ token: 'wrong', fetch: tg.fetch }).call('getMe').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(TelegramError);
    expect((refused as TelegramError).code).toBe(401);
  });
});

describe('logging (spec 10 D-11)', () => {
  it('polling logs no message text and no line per poll, at any level', async () => {
    await adapter.stop();
    const { logger: captured, records } = memoryLogger('debug');
    adapter = new TelegramAdapter({ api: new TelegramApi({ token: tg.token, fetch: tg.fetch }), logger: captured, backoffMs: () => 10, commands: [] });
    await adapter.start({ message: async (m) => void messages.push(m), action: async () => undefined });
    const started = records.length;
    tg.text('my bank PIN is 4321');
    tg.text('second private note', 7, -50);
    tg.push({ callback_query: { id: 'cb1', from: { id: 100, is_bot: false, first_name: 'A' }, message: { message_id: 5, date: 0, chat: { id: 100, type: 'private' }, text: 'prompt text' }, data: 'ap:apr_9:o' } });
    await until(() => messages.length === 2);
    // Let several empty polls go by.
    const polls = tg.polls;
    await until(() => tg.polls >= polls + 3);
    const lines = records.slice(started);
    expect(lines).toEqual([]);
    // Without the time: its digits can contain the PIN by chance.
    expect(JSON.stringify(records.map((r) => ({ ...r, time: 0 })))).not.toMatch(/PIN|4321|private note|prompt text/);
  });
});
