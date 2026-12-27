import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Feature } from '@oneagento/config';
import type { EngineEvent, Message } from '@oneagento/contracts';
import { EVENT_BUS, engineFeature } from '@oneagento/engine';
import { LLM, registerLlmSchema } from '@oneagento/llm';
import type { Gateway } from '@oneagento/llm';
import { CONVERSATIONS } from '@oneagento/store';
import { FakeLlm } from '@oneagento/testkit';
import { toolsCoreFeature } from '@oneagento/tools-core';
import { videoGenFeature } from '@oneagento/tools-videogen';
import type { VideoMaker } from '@oneagento/tools-videogen';
import { authFeature } from '@oneagento/auth';
import { createApp, runChat, runTask } from '../src/index.ts';

const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1, 2, 3, 4]);

function fakeLlmFeature(llm: FakeLlm): Feature {
  return { name: 'llm', schema: registerLlmSchema, plugin: { name: 'llm', setup: (ctx) => ctx.services.provideValue(LLM, llm as unknown as Gateway) } };
}

async function until(check: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function boot() {
  const llm = new FakeLlm([
    { toolCalls: [{ name: 'generate_video', args: { prompt: 'a cat surfing' }, callId: 'v1' }] },
    { text: 'Your video is on its way.' },
    { text: 'Here is your cat surfing.' },
  ]);
  const state = { polls: 0 };
  const maker: VideoMaker = {
    model: () => ({ id: 'kling' }),
    style: () => 'http',
    submit: async () => ({ job: { style: 'http', id: 'k1', pollUrl: 'https://gen.test/k1' }, model: { id: 'kling', provider: 'k', model: 'kling-v2' }, warnings: [] }),
    poll: async () => (++state.polls < 2 ? { state: 'running', status: 'processing' } : { state: 'done', outputs: ['https://cdn.test/k1.mp4'] }),
    download: async () => ({ data: MP4, mime: 'video/mp4' }),
  };
  const root = join(mkdtempSync(join(tmpdir(), 'agento-video-')), '.agento');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'agento.yaml'), 'video_gen_tools: { poll_interval_seconds: 1 }\n');
  const app = await createApp({
    root, mode: 'desktop', env: {}, listen: false, logSink: () => undefined,
    features: [authFeature(), fakeLlmFeature(llm), engineFeature(), toolsCoreFeature({ baseDir: root }), videoGenFeature({ maker, tickMs: 50 })],
  });
  expect((await app.start()).failed).toEqual([]);
  return { app, llm, state };
}

describe('a video made in the background (P7-03, architecture 04 §7)', () => {
  it('the agent answers at once; the finished video patches the call, reaches the person, and the agent is told in a new turn', async () => {
    const { app, llm, state } = await boot();
    const events: EngineEvent[] = [];
    app.kernel.services.get(EVENT_BUS).subscribeAll((e) => void events.push(e));
    try {
      const out: string[] = [];
      // `agento task` prints the first answer, waits for the video, then prints the follow-up and the file.
      expect(await runTask(app, 'make me a video of a cat surfing', { out: (t) => void out.push(t) })).toBe(0);
      expect(out.slice(0, 3)).toEqual(['Your video is on its way.', '(waiting for generate_video to finish…)', 'Here is your cat surfing.']);
      expect(out[3]).toMatch(/^File: video_0\.mp4 \(video\/mp4, 16 bytes\): .*\.mp4$/);
      // The first turn ended before the video was collected: it did not wait.
      const order = events.map((e) => e.type);
      expect(order.indexOf('turn.completed')).toBeLessThan(order.indexOf('tool.resumed'));
      await until(() => llm.requests.length === 3).catch((err: unknown) => {
        throw new Error(`stalled: polls=${state.polls} requests=${llm.requests.length} events=${events.map((e) => e.type).join(',')}`, { cause: err });
      });
      await until(() => events.some((e) => e.type === 'turn.completed' && e.payload.text === 'Here is your cat surfing.'));
      expect(state.polls).toBe(2);
      const last = llm.requests[2]?.messages ?? [];
      const notice = last.at(-1) as Message;
      expect(notice.role).toBe('system_event');
      expect(notice.parts[0]).toMatchObject({ type: 'text', text: expect.stringMatching(/^The earlier generate_video call has finished\.\nMade 1 video with kling; the user has been sent it\.\nSaved to:\n.*gen_\d{8}_\d{6}_video_0\.mp4$/) });
      // The call's own result was patched in place: no made-up message pair.
      const toolMessage = last.find((m) => m.role === 'tool');
      expect(toolMessage?.parts[0]).toMatchObject({ type: 'tool_result', callId: 'v1', status: 'ok' });
      expect(last.map((m) => m.role)).toEqual(['system_prompt', 'user', 'assistant', 'tool', 'assistant', 'system_event']);
      const resumed = events.find((e) => e.type === 'tool.resumed');
      expect(resumed?.payload).toMatchObject({ callId: 'v1', name: 'generate_video', status: 'ok' });
      expect((resumed?.payload as { content: { type: string; mime?: string }[] }).content.some((p) => p.type === 'media' && p.mime === 'video/mp4')).toBe(true);
      const [session] = await app.kernel.services.get(CONVERSATIONS).listSessions({});
      await until(async () => (await app.kernel.services.get(CONVERSATIONS).getSession(session?.id ?? ''))?.state === 'idle');
    } finally {
      await app.stop();
    }
  }, 20_000);

  it('agento chat shows the follow-up and lists the video file when it arrives, without waiting for the next message', async () => {
    const { app } = await boot();
    const printed: string[] = [];
    let release: () => void = () => undefined;
    const fileShown = new Promise<void>((r) => (release = r));
    const typed = ['make me a video of a cat surfing'];
    const io = {
      out: (t: string) => {
        printed.push(t);
        if (t.startsWith('File: video_0.mp4')) release();
      },
      write: (t: string) => void printed.push(t),
      lines: {
        // After the one message, the person types nothing more until the file has been listed.
        next: async () => (typed.length ? { value: typed.shift() as string, done: false as const } : (await fileShown, { value: undefined, done: true as const })),
      },
    };
    try {
      const done = runChat(app, io);
      await Promise.race([fileShown, new Promise((_, reject) => setTimeout(() => reject(new Error(`no file line: ${JSON.stringify(printed)}`)), 8000))]);
      expect(await done).toBe(0);
      const all = printed.join('');
      expect(all.indexOf('Your video is on its way.')).toBeLessThan(all.indexOf('Here is your cat surfing.'));
      expect(printed.filter((l) => l.startsWith('File: video_0.mp4'))).toHaveLength(1);
    } finally {
      await app.stop();
    }
  }, 20_000);
});
