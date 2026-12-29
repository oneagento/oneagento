import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Feature } from '@oneagento/config';
import { EVENT_BUS, TOOLS, defineTool, engineFeature } from '@oneagento/engine';
import type { AgentoPlugin } from '@oneagento/kernel';
import { LLM, registerLlmSchema } from '@oneagento/llm';
import type { Gateway } from '@oneagento/llm';
import { CONVERSATIONS, MEDIA, MediaStore } from '@oneagento/store';
import { FakeLlm } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import { authFeature } from '@oneagento/auth';
import { serverFeature } from '@oneagento/server';
import { NOTIFICATIONS, NOTIFIER, notifierFeature, triggersFeature } from '@oneagento/triggers';
import { createApp, runChat, runTask } from '../src/index.ts';
import { openKeyboard } from '../src/keyboard.ts';

const ran: string[] = [];

/** Stands in for the real model gateway. */
function fakeLlmFeature(llm: FakeLlm): Feature {
  return { name: 'llm', schema: registerLlmSchema, plugin: { name: 'llm', setup: (ctx) => ctx.services.provideValue(LLM, llm as unknown as Gateway) } };
}

const shellPlugin: AgentoPlugin = {
  name: 'test-shell',
  requires: ['engine'],
  setup(ctx) {
    ctx.onStart(() => {
      ctx.services.get(TOOLS).add(defineTool({
        name: 'run_command', description: 'Run a shell command.', input: z.object({ command: z.string() }),
        meta: { group: 'shell', modes: ['x'], criticality: 'high', permission: 'approval_required' },
        preview: ({ command }) => ({ command }),
        execute: ({ command }) => { ran.push(command); return `ran ${command}`; },
      }));
    });
  },
};

/** A tool that makes a picture for the person, as generate_image does. */
const picturePlugin: AgentoPlugin = {
  name: 'test-pictures',
  requires: ['engine'],
  setup(ctx) {
    ctx.onStart(() => {
      ctx.services.get(TOOLS).add(defineTool({
        name: 'make_picture', description: 'Make a picture.', input: z.object({}),
        meta: { group: 'image_gen', modes: ['w'], criticality: 'low', permission: 'auto' },
        execute: async (_args, tc) => {
          const item = await ctx.services.get(MEDIA).put({ data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]), filename: 'image_0.png', mime: 'image/png', ownerUserId: tc.session.ownerUserId, sessionId: tc.session.id, direction: 'outbound' });
          return { content: [{ type: 'text', text: 'Made 1 picture.' }, MediaStore.part(item)] };
        },
      }));
    });
  },
};

async function start(script: ScriptStep[], extra: AgentoPlugin[] = [], more: Feature[] = []) {
  ran.length = 0;
  const llm = new FakeLlm(script);
  const app = await createApp({
    root: join(mkdtempSync(join(tmpdir(), 'agento-chat-')), '.agento'), mode: 'desktop', env: {}, listen: false, logSink: () => undefined,
    features: [authFeature(), fakeLlmFeature(llm), engineFeature(), ...more], plugins: [shellPlugin, ...extra],
  });
  const result = await app.start();
  expect(result.failed).toEqual([]);
  return { app, llm };
}

function terminal(typed: string[]) {
  const printed: string[] = [];
  let line = '';
  const queue = [...typed];
  return {
    printed,
    io: {
      out: (t: string) => { if (line) { printed.push(line); line = ''; } printed.push(t); },
      write: (t: string) => { for (const ch of t) { if (ch === '\n') { printed.push(line); line = ''; } else line += ch; } },
      lines: { next: async () => (queue.length ? { value: queue.shift() as string, done: false as const } : { value: undefined, done: true as const }) },
    },
  };
}

/** A terminal of its own: what is typed goes in as keys, what is printed comes out as text. */
function keysAndScreen() {
  const input = new PassThrough();
  let screen = '';
  const term = openKeyboard({ input, write: (t) => void (screen += t), columns: () => 80 });
  const shows = async (text: string, from = 0) => {
    for (let i = 0; i < 400 && !screen.includes(text, from); i++) await new Promise((r) => setTimeout(r, 5));
    expect(screen.slice(from)).toContain(text);
    return screen.indexOf(text, from) + text.length;
  };
  return { term, input, shows, screen: () => screen };
}

/** A tool that runs until it is stopped. */
const endlessPlugin: AgentoPlugin = {
  name: 'test-endless',
  requires: ['engine'],
  setup(ctx) {
    ctx.onStart(() => {
      ctx.services.get(TOOLS).add(defineTool({
        name: 'work_long', description: 'Work for long.', input: z.object({}), meta: { group: 'util', modes: ['r'], criticality: 'low', permission: 'auto' },
        execute: (_args, tc) => new Promise((_resolve, reject) => tc.signal.addEventListener('abort', () => reject(new Error('stopped')))),
      }));
    });
  },
};

describe('stopping an answer at the keyboard', () => {
  const ESC = '\u001b';
  const CTRL_C = '\u0003';
  const chat = async (script: ScriptStep[], play: (t: ReturnType<typeof keysAndScreen>) => Promise<void>) => {
    const { app, llm } = await start(script, [endlessPlugin]);
    const t = keysAndScreen();
    try {
      const done = runChat(app, t.term);
      await play(t);
      expect(await done).toBe(0);
      return { llm, screen: t.screen() };
    } finally {
      t.term.close();
      await app.stop();
    }
  };

  it.each([['Escape', ESC], ['Ctrl+C', CTRL_C], ['/stop', '/stop\r']])('%s stops it, and the chat goes on', async (_name, key) => {
    const { llm } = await chat([{ toolCalls: [{ name: 'work_long', args: {} }] }, { text: 'Here again.' }], async (t) => {
      await t.shows('> ');
      t.input.write('start\r');
      await t.shows('→ work_long');
      t.input.write(key);
      const at = await t.shows('(stopped)');
      await t.shows('> ', at);
      t.input.write('hello?\r');
      await t.shows('Here again.');
      t.input.write('/exit\r');
    });
    expect(llm.requests).toHaveLength(2);
  });

  it('a line typed meanwhile is sent once the answer is over; Ctrl+C twice, or at the prompt, leaves', async () => {
    const { llm, screen } = await chat([{ toolCalls: [{ name: 'work_long', args: {} }] }, { text: 'Second answer.' }], async (t) => {
      await t.shows('> ');
      t.input.write('first\r');
      await t.shows('→ work_long');
      t.input.write('second\r');
      t.input.write(ESC);
      await t.shows('Second answer.');
      t.input.write(CTRL_C);
    });
    expect(screen).toContain('> second');
    expect(llm.requests[1]?.messages.at(-1)?.parts[0]).toMatchObject({ text: 'second' });
    await chat([{ toolCalls: [{ name: 'work_long', args: {} }] }], async (t) => {
      await t.shows('> ');
      t.input.write('first\r');
      await t.shows('→ work_long');
      t.input.write(CTRL_C);
      t.input.write(CTRL_C);
    });
  });

  it('at a question, Escape gives the request up; what was half typed is not taken for the answer', async () => {
    const { screen, llm } = await chat([{ toolCalls: [{ name: 'run_command', args: { command: 'rm x' } }] }, { text: 'Left it.' }], async (t) => {
      await t.shows('> ');
      t.input.write('clean up\r');
      t.input.write('yes and then');
      const at = await t.shows('[n] no: ');
      await new Promise((r) => setTimeout(r, 30));
      expect(t.screen().slice(at)).not.toContain('yes and then');
      t.input.write(ESC);
      await t.shows('(stopped)');
      await t.shows('> yes and then');
      t.input.write(' stop\r');
      await t.shows('Left it.');
      t.input.write('/exit\r');
    });
    expect(ran).toEqual([]);
    expect(screen).toContain('(stopped)');
    expect(llm.requests[1]?.messages.at(-1)?.parts[0]).toMatchObject({ text: 'yes and then stop' });
  });

  it('something printed while the prompt is open goes above it, and what was being typed stays', async () => {
    const t = keysAndScreen();
    const line = t.term.keyboard.ask('\n> ');
    t.input.write('half a li');
    await t.shows('half a li');
    const at = t.screen().length;
    t.term.out('🔔 Tea is ready');
    await t.shows('> half a li', at);
    expect(t.screen().slice(at)).toBe('\r\u001b[J🔔 Tea is ready\n' + t.screen().slice(at).split('\n')[1]);
    t.input.write('ne\r');
    expect(await line).toBe('half a line');
    t.term.close();
  });
});

describe('agento task', () => {
  it('answers using a built-in tool and exits 0', async () => {
    const { app, llm } = await start([{ toolCalls: [{ name: 'get_current_time', args: {} }] }, { text: 'It is morning.' }]);
    const out: string[] = [];
    try {
      expect(await runTask(app, 'what time is it?', { out: (t) => void out.push(t) })).toBe(0);
      expect(out).toEqual(['It is morning.']);
      const toolResult = llm.requests[1]?.messages.at(-1)?.parts[0];
      expect(toolResult?.type === 'tool_result' && toolResult.content[0]?.type === 'text' && toolResult.content[0].text).toMatch(/^Local : .*\nUTC {3}: \d{4}-/);
      expect(llm.requests[0]?.tools?.map((t) => t.name)).toEqual(['about_myself', 'get_current_time', 'run_command']);
    } finally {
      await app.stop();
    }
  });

  it('exits 1 when the model fails, and when a step needs approval nobody can give', async () => {
    const { app } = await start([{ error: 'auth', message: 'the provider account has no credit or active plan (HTTP 402)' }, { toolCalls: [{ name: 'run_command', args: { command: 'make' } }] }]);
    const out: string[] = [];
    try {
      expect(await runTask(app, 'hi', { out: (t) => void out.push(t) })).toBe(1);
      expect(out[0]).toBe('Failed: the provider account has no credit or active plan (HTTP 402)');
      expect(await runTask(app, 'build it', { out: (t) => void out.push(t) })).toBe(1);
      expect(out[1]).toContain('needs your approval');
      expect(ran).toEqual([]);
    } finally {
      await app.stop();
    }
  });
});

describe('files in a reply', () => {
  it('a terminal cannot show a picture, so task and chat say where the file is', async () => {
    const { app } = await start([{ toolCalls: [{ name: 'make_picture', args: {} }] }, { text: 'Here it is.' }, { toolCalls: [{ name: 'make_picture', args: {} }] }, { text: 'Another one.' }], [picturePlugin]);
    try {
      const out: string[] = [];
      expect(await runTask(app, 'draw something', { out: (t) => void out.push(t) })).toBe(0);
      expect(out[0]).toBe('Here it is.');
      expect(out[1]).toMatch(/^File: image_0\.png \(image\/png, 5 bytes\): \/.+\/med_[a-z0-9]+\.png$/);
      expect(existsSync(out[1]?.split(': ').at(-1) ?? '')).toBe(true);

      const t = terminal(['draw another', '/exit']);
      await runChat(app, t.io);
      const text = t.printed.join('\n');
      expect(text).toMatch(/Another one\.\nFile: image_0\.png \(image\/png, 5 bytes\): \//);
    } finally {
      await app.stop();
    }
  });
});

describe('agento chat', () => {
  it('streams answers, keeps one conversation, and asks before running a gated step', async () => {
    const { app, llm } = await start([
      { text: 'Hello! How can I help?' },
      { text: 'Building now.', toolCalls: [{ name: 'run_command', args: { command: 'make build' } }] },
      { text: 'The build passed.' },
      { toolCalls: [{ name: 'run_command', args: { command: 'rm -rf dist' } }] },
      { text: 'Okay, I left it alone.' },
      { text: 'Fresh start.' },
    ]);
    const t = terminal(['hi', 'build the project', 'y', 'now clean up', 'n', '/bogus', '/new', 'hello again', '/exit']);
    try {
      expect(await runChat(app, t.io)).toBe(0);
      const text = t.printed.join('\n');
      expect(text).toContain('Hello! How can I help?');
      expect(text).toContain('→ run_command {"command":"make build"}');
      expect(text).toContain('The agent wants to run run_command:\n  {"command":"make build"}');
      expect(text).toContain('✓ run_command ran');
      expect(text).toContain('✗ run_command: The user denied this action.');
      expect(text).toContain('The build passed.');
      expect(text).toContain('Okay, I left it alone.');
      expect(text).toContain('Unknown command /bogus');
      expect(ran).toEqual(['make build']);

      const sessions = await app.kernel.services.get(CONVERSATIONS).listSessions({ ownerUserId: 'owner' });
      expect(sessions).toHaveLength(2);
      expect(llm.requests[2]?.messages.filter((m) => m.role === 'user')).toHaveLength(2);
      expect(llm.requests[5]?.messages.filter((m) => m.role === 'user')).toHaveLength(1);
    } finally {
      await app.stop();
    }
  });

  it('shows the alerts that came while no chat was open, and new ones of other conversations', async () => {
    const { app } = await start([{ text: 'Hello.' }], [], [serverFeature({ mode: 'desktop', listen: false, version: '0' }), triggersFeature({ endsWithCaller: true }), notifierFeature()]);
    try {
      const notifier = app.kernel.services.get(NOTIFIER);
      for (const n of [1, 2, 3, 4, 5, 6]) await notifier.notify({ userId: 'owner', source: 'schedule', level: 'info', text: `Reminder ${n}` });
      await notifier.notify({ userId: 'someone', source: 'agent', level: 'info', text: 'Not yours' });
      const t = terminal([]);
      const lines = { next: async () => {
        await notifier.notify({ userId: 'owner', source: 'agent', level: 'warning', text: 'The disk is full' });
        await notifier.notify({ userId: 'someone', source: 'agent', level: 'info', text: 'Not yours either' });
        return { value: undefined, done: true as const };
      } };
      await runChat(app, { ...t.io, lines });
      const text = t.printed.join('\n');
      expect(text).toMatch(/While you were away:\n🔔 .*: Reminder 2\n(?:.*\n){3}🔔 .*: Reminder 6\n {2}\(and 1 older\)/);
      expect(text).toContain('⚠️  The disk is full');
      expect(text).not.toContain('Not yours');
      await expect.poll(async () => (await app.kernel.services.get(NOTIFICATIONS).list({ userId: 'owner', status: 'unread' })).items.map((n) => n.text)).toEqual(['Reminder 1']);
    } finally {
      await app.stop();
    }
  });

  it('says that a reminder needs the agent to keep running, and counts as someone looking', async () => {
    const { app, llm } = await start([{ toolCalls: [{ name: 'schedule_task', args: { task_description: 'Drink water', in_seconds: 3600 } }] }, { text: 'Set.' }], [], [serverFeature({ mode: 'desktop', listen: false, version: '0' }), triggersFeature({ endsWithCaller: true }), notifierFeature()]);
    try {
      const bus = app.kernel.services.get(EVENT_BUS);
      let during: boolean | undefined;
      let id = '';
      const off = bus.subscribeAll((e) => { if (e.type === 'turn.completed') { id = e.sessionId; during = bus.hasAudience(id); } });
      await runChat(app, terminal(['remind me in an hour']).io);
      off();
      expect(JSON.stringify(llm.requests[1]?.messages)).toContain('runs only while this window is open');
      expect([during, bus.hasAudience(id)]).toEqual([true, false]);
    } finally {
      await app.stop();
    }
  });

  it('shows a model failure and keeps going', async () => {
    const { app } = await start([{ error: 'bad_request', message: "no model is configured for 'agent'" }, { text: 'Now it works.' }]);
    const t = terminal(['hi', 'again']);
    try {
      await runChat(app, t.io);
      expect(t.printed.join('\n')).toContain("✗ no model is configured for 'agent'");
      expect(t.printed.join('\n')).toContain('Now it works.');
    } finally {
      await app.stop();
    }
  });
});

describe('session logs, expiry and cleanup in the running app', () => {
  it('writes one redacted log per conversation, expires unanswered approvals, and closing a session is announced', async () => {
    ran.length = 0;
    const llm = new FakeLlm([{ toolCalls: [{ name: 'run_command', args: { command: 'deploy --token hunter2-secret-token' } }] }, { text: 'Nobody approved, so I stopped.' }]);
    const dir = mkdtempSync(join(tmpdir(), 'agento-log-'));
    const { FakeClock } = await import('@oneagento/testkit');
    const clock = new FakeClock(Date.UTC(2026, 0, 1));
    const app = await createApp({
      root: join(dir, '.agento'), mode: 'desktop', env: { MY_TOKEN: 'hunter2-secret-token', AGENTO__ENGINE__APPROVAL_TTL_MINUTES: '1', AGENTO__PROVIDERS: '[{"id":"p","type":"openai","api_key":"${secret:MY_TOKEN}"}]' }, listen: false, logSink: () => undefined, clock,
      features: [authFeature(), fakeLlmFeature(llm), engineFeature({ sessionLogDir: join(dir, 'logs'), housekeepingMs: 10 })], plugins: [shellPlugin],
    });
    await app.start();
    try {
      const { ENGINE, HUB, APPROVALS } = await import('@oneagento/engine');
      const { localOperator } = await import('../src/index.ts');
      const engine = app.kernel.services.get(ENGINE);
      const hub = app.kernel.services.get(HUB);
      const reply = await engine.ask({ surface: 'cli', principal: localOperator(app), content: [{ type: 'text', text: 'deploy it' }] });
      expect(reply.status).toBe('suspended');
      expect(await app.kernel.services.get(APPROVALS).list(localOperator(app))).toHaveLength(1);

      await clock.advance(61_000);
      for (let i = 0; i < 100 && llm.requests.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
      await hub.idle(reply.sessionId);
      expect(ran).toEqual([]);
      expect(llm.requests).toHaveLength(2);

      await hub.submit(reply.sessionId, { t: 'close' });
      await hub.idle(reply.sessionId);
      const { readFileSync } = await import('node:fs');
      const lines = readFileSync(join(dir, 'logs', `${reply.sessionId}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { type: string; seq: number });
      expect(readFileSync(join(dir, 'logs', `${reply.sessionId}.jsonl`), 'utf8')).not.toContain('hunter2-secret-token');
      expect(JSON.stringify(await app.kernel.services.get(CONVERSATIONS).loadMessages(reply.sessionId))).toContain('deploy --token');
      const types = lines.map((l) => l.type);
      expect(types).toContain('approval.requested');
      expect(types).toContain('approval.resolved');
      expect(types.at(-1)).toBe('session.closed');
      expect(types).not.toContain('text.delta');
      expect(lines.map((l) => l.seq)).toEqual(lines.map((_, i) => i + 1));
    } finally {
      await app.stop();
    }
  });
});
