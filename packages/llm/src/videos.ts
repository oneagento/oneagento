import { APICallError } from '@ai-sdk/provider';
import type { ModelEntry, ProviderEntry } from './providers.ts';

/**
 * How a provider makes videos (spec 07 §4.5, ADR 0022). Video generation is a job: submit,
 * poll until done, download. Two shapes are built in:
 * - `openrouter`: OpenRouter's video API (`POST /videos`, poll `polling_url`, download each
 *   `unsigned_urls` entry with the key) — TCAT-081;
 * - `http`: any job API, described by control keys in the model's `params.extra`
 *   (`task_id_field`, `poll_base_url`, `status_field`, `done_values`, `failed_values`,
 *   `output_url_field`, `continue_url`) — TCAT-084.
 * OpenAI's Videos API (Sora) and the Gemini API's Veo preview were shut down in 2026, so
 * TCAT-082/083 have no built-in shape; OpenRouter reaches those model families.
 */
export type VideoApi = { style: 'openrouter' } | { style: 'http' };

/** A picture or video sent with a request: an http(s) address, or bytes. */
export interface VideoMediaInput {
  url?: string;
  data?: Uint8Array;
  mime: string;
}

export interface VideoRequest {
  prompt: string;
  /** Seconds; unset or 0 = the model's default. */
  duration?: number;
  /** `720p`-style or `WIDTHxHEIGHT`; unset = the model entry's `params.size`, else the provider's default. */
  resolution?: string;
  aspectRatio?: string;
  n?: number;
  startImage?: VideoMediaInput;
  endImage?: VideoMediaInput;
  generateAudio?: boolean;
  negativePrompt?: string;
  /** What to do with `sourceVideo`. */
  task?: 'generate' | 'extend' | 'edit' | 'upscale';
  sourceVideo?: VideoMediaInput;
  upscaleFactor?: number;
  signal?: AbortSignal;
}

/** What is stored while a job runs (never a key): enough to poll and download after a restart. */
export interface VideoJob {
  style: 'openrouter' | 'http';
  id: string;
  pollUrl: string;
  /** Set when the provider answered with the video straight away. */
  outputs?: string[];
}

export type VideoPoll =
  | { state: 'running'; status?: string; progress?: number; note?: string }
  | { state: 'done'; outputs: string[] }
  | { state: 'failed'; error: string };

export interface VideoCallArgs {
  api: VideoApi;
  entry: ModelEntry;
  provider: ProviderEntry;
  baseUrl?: string;
  apiKey?: string;
  fetch?: typeof fetch;
}

export interface GeneratedVideo {
  data: Uint8Array;
  mime: string;
}

/** Control keys of the generic shape: they steer the client and are never sent (TCAT-084). */
export const HTTP_CONTROL_KEYS = ['task_id_field', 'poll_base_url', 'status_field', 'done_values', 'failed_values', 'output_url_field', 'continue_url'] as const;
const DONE_VALUES = 'succeed,succeeded,completed,done,success';
const FAILED_VALUES = 'failed,error,cancelled,canceled,rejected';

/** Videos are recognised by their first bytes. */
export function sniffVideoType(b: Uint8Array): string | undefined {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 12 && ascii(4, 8) === 'ftyp') return ascii(8, 12) === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'AVI ') return 'video/x-msvideo';
  return undefined;
}

export const VIDEO_EXTENSIONS: Record<string, string> = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-msvideo': 'avi' };

/** Reads a dot path; numeric parts index lists (`data.videos.0.url`). */
export function getPath(value: unknown, path: string): unknown {
  let cur: unknown = value;
  for (const key of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(key)) cur = cur[Number(key)];
    else if (typeof cur === 'object') cur = (cur as Record<string, unknown>)[key];
    else return undefined;
  }
  return cur;
}

/** The first of the configured path, then the fallbacks, that holds a non-empty value. */
export function tryPaths(value: unknown, configured: unknown, ...fallbacks: string[]): string | undefined {
  for (const path of [typeof configured === 'string' ? configured : '', ...fallbacks].filter(Boolean)) {
    const v = getPath(value, path);
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number') return String(v);
  }
  return undefined;
}

const dataUrl = (input: VideoMediaInput) => input.url ?? `data:${input.mime};base64,${Buffer.from(input.data ?? new Uint8Array()).toString('base64')}`;
const base64 = (input: VideoMediaInput) => Buffer.from(input.data ?? new Uint8Array()).toString('base64');

/** One line, at most 300 characters, never headers (TCAT-081). */
function oneLine(prefix: string, status: number | undefined, message: string): string {
  const line = `${prefix}${status ? ` (HTTP ${status})` : ''}: ${message.replace(/\s+/g, ' ').trim()}`;
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

function errorText(status: number, body: string): string {
  try {
    const json = JSON.parse(body) as { error?: { message?: string } | string; message?: string; detail?: string };
    const msg = typeof json.error === 'string' ? json.error : json.error?.message ?? json.message ?? json.detail;
    if (msg) return String(msg);
  } catch {
    // not JSON
  }
  return body.trim() || `HTTP ${status}`;
}

function label(args: VideoCallArgs): string {
  return args.api.style === 'openrouter' ? 'OpenRouter video generation failed' : `Video generation with '${args.entry.id}' failed`;
}

function headers(args: VideoCallArgs, withKey: boolean): Record<string, string> {
  return { ...(withKey && args.apiKey ? { authorization: `Bearer ${args.apiKey}` } : {}), ...args.provider.headers };
}

/** The key goes only to the provider's own host or its subdomains (OpenRouter answers with regional hosts). */
export function sameProvider(url: string, base: string | undefined): boolean {
  if (!base) return false;
  try {
    const host = new URL(url).hostname;
    const baseHost = new URL(base).hostname;
    return host === baseHost || host.endsWith(`.${baseHost}`);
  } catch {
    return false;
  }
}

function join(base: string | undefined, path: string): string | undefined {
  if (/^https?:\/\//i.test(path)) return path;
  return base ? `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}` : undefined;
}

/** Where jobs are submitted. */
export function videoEndpoint(args: Pick<VideoCallArgs, 'api' | 'entry' | 'baseUrl'>, continuation = false): string | undefined {
  const extra = args.entry.params.extra ?? {};
  if (continuation && typeof extra.continue_url === 'string' && extra.continue_url) return join(args.baseUrl, extra.continue_url);
  if (args.entry.params.endpoint) return join(args.baseUrl, args.entry.params.endpoint);
  return args.api.style === 'openrouter' ? join(args.baseUrl, 'videos') : undefined;
}

async function requestJson(args: VideoCallArgs, url: string, init: { method: 'GET' | 'POST'; body?: unknown; timeoutMs: number; signal?: AbortSignal; withKey: boolean }): Promise<{ status: number; ok: boolean; json: unknown; text: string }> {
  const timeout = AbortSignal.timeout(init.timeoutMs);
  const response = await (args.fetch ?? fetch)(url, {
    method: init.method,
    headers: { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers(args, init.withKey) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    redirect: init.withKey ? 'error' : 'follow',
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = text ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, ok: response.ok, json, text };
}

function sizeFields(resolution: string | undefined): Record<string, string> {
  if (!resolution) return {};
  return /x/i.test(resolution) ? { size: resolution } : { resolution };
}

/** Extra fields fill gaps; they never replace what the call set (TCAT-081/084). */
function withExtra(body: Record<string, unknown>, extra: Record<string, unknown>, skip: readonly string[] = []): Record<string, unknown> {
  for (const [k, v] of Object.entries(extra)) if (!skip.includes(k) && !(k in body)) body[k] = v;
  return body;
}

/** The request body each shape sends; exported for debug capture and tests. */
export function videoRequestBody(args: Pick<VideoCallArgs, 'api' | 'entry'>, request: VideoRequest): { body: Record<string, unknown>; warnings: string[] } {
  const { entry } = args;
  const extra = entry.params.extra ?? {};
  const resolution = request.resolution || entry.params.size;
  const warnings: string[] = [];
  if (args.api.style === 'openrouter') {
    const body: Record<string, unknown> = { model: entry.model, prompt: request.prompt };
    if (request.duration) body.duration = request.duration;
    Object.assign(body, sizeFields(resolution));
    if (request.aspectRatio) body.aspect_ratio = request.aspectRatio;
    const frames = [
      ...(request.startImage ? [{ type: 'image_url', image_url: { url: dataUrl(request.startImage) }, frame_type: 'first_frame' }] : []),
      ...(request.endImage ? [{ type: 'image_url', image_url: { url: dataUrl(request.endImage) }, frame_type: 'last_frame' }] : []),
    ];
    if (frames.length) body.frame_images = frames;
    if (request.generateAudio) body.generate_audio = true;
    if (request.negativePrompt) warnings.push('negative_prompt is not a field of OpenRouter\'s video API, so it was not sent (a model that takes one can get it through params.extra.provider.options)');
    if (request.sourceVideo) {
      body.input_references = [{ type: 'video_url', video_url: { url: dataUrl(request.sourceVideo) } }];
      if (request.task === 'edit') body.task = 'edit';
    }
    if (request.task === 'upscale') {
      body.upscale_factor = request.upscaleFactor ?? 2;
      body.creativity = 0;
    }
    return { body: withExtra(body, extra), warnings };
  }
  // Generic job API (TCAT-084).
  const body: Record<string, unknown> = { model: entry.model, prompt: request.prompt, n: request.n ?? 1 };
  if (request.duration) body.duration = request.duration;
  if (resolution) body.resolution = resolution;
  if (request.aspectRatio) body.aspect_ratio = request.aspectRatio;
  if (request.startImage?.url) body.image_url = request.startImage.url;
  else if (request.startImage) {
    body.image = base64(request.startImage);
    body.image_mime_type = request.startImage.mime;
  }
  if (request.endImage) warnings.push('end_image is not sent to a generic video endpoint; only the start image is');
  if (request.generateAudio) body.generate_audio = true;
  if (request.negativePrompt) body.negative_prompt = request.negativePrompt;
  if (request.sourceVideo && request.task === 'extend') body.source_video = base64(request.sourceVideo);
  return { body: withExtra(body, extra, HTTP_CONTROL_KEYS), warnings };
}

function fail(args: VideoCallArgs, url: string, body: unknown, status: number, text: string): never {
  throw new APICallError({
    message: oneLine(label(args), status, errorText(status, text)), url, requestBodyValues: body, statusCode: status,
    responseBody: text.slice(0, 4000), isRetryable: status === 429 || status >= 500,
  });
}

/** Submits a job (60 s). Failures are thrown as APICallError, so the gateway classifies them. */
export async function submitVideoJob(args: VideoCallArgs, request: VideoRequest): Promise<{ job: VideoJob; requestBody: unknown; warnings: string[] }> {
  const continuation = request.task === 'extend';
  const url = videoEndpoint(args, continuation);
  if (!url) throw new Error(`video model '${args.entry.id}' needs params.endpoint: provider '${args.provider.id}' has no built-in video API`);
  const { body, warnings } = videoRequestBody(args, request);
  let r: Awaited<ReturnType<typeof requestJson>>;
  try {
    r = await requestJson(args, url, { method: 'POST', body, timeoutMs: 60_000, signal: request.signal, withKey: true });
  } catch (err) {
    if (request.signal?.aborted) throw err;
    if (err instanceof Error && err.name === 'TimeoutError') throw new Error(oneLine(label(args), undefined, 'the provider did not accept the job within 60 s; it may still have started it'), { cause: err });
    throw err;
  }
  if (!r.ok) fail(args, url, body, r.status, r.text);
  if (r.json === undefined || typeof r.json !== 'object') throw new Error(oneLine(label(args), r.status, `the answer was not JSON: ${r.text.slice(0, 120)}`));
  const extra = args.entry.params.extra ?? {};
  if (args.api.style === 'openrouter') {
    const data = r.json as { id?: string; polling_url?: string };
    if (!data.id) throw new Error(oneLine(label(args), r.status, 'no job id in the answer'));
    const pollUrl = data.polling_url && sameProvider(data.polling_url, args.baseUrl) ? data.polling_url : `${url.replace(/\/+$/, '')}/${encodeURIComponent(data.id)}`;
    return { job: { style: 'openrouter', id: data.id, pollUrl }, requestBody: body, warnings };
  }
  const id = tryPaths(r.json, extra.task_id_field, 'id', 'data.task_id', 'task_id', 'task.id');
  const output = tryPaths(r.json, extra.output_url_field, 'data.videos.0.url', 'assets.video', 'output.0', 'url', 'video_url', 'result.url');
  // Some endpoints answer with the finished video at once.
  if (!id && output) return { job: { style: 'http', id: '', pollUrl: '', outputs: [output] }, requestBody: body, warnings };
  if (!id) throw new Error(oneLine(label(args), r.status, `could not find a task id in the answer (${r.text.slice(0, 120)}); set params.extra.task_id_field`));
  const pollBase = typeof extra.poll_base_url === 'string' && extra.poll_base_url ? extra.poll_base_url : `${url.replace(/\/+$/, '')}/{task_id}`;
  return { job: { style: 'http', id, pollUrl: join(args.baseUrl, pollBase.replace('{task_id}', encodeURIComponent(id))) ?? '' }, requestBody: body, warnings };
}

const values = (configured: unknown, fallback: string) => new Set((typeof configured === 'string' && configured ? configured : fallback).split(',').map((v) => v.trim().toLowerCase()).filter(Boolean));

/** Asks once how a job is doing (30 s). A failed poll is "still running"; the caller's deadline ends it (TCAT-080). */
export async function pollVideoJob(args: VideoCallArgs, job: VideoJob, signal?: AbortSignal): Promise<VideoPoll> {
  if (job.outputs?.length) return { state: 'done', outputs: job.outputs };
  const withKey = args.api.style === 'openrouter' ? sameProvider(job.pollUrl, args.baseUrl) : true;
  let r: Awaited<ReturnType<typeof requestJson>>;
  try {
    r = await requestJson(args, job.pollUrl, { method: 'GET', timeoutMs: 30_000, signal, withKey });
  } catch (err) {
    if (signal?.aborted) throw err;
    return { state: 'running', note: `could not reach the provider: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!r.ok) {
    // An answer that will not change is not worth waiting out.
    if (r.status === 401 || r.status === 403) return { state: 'failed', error: oneLine(label(args), r.status, errorText(r.status, r.text)) };
    return { state: 'running', note: `the provider answered HTTP ${r.status} when asked how the job is doing` };
  }
  const extra = args.entry.params.extra ?? {};
  if (args.api.style === 'openrouter') {
    const data = (r.json ?? {}) as { status?: string; unsigned_urls?: string[]; error?: unknown; progress?: number };
    const status = String(data.status ?? '').toLowerCase();
    if (status === 'completed') {
      const base = job.pollUrl.replace(/\/+$/, '');
      const urls = (data.unsigned_urls ?? []).filter((u) => typeof u === 'string' && sameProvider(u, args.baseUrl));
      return { state: 'done', outputs: urls.length ? urls : [`${base}/content?index=0`] };
    }
    if (['failed', 'cancelled', 'expired'].includes(status)) {
      const why = typeof data.error === 'string' ? data.error : data.error ? JSON.stringify(data.error) : 'no reason given';
      return { state: 'failed', error: oneLine(label(args), undefined, `the job ended with status '${status}': ${why}`) };
    }
    return { state: 'running', status, ...(typeof data.progress === 'number' ? { progress: data.progress } : {}) };
  }
  const status = (tryPaths(r.json, extra.status_field, 'data.task_status', 'status', 'state') ?? '').toLowerCase();
  if (values(extra.done_values, DONE_VALUES).has(status)) {
    const output = tryPaths(r.json, extra.output_url_field, 'data.videos.0.url', 'assets.video', 'output.0', 'url', 'video_url', 'result.url');
    if (!output) return { state: 'failed', error: oneLine(label(args), undefined, `the job is done but no video address was found in the answer (${r.text.slice(0, 120)}); set params.extra.output_url_field`) };
    return { state: 'done', outputs: [output] };
  }
  if (values(extra.failed_values, FAILED_VALUES).has(status)) return { state: 'failed', error: oneLine(label(args), undefined, `the job ended with status '${status}'`) };
  return { state: 'running', status };
}

/**
 * Downloads one finished video (120 s, at most `maxBytes`). The key is sent only to the
 * provider's own host; a redirect elsewhere (signed storage links) is followed without it.
 */
export async function downloadVideo(args: VideoCallArgs, url: string, opts: { maxBytes: number; signal?: AbortSignal; submitUrl?: string }): Promise<GeneratedVideo> {
  const timeout = AbortSignal.timeout(120_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const doFetch = args.fetch ?? fetch;
  let target = url;
  let withKey = sameProvider(url, args.baseUrl) || (opts.submitUrl !== undefined && sameProvider(url, opts.submitUrl));
  let response: Response | undefined;
  for (let hop = 0; hop < 5; hop++) {
    response = await doFetch(target, { headers: headers(args, withKey), redirect: 'manual', signal });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      target = new URL(location, target).toString();
      withKey = withKey && sameProvider(target, args.baseUrl);
      continue;
    }
    break;
  }
  if (!response) throw new Error('no answer');
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(oneLine(label(args), response.status, `could not download the video: ${errorText(response.status, text)}`));
  }
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > opts.maxBytes) throw new Error(`the video is ${declared} bytes, more than the ${opts.maxBytes} allowed (video_gen_tools.max_video_mb)`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > opts.maxBytes) throw new Error(`the video is larger than the ${opts.maxBytes} bytes allowed (video_gen_tools.max_video_mb)`);
    chunks.push(chunk as Uint8Array);
  }
  const data = new Uint8Array(Buffer.concat(chunks));
  if (data.byteLength === 0) throw new Error(oneLine(label(args), undefined, 'the downloaded video is empty'));
  const type = response.headers.get('content-type')?.split(';')[0]?.trim();
  return { data, mime: sniffVideoType(data) ?? (type?.startsWith('video/') ? type : 'video/mp4') };
}
