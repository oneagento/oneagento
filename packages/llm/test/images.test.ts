import { describe, expect, it } from 'vitest';
import { MemorySecretStore, SecretResolver } from '@oneagento/config';
import { LlmError, systemClock } from '@oneagento/contracts';
import { Registry } from '@oneagento/kernel';
import { BUILTIN_PROVIDERS, Gateway, sniffImageType } from '../src/index.ts';
import type { CallRecord, ProviderDescriptor } from '../src/index.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 9]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 7]);
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');

interface Sent { url: string; body: Record<string, unknown>; auth: string | null }

/** A fake provider: answers each POST with the next handler's response. */
function server(handler: (sent: Sent, n: number) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const s = { url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}, auth: new Headers(init?.headers).get('authorization') };
    sent.push(s);
    return handler(s, sent.length);
  }) as typeof fetch;
  return { sent, fetchFn };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const PROVIDERS = [
  { id: 'oa', type: 'openai', api_key: '${secret:KEY}', headers: {} },
  { id: 'or', type: 'openrouter', api_key: '${secret:KEY}', headers: {} },
  { id: 'gm', type: 'gemini', api_key: '${secret:KEY}', headers: {} },
  { id: 'claude', type: 'anthropic', api_key: '${secret:KEY}', headers: {} },
  { id: 'local', type: 'openai-compatible', headers: {} },
  { id: 'ol', type: 'ollama', headers: {} },
];

function setup(fetchFn: typeof fetch, models: Record<string, unknown>[], positions: Record<string, string> = {}, calls: CallRecord[] = []) {
  const providers = new Registry<ProviderDescriptor>('llm-provider');
  for (const d of BUILTIN_PROVIDERS) providers.add(d.type, d, 'test');
  const config: Record<string, unknown> = { providers: PROVIDERS, models: models.map((m) => ({ kind: 'image', params: {}, fallback: [], ...m })), positions };
  return new Gateway({
    config: { get: <T,>(path: string) => config[path] as T }, secrets: new SecretResolver([new MemorySecretStore({ KEY: 'sk-test' })]),
    providers, clock: systemClock, fetch: fetchFn, random: () => 0.5, retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 }, onCall: (r) => calls.push(r),
  });
}

const none = server(() => json({ data: [] })).fetchFn;

describe('image model resolution (spec 05 LLM-040/041)', () => {
  // TST-0658
  it('finds an image model by id, and a missing id finds nothing', () => {
    const gw = setup(none, [{ id: 'chat', provider: 'oa', model: 'gpt-4o', kind: 'chat' }, { id: 'img', provider: 'oa', model: 'gpt-image-1' }]);
    expect(gw.imageModel({ id: 'img' })?.model).toBe('gpt-image-1');
    expect(gw.imageModel({ id: 'nope' })).toBeUndefined();
    expect(() => gw.imageTarget({ id: 'nope' })).toThrow("image model 'nope' is not registered under models:");
    expect(() => gw.imageTarget({ id: 'chat' })).toThrow("model 'chat' is a chat model, not an image model");
  });

  // TST-0659
  it('defaults to positions.image_gen, else the first image model, else none', () => {
    const models = [{ id: 'chat', provider: 'oa', model: 'gpt-4o', kind: 'chat' }, { id: 'a', provider: 'oa', model: 'gpt-image-1' }, { id: 'b', provider: 'or', model: 'x/flux' }];
    expect(setup(none, models).imageModel()?.id).toBe('a');
    expect(setup(none, models, { image_gen: 'b' }).imageModel()?.id).toBe('b');
    const empty = setup(none, [{ id: 'chat', provider: 'oa', model: 'gpt-4o', kind: 'chat' }]);
    expect(empty.imageModel()).toBeUndefined();
    expect(() => empty.imageTarget()).toThrow('no image model is configured');
  });

  // TST-0660
  it('openai uses the OpenAI Images API at its default address', () => {
    const t = setup(none, [{ id: 'img', provider: 'oa', model: 'gpt-image-1' }]).imageTarget();
    expect(t).toMatchObject({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' });
  });

  // TST-0661
  it('a provider without an image API, or without an address, says what the entry needs', () => {
    expect(() => setup(none, [{ id: 'img', provider: 'claude', model: 'x' }]).imageTarget()).toThrow("image model 'img' needs params.endpoint: provider type 'anthropic' has no built-in image API");
    expect(() => setup(none, [{ id: 'img', provider: 'local', model: 'x' }]).imageTarget()).toThrow("image model 'img' (provider 'local', openai-compatible) needs base_url set on the provider, or a full URL in params.endpoint");
  });

  // TST-0662
  it('a model that names its endpoint is generic (http), whatever the provider', () => {
    const t = setup(none, [{ id: 'img', provider: 'claude', model: 'x', params: { endpoint: 'https://img.example/v1/generate' } }]).imageTarget();
    expect(t).toMatchObject({ kind: 'http', apiKey: 'sk-test' });
    expect(setup(none, [{ id: 'img', provider: 'or', model: 'x/flux' }]).imageTarget()).toMatchObject({ kind: 'http', baseUrl: 'https://openrouter.ai/api/v1' });
  });

  // TST-0663
  it('gemini uses the native Gemini client', () => {
    expect(setup(none, [{ id: 'img', provider: 'gm', model: 'gemini-2.5-flash-image' }]).imageTarget()).toMatchObject({ kind: 'sdk', apiKey: 'sk-test' });
  });

  it('reports a broken image model among the configuration problems', () => {
    const gw = setup(none, [{ id: 'chat', provider: 'oa', model: 'gpt-4o', kind: 'chat' }, { id: 'img', provider: 'claude', model: 'x' }]);
    expect(gw.problems()).toEqual([{ path: 'models[img]', message: expect.stringContaining('needs params.endpoint') }]);
  });
});

describe('generating images (spec 07 TCAT-071)', () => {
  // TST-0664
  it('openai: POSTs to /images/generations with size and quality, and reads b64_json', async () => {
    const { sent, fetchFn } = server(() => json({ data: [{ b64_json: b64(PNG) }, { b64_json: b64(JPEG) }] }));
    const calls: CallRecord[] = [];
    const gw = setup(fetchFn, [{ id: 'img', provider: 'oa', model: 'gpt-image-1', params: { size: '1024x1024', quality: 'high' } }], {}, calls);
    const r = await gw.generateImage({ prompt: 'a red fox', n: 2, sessionId: 's1' });
    expect(sent[0]).toEqual({ url: 'https://api.openai.com/v1/images/generations', auth: 'Bearer sk-test', body: { model: 'gpt-image-1', prompt: 'a red fox', n: 2, size: '1024x1024', quality: 'high' } });
    expect(r.images.map((i) => i.mime)).toEqual(['image/png', 'image/jpeg']);
    expect(r.images[0]?.data).toEqual(PNG);
    expect(r.model).toEqual({ id: 'img', provider: 'oa', model: 'gpt-image-1' });
    // The call's own size wins over the entry's.
    await gw.generateImage({ prompt: 'p', n: 1, size: '512x512' });
    expect(sent[1]?.body).toMatchObject({ size: '512x512', quality: 'high' });
    // Debug capture sees the body, never the key.
    expect(calls[0]).toMatchObject({ modelId: 'img', purpose: 'image_gen', sessionId: 's1', requestBody: { prompt: 'a red fox' } });
    expect(JSON.stringify(calls)).not.toContain('sk-test');
  });

  it('openai: a url answer (DALL·E) is fetched', async () => {
    const { sent, fetchFn } = server((s) => (s.url.startsWith('https://files.example') ? new Response(PNG, { headers: { 'content-type': 'image/png' } }) : json({ data: [{ url: 'https://files.example/x.png' }] })));
    const r = await setup(fetchFn, [{ id: 'img', provider: 'oa', model: 'dall-e-3' }]).generateImage({ prompt: 'p', n: 1 });
    expect(sent.map((s) => s.url)).toEqual(['https://api.openai.com/v1/images/generations', 'https://files.example/x.png']);
    expect(r.images[0]).toEqual({ data: PNG, mime: 'image/png' });
  });

  it('ollama: the OpenAI Images API under /v1 of the local server', async () => {
    const { sent, fetchFn } = server(() => json({ data: [{ b64_json: b64(PNG) }] }));
    await setup(fetchFn, [{ id: 'img', provider: 'ol', model: 'x/z-image-turbo' }]).generateImage({ prompt: 'p', n: 1 });
    expect(sent[0]).toMatchObject({ url: 'http://localhost:11434/v1/images/generations', auth: null });
  });

  // TST-0665
  it('gemini: asks generateContent for an IMAGE answer and reads the inline image', async () => {
    const { sent, fetchFn } = server(() => json({ candidates: [{ content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: b64(PNG) } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1290, totalTokenCount: 1293 } }));
    const r = await setup(fetchFn, [{ id: 'img', provider: 'gm', model: 'gemini-2.5-flash-image', params: { extra: { aspect_ratio: '16:9' } } }]).generateImage({ prompt: 'a lighthouse', n: 2 });
    expect(sent[0]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent');
    expect(sent[0]?.body).toMatchObject({ contents: [{ role: 'user', parts: [{ text: 'a lighthouse' }] }], generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '16:9' } } });
    // One image per call: two asked for, two calls.
    expect(sent).toHaveLength(2);
    expect(r.images).toEqual([{ data: PNG, mime: 'image/png' }, { data: PNG, mime: 'image/png' }]);
  });

  // TST-0666
  it('http: POSTs {model, prompt, n} to the endpoint exactly, with the Bearer key, and reads media_type', async () => {
    const { sent, fetchFn } = server(() => json({ data: [{ b64_json: b64(WEBP), media_type: 'image/webp' }] }));
    const gw = setup(fetchFn, [{ id: 'img', provider: 'claude', model: 'vendor/model', params: { endpoint: 'https://img.example/api/v1/images' } }]);
    const r = await gw.generateImage({ prompt: 'p', n: 1 });
    expect(sent[0]).toEqual({ url: 'https://img.example/api/v1/images', auth: 'Bearer sk-test', body: { model: 'vendor/model', prompt: 'p', n: 1 } });
    expect(r.images[0]?.mime).toBe('image/webp');
    // OpenRouter's Images API is the built-in generic one.
    const or = server(() => json({ data: [{ b64_json: b64(PNG) }] }));
    await setup(or.fetchFn, [{ id: 'img', provider: 'or', model: 'black-forest-labs/flux.2-klein-4b' }]).generateImage({ prompt: 'p', n: 1 });
    expect(or.sent[0]?.url).toBe('https://openrouter.ai/api/v1/images');
  });

  // TST-0667
  it('http: sends no size or quality unless set, and merges params.extra', async () => {
    const { sent, fetchFn } = server(() => json({ data: [{ b64_json: b64(PNG) }] }));
    await setup(fetchFn, [{ id: 'img', provider: 'or', model: 'x/flux', params: { extra: { aspect_ratio: '16:9', output_format: 'png' } } }]).generateImage({ prompt: 'p', n: 1 });
    expect(sent[0]?.body).toEqual({ model: 'x/flux', prompt: 'p', n: 1, aspect_ratio: '16:9', output_format: 'png' });
  });

  it("passes the provider's own words back when it refuses a request", async () => {
    const { fetchFn } = server(() => json({ error: { message: "Unsupported parameter: 'size'" } }, 400));
    const err = await setup(fetchFn, [{ id: 'img', provider: 'or', model: 'x/flux' }]).generateImage({ prompt: 'p', n: 1, size: '1x1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).kind).toBe('bad_request');
    expect((err as LlmError).message).toContain("Unsupported parameter: 'size'");
  });

  it('retries a rate limit, but never a timeout (the images may already be paid for)', async () => {
    const busy = server((_s, n) => (n === 1 ? json({ error: { message: 'slow down' } }, 429) : json({ data: [{ b64_json: b64(PNG) }] })));
    const r = await setup(busy.fetchFn, [{ id: 'img', provider: 'oa', model: 'gpt-image-1' }]).generateImage({ prompt: 'p', n: 1 });
    expect(busy.sent).toHaveLength(2);
    expect(r.images).toHaveLength(1);

    let calls = 0;
    const slow = (async (_url: unknown, init?: RequestInit) => {
      calls++;
      return new Promise<Response>((_res, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal?.reason as Error)));
    }) as typeof fetch;
    const err = await setup(slow, [{ id: 'img', provider: 'oa', model: 'gpt-image-1' }]).generateImage({ prompt: 'p', n: 1, timeoutMs: 30 }).catch((e: unknown) => e);
    expect((err as LlmError).message).toBe('the image model did not answer within 0 s');
    expect((err as LlmError).transient).toBe(false);
    expect(calls).toBe(1);
  });

  it('an answer with no images is an error, not an empty success', async () => {
    const { fetchFn } = server(() => json({ data: [] }));
    await expect(setup(fetchFn, [{ id: 'img', provider: 'oa', model: 'gpt-image-1' }]).generateImage({ prompt: 'p', n: 1 })).rejects.toThrow("image model 'img' returned no images");
  });

  it('recognises image formats by their bytes', () => {
    expect(sniffImageType(PNG)).toBe('image/png');
    expect(sniffImageType(JPEG)).toBe('image/jpeg');
    expect(sniffImageType(WEBP)).toBe('image/webp');
    expect(sniffImageType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('image/svg+xml');
    expect(sniffImageType(new Uint8Array([1, 2, 3]))).toBeUndefined();
  });
});
