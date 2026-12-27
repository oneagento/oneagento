import { describe, expect, it } from 'vitest';
import { MemorySecretStore, SecretResolver } from '@oneagento/config';
import { systemClock } from '@oneagento/contracts';
import { Registry } from '@oneagento/kernel';
import { BUILTIN_PROVIDERS, Gateway, normalAudioMime, sniffAudioType } from '../src/index.ts';
import type { CallRecord, ProviderDescriptor } from '../src/index.ts';

const WAV = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 1, 2]);
const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0]);
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0]);

interface Sent { url: string; auth: string | null; json?: Record<string, unknown>; form?: FormData }

function server(handler: (sent: Sent, n: number) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = init?.body;
    const s: Sent = { url, auth: new Headers(init?.headers).get('authorization'), ...(body instanceof FormData ? { form: body } : body ? { json: JSON.parse(String(body)) as Record<string, unknown> } : {}) };
    sent.push(s);
    return handler(s, sent.length);
  }) as typeof fetch;
  return { sent, fetchFn };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const PROVIDERS = [
  { id: 'or', type: 'openrouter', api_key: '${secret:KEY}', headers: {} },
  { id: 'oa', type: 'openai', api_key: '${secret:KEY}', headers: {} },
  { id: 'groq', type: 'groq', api_key: '${secret:KEY}', headers: {} },
  { id: 'claude', type: 'anthropic', api_key: '${secret:KEY}', headers: {} },
  { id: 'local', type: 'ollama', headers: {} },
];

function setup(fetchFn: typeof fetch, models: Record<string, unknown>[], positions: Record<string, string> = {}, calls: CallRecord[] = []) {
  const providers = new Registry<ProviderDescriptor>('llm-provider');
  for (const d of BUILTIN_PROVIDERS) providers.add(d.type, d, 'test');
  const config: Record<string, unknown> = { providers: PROVIDERS, models: models.map((m) => ({ params: {}, fallback: [], ...m })), positions };
  return new Gateway({
    config: { get: <T,>(path: string) => config[path] as T }, secrets: new SecretResolver([new MemorySecretStore({ KEY: 'sk-test' })]),
    providers, clock: systemClock, fetch: fetchFn, random: () => 0.5, retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 }, onCall: (r) => calls.push(r),
  });
}

const none = server(() => json({})).fetchFn;

describe('audio formats', () => {
  it('recognises audio by its first bytes and spells each type one way', () => {
    expect(sniffAudioType(WAV)).toBe('audio/wav');
    expect(sniffAudioType(OGG)).toBe('audio/ogg');
    expect(sniffAudioType(MP3)).toBe('audio/mpeg');
    expect(sniffAudioType(new Uint8Array([0xff, 0xfb, 0x90, 0]))).toBe('audio/mpeg');
    expect(sniffAudioType(new Uint8Array([0xff, 0xf1, 0x50, 0]))).toBe('audio/aac');
    expect(sniffAudioType(new Uint8Array([0x66, 0x4c, 0x61, 0x43]))).toBe('audio/flac');
    expect(sniffAudioType(new Uint8Array([1, 2, 3]))).toBeUndefined();
    expect(normalAudioMime('audio/x-wav')).toBe('audio/wav');
    expect(normalAudioMime('audio/mp3; codecs=x')).toBe('audio/mpeg');
    expect(normalAudioMime('audio/ogg')).toBe('audio/ogg');
  });
});

describe('transcription and speech models (spec 07 §4.6, D23)', () => {
  it('uses positions.transcription / positions.speech, else the first model of each kind', () => {
    const models = [{ id: 'chat', provider: 'or', model: 'x' }, { id: 'w', provider: 'oa', model: 'whisper-1', kind: 'transcription' }, { id: 'g', provider: 'groq', model: 'whisper-large-v3-turbo', kind: 'transcription' }, { id: 't', provider: 'oa', model: 'gpt-4o-mini-tts', kind: 'speech' }];
    expect(setup(none, models).transcriptionModel()?.id).toBe('w');
    expect(setup(none, models, { transcription: 'g' }).transcriptionModel()?.id).toBe('g');
    expect(setup(none, models).speechModel()?.id).toBe('t');
    expect(setup(none, models.slice(0, 1)).speechModel()).toBeUndefined();
    expect(() => setup(none, models.slice(0, 1)).speechTarget()).toThrow('no speech (text-to-speech) model is configured — add one under models: with kind: speech (and set positions.speech)');
    expect(() => setup(none, models).transcriptionTarget({ id: 't' })).toThrow("model 't' is a speech model, not a transcription model");
  });

  it('OpenAI-style providers use the audio API; others need api: chat or params.endpoint; Anthropic cannot hear audio', () => {
    const gw = setup(none, [
      { id: 'w', provider: 'oa', model: 'whisper-1', kind: 'transcription' },
      { id: 'olla', provider: 'local', model: 'whisper', kind: 'transcription' },
      { id: 'omni', provider: 'or', model: 'nvidia/omni:free', kind: 'transcription', params: { api: 'chat' } },
      { id: 'c', provider: 'claude', model: 'claude-x', kind: 'transcription' },
      { id: 'olla-tts', provider: 'local', model: 'kokoro', kind: 'speech' },
      { id: 'kokoro', provider: 'local', model: 'kokoro', kind: 'speech', params: { endpoint: 'http://127.0.0.1:8880/v1/audio/speech' } },
    ]);
    expect(gw.transcriptionTarget({ id: 'w' })).toMatchObject({ via: 'audio', accepts: expect.arrayContaining(['audio/ogg', 'audio/wav']) });
    // Ollama has no audio API, so its models are asked as chat models (wav and mp3 only).
    expect(gw.transcriptionTarget({ id: 'olla' })).toMatchObject({ via: 'chat', accepts: ['audio/wav', 'audio/mpeg'] });
    expect(gw.transcriptionTarget({ id: 'omni' })).toMatchObject({ via: 'chat', accepts: ['audio/wav', 'audio/mpeg'] });
    expect(() => gw.transcriptionTarget({ id: 'c' })).toThrow("transcription model 'c': anthropic models cannot be sent audio");
    expect(() => gw.speechTarget({ id: 'olla-tts' })).toThrow("speech model 'olla-tts' needs params.endpoint: provider type 'ollama' has no built-in speech API");
    expect(gw.speechTarget({ id: 'kokoro' }).entry.id).toBe('kokoro');
    expect(gw.problems([]).map((p) => p.path)).toEqual(['models[c]', 'models[olla-tts]']);
  });

  it('transcribes through /audio/transcriptions as multipart, with the key, language and extra fields', async () => {
    const calls: CallRecord[] = [];
    const { sent, fetchFn } = server(() => json({ text: ' hello there ' }));
    const gw = setup(fetchFn, [{ id: 'w', provider: 'groq', model: 'whisper-large-v3-turbo', kind: 'transcription', params: { language: 'en', extra: { temperature: 0, model: 'not-this' } } }], {}, calls);
    const out = await gw.transcribe({ data: OGG, mime: 'audio/ogg', fileName: 'voice-1.ogg', sessionId: 's1' });
    expect(out).toEqual({ text: 'hello there', model: { id: 'w', provider: 'groq', model: 'whisper-large-v3-turbo' } });
    expect(sent[0]?.url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(sent[0]?.auth).toBe('Bearer sk-test');
    const form = sent[0]?.form;
    expect(form?.get('model')).toBe('whisper-large-v3-turbo');
    expect(form?.get('language')).toBe('en');
    expect(form?.get('temperature')).toBe('0');
    expect(form?.get('response_format')).toBe('json');
    expect((form?.get('file') as File).name).toBe('voice-1.ogg');
    expect((form?.get('file') as File).size).toBe(OGG.byteLength);
    // The debug record names the file, never its bytes.
    expect(calls[0]).toMatchObject({ purpose: 'transcription', sessionId: 's1', requestBody: { file: '[audio/ogg, 8 bytes]', model: 'whisper-large-v3-turbo' } });
  });

  it('refuses a format the model does not take, and retries a 503 but not a 400', async () => {
    const gw = setup(none, [{ id: 'omni', provider: 'or', model: 'm', kind: 'transcription', params: { api: 'chat' } }]);
    await expect(gw.transcribe({ data: OGG, mime: 'audio/ogg' })).rejects.toThrow("transcription model 'omni' cannot take audio/ogg (it takes audio/wav, audio/mpeg); convert the audio first");

    const flaky = server((_s, n) => (n === 1 ? json({ error: { message: 'busy' } }, 503) : json({ text: 'ok' })));
    expect((await setup(flaky.fetchFn, [{ id: 'w', provider: 'oa', model: 'whisper-1', kind: 'transcription' }]).transcribe({ data: WAV, mime: 'audio/wav' })).text).toBe('ok');
    expect(flaky.sent).toHaveLength(2);
    const bad = server(() => json({ error: { message: 'Invalid file format.' } }, 400));
    await expect(setup(bad.fetchFn, [{ id: 'w', provider: 'oa', model: 'whisper-1', kind: 'transcription' }]).transcribe({ data: WAV, mime: 'audio/wav' })).rejects.toThrow('Invalid file format.');
    expect(bad.sent).toHaveLength(1);
  });

  it('transcribes with a chat model that hears audio: the file goes as input_audio and only the answer is kept', async () => {
    const { sent, fetchFn } = server(() => json({ id: 'c1', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'Testing one two.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
    const gw = setup(fetchFn, [{ id: 'omni', provider: 'or', model: 'nvidia/omni:free', kind: 'transcription', params: { api: 'chat' } }]);
    expect((await gw.transcribe({ data: WAV, mime: 'audio/x-wav', language: 'en' })).text).toBe('Testing one two.');
    expect(sent[0]?.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    const msgs = sent[0]?.json?.messages as { role: string; content: unknown }[];
    expect(msgs[0]?.role).toBe('system');
    expect(msgs[1]?.content).toEqual([
      { type: 'text', text: "Transcribe this audio. It is in language 'en'." },
      { type: 'input_audio', input_audio: { data: Buffer.from(WAV).toString('base64'), format: 'wav' } },
    ]);
    expect(sent[0]?.json?.temperature).toBe(0);

    const silent = server(() => json({ id: 'c2', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: '(no speech).' }, finish_reason: 'stop' }] }));
    expect((await setup(silent.fetchFn, [{ id: 'omni', provider: 'or', model: 'm', kind: 'transcription', params: { api: 'chat' } }]).transcribe({ data: WAV, mime: 'audio/wav' })).text).toBe('');
  });

  it('speaks through /audio/speech: format mp3 unless set, voice from the call or the entry, nothing else assumed', async () => {
    const calls: CallRecord[] = [];
    const { sent, fetchFn } = server(() => new Response(MP3, { status: 200, headers: { 'content-type': 'application/octet-stream' } }));
    const gw = setup(fetchFn, [{ id: 't', provider: 'or', model: 'openai/gpt-4o-mini-tts', kind: 'speech', params: { voice: 'alloy', extra: { speed: 1.2, input: 'never' } } }], {}, calls);
    const out = await gw.speak({ text: 'Hello' });
    expect(out.mime).toBe('audio/mpeg');
    expect(out.data).toEqual(MP3);
    expect(sent[0]?.url).toBe('https://openrouter.ai/api/v1/audio/speech');
    expect(sent[0]?.json).toEqual({ model: 'openai/gpt-4o-mini-tts', input: 'Hello', response_format: 'mp3', voice: 'alloy', speed: 1.2 });
    await gw.speak({ text: 'Hi', voice: 'nova', format: 'opus' });
    expect(sent[1]?.json).toMatchObject({ voice: 'nova', response_format: 'opus' });
    expect(calls[0]).toMatchObject({ purpose: 'speech', modelId: 't' });

    // A WAV-only provider: the entry says so.
    const groq = server(() => new Response(WAV, { status: 200, headers: { 'content-type': 'audio/wav' } }));
    const g = await setup(groq.fetchFn, [{ id: 'o', provider: 'groq', model: 'canopylabs/orpheus-v1-english', kind: 'speech', params: { voice: 'troy', format: 'wav' } }]).speak({ text: 'Hey' });
    expect(g.mime).toBe('audio/wav');
    expect(groq.sent[0]?.json).toMatchObject({ response_format: 'wav', voice: 'troy' });
  });

  it('a speech error reads as the provider wrote it; an empty answer is refused', async () => {
    const bad = server(() => json({ error: { message: "voice 'x' is not supported" } }, 400));
    await expect(setup(bad.fetchFn, [{ id: 't', provider: 'oa', model: 'tts', kind: 'speech' }]).speak({ text: 'a', voice: 'x' })).rejects.toThrow("voice 'x' is not supported");
    const empty = server(() => new Response(new Uint8Array(0), { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
    await expect(setup(empty.fetchFn, [{ id: 't', provider: 'oa', model: 'tts', kind: 'speech' }]).speak({ text: 'a' })).rejects.toThrow('the speech model returned no audio');
  });
});
