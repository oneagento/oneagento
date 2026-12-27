import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { describe, expect, it } from 'vitest';
import { MemorySecretStore, SecretResolver } from '@oneagento/config';
import type { Message } from '@oneagento/contracts';
import { Registry } from '@oneagento/kernel';
import { FakeClock, assistantMessage, userMessage } from '@oneagento/testkit';
import { Gateway, canSeeImages, toProviderPrompt, visibleImages } from '../src/index.ts';
import type { ProviderDescriptor } from '../src/index.ts';

const PIXELS = new Uint8Array([137, 80, 78, 71]);
const image = (id: string, extra: Record<string, unknown> = {}) => ({ type: 'media' as const, mediaId: id, mime: 'image/png', kind: 'image' as const, filename: `${id}.png`, ...extra });

const sent = (id: string) => userMessage('what is this?', { parts: [{ type: 'text', text: 'what is this?' }, image(id)] });
const readResult = (callId: string, id: string, inline = true): Message[] => [
  assistantMessage([{ type: 'tool_call', callId, name: 'read_image', args: { file_path: `${id}.png` } }]),
  {
    id: `tool-${callId}`, sessionId: 's', seq: 0, role: 'tool', author: { kind: 'engine' }, meta: {}, createdAt: 0,
    parts: [{ type: 'tool_result', callId, name: 'read_image', status: 'ok', content: [{ type: 'text', text: `[Image: ${id}.png]` }, image(id, { inline, deliver: false })] }],
  },
];

describe('which models can see images', () => {
  it('guesses from the model name, and an explicit vision setting wins', () => {
    expect(canSeeImages({ kind: 'chat', model: 'gpt-4o-mini' })).toBe(true);
    expect(canSeeImages({ kind: 'chat', model: 'anthropic/claude-sonnet-4.5' })).toBe(true);
    expect(canSeeImages({ kind: 'chat', model: 'google/gemini-2.5-flash' })).toBe(true);
    expect(canSeeImages({ kind: 'chat', model: 'qwen2.5-vl:7b' })).toBe(true);
    expect(canSeeImages({ kind: 'chat', model: 'llama3.1:8b' })).toBe(false);
    expect(canSeeImages({ kind: 'chat', model: 'deepseek-chat' })).toBe(false);
    expect(canSeeImages({ kind: 'chat', model: 'llama3.1:8b', vision: true })).toBe(true);
    expect(canSeeImages({ kind: 'chat', model: 'gpt-4o', vision: false })).toBe(false);
    expect(canSeeImages({ kind: 'embedding', model: 'gpt-4o' })).toBe(false);
  });
});

describe('images in the prompt', () => {
  it('shows a picture someone sent next to their words, and keeps the line naming it', () => {
    const [m] = toProviderPrompt([sent('med_a')], { bytes: new Map([['med_a', PIXELS]]) });
    expect(m).toMatchObject({ role: 'user', content: [{ type: 'text' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: PIXELS }, filename: 'med_a.png' }] });
    expect(JSON.stringify(m)).toContain('id=med_a');
  });

  it('without loaded bytes (a model that cannot see), images stay text only', () => {
    const prompt = toProviderPrompt([sent('med_a'), ...readResult('c1', 'med_b')]);
    expect(JSON.stringify(prompt)).not.toContain('"type":"file"');
    expect(prompt).toHaveLength(3);
  });

  it('puts the image a tool returned in an engine-tagged message right after the tool result', () => {
    const prompt = toProviderPrompt(readResult('c1', 'med_b'), { bytes: new Map([['med_b', PIXELS]]) });
    expect(prompt.map((m) => m.role)).toEqual(['assistant', 'tool', 'user']);
    const tool = prompt[1] as Extract<(typeof prompt)[number], { role: 'tool' }>;
    // The tool result itself stays text: most providers accept nothing else there.
    expect(tool.content[0]).toMatchObject({ type: 'tool-result', output: { type: 'text' } });
    const follow = prompt[2] as Extract<(typeof prompt)[number], { role: 'user' }>;
    expect(follow.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('<engine-event kind="tool_images">') });
    expect(follow.content[0]).toMatchObject({ text: expect.stringContaining('read_image (call c1)') });
    expect(follow.content[1]).toMatchObject({ type: 'file', mediaType: 'image/png' });
  });

  it('a tool image not marked inline (a file the tool only refers to) is never shown', () => {
    const prompt = toProviderPrompt(readResult('c1', 'med_b', false), { bytes: new Map([['med_b', PIXELS]]) });
    expect(prompt.map((m) => m.role)).toEqual(['assistant', 'tool']);
  });

  it('only the newest images are shown, newest first in the count', () => {
    const history = [sent('med_1'), ...readResult('c1', 'med_2'), sent('med_3')];
    expect(visibleImages(history, 2)).toEqual(['med_3', 'med_2']);
    expect(visibleImages(history, 0)).toEqual([]);
    expect(visibleImages(readResult('c1', 'med_x', false), 5)).toEqual([]);
  });
});

describe('Gateway: images reach vision models only', () => {
  function setup(model: string, opts: { vision?: boolean; maxImages?: number } = {}) {
    const calls: LanguageModelV4CallOptions[] = [];
    const fake = {
      specificationVersion: 'v4', provider: 'fake', modelId: model, supportedUrls: {},
      doGenerate: async () => { throw new Error('not used'); },
      doStream: async (options: LanguageModelV4CallOptions) => {
        calls.push(options);
        const parts: LanguageModelV4StreamPart[] = [{ type: 'text-delta', id: 't', delta: 'a cat' }, { type: 'finish', usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } }, finishReason: { unified: 'stop', raw: 'stop' } }];
        return { request: { body: { text: 'word '.repeat(1000), image: `data:image/png;base64,${'A'.repeat(50)}`, raw: 'B'.repeat(5000) } }, stream: new ReadableStream<LanguageModelV4StreamPart>({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } }) };
      },
    } as unknown as LanguageModelV4;
    const providers = new Registry<ProviderDescriptor>('llm-provider');
    providers.add('fake', { type: 'fake', requiresApiKey: false, createChatModel: () => fake }, 'test');
    const config: Record<string, unknown> = {
      providers: [{ id: 'p', type: 'fake', headers: {} }],
      models: [{ id: 'm', provider: 'p', model, kind: 'chat', params: {}, fallback: [], ...(opts.vision === undefined ? {} : { vision: opts.vision }) }],
      positions: {}, 'llm.max_images': opts.maxImages ?? 4,
    };
    const loaded: string[] = [];
    const bodies: unknown[] = [];
    const gateway = new Gateway({
      onCall: (r) => bodies.push(r.requestBody),
      config: { get: <T,>(path: string) => config[path] as T }, secrets: new SecretResolver([new MemorySecretStore({})]), providers, clock: new FakeClock(0),
      media: async (id) => {
        loaded.push(id);
        return id === 'med_gone' ? undefined : PIXELS;
      },
    });
    return { gateway, calls, loaded, bodies };
  }

  it('loads and sends the pixels to a model that can see', async () => {
    const { gateway, calls, loaded, bodies } = setup('gpt-4o');
    await gateway.generate({ model: { id: 'm' }, messages: [sent('med_a')] });
    expect(loaded).toEqual(['med_a']);
    expect(JSON.stringify(calls[0]?.prompt)).toContain('"type":"file"');
    // What is kept for debugging has all the text and none of the pictures.
    expect(bodies).toEqual([{ text: 'word '.repeat(1000), image: '[72 chars]', raw: '[5000 chars]' }]);
  });

  it('never loads images for a text-only model, or when max_images is 0', async () => {
    const blind = setup('llama3.1:8b');
    await blind.gateway.generate({ model: { id: 'm' }, messages: [sent('med_a')] });
    expect(blind.loaded).toEqual([]);
    expect(JSON.stringify(blind.calls[0]?.prompt)).not.toContain('"type":"file"');
    const off = setup('gpt-4o', { maxImages: 0 });
    await off.gateway.generate({ model: { id: 'm' }, messages: [sent('med_a')] });
    expect(off.loaded).toEqual([]);
  });

  it('an image whose file is no longer stored stays a text line', async () => {
    const { gateway, calls } = setup('gpt-4o');
    await gateway.generate({ model: { id: 'm' }, messages: [sent('med_gone')] });
    expect(JSON.stringify(calls[0]?.prompt)).not.toContain('"type":"file"');
    expect(JSON.stringify(calls[0]?.prompt)).toContain('id=med_gone');
  });
});
