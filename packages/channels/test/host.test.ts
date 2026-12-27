import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENT_VERSION } from '@oneagento/contracts';
import type { EngineEvent, EventPayload, EventType, InboundEnvelope, MediaKind, Principal } from '@oneagento/contracts';
import { EventBus } from '@oneagento/engine';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, migrate, openDb } from '@oneagento/store';
import type { Db, MediaItem } from '@oneagento/store';
import { operator, visitor, testDsn } from '@oneagento/testkit';
import { ChannelHost } from '../src/host.ts';
import type { ChannelHostDeps, ChannelSettings, Identification } from '../src/host.ts';
import type { CommandServices } from '../src/commands.ts';
import type { ChannelWatcher, WatchedMessage } from '../src/watchers.ts';
import type { ChannelAction, ChannelAdapter, ChannelHandlers, ChannelInbound, DeliveryTarget, RenderIntent } from '../src/types.ts';

class FakeAdapter implements ChannelAdapter {
  readonly type = 'telegram';
  readonly manifest = { streaming: 'final_only' as const, maxMessageLength: 4096, markup: 'html' as const, attachmentsIn: ['image', 'file'] as MediaKind[], attachmentsOut: ['image', 'file'] as MediaKind[], typingIndicator: true, approvals: 'buttons' as const };
  handlers?: ChannelHandlers;
  sent: { chatId: string; intent: RenderIntent }[] = [];
  edits: { chatId: string; ref: string; text: string }[] = [];
  acks: { id: string; text?: string }[] = [];
  private n = 0;
  async start(h: ChannelHandlers) {
    this.handlers = h;
  }
  async stop() {}
  async deliver(t: DeliveryTarget, intent: RenderIntent) {
    this.sent.push({ chatId: t.chatId, intent });
    return `m${++this.n}`;
  }
  async edit(t: DeliveryTarget, ref: string, text: string) {
    this.edits.push({ chatId: t.chatId, ref, text });
  }
  async ack(a: ChannelAction, text?: string) {
    this.acks.push({ id: a.actionId, ...(text ? { text } : {}) });
  }
  texts(chatId?: string): string[] {
    return this.sent.filter((s) => !chatId || s.chatId === chatId).flatMap((s) => ('text' in s.intent ? [s.intent.text] : []));
  }
  kinds(): string[] {
    return this.sent.map((s) => s.intent.kind).filter((k) => k !== 'typing');
  }
}

let db: Db;
let store: ConversationStore;
let bus: EventBus;
let adapter: FakeAdapter;
let settings: ChannelSettings;
let sent: InboundEnvelope[];
let chain: ((ref: string) => Identification) | undefined;
let services: CommandServices;
let media: Map<string, MediaItem & { data: Uint8Array }>;
let host: ChannelHost;
let seq = 0;
let clock = 1_700_000_000_000;

function makeHost(watchers: ChannelWatcher[] = [], extra: Partial<ChannelHostDeps> = {}): ChannelHost {
  return new ChannelHost({
    watchers: () => watchers, now: () => clock,
    adapter, settings: () => settings, logger: silentLogger,
    identify: async (ref) => chain?.(ref) ?? { covered: false },
    owner: (ref, role) => operator({ id: `telegram:${ref}`, userId: 'owner', role }),
    send: async (envelope) => {
      sent.push(envelope);
      return { sessionId: envelope.target.sessionId ?? '' };
    },
    open: (p, opts) => store.createSession({ ownerUserId: p.userId, agent: 'default', ...(opts.title ? { title: opts.title } : {}) }),
    cancel: () => Promise.resolve(true),
    store,
    subscribeAll: (l) => bus.subscribeAll(l),
    media: {
      put: async (input) => {
        const item = { id: `med_${media.size + 1}`, ownerUserId: input.ownerUserId, kind: (input.mime ?? '').startsWith('image/') ? 'image' as const : 'file' as const, mime: input.mime ?? 'application/octet-stream', filename: input.filename, size: input.data.byteLength, sha256: '', direction: input.direction, createdAt: 0, data: input.data };
        media.set(item.id, item);
        return item;
      },
      get: async (id) => media.get(id),
      bytes: async (id) => media.get(id)?.data,
    },
    services,
    ...extra,
  });
}

function msg(over: Partial<ChannelInbound> = {}): ChannelInbound {
  seq++;
  return { updateId: `u${seq}`, chatId: '100', senderId: '100', isGroup: false, text: 'hello', files: [], ...over };
}

function event<T extends EventType>(sessionId: string, type: T, payload: EventPayload<T>): EngineEvent {
  return { v: EVENT_VERSION, id: `ev${++seq}`, seq, sessionId, ts: 0, type, payload } as EngineEvent;
}

const settle = () => new Promise((r) => setTimeout(r, 10));

beforeEach(async () => {
  db = openDb({ dsn: testDsn() });
  expect((await migrate(db)).error).toBeUndefined();
  store = new ConversationStore(db, () => Date.now());
  bus = new EventBus();
  adapter = new FakeAdapter();
  settings = { allowed: ['100'], sessionScope: 'per_user', role: 'operator', showToolCalls: true, maxFileBytes: 1000 };
  sent = [];
  chain = undefined;
  media = new Map();
  services = { linksApply: async () => false };
  clock = 1_700_000_000_000;
  host = makeHost();
  await host.start();
});
afterEach(async () => {
  await host.stop();
  await db.destroy();
});

describe('who may speak (ADR 0015 §3)', () => {
  it('a listed chat speaks as the owner with the configured role; others are ignored', async () => {
    await adapter.handlers?.message(msg());
    await adapter.handlers?.message(msg({ chatId: '999', senderId: '999' }));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.principal.userId).toBe('owner');
    expect(sent[0]?.principal.role).toBe('operator');
    expect(adapter.sent).toEqual([]); // a stranger gets no answer
  });

  it('"all" lets anyone in, as the owner', async () => {
    settings.allowed = ['ALL'];
    await adapter.handlers?.message(msg({ chatId: '999', senderId: '999' }));
    expect(sent[0]?.principal.userId).toBe('owner');
  });

  it('an auth chain entry decides instead, by sender; no match or no chat scope is ignored', async () => {
    chain = (ref) => (ref === '7' ? { covered: true, principal: visitor({ id: 'telegram:7', userId: 'telegram-7' }) } : ref === '8' ? { covered: true, principal: visitor({ scopes: [] }) } : { covered: true });
    await adapter.handlers?.message(msg({ chatId: '-50', senderId: '7', isGroup: true }));
    await adapter.handlers?.message(msg({ chatId: '-50', senderId: '8', isGroup: true }));
    await adapter.handlers?.message(msg({ chatId: '100', senderId: '100' })); // listed locally, but the chain decides now
    expect(sent.map((e) => e.principal.userId)).toEqual(['telegram-7']);
  });
});

describe('which conversation (D-CHANNEL-SESSION, D2)', () => {
  it('per_user: each person in a group has their own; per_chat: the group shares one', async () => {
    settings.allowed = ['-50'];
    await adapter.handlers?.message(msg({ chatId: '-50', senderId: '1', isGroup: true, senderName: 'Ann' }));
    await adapter.handlers?.message(msg({ chatId: '-50', senderId: '2', isGroup: true }));
    await adapter.handlers?.message(msg({ chatId: '-50', senderId: '1', isGroup: true }));
    const [a, b, c] = sent.map((e) => e.target.sessionId);
    expect(a).toBe(c);
    expect(a).not.toBe(b);
    expect(sent[0]?.author).toEqual({ kind: 'human', displayName: 'Ann' });

    settings.sessionScope = 'per_chat';
    sent = [];
    await adapter.handlers?.message(msg({ chatId: '-50', senderId: '1', isGroup: true }));
    await adapter.handlers?.message(msg({ chatId: '-50', senderId: '2', isGroup: true }));
    expect(new Set(sent.map((e) => e.target.sessionId)).size).toBe(1);
  });

  it('a redelivered update carries the same key, so the inbox takes it once', async () => {
    const m = msg();
    await adapter.handlers?.message(m);
    await adapter.handlers?.message(m);
    expect(sent.map((e) => e.idempotencyKey)).toEqual([`telegram:${m.updateId}`, `telegram:${m.updateId}`]);
  });

  it('after a restart the chat continues its conversation, and its events reach the chat unprompted', async () => {
    await adapter.handlers?.message(msg());
    const first = sent[0]?.target.sessionId ?? '';
    await host.stop();
    adapter = new FakeAdapter();
    host = makeHost();
    await host.start();
    // A scheduled run in that conversation answers before anyone writes.
    bus.publish(event(first, 'turn.completed', { messageId: 'm', text: 'Backups are fine.', usage: { inputTokens: 0, outputTokens: 0 }, steps: 1, ledger: [], suspended: false }));
    await settle();
    expect(adapter.texts('100')).toEqual(['Backups are fine.']);
    await adapter.handlers?.message(msg());
    expect(sent.at(-1)?.target.sessionId).toBe(first);
  });
});

describe('binding (TST-0754, TST-0755)', () => {
  const done = (text: string) => ({ messageId: 'm', text, usage: { inputTokens: 0, outputTokens: 0 }, steps: 1, ledger: [], suspended: false });

  // TST-0754
  it('moving the chat to another conversation stops the old one showing there; the new one shows in order', async () => {
    await adapter.handlers?.message(msg());
    const a = sent[0]?.target.sessionId ?? '';
    await adapter.handlers?.message(msg({ text: '/new' }));
    await adapter.handlers?.message(msg({ text: 'again' }));
    const b = sent.at(-1)?.target.sessionId ?? '';
    expect(b).not.toBe(a);
    // A late answer from the old conversation does not land in the new one.
    bus.publish(event(a, 'turn.completed', done('late answer from a')));
    bus.publish(event(b, 'turn.completed', done('b one')));
    bus.publish(event(b, 'turn.completed', done('b two')));
    await settle();
    expect(adapter.texts('100').filter((t) => t !== 'Started a new conversation.')).toEqual(['b one', 'b two']);
  });

  // TST-0755
  it('the first message from a chat with no conversation starts one and binds it, like a first listener', async () => {
    await adapter.handlers?.message(msg());
    const first = sent[0]?.target.sessionId ?? '';
    expect(first).not.toBe('');
    bus.publish(event(first, 'turn.completed', done('hello back')));
    await settle();
    expect(adapter.texts('100')).toEqual(['hello back']);
  });
});

describe('commands (ADR 0015 §7)', () => {
  it('/new moves the chat to a fresh conversation; /help lists what the speaker may use', async () => {
    await adapter.handlers?.message(msg());
    await adapter.handlers?.message(msg({ text: '/new' }));
    await adapter.handlers?.message(msg());
    expect(sent[0]?.target.sessionId).not.toBe(sent[1]?.target.sessionId);
    expect(adapter.texts()).toContain('Started a new conversation.');
    await adapter.handlers?.message(msg({ text: '/help@my_bot' }));
    expect(adapter.texts().at(-1)).toMatch(/\/new — Start a new conversation[\s\S]*\/heartbeat/);
  });

  it('a command the role does not allow is refused; an unknown one goes to the agent', async () => {
    chain = () => ({ covered: true, principal: visitor({ scopes: ['chat:send'] }) });
    services.heartbeatNote = async () => undefined;
    await adapter.handlers?.message(msg({ text: '/heartbeat check disks' }));
    expect(adapter.texts().at(-1)).toBe('You may not use /heartbeat (it needs scheduler:write).');
    await adapter.handlers?.message(msg({ text: '/summarise please' }));
    expect(sent.at(-1)?.content).toEqual([{ type: 'text', text: '/summarise please' }]);
  });

  // TST-0704 TST-0705
  it('/link redeems a code for the sender; /continue binds the chat to the incident', async () => {
    const linked: string[] = [];
    services.redeemLinkCode = async (code, type, ref) => (code === 'ABC234' ? (linked.push(`${type}:${ref}`), 'alice') : undefined);
    await adapter.handlers?.message(msg({ text: '/link' }));
    expect(adapter.texts().at(-1)).toBe('Usage: /link <code>');
    expect(linked).toEqual([]);
    await adapter.handlers?.message(msg({ text: '/link nope' }));
    await adapter.handlers?.message(msg({ text: '/link ABC234' }));
    expect(adapter.texts().slice(-2)).toEqual(['That link code is invalid, already used, or expired.', expect.stringMatching(/^✓ Linked\. It takes effect once/)]);
    expect(linked).toEqual(['telegram:100']);

    const incident = await store.createSession({ ownerUserId: 'owner', agent: 'default' });
    services.continueAlert = async () => ({ sessionId: incident.id, alreadyActioned: false });
    await adapter.handlers?.message(msg({ text: '/continue ntf_1' }));
    await adapter.handlers?.message(msg({ text: 'what happened?' }));
    expect(sent.at(-1)?.target.sessionId).toBe(incident.id);
    expect(adapter.texts()).toContain('Opening the incident; the agent is on it.');
  });
});

describe('what the chat shows (renderer)', () => {
  async function bound(): Promise<string> {
    await adapter.handlers?.message(msg());
    return sent[0]?.target.sessionId ?? '';
  }

  it('tool lines, the answer, errors; nothing for bookkeeping; other conversations are not shown', async () => {
    const id = await bound();
    bus.publish(event(id, 'turn.started', { trigger: 'user', trust: 'trusted' }));
    bus.publish(event(id, 'tool.call', { callId: 'c1', name: 'web_search', args: {} }));
    bus.publish(event(id, 'tool.call', { callId: 'c2', name: 'load_tools', args: {} }));
    bus.publish(event(id, 'text.delta', { messageId: 'm', text: 'Hel' }));
    bus.publish(event(id, 'turn.completed', { messageId: 'm', text: 'Hello **there**', usage: { inputTokens: 0, outputTokens: 0 }, steps: 1, ledger: [], suspended: false }));
    bus.publish(event(id, 'turn.failed', { kind: 'internal', message: 'model unreachable', transient: true, attempts: 3 }));
    bus.publish(event('ses_other', 'turn.completed', { messageId: 'm', text: 'not yours', usage: { inputTokens: 0, outputTokens: 0 }, steps: 1, ledger: [], suspended: false }));
    await settle();
    expect(adapter.kinds()).toEqual(['progress', 'text', 'error']);
    expect(adapter.texts()).toEqual(['🔧 web_search…', 'Hello **there**', 'model unreachable']);
    expect(adapter.sent.some((s) => s.intent.kind === 'typing')).toBe(true);
  });

  it('approvals get buttons; a press answers as the presser; the prompt is updated when resolved anywhere', async () => {
    const id = await bound();
    const resolved: string[] = [];
    services.resolveApproval = async (approvalId, decision, p) => void resolved.push(`${approvalId} ${decision} ${p.userId}`);
    bus.publish(event(id, 'approval.requested', { approvalId: 'apr_1', callId: 'c1', tool: 'run_command', preview: { command: 'rm -rf /tmp/x' } }));
    await settle();
    const prompt = adapter.sent.find((s) => s.intent.kind === 'approval');
    expect(prompt?.intent).toMatchObject({ approvalId: 'apr_1', tool: 'run_command', preview: expect.stringContaining('rm -rf /tmp/x') });

    await adapter.handlers?.action({ actionId: 'cb1', chatId: '100', senderId: '100', messageRef: 'm2', data: 'ap:apr_1:s' });
    await adapter.handlers?.action({ actionId: 'cb2', chatId: '555', senderId: '999', messageRef: 'm2', data: 'ap:apr_1:o' });
    expect(resolved).toEqual(['apr_1 approve_session owner']);
    expect(adapter.acks).toEqual([{ id: 'cb1', text: '✅ Approved for this conversation' }, { id: 'cb2', text: 'You may not answer this.' }]);

    bus.publish(event(id, 'approval.resolved', { approvalId: 'apr_1', decision: 'approve_session', by: 'telegram:100' }));
    await settle();
    expect(adapter.edits).toEqual([{ chatId: '100', ref: expect.any(String), text: '🔐 run_command: ✅ Approved for this conversation' }]);
  });

  it('sends files the agent made, once; never sends the user\'s own upload back', async () => {
    const id = await bound();
    media.set('med_out', { id: 'med_out', ownerUserId: 'owner', kind: 'image', mime: 'image/png', filename: 'chart.png', size: 3, sha256: '', direction: 'outbound', createdAt: 0, data: new Uint8Array([1, 2, 3]) });
    media.set('med_in', { id: 'med_in', ownerUserId: 'owner', kind: 'image', mime: 'image/png', filename: 'mine.png', size: 3, sha256: '', direction: 'inbound', createdAt: 0, data: new Uint8Array([1]) });
    const part = (mediaId: string) => ({ type: 'media' as const, mediaId, mime: 'image/png', kind: 'image' as const });
    bus.publish(event(id, 'tool.result', { callId: 'c', name: 'send_file', status: 'ok', content: [part('med_out'), part('med_in')] }));
    bus.publish(event(id, 'message.saved', { message: { id: 'm', role: 'assistant', parts: [part('med_out')], createdAt: 0 } as never }));
    await settle();
    const files = adapter.sent.filter((s) => s.intent.kind === 'file');
    expect(files.map((f) => f.intent.kind === 'file' && f.intent.filename)).toEqual(['chart.png']);
    expect(await (files[0]?.intent.kind === 'file' ? files[0].intent.load() : undefined)).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe('incoming files', () => {
  it('stores accepted files as the sender\'s and attaches them; refuses one too large or of a kind not accepted', async () => {
    const file = (filename: string, kind: MediaKind, size: number, mime?: string) => ({ filename, kind, size, ...(mime ? { mime } : {}), fetch: async () => new Uint8Array(size) });
    await adapter.handlers?.message(msg({ text: 'what is this?', files: [file('cat.jpg', 'image', 10, 'image/jpeg'), file('big.pdf', 'file', 5000), file('song.mp3', 'audio', 10)] }));
    expect(sent[0]?.content).toEqual([
      { type: 'text', text: 'what is this?' },
      { type: 'media', mediaId: 'med_1', mime: 'image/jpeg', kind: 'image', filename: 'cat.jpg', size: 10, inline: true },
    ]);
    expect(media.get('med_1')?.direction).toBe('inbound');
    expect(adapter.texts()).toEqual(['big.pdf is too large (0.0 MB; the limit is 0.0 MB).', 'song.mp3 was not passed on: audio files are not accepted here.']);
  });

  it('a file with no caption is sent on its own', async () => {
    await adapter.handlers?.message(msg({ text: '', files: [{ filename: 'a.png', kind: 'image', mime: 'image/png', fetch: async () => new Uint8Array(4) }] }));
    expect(sent[0]?.content.map((p) => p.type)).toEqual(['media']);
  });
});

describe('principal helper', () => {
  it('speaker() is the same rule for button presses', async () => {
    const p = (await host.speaker({ chatId: '100', senderId: '100' })) as Principal;
    expect(p.userId).toBe('owner');
    expect(await host.speaker({ chatId: '1', senderId: '1' })).toBeUndefined();
  });
});

describe('chat watchers (P7-06, D-24)', () => {
  it('hands a watched chat\'s messages to the watcher, from anyone, and does not answer them', async () => {
    await host.stop();
    const taken: WatchedMessage[] = [];
    host = makeHost([{ channel: 'telegram', watches: (chat) => chat === '-500', take: (m) => taken.push(m) }, { channel: 'discord', watches: () => true, take: () => { throw new Error('wrong platform'); } }]);
    await host.start();
    await host.message(msg({ chatId: '-500', senderId: '999', senderName: 'stranger', isGroup: true, text: 'price drop on item 7', files: [{ kind: 'image', filename: 'a.png', mime: 'image/png', size: 3, fetch: async () => new Uint8Array(3) }] }));
    expect(taken).toEqual([{ channel: 'telegram', updateId: expect.any(String), chatId: '-500', senderId: '999', senderName: 'stranger', isGroup: true, text: 'price drop on item 7', files: [{ kind: 'image', filename: 'a.png', mime: 'image/png', size: 3 }], at: 1_700_000_000_000 }]);
    expect(sent).toEqual([]);
    expect(adapter.sent).toEqual([]);
    // Other chats are conversations as before.
    await host.message(msg({ text: 'hi' }));
    expect(sent).toHaveLength(1);
    expect(taken).toHaveLength(1);
  });

  it('a failing watcher is logged and the message is still not answered', async () => {
    await host.stop();
    host = makeHost([{ channel: 'telegram', watches: () => true, take: () => { throw new Error('boom'); } }]);
    await host.start();
    await host.message(msg());
    expect(sent).toEqual([]);
  });
});


describe('typing indicator (spec 10 D-06)', () => {
  afterEach(() => void vi.useRealTimers());

  it('one chat action per interval for a whole turn, whatever the events; none for deltas, saves or presence; none after the turn', async () => {
    await adapter.handlers?.message(msg());
    const id = sent[0]?.target.sessionId ?? '';
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const typing = () => adapter.sent.filter((x) => x.intent.kind === 'typing').length;
    bus.publish(event(id, 'turn.started', { trigger: 'user', trust: 'trusted' }));
    for (let i = 0; i < 20; i++) {
      bus.publish(event(id, 'tool.call', { callId: `c${i}`, name: 'load_tools', args: {} }));
      bus.publish(event(id, 'text.delta', { messageId: 'm', text: 'x' }));
      bus.publish(event(id, 'message.saved', { message: { id: `m${i}`, role: 'assistant', parts: [{ type: 'text', text: 'x' }], createdAt: 0 } as never }));
      bus.publish(event(id, 'presence.changed', { connections: 1, surfaces: ['web'], endpoints: [] }));
      bus.publish(event(id, 'session.state', { state: 'running' }));
    }
    expect(typing()).toBe(1);
    vi.advanceTimersByTime(4_500);
    expect(typing()).toBe(2);
    vi.advanceTimersByTime(4_500);
    expect(typing()).toBe(3);
    bus.publish(event(id, 'turn.completed', { messageId: 'm', text: '', usage: { inputTokens: 0, outputTokens: 0 }, steps: 1, ledger: [], suspended: false }));
    vi.advanceTimersByTime(60_000);
    expect(typing()).toBe(3);
    // Deltas, saves and presence alone never start it.
    bus.publish(event(id, 'text.delta', { messageId: 'm', text: 'x' }));
    bus.publish(event(id, 'presence.changed', { connections: 1, surfaces: ['web'], endpoints: [] }));
    expect(typing()).toBe(3);
  });
});

describe('chat bindings in memory (spec 10 D-19)', () => {
  const done = (text: string) => ({ messageId: 'm', text, usage: { inputTokens: 0, outputTokens: 0 }, steps: 1, ledger: [], suspended: false });

  it('keeps at most the cap, letting the least recently used go; its next message tracks it again', async () => {
    await host.stop();
    settings.allowed = ['all'];
    host = makeHost([], { maxTrackedChats: 2 });
    await host.start();
    for (const chat of ['1', '2', '3']) await host.message(msg({ chatId: chat, senderId: chat }));
    expect(host.tracked()).toEqual({ chats: 2, conversations: 2 });
    const first = sent[0]?.target.sessionId ?? '';
    bus.publish(event(first, 'turn.completed', done('lost to the cap')));
    await settle();
    expect(adapter.texts('1')).toEqual([]);
    // Chat 1 writes again: the same stored conversation, shown there again.
    await host.message(msg({ chatId: '1', senderId: '1', text: 'back' }));
    expect(sent.at(-1)?.target.sessionId).toBe(first);
    expect(host.tracked()).toEqual({ chats: 2, conversations: 2 });
    bus.publish(event(first, 'turn.completed', done('shown again')));
    await settle();
    expect(adapter.texts('1')).toEqual(['shown again']);
  });

  it('a closed conversation is let go; the chat\'s next message starts a new one', async () => {
    await adapter.handlers?.message(msg());
    const id = sent[0]?.target.sessionId ?? '';
    expect(host.tracked()).toEqual({ chats: 1, conversations: 1 });
    await store.updateSession(id, { state: 'closed' });
    bus.publish(event(id, 'session.closed', {}));
    expect(host.tracked()).toEqual({ chats: 0, conversations: 0 });
    await adapter.handlers?.message(msg({ text: 'again' }));
    expect(sent.at(-1)?.target.sessionId).not.toBe(id);
    expect(host.tracked()).toEqual({ chats: 1, conversations: 1 });
  });
});

describe('strangers (ISS-133)', () => {
  it('silent by default: a chat that may not use the bot gets nothing', async () => {
    await adapter.handlers?.message(msg({ chatId: '999', senderId: '999' }));
    expect(adapter.sent).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('with unknown_chat_reply hint, a stranger is told its chat id, at most once an hour per chat', async () => {
    settings.unknownChatReply = 'hint';
    await adapter.handlers?.message(msg({ chatId: '999', senderId: '999', text: 'hi?' }));
    await adapter.handlers?.message(msg({ chatId: '999', senderId: '999', text: 'hello??' }));
    await adapter.handlers?.message(msg({ chatId: '-42', senderId: '7', isGroup: true }));
    expect(adapter.texts()).toEqual([
      'This bot does not answer this chat yet (chat id 999). To use it, ask its owner to allow this id.',
      'This bot does not answer this chat yet (chat id -42, your user id 7). To use it, ask its owner to allow this id.',
    ]);
    expect(sent).toEqual([]);
    clock += 60 * 60_000;
    await adapter.handlers?.message(msg({ chatId: '999', senderId: '999' }));
    expect(adapter.texts('999')).toHaveLength(2);
    // An allowed chat is answered as before.
    await adapter.handlers?.message(msg());
    expect(sent).toHaveLength(1);
  });
});
