import { APICallError } from '@ai-sdk/provider';
import type { EmbeddingModelV4, LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4Usage } from '@ai-sdk/provider';
import type { Outbound } from '@oneagento/auth';
import { secretName } from '@oneagento/config';
import type { SecretResolver } from '@oneagento/config';
import { LlmError } from '@oneagento/contracts';
import type { ChatChunk, ChatRequest, ChatResult, ChatStream, Clock, EmbedRequest, EmbedResult, EmbeddingIdentity, LlmGateway, ModelRef, ToolCallPart } from '@oneagento/contracts';
import type { Registry } from '@oneagento/kernel';
import { STAND_IN, signedFetch } from './connection.ts';
import { classifyError } from './errors.ts';
import { didYouMean, keyEnvName } from './hints.ts';
import { OPENAI_TRANSCRIBE_TYPES, normalAudioMime, speakOpenAi, transcribeOpenAi, transcribeWithChat } from './audio.ts';
import type { SpeechRequest, TranscribeRequest } from './audio.ts';
import { callImageApi } from './images.ts';
import type { GeneratedImage, ImageApi, ImageRequest } from './images.ts';
import { downloadVideo, pollVideoJob, submitVideoJob, videoEndpoint } from './videos.ts';
import type { GeneratedVideo, VideoApi, VideoJob, VideoPoll, VideoRequest } from './videos.ts';
import { PARAM_KINDS, canSeeImages, providerBaseUrl } from './providers.ts';
import type { ModelEntry, ProviderDescriptor, ProviderEntry } from './providers.ts';
import { CircuitBreakers } from './breaker.ts';
import type { BreakerSettings } from './breaker.ts';
import { markCachePoints, toProviderPrompt, visibleImages } from './wire.ts';
import type { PromptImages } from './wire.ts';

export interface ConfigReader {
  get<T = unknown>(path: string): T;
}

export interface RetryPolicy {
  /** Attempts per model, including the first. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface CallRecord {
  modelId: string;
  provider: string;
  purpose?: string;
  sessionId?: string;
  turnId?: string;
  attempt: number;
  durationMs: number;
  /** The JSON body sent to the provider, when the provider exposes it. Never includes headers. */
  requestBody?: unknown;
  usage?: ChatResult['usage'];
  error?: { kind: string; message: string; limitTokens?: number };
}

export interface GatewayDeps {
  config: ConfigReader;
  secrets: SecretResolver;
  providers: Registry<ProviderDescriptor>;
  clock: Clock;
  retry?: Partial<RetryPolicy>;
  /** Live policy from config (`llm.retry`), read on every call; overrides `retry` field by field. */
  retryPolicy?: () => Partial<RetryPolicy> & { enabled?: boolean; backoffMs?: number[] };
  fetch?: typeof fetch;
  random?: () => number;
  /** Per-provider circuit breaker (`llm.circuit_breaker`), read live; no breaker when absent. */
  breaker?: () => BreakerSettings;
  /** Signs in at providers that have `auth`. */
  outbound?: () => Outbound | undefined;
  /** Called after every provider call, success or failure (debug capture, usage accounting). */
  onCall?: (record: CallRecord) => void;
  /** Reads stored files, so a vision model can be shown the images in the conversation. */
  media?: (mediaId: string) => Promise<Uint8Array | undefined>;
}

export interface ResolvedModel {
  entry: ModelEntry;
  provider: ProviderEntry;
  descriptor: ProviderDescriptor;
  model: LanguageModelV4;
}

export interface ImageGenRequest extends ImageRequest {
  /** An explicit model; else `positions.image_gen`; else the first model of kind `image`. */
  model?: ModelRef;
  sessionId?: string;
  turnId?: string;
}

export interface ImageGenResult {
  images: GeneratedImage[];
  model: { id: string; provider: string; model: string };
  warnings: string[];
}

/** Everything needed to call one image model, resolved from live config. */
export interface ImageTarget {
  entry: ModelEntry;
  provider: ProviderEntry;
  api: ImageApi;
  /** `openai`, `http` or `sdk` (spec 05 LLM-041's client kinds). */
  kind: ImageApi['style'];
  baseUrl?: string;
  apiKey?: string;
}

/** The models a video tool may use: generation, editing and upscaling each have their own position. */
export type VideoPosition = 'video_gen' | 'video_edit' | 'video_upscale';

export interface VideoSubmitRequest extends VideoRequest {
  /** An explicit model; else the position's model; for `video_gen` alone, else the first model of kind `video`. */
  model?: ModelRef;
  position?: VideoPosition;
  sessionId?: string;
  turnId?: string;
}

export interface VideoSubmitResult {
  job: VideoJob;
  model: { id: string; provider: string; model: string };
  warnings: string[];
}

/** Everything needed to call one video model, resolved from live config (keys are never stored with a job). */
export interface VideoTarget {
  entry: ModelEntry;
  provider: ProviderEntry;
  api: VideoApi;
  baseUrl?: string;
  apiKey?: string;
}

export interface TranscribeGatewayRequest extends TranscribeRequest {
  /** An explicit model; else `positions.transcription`; else the first model of kind `transcription`. */
  model?: ModelRef;
  sessionId?: string;
  turnId?: string;
}

export interface SpeechGatewayRequest extends SpeechRequest {
  /** An explicit model; else `positions.speech`; else the first model of kind `speech`. */
  model?: ModelRef;
  sessionId?: string;
  turnId?: string;
}

/** Everything needed to call one transcription model. */
export interface TranscriptionTarget {
  entry: ModelEntry;
  provider: ProviderEntry;
  /** `audio`: the provider's /audio/transcriptions; `chat`: a chat model that hears audio. */
  via: 'audio' | 'chat';
  /** Audio types it takes; others must be converted first (the audio plugin uses ffmpeg). */
  accepts: readonly string[];
  baseUrl?: string;
  apiKey?: string;
}

export interface SpeechTarget {
  entry: ModelEntry;
  provider: ProviderEntry;
  baseUrl?: string;
  apiKey?: string;
}

export interface ModelProblem {
  path: string;
  message: string;
}

/** Errors that a different model would not fix, so the fallback chain is not tried. */
const NO_FALLBACK = new Set(['cancelled', 'context_overflow', 'tool_validation', 'budget']);

function usageOf(u: LanguageModelV4Usage | undefined): ChatResult['usage'] {
  return {
    inputTokens: u?.inputTokens.total ?? 0,
    outputTokens: u?.outputTokens.total ?? 0,
    ...(u?.inputTokens.cacheRead ? { cachedInputTokens: u.inputTokens.cacheRead } : {}),
  };
}

function finishOf(unified: string | undefined, hadToolCalls: boolean): ChatResult['finishReason'] {
  if (hadToolCalls || unified === 'tool-calls') return 'tool_calls';
  if (unified === 'stop') return 'stop';
  if (unified === 'length') return 'length';
  if (unified === 'content-filter') return 'content_filter';
  return 'other';
}

/**
 * The one way the engine talks to models. Resolves a model from live config on every call,
 * retries transient failures, and falls back to the next model in the chain — but only
 * while the failed call has produced nothing, so a tool never runs twice.
 */
export class Gateway implements LlmGateway {
  private readonly deps: GatewayDeps;
  private readonly base: RetryPolicy;
  private readonly cache = new Map<string, LanguageModelV4>();
  private readonly embedCache = new Map<string, EmbeddingModelV4>();
  /** Vector length per embedding model key, learned from the first answer. */
  private readonly dims = new Map<string, number>();
  private readonly breakers: CircuitBreakers;

  constructor(deps: GatewayDeps) {
    this.deps = deps;
    this.base = { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 30_000, ...deps.retry };
    this.breakers = new CircuitBreakers(() => deps.clock.now(), () => deps.breaker?.() ?? { failures: 0, cooldownMs: 0 });
  }

  /** The circuit of each provider that failed lately. */
  circuits(): { provider: string; open: boolean }[] {
    return this.breakers.open();
  }

  /**
   * The retry policy for this call (spec 05 LLM-050): `llm.retry` from live config over the
   * built-in defaults. Switched off, a transient failure is not retried (one attempt).
   */
  private get retry(): RetryPolicy & { backoffMs?: number[] } {
    const live = this.deps.retryPolicy?.() ?? {};
    const merged = { ...this.base, ...Object.fromEntries(Object.entries(live).filter(([, v]) => v !== undefined)) } as RetryPolicy & { enabled?: boolean; backoffMs?: number[] };
    return live.enabled === false ? { ...merged, maxAttempts: 1 } : merged;
  }

  private models(): ModelEntry[] {
    return this.deps.config.get<ModelEntry[] | undefined>('models') ?? [];
  }

  /** The model id a position points at. An unset position uses the first registered chat model. */
  modelIdFor(position: string): string | undefined {
    const positions = this.deps.config.get<Record<string, string> | undefined>('positions') ?? {};
    return positions[position] || this.models().find((m) => m.kind === 'chat')?.id;
  }

  resolve(ref: ModelRef): ResolvedModel {
    const id = 'id' in ref ? ref.id : this.modelIdFor(ref.position);
    if (!id) {
      throw new LlmError('bad_request', 'position' in ref ? `no model is configured for '${ref.position}' — ${ref.position === 'agent' ? 'run `agento setup`, or ' : ''}add one under models: and set positions.${ref.position}` : 'no model id given');
    }
    const entry = this.models().find((m) => m.id === id);
    if (!entry) throw new LlmError('bad_request', `model '${id}' is not registered under models:`);
    const provider = (this.deps.config.get<ProviderEntry[] | undefined>('providers') ?? []).find((p) => p.id === entry.provider);
    if (!provider) throw new LlmError('bad_request', `model '${id}' refers to provider '${entry.provider}', which is not defined under providers:`);
    const descriptor = this.descriptorOf(provider);
    const apiKey = this.apiKeyOf(provider, descriptor);

    const key = JSON.stringify([provider, entry.model, apiKey ? apiKey.length + apiKey.slice(-4) : '']);
    let model = this.cache.get(key);
    if (!model) {
      try {
        model = descriptor.createChatModel({ provider, model: entry.model, apiKey, fetch: this.fetchFor(provider) });
      } catch (err) {
        throw new LlmError('bad_request', err instanceof Error ? err.message : String(err), { provider: provider.id });
      }
      this.cache.set(key, model);
    }
    return { entry, provider, descriptor, model };
  }

  /** The provider kind of an entry; an unknown type names the known ones and the closest. */
  private descriptorOf(provider: ProviderEntry): ProviderDescriptor {
    const descriptor = this.deps.providers.get(provider.type);
    if (descriptor) return descriptor;
    const known = this.deps.providers.names();
    const guess = didYouMean(provider.type, known);
    throw new LlmError('bad_request', `provider type '${provider.type}' is not available (provider '${provider.id}'; known: ${known.join(', ') || 'none'})${guess ? ` — did you mean '${guess}'?` : ''}`, { provider: provider.id });
  }

  /**
   * The provider's own key, or none. Only the entry's own `api_key` is read: a provider without one
   * never borrows another provider's key. Errors name what to set. With `auth`: a stand-in, swapped by `fetchFor`.
   */
  private apiKeyOf(provider: ProviderEntry, descriptor: ProviderDescriptor): string | undefined {
    const { auth } = provider;
    const secret = this.deps.secrets.resolve(auth ? (auth.client_secret ?? auth.value) : provider.api_key);
    if (secret && !secret.ok) {
      throw new LlmError('auth', `secret '${secret.name}' for provider '${provider.id}' (${provider.type}) is not set — run \`agento secrets set ${secret.name} <value>\` or set the ${secret.name} environment variable`, { provider: provider.id });
    }
    if (auth) return STAND_IN;
    if (!secret && descriptor.requiresApiKey) {
      const env = keyEnvName(provider.type);
      throw new LlmError('auth', `provider '${provider.id}' (${provider.type}) needs an api_key — add api_key: \${secret:${env}} to it, then run \`agento secrets set ${env} <value>\` or set the ${env} environment variable`, { provider: provider.id });
    }
    return secret?.ok ? secret.value : undefined;
  }

  private fetchFor(provider: ProviderEntry): typeof fetch | undefined {
    return provider.auth ? signedFetch(provider, () => this.deps.outbound?.(), this.deps.fetch) : this.deps.fetch;
  }

  /**
   * A failed call's error, saying which model, provider, address and key it used, so the fix is
   * plain from the message alone. Overflow and tool-call errors are about the
   * conversation, not the setup, and stay as they are.
   */
  private located(err: LlmError, r: ResolvedModel): LlmError {
    if (['cancelled', 'budget', 'context_overflow', 'tool_validation'].includes(err.kind)) return err;
    const base = providerBaseUrl(r.descriptor, r.provider);
    const where = `model '${r.entry.id}' (${r.entry.model}) at provider '${r.provider.id}' (${r.provider.type}${base ? `, ${base}` : ''})`;
    const key = secretName(r.provider.api_key);
    const hint =
      err.kind === 'auth' && r.provider.auth ? ` — check auth of provider '${r.provider.id}'`
      : err.kind === 'auth' ? (key ? ` — check the key in secret ${key} (\`agento secrets set ${key} <value>\` or the ${key} environment variable)` : ` — give the provider an api_key (\${secret:${keyEnvName(r.provider.type)}})`)
      : err.status === 404 ? ` — check that '${r.entry.model}' is a model this provider serves and that base_url is right`
      : err.kind === 'network' ? ' — check base_url and that the server is reachable'
      : '';
    return new LlmError(err.kind, `${where}: ${err.message}${hint}`, {
      provider: r.provider.id, producedOutput: err.producedOutput, cause: err.cause,
      ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
      ...(err.limitTokens !== undefined ? { limitTokens: err.limitTokens } : {}),
      ...(err.status !== undefined ? { status: err.status } : {}),
    });
  }

  /** How long a chat call may wait for the model to start answering, or between two parts of the answer (spec 05 D4). */
  private timeoutMs(entry: ModelEntry): number {
    const seconds = entry.params.timeout_seconds ?? this.deps.config.get<number | undefined>('llm.timeout_seconds') ?? 120;
    return seconds * 1000;
  }

  // ── embeddings ──────────────────────────────────────────────────────────────

  /** The embedding model for a ref: an explicit id, else `positions.embedding`, else the first `embedding` model. */
  private embeddingEntry(ref?: ModelRef): ModelEntry | undefined {
    const models = this.models();
    const positions = this.deps.config.get<Record<string, string> | undefined>('positions') ?? {};
    const id = ref && 'id' in ref ? ref.id : positions[ref && 'position' in ref ? ref.position : 'embedding'];
    if (id) return models.find((m) => m.id === id);
    return models.find((m) => m.kind === 'embedding');
  }

  embeddingIdentity(ref?: ModelRef): EmbeddingIdentity | undefined {
    const entry = this.embeddingEntry(ref);
    if (!entry || entry.kind !== 'embedding') return undefined;
    const provider = (this.deps.config.get<ProviderEntry[] | undefined>('providers') ?? []).find((p) => p.id === entry.provider);
    if (!provider) return undefined;
    const key = this.embedKey(entry, provider);
    const dims = entry.params.dimensions ?? this.dims.get(key);
    return { modelId: entry.id, provider: provider.type.toLowerCase(), model: entry.model, ...(dims ? { dims } : {}) };
  }

  private embedKey(entry: ModelEntry, provider: ProviderEntry): string {
    return JSON.stringify([provider.type, provider.base_url ?? '', entry.model, entry.params.dimensions ?? 0]);
  }

  /**
   * Text embeddings (spec 13 MEM-098, MEM-103): prefixes per purpose, batches, transient
   * failures retried; never another model, since its vectors would not match stored ones.
   */
  async embed(request: EmbedRequest): Promise<EmbedResult> {
    const entry = this.embeddingEntry(request.model);
    if (!entry) throw new LlmError('bad_request', 'no embedding model is configured — add one under models: with kind: embedding (and set positions.embedding)');
    if (entry.kind !== 'embedding') throw new LlmError('bad_request', `model '${entry.id}' is a ${entry.kind} model, not an embedding model`);
    const provider = (this.deps.config.get<ProviderEntry[] | undefined>('providers') ?? []).find((p) => p.id === entry.provider);
    if (!provider) throw new LlmError('bad_request', `model '${entry.id}' refers to provider '${entry.provider}', which is not defined under providers:`);
    const descriptor = this.descriptorOf(provider);
    if (!descriptor.createEmbeddingModel) throw new LlmError('bad_request', `provider type '${provider.type}' has no embeddings API`);
    const apiKey = this.apiKeyOf(provider, descriptor);
    const key = this.embedKey(entry, provider);
    const cacheKey = JSON.stringify([key, provider.headers, provider.auth, apiKey ? apiKey.length + apiKey.slice(-4) : '']);
    let model = this.embedCache.get(cacheKey);
    if (!model) {
      model = descriptor.createEmbeddingModel({ provider, model: entry.model, apiKey, fetch: this.fetchFor(provider) });
      this.embedCache.set(cacheKey, model);
    }

    const prefix = (request.purpose === 'query' ? entry.params.query_prefix : entry.params.document_prefix) ?? '';
    const values = request.texts.map((t) => prefix + t);
    const perCall = await model.maxEmbeddingsPerCall;
    const batch = Math.max(1, Math.min(entry.params.batch_size ?? 64, perCall ?? Number.MAX_SAFE_INTEGER));
    const vectors: number[][] = [];
    let tokens = 0;
    for (let i = 0; i < values.length; i += batch) {
      const chunk = values.slice(i, i + batch);
      for (let attempt = 1; ; attempt++) {
        try {
          const r = await model.doEmbed({ values: chunk, ...(request.signal ? { abortSignal: request.signal } : {}), ...(entry.params.dimensions ? { dimensions: entry.params.dimensions } : {}) });
          if (r.embeddings.length !== chunk.length) throw new LlmError('bad_request', `the embedding model returned ${r.embeddings.length} vectors for ${chunk.length} texts`);
          vectors.push(...r.embeddings.map((v) => Array.from(v, Number)));
          tokens += r.usage?.tokens ?? 0;
          break;
        } catch (raw) {
          const err = classifyError(request.signal?.aborted ? new LlmError('cancelled', 'the embedding call was cancelled') : raw, { provider: provider.id });
          if (err.kind === 'cancelled' || !err.transient || attempt >= this.retry.maxAttempts) throw err;
          await this.deps.clock.sleep(this.delay(attempt, err.retryAfterMs), request.signal).catch(() => {
            throw new LlmError('cancelled', 'the embedding call was cancelled');
          });
        }
      }
    }
    const dims = vectors[0]?.length;
    if (dims) this.dims.set(key, dims);
    return { vectors, tokens, identity: { modelId: entry.id, provider: provider.type.toLowerCase(), model: entry.model, ...(dims ? { dims } : {}) } };
  }

  // ── image generation ────────────────────────────────────────────────────────

  /** The image model for a ref (spec 05 LLM-040): an explicit id, else `positions.image_gen`, else the first `image` model. */
  imageModel(ref?: ModelRef): ModelEntry | undefined {
    const models = this.models();
    const positions = this.deps.config.get<Record<string, string> | undefined>('positions') ?? {};
    const id = ref && 'id' in ref ? ref.id : positions[ref && 'position' in ref ? ref.position : 'image_gen'];
    if (id) return models.find((m) => m.id === id);
    return models.find((m) => m.kind === 'image');
  }

  /** How an image model is called (spec 05 LLM-041); throws, naming the entry, when it cannot be. */
  imageTarget(ref?: ModelRef): ImageTarget {
    const entry = this.imageModel(ref);
    if (!entry) {
      const id = ref && 'id' in ref ? ref.id : (this.deps.config.get<Record<string, string> | undefined>('positions') ?? {}).image_gen;
      throw new LlmError('bad_request', id ? `image model '${id}' is not registered under models:` : 'no image model is configured — add one under models: with kind: image (and set positions.image_gen)');
    }
    if (entry.kind !== 'image') throw new LlmError('bad_request', `model '${entry.id}' is a ${entry.kind} model, not an image model`);
    const provider = (this.deps.config.get<ProviderEntry[] | undefined>('providers') ?? []).find((p) => p.id === entry.provider);
    if (!provider) throw new LlmError('bad_request', `model '${entry.id}' refers to provider '${entry.provider}', which is not defined under providers:`);
    const descriptor = this.descriptorOf(provider);
    const baseUrl = providerBaseUrl(descriptor, provider);
    // A model that names its own endpoint is a generic one, whatever the provider (TCAT-070).
    const api: ImageApi | undefined = entry.params.endpoint ? { style: 'http', path: entry.params.endpoint } : descriptor.images;
    if (!api) throw new LlmError('bad_request', `image model '${entry.id}' needs params.endpoint: provider type '${provider.type}' has no built-in image API (built in: openai, openrouter, gemini, bedrock, ollama, xai, openai-compatible)`);
    if (api.style !== 'sdk' && !baseUrl && !/^https?:\/\//i.test(entry.params.endpoint ?? '')) {
      throw new LlmError('bad_request', `image model '${entry.id}' (provider '${provider.id}', ${provider.type}) needs base_url set on the provider, or a full URL in params.endpoint`);
    }
    const apiKey = this.apiKeyOf(provider, descriptor);
    return { entry, provider, api, kind: api.style, ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}) };
  }

  /**
   * Makes images (spec 07 TCAT-071). Retried only for failures that come before anything is
   * made (rate limits, 5xx, no connection); a timeout is not retried, since the provider may
   * have charged for images it never returned. Never another model: images cost money.
   */
  async generateImage(request: ImageGenRequest): Promise<ImageGenResult> {
    const target = this.imageTarget(request.model);
    for (let attempt = 1; ; attempt++) {
      const started = this.deps.clock.now();
      let out: Awaited<ReturnType<typeof callImageApi>>;
      try {
        out = await callImageApi({ api: target.api, entry: target.entry, provider: target.provider, baseUrl: target.baseUrl, apiKey: target.apiKey, fetch: this.fetchFor(target.provider) }, request);
      } catch (raw) {
        const err = classifyError(request.signal?.aborted ? new LlmError('cancelled', 'the image call was cancelled') : raw, { provider: target.provider.id });
        this.recordImage(request, target, attempt, started, undefined, err);
        if (err.kind === 'cancelled' || !err.transient || attempt >= this.retry.maxAttempts) throw err;
        await this.deps.clock.sleep(this.delay(attempt, err.retryAfterMs), request.signal).catch(() => {
          throw new LlmError('cancelled', 'the image call was cancelled');
        });
        continue;
      }
      this.recordImage(request, target, attempt, started, out.requestBody);
      if (out.images.length === 0) throw new LlmError('bad_request', `image model '${target.entry.id}' returned no images`, { provider: target.provider.id });
      return { images: out.images, model: { id: target.entry.id, provider: target.provider.id, model: target.entry.model }, warnings: out.warnings };
    }
  }

  private recordImage(request: ImageGenRequest, target: ImageTarget, attempt: number, started: number, requestBody: unknown, error?: LlmError): void {
    try {
      this.deps.onCall?.({
        modelId: target.entry.id, provider: target.provider.id, purpose: 'image_gen', attempt, durationMs: this.deps.clock.now() - started,
        ...(request.sessionId ? { sessionId: request.sessionId } : {}), ...(request.turnId ? { turnId: request.turnId } : {}),
        requestBody: requestBody ?? { model: target.entry.model, prompt: request.prompt, n: request.n },
        ...(error ? { error: { kind: error.kind, message: error.message } } : {}),
      });
    } catch {
      // recording never fails a call
    }
  }

  // ── video generation ────────────────────────────────────────────────────────

  /**
   * The video model for a position (spec 07 §4.5): an explicit id, else `positions.<position>`;
   * generation alone falls back to the first model of kind `video` (editing and upscaling need
   * their own model, as Python's edit_model_id / upscale_model_id).
   */
  videoModel(ref?: ModelRef, position: VideoPosition = 'video_gen'): ModelEntry | undefined {
    const models = this.models();
    const positions = this.deps.config.get<Record<string, string> | undefined>('positions') ?? {};
    const id = ref && 'id' in ref ? ref.id : positions[ref && 'position' in ref ? ref.position : position];
    if (id) return models.find((m) => m.id === id);
    return position === 'video_gen' ? models.find((m) => m.kind === 'video') : undefined;
  }

  /** How a video model is called; throws, naming the entry, when it cannot be. */
  videoTarget(ref?: ModelRef, position: VideoPosition = 'video_gen'): VideoTarget {
    const entry = this.videoModel(ref, position);
    if (!entry) {
      const id = ref && 'id' in ref ? ref.id : (this.deps.config.get<Record<string, string> | undefined>('positions') ?? {})[position];
      throw new LlmError('bad_request', id ? `video model '${id}' is not registered under models:` : `no video model is configured — add one under models: with kind: video${position === 'video_gen' ? '' : ` and set positions.${position}`}`);
    }
    if (entry.kind !== 'video') throw new LlmError('bad_request', `model '${entry.id}' is a ${entry.kind} model, not a video model`);
    const provider = (this.deps.config.get<ProviderEntry[] | undefined>('providers') ?? []).find((p) => p.id === entry.provider);
    if (!provider) throw new LlmError('bad_request', `model '${entry.id}' refers to provider '${entry.provider}', which is not defined under providers:`);
    const descriptor = this.descriptorOf(provider);
    const baseUrl = providerBaseUrl(descriptor, provider);
    // A model that names its own endpoint is a generic job API, whatever the provider (TCAT-084).
    const api: VideoApi | undefined = entry.params.endpoint ? { style: 'http' } : descriptor.videos;
    if (!api) throw new LlmError('bad_request', `video model '${entry.id}' needs params.endpoint: provider type '${provider.type}' has no built-in video API (built in: openrouter)`);
    if (!videoEndpoint({ api, entry, baseUrl })) throw new LlmError('bad_request', `video model '${entry.id}' (provider '${provider.id}', ${provider.type}) needs base_url set on the provider, or a full URL in params.endpoint`);
    const apiKey = this.apiKeyOf(provider, descriptor);
    return { entry, provider, api, ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}) };
  }

  /**
   * Starts a video job. Retried only for failures that come before the provider takes it (rate
   * limits, 5xx, no connection); never another model, since videos cost money.
   */
  async submitVideo(request: VideoSubmitRequest): Promise<VideoSubmitResult> {
    const target = this.videoTarget(request.model, request.position);
    const args = { api: target.api, entry: target.entry, provider: target.provider, baseUrl: target.baseUrl, apiKey: target.apiKey, fetch: this.fetchFor(target.provider) };
    for (let attempt = 1; ; attempt++) {
      const started = this.deps.clock.now();
      try {
        const out = await submitVideoJob(args, request);
        this.recordVideo(request, target, attempt, started, out.requestBody);
        return { job: out.job, model: { id: target.entry.id, provider: target.provider.id, model: target.entry.model }, warnings: out.warnings };
      } catch (raw) {
        const err = classifyError(request.signal?.aborted ? new LlmError('cancelled', 'the video call was cancelled') : raw, { provider: target.provider.id });
        this.recordVideo(request, target, attempt, started, undefined, err);
        if (err.kind === 'cancelled' || !err.transient || attempt >= this.retry.maxAttempts) throw err;
        await this.deps.clock.sleep(this.delay(attempt, err.retryAfterMs), request.signal).catch(() => {
          throw new LlmError('cancelled', 'the video call was cancelled');
        });
      }
    }
  }

  /** Asks once how a job made by `modelId` is doing. */
  async pollVideo(modelId: string, job: VideoJob, signal?: AbortSignal): Promise<VideoPoll> {
    const t = this.videoTarget({ id: modelId });
    return pollVideoJob({ api: t.api, entry: t.entry, provider: t.provider, baseUrl: t.baseUrl, apiKey: t.apiKey, fetch: this.fetchFor(t.provider) }, job, signal);
  }

  /** Downloads one finished video of a job made by `modelId`. */
  async downloadVideo(modelId: string, url: string, opts: { maxBytes: number; signal?: AbortSignal }): Promise<GeneratedVideo> {
    const t = this.videoTarget({ id: modelId });
    const args = { api: t.api, entry: t.entry, provider: t.provider, baseUrl: t.baseUrl, apiKey: t.apiKey, fetch: this.fetchFor(t.provider) };
    const submitUrl = videoEndpoint(args);
    return downloadVideo(args, url, { ...opts, ...(submitUrl ? { submitUrl } : {}) });
  }

  private recordVideo(request: VideoSubmitRequest, target: VideoTarget, attempt: number, started: number, requestBody: unknown, error?: LlmError): void {
    try {
      // Bytes sent (pictures, a source video) are not kept in the debug record.
      const { signal: _signal, startImage, endImage, sourceVideo, ...rest } = request;
      this.deps.onCall?.({
        modelId: target.entry.id, provider: target.provider.id, purpose: 'video_gen', attempt, durationMs: this.deps.clock.now() - started,
        ...(request.sessionId ? { sessionId: request.sessionId } : {}), ...(request.turnId ? { turnId: request.turnId } : {}),
        requestBody: requestBody ? redactMedia(requestBody) : { model: target.entry.model, ...rest, ...(startImage ? { startImage: '[image]' } : {}), ...(endImage ? { endImage: '[image]' } : {}), ...(sourceVideo ? { sourceVideo: '[video]' } : {}) },
        ...(error ? { error: { kind: error.kind, message: error.message } } : {}),
      });
    } catch {
      // recording never fails a call
    }
  }

  // ── speech to text, text to speech ──────────────────────────────────────────

  /** A model of `kind` for a ref: an explicit id, else `positions.<kind>`, else the first one of that kind. */
  private audioModel(kind: 'transcription' | 'speech', ref?: ModelRef): ModelEntry | undefined {
    const models = this.models();
    const positions = this.deps.config.get<Record<string, string> | undefined>('positions') ?? {};
    const id = ref && 'id' in ref ? ref.id : positions[ref && 'position' in ref ? ref.position : kind];
    if (id) return models.find((m) => m.id === id);
    return models.find((m) => m.kind === kind);
  }

  transcriptionModel(ref?: ModelRef): ModelEntry | undefined {
    return this.audioModel('transcription', ref);
  }

  speechModel(ref?: ModelRef): ModelEntry | undefined {
    return this.audioModel('speech', ref);
  }

  private audioBase(kind: 'transcription' | 'speech', ref?: ModelRef): { entry: ModelEntry; provider: ProviderEntry; descriptor: ProviderDescriptor; baseUrl?: string; apiKey?: string } {
    const entry = this.audioModel(kind, ref);
    const what = kind === 'transcription' ? 'transcription (speech-to-text)' : 'speech (text-to-speech)';
    if (!entry) {
      const id = ref && 'id' in ref ? ref.id : (this.deps.config.get<Record<string, string> | undefined>('positions') ?? {})[kind];
      throw new LlmError('bad_request', id ? `${kind} model '${id}' is not registered under models:` : `no ${what} model is configured — add one under models: with kind: ${kind} (and set positions.${kind})`);
    }
    if (entry.kind !== kind) throw new LlmError('bad_request', `model '${entry.id}' is a ${entry.kind} model, not a ${kind} model`);
    const provider = (this.deps.config.get<ProviderEntry[] | undefined>('providers') ?? []).find((p) => p.id === entry.provider);
    if (!provider) throw new LlmError('bad_request', `model '${entry.id}' refers to provider '${entry.provider}', which is not defined under providers:`);
    const descriptor = this.descriptorOf(provider);
    const apiKey = this.apiKeyOf(provider, descriptor);
    const baseUrl = providerBaseUrl(descriptor, provider);
    return { entry, provider, descriptor, ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}) };
  }

  /** How a transcription model is called; throws, naming the entry, when it cannot be. */
  transcriptionTarget(ref?: ModelRef): TranscriptionTarget {
    const { entry, provider, descriptor, baseUrl, apiKey } = this.audioBase('transcription', ref);
    const via = entry.params.api ?? (descriptor.audio || entry.params.endpoint ? 'audio' : 'chat');
    let accepts: readonly string[];
    if (via === 'audio') {
      if (!descriptor.audio && !entry.params.endpoint) {
        throw new LlmError('bad_request', `transcription model '${entry.id}': provider type '${provider.type}' has no audio API (built in: openai, openrouter, groq, openai-compatible); set params.api: chat to send the audio to a chat model that can hear, or params.endpoint`);
      }
      if (!baseUrl && !/^https?:\/\//i.test(entry.params.endpoint ?? '')) throw new LlmError('bad_request', `transcription model '${entry.id}' (provider '${provider.id}', ${provider.type}) needs base_url set on the provider, or a full URL in params.endpoint`);
      accepts = OPENAI_TRANSCRIBE_TYPES;
    } else {
      accepts = descriptor.hearsAudio ?? ['audio/wav', 'audio/mpeg'];
      if (accepts.length === 0) throw new LlmError('bad_request', `transcription model '${entry.id}': ${provider.type} models cannot be sent audio`);
    }
    return { entry, provider, via, accepts, ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}) };
  }

  /** How a speech model is called; throws, naming the entry, when it cannot be. */
  speechTarget(ref?: ModelRef): SpeechTarget {
    const { entry, provider, descriptor, baseUrl, apiKey } = this.audioBase('speech', ref);
    if (!descriptor.audio && !entry.params.endpoint) throw new LlmError('bad_request', `speech model '${entry.id}' needs params.endpoint: provider type '${provider.type}' has no built-in speech API (built in: openai, openrouter, groq, openai-compatible)`);
    if (!baseUrl && !/^https?:\/\//i.test(entry.params.endpoint ?? '')) throw new LlmError('bad_request', `speech model '${entry.id}' (provider '${provider.id}', ${provider.type}) needs base_url set on the provider, or a full URL in params.endpoint`);
    return { entry, provider, ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}) };
  }

  /**
   * Speech to text (TCAT-090). Transient failures are retried (nothing is made twice); never
   * another model. The audio must be a type the model takes (`transcriptionTarget().accepts`).
   */
  async transcribe(request: TranscribeGatewayRequest): Promise<{ text: string; model: { id: string; provider: string; model: string } }> {
    const target = this.transcriptionTarget(request.model);
    const mime = normalAudioMime(request.mime);
    if (!target.accepts.includes(mime)) throw new LlmError('bad_request', `transcription model '${target.entry.id}' cannot take ${mime} (it takes ${target.accepts.join(', ')}); convert the audio first`);
    const req: TranscribeRequest = { ...request, mime, ...(request.language || target.entry.params.language ? { language: request.language || target.entry.params.language } : {}) };
    const outcome = await this.audioCall('transcription', target, request, () => target.via === 'audio'
      ? transcribeOpenAi({ entry: target.entry, provider: target.provider, baseUrl: target.baseUrl, apiKey: target.apiKey, fetch: this.fetchFor(target.provider) }, req)
      : transcribeWithChat(this.resolve({ id: target.entry.id }).model, target.entry, req));
    return { text: outcome.text, model: { id: target.entry.id, provider: target.provider.id, model: target.entry.model } };
  }

  /** Text to speech (TCAT-091). Transient failures before any audio are retried; never another model. */
  async speak(request: SpeechGatewayRequest): Promise<{ data: Uint8Array; mime: string; model: { id: string; provider: string; model: string } }> {
    const target = this.speechTarget(request.model);
    const out = await this.audioCall('speech', target, request, () =>
      speakOpenAi({ entry: target.entry, provider: target.provider, baseUrl: target.baseUrl, apiKey: target.apiKey, fetch: this.fetchFor(target.provider) }, request));
    return { data: out.data, mime: out.mime, model: { id: target.entry.id, provider: target.provider.id, model: target.entry.model } };
  }

  private async audioCall<T extends { requestBody: unknown }>(purpose: 'transcription' | 'speech', target: { entry: ModelEntry; provider: ProviderEntry }, request: { signal?: AbortSignal; sessionId?: string; turnId?: string }, call: () => Promise<T>): Promise<T> {
    const record = (attempt: number, started: number, requestBody: unknown, error?: LlmError) => {
      try {
        this.deps.onCall?.({
          modelId: target.entry.id, provider: target.provider.id, purpose, attempt, durationMs: this.deps.clock.now() - started,
          ...(request.sessionId ? { sessionId: request.sessionId } : {}), ...(request.turnId ? { turnId: request.turnId } : {}),
          requestBody: requestBody ?? { model: target.entry.model },
          ...(error ? { error: { kind: error.kind, message: error.message } } : {}),
        });
      } catch {
        // recording never fails a call
      }
    };
    for (let attempt = 1; ; attempt++) {
      const started = this.deps.clock.now();
      try {
        const out = await call();
        record(attempt, started, out.requestBody);
        return out;
      } catch (raw) {
        const err = classifyError(request.signal?.aborted ? new LlmError('cancelled', `the ${purpose} call was cancelled`) : raw, { provider: target.provider.id });
        record(attempt, started, undefined, err);
        if (err.kind === 'cancelled' || !err.transient || attempt >= this.retry.maxAttempts) throw err;
        await this.deps.clock.sleep(this.delay(attempt, err.retryAfterMs), request.signal).catch(() => {
          throw new LlmError('cancelled', `the ${purpose} call was cancelled`);
        });
      }
    }
  }

  /** Configuration problems that would make calls fail, for the diagnostics report. */
  problems(positions: readonly string[] = ['agent']): ModelProblem[] {
    const out: ModelProblem[] = [];
    for (const m of this.models()) {
      try {
        if (m.kind === 'image') this.imageTarget({ id: m.id });
        else if (m.kind === 'video') this.videoTarget({ id: m.id });
        else if (m.kind === 'transcription') this.transcriptionTarget({ id: m.id });
        else if (m.kind === 'speech') this.speechTarget({ id: m.id });
        else this.resolve({ id: m.id });
      } catch (err) {
        out.push({ path: `models[${m.id}]`, message: err instanceof Error ? err.message : String(err) });
      }
      for (const f of m.fallback) if (!this.models().some((x) => x.id === f)) out.push({ path: `models[${m.id}].fallback`, message: `fallback model '${f}' is not registered` });
      out.push(...this.paramProblems(m));
    }
    for (const p of this.deps.config.get<ProviderEntry[] | undefined>('providers') ?? []) {
      if (p.region && p.type !== 'bedrock') out.push({ path: `providers[${p.id}].region`, message: `only bedrock providers use region; it is ignored for '${p.id}' (${p.type})` });
    }
    const configured = this.deps.config.get<Record<string, string> | undefined>('positions') ?? {};
    for (const [position, id] of Object.entries(configured)) {
      if (!this.models().some((m) => m.id === id)) out.push({ path: `positions.${position}`, message: `points at model '${id}', which is not registered` });
    }
    for (const position of positions) if (!this.modelIdFor(position)) out.push({ path: `positions.${position}`, message: 'no model configured' });
    return out;
  }

  /** Params a model sets that do not apply to its kind or its provider type; they would be ignored. */
  private paramProblems(m: ModelEntry): ModelProblem[] {
    const out: ModelProblem[] = [];
    const set = Object.entries(m.params ?? {}).filter(([, v]) => v !== undefined).map(([k]) => k);
    for (const k of set) {
      const kinds = PARAM_KINDS[k];
      if (kinds && !kinds.includes(m.kind)) out.push({ path: `models[${m.id}].params.${k}`, message: `applies to ${kinds.join(' and ')} models only; ignored for a ${m.kind} model` });
    }
    if (m.kind !== 'chat') return out;
    const provider = (this.deps.config.get<ProviderEntry[] | undefined>('providers') ?? []).find((p) => p.id === m.provider);
    const takes = provider && this.deps.providers.get(provider.type)?.chatParams;
    if (takes) {
      for (const k of set) {
        if (PARAM_KINDS[k]?.includes('chat') && !takes.includes(k)) out.push({ path: `models[${m.id}].params.${k}`, message: `provider type '${provider.type}' does not take ${k}; it is ignored` });
      }
    }
    return out;
  }

  stream(request: ChatRequest): ChatStream {
    let settle!: (r: ChatResult) => void;
    let fail!: (e: unknown) => void;
    const result = new Promise<ChatResult>((res, rej) => {
      settle = res;
      fail = rej;
    });
    result.catch(() => undefined);
    const iterator = this.run(request, settle, fail);
    return { result, [Symbol.asyncIterator]: () => iterator };
  }

  async generate(request: ChatRequest): Promise<ChatResult> {
    const s = this.stream(request);
    for await (const _ of s) {
      // drain
    }
    return s.result;
  }

  /** The bytes of the images this model is shown, when it can see; a file no longer stored stays a text line. */
  private async imagesFor(entry: ModelEntry, request: ChatRequest): Promise<PromptImages | undefined> {
    const max = this.deps.config.get<number | undefined>('llm.max_images') ?? 4;
    if (!this.deps.media || max <= 0 || !canSeeImages(entry)) return undefined;
    const bytes = new Map<string, Uint8Array>();
    for (const id of visibleImages(request.messages, max)) {
      const data = await this.deps.media(id).catch(() => undefined);
      if (data) bytes.set(id, data);
    }
    return bytes.size ? { bytes } : undefined;
  }

  private async *run(request: ChatRequest, settle: (r: ChatResult) => void, fail: (e: unknown) => void): AsyncGenerator<ChatChunk> {
    try {
      const first = this.resolve(request.model);
      const chain: ModelRef[] = [{ id: first.entry.id }, ...(request.fallback ?? first.entry.fallback.map((id) => ({ id })))];
      let lastError: LlmError | undefined;
      // A finished answer with nothing in it: asked for again once, then of the fallback models; kept if none does better.
      let blank: ChatResult | undefined;
      const answered = (r: ChatResult) => settle(blank ? { ...r, usage: addUsage(blank.usage, r.usage) } : r);

      for (let c = 0; c < chain.length; c++) {
        let resolved: ResolvedModel;
        try {
          resolved = c === 0 ? first : this.resolve(chain[c] as ModelRef);
        } catch (err) {
          lastError = classifyError(err);
          continue; // a misconfigured fallback is skipped, not fatal
        }
        if (c > 0) yield { type: 'fallback', from: lastModelId(chain[c - 1] as ModelRef), to: resolved.entry.id };
        const images = await this.imagesFor(resolved.entry, request);
        let blanks = 0;

        for (let attempt = 1; attempt <= this.retry.maxAttempts; attempt++) {
          // An open circuit fails fast and goes on to the fallback model.
          const open = this.breakers.blocked(resolved.provider.id);
          if (open !== undefined) {
            lastError = new LlmError('server_error', `provider '${resolved.provider.id}' keeps failing; calls to it are paused for ${Math.ceil(open / 1000)} s`, { provider: resolved.provider.id });
            break;
          }
          let producedOutput = false;
          // Told the breaker how the call went. A caller that walks away mid-answer never gets that far.
          let judged = false;
          const began = this.breakers.begin();
          const started = this.deps.clock.now();
          let requestBody: unknown;
          // A model that stops answering is given up on (spec 05 D4): the deadline restarts with every
          // part it streams, so a long answer is never cut, only a silent one.
          const limitMs = this.timeoutMs(resolved.entry);
          const deadline = new AbortController();
          let timer: NodeJS.Timeout | undefined;
          let timedOut = false;
          // Settles on the deadline or a cancel, so neither waits on a provider stream that ignores its abort signal.
          let onCancel: (() => void) | undefined;
          const stalled = new Promise<never>((_, reject) => {
            deadline.signal.addEventListener('abort', () => reject(new Error('timed out')), { once: true });
            onCancel = () => reject(new Error('cancelled'));
            request.signal?.addEventListener('abort', onCancel, { once: true });
          });
          stalled.catch(() => undefined);
          const disarm = () => {
            clearTimeout(timer);
            if (onCancel) request.signal?.removeEventListener('abort', onCancel);
          };
          const arm = () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              timedOut = true;
              deadline.abort();
            }, limitMs);
            timer.unref();
          };
          try {
            if (request.signal?.aborted) throw new LlmError('cancelled', 'the model call was cancelled');
            const { params } = resolved.entry;
            const options: LanguageModelV4CallOptions = {
              prompt: markCachePoints(toProviderPrompt(request.messages, images), resolved.descriptor.cacheMarkers),
              tools: request.tools?.map((t) => ({ type: 'function' as const, name: t.name, description: t.description, inputSchema: t.parameters })),
              abortSignal: request.signal ? AbortSignal.any([request.signal, deadline.signal]) : deadline.signal,
              temperature: params.temperature,
              topP: params.top_p,
              maxOutputTokens: params.max_output_tokens,
              // Each adapter maps the effort to its own field: reasoning_effort, thinking budgets, thinkingConfig (spec 05 D5).
              ...(params.reasoning ? { reasoning: params.reasoning } : {}),
              ...(params.extra ? { providerOptions: { [resolved.descriptor.providerOptionsKey ?? resolved.provider.id]: params.extra as Record<string, never> } } : {}),
            };
            arm();
            const response = await Promise.race([resolved.model.doStream(options), stalled]);
            requestBody = response.request?.body;

            let text = '';
            const toolCalls: ToolCallPart[] = [];
            let usage: LanguageModelV4Usage | undefined;
            let unified: string | undefined;
            let rawReason: string | undefined;
            let providerMessageId: string | undefined;
            const reader = response.stream.getReader();
            let drained = false;
            try {
              for (;;) {
                arm();
                const { done, value: part } = await Promise.race([reader.read(), stalled]);
                clearTimeout(timer); // the time the caller takes with a part is not the model's
                if (done) {
                  drained = true;
                  break;
                }
                if (part.type === 'text-delta') {
                  if (!part.delta) continue;
                  producedOutput = true;
                  text += part.delta;
                  yield { type: 'text_delta', text: part.delta };
                } else if (part.type === 'reasoning-delta') {
                  if (part.delta) yield { type: 'reasoning_delta', text: part.delta };
                } else if (part.type === 'tool-call') {
                  producedOutput = true;
                  const call: ToolCallPart = { type: 'tool_call', callId: part.toolCallId, name: part.toolName, args: parseArgs(part.input) };
                  toolCalls.push(call);
                  yield { type: 'tool_call', call };
                } else if (part.type === 'response-metadata') {
                  providerMessageId = part.id ?? providerMessageId;
                } else if (part.type === 'finish') {
                  usage = part.usage;
                  unified = part.finishReason.unified;
                  rawReason = part.finishReason.raw;
                } else if (part.type === 'error') {
                  throw part.error;
                }
              }
            } finally {
              // Left early (a deadline, an error, a caller that stopped reading): let go of the connection.
              if (!drained) void reader.cancel().catch(() => undefined);
              reader.releaseLock();
            }
            // Every provider ends an answer with its reason. Without one the stream was cut, and what
            // came so far must not pass for the whole answer.
            if (!unified || (unified === 'other' && !rawReason)) throw new LlmError('network', 'the answer stopped before it was complete', { producedOutput });

            const out: ChatResult = {
              text,
              toolCalls,
              usage: usageOf(usage),
              model: { id: resolved.entry.id, provider: resolved.provider.id, ...(providerMessageId ? { providerMessageId } : {}) },
              finishReason: finishOf(unified, toolCalls.length > 0),
            };
            disarm();
            this.record(request, resolved, attempt, started, requestBody, out.usage);
            this.breakers.succeeded(resolved.provider.id);
            judged = true;
            if (!producedOutput && out.finishReason === 'stop') {
              blank = blank ? { ...out, usage: addUsage(blank.usage, out.usage) } : out;
              if (++blanks > 1 || attempt >= this.retry.maxAttempts) break;
              yield { type: 'retry', attempt, delayMs: 0, error: 'server_error' };
              continue;
            }
            answered(out);
            return;
          } catch (raw) {
            const cause = request.signal?.aborted
              ? new LlmError('cancelled', 'the model call was cancelled', { producedOutput })
              // A timeout is a network failure (transient, retried while nothing was produced), never a cancellation.
              : timedOut ? new LlmError('network', `no answer for ${limitMs / 1000} s (llm.timeout_seconds)`, { producedOutput, cause: raw })
              : raw;
            const err = this.located(classifyError(cause, {
              provider: resolved.provider.id,
              producedOutput,
              extraOverflow: resolved.descriptor.overflowSignatures,
            }), resolved);
            disarm();
            judged = true;
            // A refused or unanswered call has no response to read the body from; the error carries it.
            this.record(request, resolved, attempt, started, requestBody ?? (APICallError.isInstance(raw) ? raw.requestBodyValues : undefined), undefined, err);
            if (err.kind === 'cancelled') this.breakers.released(resolved.provider.id);
            else if (err.transient) this.breakers.failed(resolved.provider.id, began);
            else this.breakers.succeeded(resolved.provider.id);
            lastError = err;
            // Once anything has been produced, retrying or switching models could repeat tool calls.
            if (err.kind === 'cancelled' || producedOutput) throw err;
            if (err.transient && attempt < this.retry.maxAttempts) {
              const delayMs = this.delay(attempt, err.retryAfterMs);
              yield { type: 'retry', attempt, delayMs, error: err.kind };
              await this.deps.clock.sleep(delayMs, request.signal).catch(() => {
                throw new LlmError('cancelled', 'the model call was cancelled');
              });
              continue;
            }
            break;
          } finally {
            // Without this a probe left unfinished would keep its provider blocked for good.
            if (!judged) {
              disarm();
              this.breakers.released(resolved.provider.id);
            }
          }
        }
        if (lastError && NO_FALLBACK.has(lastError.kind)) break;
      }
      if (blank) return settle(blank);
      throw lastError ?? new LlmError('unknown', 'the model call failed');
    } catch (err) {
      const typed = classifyError(err);
      fail(typed);
      throw typed;
    }
  }

  private delay(attempt: number, retryAfterMs: number | undefined): number {
    if (retryAfterMs !== undefined) return Math.min(retryAfterMs, this.retry.maxDelayMs);
    // An explicit backoff list wins, indexed by attempt (the last value repeats; LLM-054).
    const list = this.retry.backoffMs;
    if (list?.length) return Math.min(this.retry.maxDelayMs, list[Math.min(attempt - 1, list.length - 1)] as number);
    const base = Math.min(this.retry.maxDelayMs, this.retry.baseDelayMs * 2 ** (attempt - 1));
    // Full jitter: anywhere up to the doubled delay, so callers that failed together spread out.
    return Math.round(base * (this.deps.random ?? Math.random)());
  }

  private record(request: ChatRequest, resolved: ResolvedModel, attempt: number, started: number, requestBody: unknown, usage?: ChatResult['usage'], error?: LlmError): void {
    try {
      this.deps.onCall?.({
        modelId: resolved.entry.id,
        provider: resolved.provider.id,
        purpose: request.telemetry?.purpose,
        sessionId: request.telemetry?.sessionId,
        turnId: request.telemetry?.turnId,
        attempt,
        durationMs: this.deps.clock.now() - started,
        requestBody: withoutPictures(requestBody),
        usage,
        ...(error ? { error: { kind: error.kind, message: error.message, ...(error.limitTokens ? { limitTokens: error.limitTokens } : {}) } } : {}),
      });
    } catch {
      // capture must never break a call
    }
  }
}

const addUsage = (a: ChatResult['usage'], b: ChatResult['usage']): ChatResult['usage'] => ({
  ...b, inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens,
  ...(a.cachedInputTokens || b.cachedInputTokens ? { cachedInputTokens: (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0) } : {}),
});

function lastModelId(ref: ModelRef): string {
  return 'id' in ref ? ref.id : ref.position;
}

/** Tool arguments arrive as JSON text. Unparseable text is passed through so validation can explain it to the model. */
function parseArgs(input: string): unknown {
  if (input === '') return {};
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return input;
  }
}

/** A chat request keeps all its text; files inside it (data URLs, long base64) are replaced by their length. */
function withoutPictures(value: unknown): unknown {
  if (typeof value === 'string') return value.startsWith('data:') || (value.length > 2000 && /^[\w+/=-]+$/.test(value)) ? `[${value.length} chars]` : value;
  if (Array.isArray(value)) return value.map(withoutPictures);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutPictures(v)]));
  return value;
}

/** Base64 data in a request body is replaced by its length (debug capture keeps no media). */
function redactMedia(value: unknown): unknown {
  if (typeof value === 'string') return value.startsWith('data:') || value.length > 2000 ? `[${value.length} chars]` : value;
  if (Array.isArray(value)) return value.map(redactMedia);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactMedia(v)]));
  return value;
}
