import { APICallError } from '@ai-sdk/provider';
import type { ImageModelV4 } from '@ai-sdk/provider';
import type { CreateModelArgs, ModelEntry, ProviderEntry } from './providers.ts';

/**
 * How a provider makes images (spec 05 LLM-041, spec 07 TCAT-070/071, ADR 0021):
 * - `openai`: the OpenAI Images API, `POST <base>/images/generations` (OpenAI, Ollama, xAI and
 *   other OpenAI-compatible servers);
 * - `http`: a plain JSON POST of `{model, prompt, n, ...extra}` to one address, answered with
 *   `{data:[{b64_json, media_type?}]}` (OpenRouter's `/images`, and any endpoint a model entry
 *   names with `params.endpoint`);
 * - `sdk`: an AI SDK image model (Gemini/Imagen, Bedrock).
 */
export type ImageApi =
  | { style: 'openai' }
  | { style: 'http'; path: string }
  | { style: 'sdk'; optionsKey: string; create(args: CreateModelArgs): ImageModelV4; /** Takes `quality` as a provider option (Bedrock). */ quality?: boolean };

export interface ImageRequest {
  prompt: string;
  n: number;
  /** e.g. 1024x1024; else the model entry's `params.size`; else the provider's default. */
  size?: string;
  /** e.g. high, standard; else the model entry's `params.quality`; else the provider's default. */
  quality?: string;
  signal?: AbortSignal;
  /** Default 120 s (TCAT-071). */
  timeoutMs?: number;
}

export interface GeneratedImage {
  data: Uint8Array;
  mime: string;
}

export interface ImageCallArgs {
  api: ImageApi;
  entry: ModelEntry;
  provider: ProviderEntry;
  /** The provider's API root (already defaulted and normalised); unused by `sdk`. */
  baseUrl?: string;
  apiKey?: string;
  fetch?: typeof fetch;
}

/** What one call sent, for debug capture (never headers or keys). */
export interface ImageCallOutcome {
  images: GeneratedImage[];
  requestBody: unknown;
  warnings: string[];
}

/** Images are recognised by their first bytes; providers often say PNG for every format. */
export function sniffImageType(data: Uint8Array): string | undefined {
  const b = data;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70 && /^(avif|avis)$/.test(String.fromCharCode(b[8] ?? 0, b[9] ?? 0, b[10] ?? 0, b[11] ?? 0))) return 'image/avif';
  const head = new TextDecoder().decode(b.subarray(0, 256)).trimStart();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return undefined;
}

const MAX_DOWNLOAD = 50 * 1024 * 1024;

/** Where a model's images are made: `params.endpoint` (a full URL, or a path under the provider's address) wins. */
export function imageEndpoint(api: ImageApi, entry: ModelEntry, baseUrl: string | undefined): string | undefined {
  const endpoint = entry.params.endpoint;
  if (endpoint && /^https?:\/\//i.test(endpoint)) return endpoint;
  const join = (path: string) => (baseUrl ? `${baseUrl.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}` : undefined);
  if (endpoint) return join(endpoint);
  if (api.style === 'openai') return join('images/generations');
  if (api.style === 'http') return join(api.path);
  return undefined;
}

function decodeBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text.replace(/^data:[^,]*,/, ''), 'base64'));
}

function deadline(request: ImageRequest): { signal: AbortSignal; timedOut: () => boolean } {
  const timeout = AbortSignal.timeout(request.timeoutMs ?? 120_000);
  return { signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout, timedOut: () => timeout.aborted && !request.signal?.aborted };
}

/** The provider's own words for a failure, from the common JSON error shapes. */
function errorText(status: number, body: string): string {
  try {
    const json = JSON.parse(body) as { error?: { message?: string } | string; message?: string; detail?: string };
    const msg = typeof json.error === 'string' ? json.error : json.error?.message ?? json.message ?? json.detail;
    if (msg) return String(msg).slice(0, 500);
  } catch {
    // not JSON
  }
  return body.trim().slice(0, 300) || `HTTP ${status}`;
}

async function postJson(url: string, body: Record<string, unknown>, args: ImageCallArgs, signal: AbortSignal): Promise<unknown> {
  const response = await (args.fetch ?? fetch)(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(args.apiKey ? { authorization: `Bearer ${args.apiKey}` } : {}), ...args.provider.headers },
    body: JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new APICallError({
      message: errorText(response.status, text), url, requestBodyValues: body, statusCode: response.status,
      responseHeaders: Object.fromEntries(response.headers), responseBody: text.slice(0, 4000), isRetryable: response.status === 429 || response.status >= 500,
    });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new APICallError({ message: `the image endpoint answered with something other than JSON: ${text.slice(0, 120)}`, url, requestBodyValues: body, statusCode: response.status, responseBody: text.slice(0, 4000), isRetryable: false });
  }
}

/** A `url` answer (DALL·E without b64_json) is fetched from the address the configured provider gave. */
async function download(url: string, args: ImageCallArgs, signal: AbortSignal): Promise<{ data: Uint8Array; type?: string }> {
  const response = await (args.fetch ?? fetch)(url, { signal });
  if (!response.ok) throw new APICallError({ message: `could not fetch the generated image (HTTP ${response.status})`, url, requestBodyValues: {}, statusCode: response.status, isRetryable: response.status >= 500 });
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.byteLength > MAX_DOWNLOAD) throw new Error(`the generated image at ${new URL(url).host} is larger than ${MAX_DOWNLOAD} bytes`);
  return { data, type: response.headers.get('content-type')?.split(';')[0]?.trim() };
}

async function fromData(payload: unknown, args: ImageCallArgs, signal: AbortSignal): Promise<GeneratedImage[]> {
  const items = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(items)) throw new Error('the image endpoint answered without a data list ({data:[{b64_json}]})');
  const out: GeneratedImage[] = [];
  for (const raw of items as { b64_json?: string | null; url?: string | null; media_type?: string | null; mime_type?: string | null }[]) {
    let data: Uint8Array;
    let declared = raw.media_type ?? raw.mime_type ?? undefined;
    if (raw.b64_json) data = decodeBase64(raw.b64_json);
    else if (raw.url?.startsWith('data:')) {
      declared ??= /^data:([^;,]+)/.exec(raw.url)?.[1];
      data = decodeBase64(raw.url);
    } else if (raw.url && /^https?:\/\//.test(raw.url)) {
      const got = await download(raw.url, args, signal);
      data = got.data;
      declared ??= got.type;
    } else throw new Error('an image in the answer has neither b64_json nor url');
    if (data.byteLength === 0) throw new Error('the image endpoint returned an empty image');
    out.push({ data, mime: sniffImageType(data) ?? (declared?.startsWith('image/') ? declared : 'image/png') });
  }
  return out;
}

/** One generation call; failures are thrown as APICallError so the gateway classifies them. */
export async function callImageApi(args: ImageCallArgs, request: ImageRequest): Promise<ImageCallOutcome> {
  const { api, entry } = args;
  const size = request.size || entry.params.size;
  const quality = request.quality || entry.params.quality;
  const extra = entry.params.extra ?? {};
  const { signal, timedOut } = deadline(request);
  try {
    if (api.style === 'sdk' && !entry.params.endpoint) {
      const warnings: string[] = [];
      const model = api.create({ provider: args.provider, model: entry.model, apiKey: args.apiKey, fetch: args.fetch });
      const { aspect_ratio: aspect, seed, ...rest } = extra as { aspect_ratio?: unknown; seed?: unknown } & Record<string, unknown>;
      const options = { ...rest, ...(quality && api.quality ? { quality } : {}) };
      if (quality && !api.quality) warnings.push(`quality '${quality}' is not an option for this provider; ignored`);
      const validSize = size && /^\d+x\d+$/.test(size) ? (size as `${number}x${number}`) : undefined;
      if (size && !validSize) warnings.push(`size '${size}' is not WIDTHxHEIGHT; the model's default was used`);
      const aspectRatio = typeof aspect === 'string' && /^\d+:\d+$/.test(aspect) ? (aspect as `${number}:${number}`) : undefined;
      const requestBody = { model: entry.model, prompt: request.prompt, n: request.n, ...(validSize ? { size: validSize } : {}), ...(aspectRatio ? { aspectRatio } : {}), providerOptions: { [api.optionsKey]: options } };
      // Models that make fewer images per call than asked are called again (as the AI SDK's generateImage does).
      const cap = typeof model.maxImagesPerCall === 'function' ? await model.maxImagesPerCall({ modelId: entry.model }) : model.maxImagesPerCall;
      const perCall = Math.max(1, cap ?? request.n);
      const images: GeneratedImage[] = [];
      for (let left = request.n; left > 0; left -= perCall) {
        const result = await model.doGenerate({
          prompt: request.prompt, n: Math.min(perCall, left), size: validSize, aspectRatio,
          seed: typeof seed === 'number' ? seed : undefined, files: undefined, mask: undefined,
          providerOptions: { [api.optionsKey]: options as Record<string, never> }, abortSignal: signal,
        });
        for (const w of result.warnings) {
          const text = 'details' in w && w.details ? String(w.details) : 'message' in w && w.message ? String(w.message) : JSON.stringify(w);
          if (!warnings.includes(text)) warnings.push(text);
        }
        for (const img of result.images as (string | Uint8Array)[]) {
          const data = typeof img === 'string' ? decodeBase64(img) : img;
          images.push({ data, mime: sniffImageType(data) ?? 'image/png' });
        }
      }
      return { images, requestBody, warnings };
    }

    const url = imageEndpoint(api, entry, args.baseUrl);
    if (!url) throw new Error(`model '${entry.id}' needs params.endpoint: provider '${args.provider.id}' has no address for image generation`);
    // The OpenAI Images API takes size and quality; a generic endpoint only gets what is set
    // (OpenRouter rejects fields a model does not list), so nothing is assumed (TCAT-071).
    const body: Record<string, unknown> = { model: entry.model, prompt: request.prompt, n: request.n, ...(size ? { size } : {}), ...(quality ? { quality } : {}), ...extra };
    const payload = await postJson(url, body, args, signal);
    return { images: await fromData(payload, args, signal), requestBody: body, warnings: [] };
  } catch (err) {
    if (timedOut()) throw new Error(`the image model did not answer within ${Math.round((request.timeoutMs ?? 120_000) / 1000)} s`, { cause: err });
    throw err;
  }
}
