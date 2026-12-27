import { describe, expect, it } from 'vitest';
import { MemorySecretStore, SecretResolver } from '@oneagento/config';
import { systemClock } from '@oneagento/contracts';
import { Registry } from '@oneagento/kernel';
import { BUILTIN_PROVIDERS, Gateway, getPath, sniffVideoType, tryPaths, videoRequestBody } from '../src/index.ts';
import type { CallRecord, ModelEntry, ProviderDescriptor } from '../src/index.ts';

// An MP4 starts with a size and `ftyp`.
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1, 2, 3, 4]);
const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 9, 9]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);

interface Sent { method: string; url: string; body: Record<string, unknown>; auth: string | null; redirect?: RequestInit['redirect'] }

function server(handler: (sent: Sent, n: number) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const s: Sent = { method: init?.method ?? 'GET', url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}, auth: new Headers(init?.headers).get('authorization'), ...(init?.redirect ? { redirect: init.redirect } : {}) };
    sent.push(s);
    return handler(s, sent.length);
  }) as typeof fetch;
  return { sent, fetchFn };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const video = (data: Uint8Array, type = 'video/mp4') => new Response(data, { status: 200, headers: { 'content-type': type } });

const PROVIDERS = [
  { id: 'or', type: 'openrouter', api_key: '${secret:KEY}', headers: {} },
  { id: 'kling', type: 'openai-compatible', base_url: 'https://api.kling.test/v1', api_key: '${secret:KEY}', headers: {} },
  { id: 'oa', type: 'openai', api_key: '${secret:KEY}', headers: {} },
];

function setup(fetchFn: typeof fetch, models: Record<string, unknown>[], positions: Record<string, string> = {}, calls: CallRecord[] = []) {
  const providers = new Registry<ProviderDescriptor>('llm-provider');
  for (const d of BUILTIN_PROVIDERS) providers.add(d.type, d, 'test');
  const config: Record<string, unknown> = { providers: PROVIDERS, models: models.map((m) => ({ kind: 'video', params: {}, fallback: [], ...m })), positions };
  return new Gateway({
    config: { get: <T,>(path: string) => config[path] as T }, secrets: new SecretResolver([new MemorySecretStore({ KEY: 'sk-test' })]),
    providers, clock: systemClock, fetch: fetchFn, random: () => 0.5, retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 }, onCall: (r) => calls.push(r),
  });
}

const none = server(() => json({})).fetchFn;
const entry = (params: ModelEntry['params'] = {}): ModelEntry => ({ id: 'v', provider: 'or', model: 'google/veo-3.1', kind: 'video', params, fallback: [] });

describe('video model resolution (spec 07 §4.5)', () => {
  it('generation uses positions.video_gen, else the first video model; editing and upscaling need their own position', () => {
    const models = [{ id: 'chat', provider: 'or', model: 'x', kind: 'chat' }, { id: 'a', provider: 'or', model: 'google/veo-3.1' }, { id: 'b', provider: 'or', model: 'kling/v2' }];
    expect(setup(none, models).videoModel()?.id).toBe('a');
    expect(setup(none, models, { video_gen: 'b' }).videoModel()?.id).toBe('b');
    expect(setup(none, models).videoModel(undefined, 'video_edit')).toBeUndefined();
    expect(setup(none, models, { video_edit: 'b' }).videoModel(undefined, 'video_edit')?.id).toBe('b');
    expect(() => setup(none, models).videoTarget(undefined, 'video_upscale')).toThrow('no video model is configured — add one under models: with kind: video and set positions.video_upscale');
    expect(() => setup(none, models).videoTarget({ id: 'chat' })).toThrow("model 'chat' is a chat model, not a video model");
  });

  it('OpenRouter is built in; another provider needs params.endpoint, and a model with one is a generic job API', () => {
    const gw = setup(none, [{ id: 'or', provider: 'or', model: 'm' }, { id: 'oa', provider: 'oa', model: 'sora-2' }, { id: 'k', provider: 'kling', model: 'kling-v2', params: { endpoint: 'videos/text2video' } }]);
    expect(gw.videoTarget({ id: 'or' }).api.style).toBe('openrouter');
    expect(() => gw.videoTarget({ id: 'oa' })).toThrow("video model 'oa' needs params.endpoint: provider type 'openai' has no built-in video API (built in: openrouter)");
    expect(gw.videoTarget({ id: 'k' }).api.style).toBe('http');
    expect(gw.problems([]).map((p) => p.path)).toEqual(['models[oa]']);
  });
});

describe('OpenRouter video jobs (TCAT-081)', () => {
  it('sends only the fields a call sets; WxH goes in size, anything else in resolution; extra fills gaps without replacing', () => {
    const e = entry({ extra: { aspect_ratio: '9:16', seed: 7 } });
    const a = videoRequestBody({ api: { style: 'openrouter' }, entry: e }, { prompt: 'a cat', resolution: '1280x720', aspectRatio: '16:9', duration: 8 });
    expect(a.body).toEqual({ model: 'google/veo-3.1', prompt: 'a cat', duration: 8, size: '1280x720', aspect_ratio: '16:9', seed: 7 });
    const b = videoRequestBody({ api: { style: 'openrouter' }, entry: entry() }, { prompt: 'a cat', resolution: '720p' });
    expect(b.body).toEqual({ model: 'google/veo-3.1', prompt: 'a cat', resolution: '720p' });
  });

  it('builds frame_images from start and end pictures, and says negative_prompt is not sent', () => {
    const { body, warnings } = videoRequestBody({ api: { style: 'openrouter' }, entry: entry() }, {
      prompt: 'p', startImage: { data: PNG, mime: 'image/png' }, endImage: { url: 'https://img.test/end.jpg', mime: 'image/*' }, generateAudio: true, negativePrompt: 'blur',
    });
    expect(body.frame_images).toEqual([
      { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from(PNG).toString('base64')}` }, frame_type: 'first_frame' },
      { type: 'image_url', image_url: { url: 'https://img.test/end.jpg' }, frame_type: 'last_frame' },
    ]);
    expect(body.generate_audio).toBe(true);
    expect(body).not.toHaveProperty('negative_prompt');
    expect(warnings[0]).toContain('negative_prompt is not a field of OpenRouter');
  });

  it('edits and upscales send the video as an input reference', () => {
    const src = { data: MP4, mime: 'video/mp4' };
    const edit = videoRequestBody({ api: { style: 'openrouter' }, entry: entry() }, { prompt: 'make it night', task: 'edit', sourceVideo: src }).body;
    expect(edit.task).toBe('edit');
    expect(edit.input_references).toEqual([{ type: 'video_url', video_url: { url: `data:video/mp4;base64,${Buffer.from(MP4).toString('base64')}` } }]);
    const up = videoRequestBody({ api: { style: 'openrouter' }, entry: entry() }, { prompt: '', task: 'upscale', upscaleFactor: 3, sourceVideo: src }).body;
    expect(up).toMatchObject({ upscale_factor: 3, creativity: 0 });
    expect(up).not.toHaveProperty('task');
  });

  it('submits, polls the polling_url on the provider\'s own (regional) host, and downloads each output with the key', async () => {
    const { sent, fetchFn } = server((s) => {
      if (s.method === 'POST') return json({ id: 'job1', polling_url: 'https://eu.openrouter.ai/api/v1/videos/job1', status: 'pending' }, 202);
      if (s.url.endsWith('/videos/job1')) return json({ status: 'completed', unsigned_urls: ['https://eu.openrouter.ai/api/v1/videos/job1/content?index=0'] });
      return video(MP4);
    });
    const calls: CallRecord[] = [];
    const gw = setup(fetchFn, [{ id: 'v', provider: 'or', model: 'google/veo-3.1' }], {}, calls);
    const started = await gw.submitVideo({ prompt: 'a cat' });
    expect(started.job).toEqual({ style: 'openrouter', id: 'job1', pollUrl: 'https://eu.openrouter.ai/api/v1/videos/job1' });
    expect(sent[0]).toMatchObject({ method: 'POST', url: 'https://openrouter.ai/api/v1/videos', auth: 'Bearer sk-test' });
    const poll = await gw.pollVideo('v', started.job);
    expect(poll).toEqual({ state: 'done', outputs: ['https://eu.openrouter.ai/api/v1/videos/job1/content?index=0'] });
    const got = await gw.downloadVideo('v', 'https://eu.openrouter.ai/api/v1/videos/job1/content?index=0', { maxBytes: 1000 });
    expect(got.mime).toBe('video/mp4');
    expect(sent.map((s) => s.auth)).toEqual(['Bearer sk-test', 'Bearer sk-test', 'Bearer sk-test']);
    expect(calls[0]).toMatchObject({ purpose: 'video_gen', modelId: 'v' });
  });

  it('never sends the key to a polling_url on another host, and polls its own address instead', async () => {
    const { fetchFn } = server(() => json({ id: 'j', polling_url: 'https://evil.test/steal' }));
    const gw = setup(fetchFn, [{ id: 'v', provider: 'or', model: 'm' }]);
    expect((await gw.submitVideo({ prompt: 'p' })).job.pollUrl).toBe('https://openrouter.ai/api/v1/videos/j');
  });

  it('a failed poll answer keeps polling; a job that failed or expired ends with one short line', async () => {
    let answer: Response = json({ error: 'busy' }, 503);
    const gw = setup(server(() => answer).fetchFn, [{ id: 'v', provider: 'or', model: 'm' }]);
    const job = { style: 'openrouter' as const, id: 'j', pollUrl: 'https://openrouter.ai/api/v1/videos/j' };
    expect(await gw.pollVideo('v', job)).toMatchObject({ state: 'running', note: 'the provider answered HTTP 503 when asked how the job is doing' });
    answer = json({ status: 'in_progress', progress: 40 });
    expect(await gw.pollVideo('v', job)).toEqual({ state: 'running', status: 'in_progress', progress: 40 });
    answer = json({ status: 'failed', error: 'content policy: '.repeat(40) });
    const failed = await gw.pollVideo('v', job);
    expect(failed.state).toBe('failed');
    if (failed.state === 'failed') {
      expect(failed.error.startsWith("OpenRouter video generation failed: the job ended with status 'failed': content policy")).toBe(true);
      expect(failed.error.length).toBeLessThanOrEqual(300);
    }
    answer = json({ error: { message: 'bad key' } }, 401);
    expect(await gw.pollVideo('v', job)).toEqual({ state: 'failed', error: 'OpenRouter video generation failed (HTTP 401): bad key' });
  });

  it('submit errors carry the provider\'s words; rate limits are retried, a refusal is not', async () => {
    let n = 0;
    const gw = setup(server(() => (++n === 1 ? json({ error: { message: 'slow down' } }, 429) : json({ id: 'j' }))).fetchFn, [{ id: 'v', provider: 'or', model: 'm' }]);
    expect((await gw.submitVideo({ prompt: 'p' })).job.id).toBe('j');
    expect(n).toBe(2);
    const refused = setup(server(() => json({ error: { message: 'duration 30 is not supported' } }, 400)).fetchFn, [{ id: 'v', provider: 'or', model: 'm' }]);
    await expect(refused.submitVideo({ prompt: 'p', duration: 30 })).rejects.toThrow('OpenRouter video generation failed (HTTP 400): duration 30 is not supported');
  });

  it('a redirect to storage is followed without the key, and a video over the size limit is refused', async () => {
    const { sent, fetchFn } = server((s) => {
      if (s.url.includes('openrouter.ai')) return new Response(null, { status: 302, headers: { location: 'https://storage.test/v.mp4?sig=x' } });
      return video(MP4);
    });
    const gw = setup(fetchFn, [{ id: 'v', provider: 'or', model: 'm' }]);
    expect((await gw.downloadVideo('v', 'https://openrouter.ai/api/v1/videos/j/content?index=0', { maxBytes: 1000 })).data).toEqual(MP4);
    expect(sent.map((s) => [new URL(s.url).host, s.auth])).toEqual([['openrouter.ai', 'Bearer sk-test'], ['storage.test', null]]);
    await expect(gw.downloadVideo('v', 'https://storage.test/v.mp4', { maxBytes: 4 })).rejects.toThrow('larger than the 4 bytes allowed');
  });
});

describe('generic video job APIs (TCAT-084)', () => {
  const models = [{ id: 'k', provider: 'kling', model: 'kling-v2', params: { endpoint: 'videos/text2video', size: '1280x720', extra: { cfg_scale: 0.5, task_id_field: 'data.job', status_field: 'data.phase', done_values: 'FINISHED', output_url_field: 'data.result.0.url' } } }];

  it('sends {model, prompt, n, duration?, resolution, ...extra} without the control keys; a start picture goes as base64', () => {
    const e: ModelEntry = { id: 'k', provider: 'kling', model: 'kling-v2', kind: 'video', params: models[0]?.params ?? {}, fallback: [] };
    const { body } = videoRequestBody({ api: { style: 'http' }, entry: e }, { prompt: 'p', duration: 5, startImage: { data: PNG, mime: 'image/png' }, negativePrompt: 'blur' });
    expect(body).toEqual({ model: 'kling-v2', prompt: 'p', n: 1, duration: 5, resolution: '1280x720', image: Buffer.from(PNG).toString('base64'), image_mime_type: 'image/png', negative_prompt: 'blur', cfg_scale: 0.5 });
  });

  it('finds the task id, status and output through the configured paths; the key goes only to the provider\'s host', async () => {
    let phase = 'RUNNING';
    const { sent, fetchFn } = server((s) => {
      if (s.method === 'POST') return json({ data: { job: 'abc' } });
      if (s.url.endsWith('/abc')) return json({ data: { phase, result: [{ url: 'https://cdn.test/out.webm' }] } });
      return video(WEBM, 'application/octet-stream');
    });
    const gw = setup(fetchFn, models);
    const { job } = await gw.submitVideo({ prompt: 'p' });
    expect(job).toEqual({ style: 'http', id: 'abc', pollUrl: 'https://api.kling.test/v1/videos/text2video/abc' });
    expect(await gw.pollVideo('k', job)).toEqual({ state: 'running', status: 'running' });
    phase = 'FINISHED';
    expect(await gw.pollVideo('k', job)).toEqual({ state: 'done', outputs: ['https://cdn.test/out.webm'] });
    expect((await gw.downloadVideo('k', 'https://cdn.test/out.webm', { maxBytes: 100 })).mime).toBe('video/webm');
    expect(sent.at(-1)?.auth).toBeNull();
  });

  it('failed values end the job; an answer that already holds the video needs no polling', async () => {
    const gw = setup(server((s) => (s.method === 'POST' ? json({ video_url: 'https://cdn.test/now.mp4' }) : json({ status: 'Rejected' }))).fetchFn, [{ id: 'g', provider: 'kling', model: 'm', params: { endpoint: 'https://gen.test/make' } }]);
    const { job } = await gw.submitVideo({ prompt: 'p' });
    expect(job.outputs).toEqual(['https://cdn.test/now.mp4']);
    expect(await gw.pollVideo('g', job)).toEqual({ state: 'done', outputs: ['https://cdn.test/now.mp4'] });
    expect(await gw.pollVideo('g', { style: 'http', id: 'x', pollUrl: 'https://gen.test/make/x' })).toEqual({ state: 'failed', error: "Video generation with 'g' failed: the job ended with status 'rejected'" });
  });

  it('a continuation goes to continue_url and carries the video when there is no frame; a missing task id names the setting', async () => {
    const { sent, fetchFn } = server((s) => (s.url.endsWith('/extend') ? json({ id: 'e1' }) : json({ nothing: true })));
    const gw = setup(fetchFn, [{ id: 'g', provider: 'kling', model: 'm', params: { endpoint: 'make', extra: { continue_url: 'extend' } } }]);
    await gw.submitVideo({ prompt: 'more', task: 'extend', sourceVideo: { data: MP4, mime: 'video/mp4' } });
    expect(sent[0]?.url).toBe('https://api.kling.test/v1/extend');
    expect(sent[0]?.body.source_video).toBe(Buffer.from(MP4).toString('base64'));
    await expect(gw.submitVideo({ prompt: 'p' })).rejects.toThrow('could not find a task id in the answer ({"nothing":true}); set params.extra.task_id_field');
  });
});

describe('helpers', () => {
  it('recognises videos by their first bytes', () => {
    expect(sniffVideoType(MP4)).toBe('video/mp4');
    expect(sniffVideoType(new Uint8Array([0, 0, 0, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]))).toBe('video/quicktime');
    expect(sniffVideoType(WEBM)).toBe('video/webm');
    expect(sniffVideoType(PNG)).toBeUndefined();
  });

  it('dot paths index lists, and the first path holding a value wins', () => {
    const v = { data: { videos: [{ url: 'u' }] }, status: 'done' };
    expect(getPath(v, 'data.videos.0.url')).toBe('u');
    expect(tryPaths(v, '', 'id', 'data.videos.0.url')).toBe('u');
    expect(tryPaths(v, 'status', 'id')).toBe('done');
  });
});
