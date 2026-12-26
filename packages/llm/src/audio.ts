import { APICallError } from '@ai-sdk/provider';
import type { LanguageModelV4 } from '@ai-sdk/provider';
import type { ModelEntry, ProviderEntry } from './providers.ts';

/**
 * Speech-to-text and text-to-speech through configured models (spec 07 §4.6 TCAT-090/091,
 * D23; ADR 0023). Python used Google's keyless endpoints; here the operator names a model:
 *
 * - `openai`: the OpenAI audio API — `POST <base>/audio/transcriptions` (multipart) and
 *   `POST <base>/audio/speech` (JSON in, audio bytes out). OpenAI, OpenRouter, Groq and
 *   OpenAI-compatible servers (whisper.cpp, Speaches, LocalAI, Kokoro) speak it.
 * - `chat` (transcription only): a chat model that can hear audio is sent the file and asked
 *   for the words (Gemini, OpenRouter's audio-input models).
 */
export type AudioApi = { style: 'openai' };

/** Audio formats a speech model can be asked for; `pcm` is left out (headerless, unplayable as a file). */
export const SPEECH_FORMATS = ['mp3', 'wav', 'opus', 'aac', 'flac'] as const;
export type SpeechFormat = (typeof SPEECH_FORMATS)[number];

const MIME_ALIASES: Record<string, string> = {
  'audio/mp3': 'audio/mpeg', 'audio/mpga': 'audio/mpeg', 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav', 'audio/vnd.wave': 'audio/wav',
  'audio/x-m4a': 'audio/mp4', 'audio/m4a': 'audio/mp4', 'audio/x-flac': 'audio/flac', 'audio/x-aiff': 'audio/aiff', 'audio/oga': 'audio/ogg', 'audio/vorbis': 'audio/ogg',
};

/** One spelling per format (`audio/x-wav` → `audio/wav`). */
export function normalAudioMime(mime: string): string {
  const m = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  return MIME_ALIASES[m] ?? m;
}

export const AUDIO_EXTENSIONS: Readonly<Record<string, string>> = {
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/mp4': 'm4a', 'audio/webm': 'webm',
  'audio/aac': 'aac', 'audio/opus': 'opus', 'audio/aiff': 'aiff', 'audio/x-ms-wma': 'wma',
};

const FORMAT_MIME: Record<SpeechFormat, string> = { mp3: 'audio/mpeg', wav: 'audio/wav', opus: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac' };

/** Audio is recognised by its first bytes; servers often send `application/octet-stream`. */
export function sniffAudioType(b: Uint8Array): string | undefined {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
  if (b.length >= 4 && ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (b.length >= 4 && ascii(0, 4) === 'fLaC') return 'audio/flac';
  if (b.length >= 12 && ascii(0, 4) === 'FORM' && /^AIF[FC]$/.test(ascii(8, 12))) return 'audio/aiff';
  if (b.length >= 3 && ascii(0, 3) === 'ID3') return 'audio/mpeg';
  if (b.length >= 12 && ascii(4, 8) === 'ftyp') return 'audio/mp4';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm';
  if (b.length >= 2 && b[0] === 0xff && ((b[1] ?? 0) & 0xf6) === 0xf0) return 'audio/aac'; // ADTS
  if (b.length >= 2 && b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0) return 'audio/mpeg'; // MPEG frame sync
  return undefined;
}

/** What the OpenAI audio API takes (its documented list: flac, mp3, mp4, mpeg, mpga, m4a, ogg, wav, webm). */
export const OPENAI_TRANSCRIBE_TYPES: readonly string[] = ['audio/flac', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/webm'];

export interface TranscribeRequest {
  data: Uint8Array;
  mime: string;
  fileName?: string;
  /** ISO-639-1 code, a hint; unset: the model detects it. */
  language?: string;
  /** Words to expect (names, terms). */
  prompt?: string;
  signal?: AbortSignal;
  /** Default 120 s. */
  timeoutMs?: number;
}

export interface SpeechRequest {
  text: string;
  /** Else the model entry's `params.voice`. */
  voice?: string;
  /** Else the model entry's `params.format`; else mp3. */
  format?: SpeechFormat;
  speed?: number;
  /** How to say it (gpt-4o-mini-tts style models). */
  instructions?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface TranscriptionOutcome {
  text: string;
  requestBody: unknown;
}

export interface SpeechOutcome {
  data: Uint8Array;
  mime: string;
  requestBody: unknown;
}

export interface AudioCallArgs {
  entry: ModelEntry;
  provider: ProviderEntry;
  baseUrl?: string;
  apiKey?: string;
  fetch?: typeof fetch;
}

const MAX_SPEECH_BYTES = 50 * 1024 * 1024;

/** Where a model's requests go: `params.endpoint` (a full URL, or a path under the provider's address) wins. */
export function audioEndpoint(entry: ModelEntry, baseUrl: string | undefined, path: 'audio/transcriptions' | 'audio/speech'): string | undefined {
  const endpoint = entry.params.endpoint;
  if (endpoint && /^https?:\/\//i.test(endpoint)) return endpoint;
  const join = (p: string) => (baseUrl ? `${baseUrl.replace(/\/+$/, '')}/${p.replace(/^\/+/, '')}` : undefined);
  return join(endpoint ?? path);
}

function deadline(request: { signal?: AbortSignal; timeoutMs?: number }): { signal: AbortSignal; timedOut: () => boolean } {
  const timeout = AbortSignal.timeout(request.timeoutMs ?? 120_000);
  return { signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout, timedOut: () => timeout.aborted && !request.signal?.aborted };
}

function errorText(status: number, body: string): string {
  try {
    const json = JSON.parse(body) as { error?: { message?: string } | string; message?: string; detail?: unknown };
    const msg = typeof json.error === 'string' ? json.error : json.error?.message ?? json.message ?? (typeof json.detail === 'string' ? json.detail : json.detail ? JSON.stringify(json.detail) : undefined);
    if (msg) return String(msg).slice(0, 500);
  } catch {
    // not JSON
  }
  return body.trim().slice(0, 300) || `HTTP ${status}`;
}

function fail(url: string, status: number, text: string, body: Record<string, unknown>, headers: Headers): never {
  throw new APICallError({
    message: errorText(status, text), url, requestBodyValues: body, statusCode: status,
    responseHeaders: Object.fromEntries(headers), responseBody: text.slice(0, 4000), isRetryable: status === 429 || status >= 500,
  });
}

const auth = (args: AudioCallArgs) => ({ ...(args.apiKey ? { authorization: `Bearer ${args.apiKey}` } : {}), ...args.provider.headers });

/** Extra request fields from the model entry; they never replace what the call set. */
function extras(entry: ModelEntry, taken: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entry.params.extra ?? {}).filter(([k]) => !(k in taken)));
}

/** TCAT-090 through the OpenAI audio API (multipart). */
export async function transcribeOpenAi(args: AudioCallArgs, request: TranscribeRequest): Promise<TranscriptionOutcome> {
  const url = audioEndpoint(args.entry, args.baseUrl, 'audio/transcriptions');
  if (!url) throw new Error(`model '${args.entry.id}' needs params.endpoint: provider '${args.provider.id}' has no address`);
  const mime = normalAudioMime(request.mime);
  const fileName = request.fileName && /\.[a-z0-9]+$/i.test(request.fileName) ? request.fileName : `audio.${AUDIO_EXTENSIONS[mime] ?? 'wav'}`;
  const fields: Record<string, unknown> = { model: args.entry.model, response_format: 'json', ...(request.language ? { language: request.language } : {}), ...(request.prompt ? { prompt: request.prompt } : {}) };
  const all = { ...fields, ...extras(args.entry, { ...fields, file: true }) };
  const form = new FormData();
  form.append('file', new Blob([request.data as Uint8Array<ArrayBuffer>], { type: mime }), fileName);
  for (const [k, v] of Object.entries(all)) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  const recorded = { ...all, file: `[${mime}, ${request.data.byteLength} bytes]` };
  const { signal, timedOut } = deadline(request);
  try {
    const response = await (args.fetch ?? fetch)(url, { method: 'POST', headers: auth(args), body: form, signal });
    const text = await response.text();
    if (!response.ok) fail(url, response.status, text, recorded, response.headers);
    let out: string;
    try {
      const json = JSON.parse(text) as { text?: unknown };
      if (typeof json.text !== 'string') throw new Error('no text');
      out = json.text;
    } catch {
      // `response_format: text` set in extra, or a server that answers plain text.
      if (/^\s*[{[]/.test(text)) throw new APICallError({ message: `the transcription endpoint answered without a text field: ${text.slice(0, 120)}`, url, requestBodyValues: recorded, statusCode: response.status, responseBody: text.slice(0, 4000), isRetryable: false });
      out = text;
    }
    return { text: out.trim(), requestBody: recorded };
  } catch (err) {
    if (timedOut()) throw new Error(`the transcription model did not answer within ${Math.round((request.timeoutMs ?? 120_000) / 1000)} s`, { cause: err });
    throw err;
  }
}

/** The model's answer when there is nothing to transcribe. */
export const NO_SPEECH = '(no speech)';

const CHAT_INSTRUCTIONS = 'You are a speech-to-text engine. Write down exactly the words spoken in the audio, in the language they are spoken in. '
  + `Reply with the transcript only: no introduction, no description of the audio, no translation. If nothing is spoken, reply with exactly ${NO_SPEECH}`;

/** TCAT-090 through a chat model that can hear audio. */
export async function transcribeWithChat(model: LanguageModelV4, entry: ModelEntry, request: TranscribeRequest): Promise<TranscriptionOutcome> {
  const mime = normalAudioMime(request.mime);
  const ask = ['Transcribe this audio.', request.language ? `It is in language '${request.language}'.` : '', request.prompt ? `Words that may occur: ${request.prompt}` : ''].filter(Boolean).join(' ');
  const recorded = { model: entry.model, system: CHAT_INSTRUCTIONS, user: ask, audio: `[${mime}, ${request.data.byteLength} bytes]` };
  const { signal, timedOut } = deadline(request);
  try {
    const result = await model.doGenerate({
      prompt: [
        { role: 'system', content: CHAT_INSTRUCTIONS },
        { role: 'user', content: [{ type: 'text', text: ask }, { type: 'file', mediaType: mime, data: { type: 'data', data: request.data }, ...(request.fileName ? { filename: request.fileName } : {}) }] },
      ],
      temperature: 0,
      ...(entry.params.max_output_tokens ? { maxOutputTokens: entry.params.max_output_tokens } : {}),
      abortSignal: signal,
    });
    // Reasoning models put their thinking in separate parts; only the answer is the transcript.
    const text = result.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text).join('').trim();
    return { text: text === NO_SPEECH || text.replace(/[.\s]+$/, '') === NO_SPEECH.replace(/[.\s]+$/, '') ? '' : text, requestBody: recorded };
  } catch (err) {
    if (timedOut()) throw new Error(`the transcription model did not answer within ${Math.round((request.timeoutMs ?? 120_000) / 1000)} s`, { cause: err });
    throw err;
  }
}

/** TCAT-091 through the OpenAI audio API: JSON in, audio bytes out. */
export async function speakOpenAi(args: AudioCallArgs, request: SpeechRequest): Promise<SpeechOutcome> {
  const url = audioEndpoint(args.entry, args.baseUrl, 'audio/speech');
  if (!url) throw new Error(`model '${args.entry.id}' needs params.endpoint: provider '${args.provider.id}' has no address`);
  const format: SpeechFormat = request.format ?? (args.entry.params.format as SpeechFormat | undefined) ?? 'mp3';
  const voice = request.voice || args.entry.params.voice;
  // Nothing else is assumed: providers reject fields a model does not take.
  const fields: Record<string, unknown> = {
    model: args.entry.model, input: request.text, response_format: format,
    ...(voice ? { voice } : {}), ...(request.speed !== undefined ? { speed: request.speed } : {}), ...(request.instructions ? { instructions: request.instructions } : {}),
  };
  const body = { ...fields, ...extras(args.entry, fields) };
  const { signal, timedOut } = deadline(request);
  try {
    const response = await (args.fetch ?? fetch)(url, { method: 'POST', headers: { 'content-type': 'application/json', ...auth(args) }, body: JSON.stringify(body), signal });
    if (!response.ok) fail(url, response.status, await response.text(), body, response.headers);
    const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > MAX_SPEECH_BYTES) throw new Error(`the speech model answered with ${declared} bytes, over the ${MAX_SPEECH_BYTES}-byte limit`);
    let data = new Uint8Array(await response.arrayBuffer());
    if (type === 'application/json') {
      // Some servers wrap the audio: {audio|data: base64}.
      const json = JSON.parse(new TextDecoder().decode(data)) as { audio?: unknown; data?: unknown };
      const b64 = typeof json.audio === 'string' ? json.audio : typeof json.data === 'string' ? json.data : undefined;
      if (!b64) throw new APICallError({ message: 'the speech endpoint answered with JSON but no audio', url, requestBodyValues: body, statusCode: response.status, responseBody: new TextDecoder().decode(data.subarray(0, 4000)), isRetryable: false });
      data = new Uint8Array(Buffer.from(b64.replace(/^data:[^,]*,/, ''), 'base64'));
    }
    if (data.byteLength === 0) throw new Error('the speech model returned no audio');
    if (data.byteLength > MAX_SPEECH_BYTES) throw new Error(`the speech model answered with more than ${MAX_SPEECH_BYTES} bytes`);
    const sniffed = sniffAudioType(data);
    const mime = sniffed ?? (type.startsWith('audio/') ? normalAudioMime(type) : FORMAT_MIME[format]);
    return { data, mime, requestBody: body };
  } catch (err) {
    if (timedOut()) throw new Error(`the speech model did not answer within ${Math.round((request.timeoutMs ?? 120_000) / 1000)} s`, { cause: err });
    throw err;
  }
}
