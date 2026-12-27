import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Feature } from '@oneagento/config';
import type { Message } from '@oneagento/contracts';
import { ENGINE, engineFeature } from '@oneagento/engine';
import { LLM, registerLlmSchema, toProviderPrompt } from '@oneagento/llm';
import type { Gateway } from '@oneagento/llm';
import { MEDIA, MediaStore } from '@oneagento/store';
import { FakeLlm } from '@oneagento/testkit';
import { audioFeature } from '@oneagento/tools-audio';
import type { SpeechService } from '@oneagento/tools-audio';
import { toolsCoreFeature } from '@oneagento/tools-core';
import { authFeature } from '@oneagento/auth';
import { createApp, localOperator } from '../src/index.ts';

const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0, 1, 2]);

function fakeLlmFeature(llm: FakeLlm): Feature {
  return { name: 'llm', schema: registerLlmSchema, plugin: { name: 'llm', setup: (ctx) => ctx.services.provideValue(LLM, llm as unknown as Gateway) } };
}

describe('a voice message (P7-04, architecture 08 §4)', () => {
  it('reaches the model with its transcript, made once, while the stored message keeps only the attachment', async () => {
    const llm = new FakeLlm([{ text: 'Milk and bread, noted.' }, { text: 'You asked for milk and bread.' }]);
    const heard: string[] = [];
    const speech: SpeechService = {
      transcriptionModel: () => ({ id: 'whisper' }),
      speechModel: () => undefined,
      transcriptionTarget: () => ({ accepts: ['audio/ogg'] }),
      transcribe: async (r) => (heard.push(r.mime), { text: 'Please buy milk and bread.', model: { id: 'whisper' } }),
      speak: async () => {
        throw new Error('no speech model');
      },
    };
    const root = join(mkdtempSync(join(tmpdir(), 'agento-audio-')), '.agento');
    mkdirSync(root, { recursive: true });
    const app = await createApp({
      root, mode: 'desktop', env: {}, listen: false, logSink: () => undefined,
      features: [authFeature(), fakeLlmFeature(llm), engineFeature(), toolsCoreFeature({ baseDir: root }), audioFeature({ speech })],
    });
    expect((await app.start()).failed).toEqual([]);
    try {
      const me = localOperator(app);
      const item = await app.kernel.services.get(MEDIA).put({ data: OGG, filename: 'voice-1.ogg', mime: 'audio/ogg', ownerUserId: me.userId, direction: 'inbound' });
      const engine = app.kernel.services.get(ENGINE);
      const first = await engine.ask({ surface: 'cli', principal: me, content: [MediaStore.part(item)] });
      expect(first.text).toBe('Milk and bread, noted.');
      const sent = llm.requests[0]?.messages.at(-1) as Message;
      expect(sent.parts).toEqual([MediaStore.part(item), { type: 'text', text: "[Transcript of 'voice-1.ogg']\nPlease buy milk and bread." }]);
      // What the provider gets: the attachment line, then the words.
      expect(JSON.stringify(toProviderPrompt([sent]))).toContain("[Transcript of 'voice-1.ogg']\\nPlease buy milk and bread.");

      await engine.ask({ surface: 'cli', principal: me, content: [{ type: 'text', text: 'what did I ask?' }], target: { sessionId: first.sessionId } });
      const again = llm.requests[1]?.messages.find((m) => m.role === 'user' && m.parts.some((p) => p.type === 'media'));
      expect(again?.parts.at(-1)).toEqual({ type: 'text', text: "[Transcript of 'voice-1.ogg']\nPlease buy milk and bread." });
      expect(heard).toEqual(['audio/ogg']);
      expect(await app.kernel.services.get(MEDIA).transcript(item.id)).toBe('Please buy milk and bread.');
    } finally {
      await app.stop();
    }
  });
});
