import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { EmbeddingModelV4, LanguageModelV4 } from '@ai-sdk/provider';
import { z } from 'zod';
import { meta, secretRef } from '@oneagento/config';
import type { SchemaRegistry } from '@oneagento/config';
import { registryKind } from '@oneagento/kernel';
import { OutboundAuth } from '@oneagento/auth';
import type { AudioApi } from './audio.ts';
import { SPEECH_FORMATS } from './audio.ts';
import { PROVIDER_AUTH_MODES } from './connection.ts';
import type { ImageApi } from './images.ts';
import type { VideoApi } from './videos.ts';

export interface ProviderEntry {
  id: string;
  type: string;
  base_url?: string;
  api_key?: string;
  /** Instead of `api_key`: how to sign in, e.g. with a short-lived token. */
  auth?: OutboundAuth;
  headers: Record<string, string>;
  /** AWS region (Bedrock). */
  region?: string;
}

export interface ModelEntry {
  id: string;
  provider: string;
  model: string;
  kind: 'chat' | 'embedding' | 'image' | 'video' | 'transcription' | 'speech';
  params: {
    temperature?: number; max_output_tokens?: number; top_p?: number;
    /** Chat models: how hard a reasoning model thinks; each adapter maps it to its own field (spec 05 D5). */
    reasoning?: (typeof REASONING_LEVELS)[number];
    /** Chat models: seconds to wait for the model to start answering, or between two parts; over `llm.timeout_seconds`. */
    timeout_seconds?: number;
    /** Embedding models: shorter vectors, for models that support it. */
    dimensions?: number;
    /** Embedding models: text put before each search query / each stored document (some models expect `query: ` / `passage: `). */
    query_prefix?: string;
    document_prefix?: string;
    /** Embedding models: texts per request. */
    batch_size?: number;
    /** Image and video models: default size (video: also `720p`-style) and image quality when a call gives none. */
    size?: string;
    quality?: string;
    /**
     * Image, video and audio models: extra request fields (e.g. aspect_ratio), sent with every call; never replace what the call set.
     * Chat models: provider options — extra body fields for OpenAI-style providers, the AI SDK's options for anthropic, gemini and bedrock.
     */
    extra?: Record<string, unknown>;
    /** Image, video and audio models: where to send requests, a full URL or a path under the provider's address. */
    endpoint?: string;
    /** Speech models: the voice when a call names none. */
    voice?: string;
    /** Speech models: the audio format (default mp3). */
    format?: (typeof SPEECH_FORMATS)[number];
    /** Transcription models: `audio` (the provider's /audio/transcriptions) or `chat` (a chat model that hears audio). Unset: audio where the provider has it, else chat. */
    api?: 'audio' | 'chat';
    /** Transcription models: the language spoken (ISO-639-1), when calls give none. */
    language?: string;
  };
  context_window?: number;
  /** Chat models: can see images. Unset = guessed from the name (`canSeeImages`). */
  vision?: boolean;
  fallback: string[];
}

/** Reasoning effort levels a chat model may be given (the AI SDK's; each provider maps them). */
export const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Model params and the model kinds they apply to; anything set for another kind is ignored, and `problems()` says so. */
export const PARAM_KINDS: Record<string, readonly ModelEntry['kind'][]> = {
  temperature: ['chat'], top_p: ['chat'], max_output_tokens: ['chat'], reasoning: ['chat'], timeout_seconds: ['chat'],
  dimensions: ['embedding'], query_prefix: ['embedding'], document_prefix: ['embedding'], batch_size: ['embedding'],
  size: ['image', 'video'], quality: ['image'], endpoint: ['image', 'video', 'transcription', 'speech'],
  extra: ['chat', 'image', 'video', 'transcription', 'speech'],
  voice: ['speech'], format: ['speech'], api: ['transcription'], language: ['transcription'],
};

/** Families known to take images; anything else is treated as text-only unless `vision: true`. */
const VISION_MODELS = /gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-5|\bo[34]\b|claude-(3|sonnet|opus|haiku)|claude-[a-z]+-[4-9]|gemini|gemma-?[3-9]|llama-?4|llama-?3\.2-(11|90)b-vision|vision|-vl\b|-vl-|qwen.*vl|llava|pixtral|grok-(2-vision|4)|minicpm-v|moondream|mistral-(small|medium)-3/i;

export function canSeeImages(entry: Pick<ModelEntry, 'model' | 'vision' | 'kind'>): boolean {
  if (entry.kind !== 'chat') return false;
  return entry.vision ?? VISION_MODELS.test(entry.model);
}

export interface CreateModelArgs {
  provider: ProviderEntry;
  model: string;
  /** Resolved secret, if the provider entry has one. */
  apiKey?: string;
  fetch?: typeof fetch;
}

/** Everything the gateway needs to know about one kind of provider, in one place. */
export interface ProviderDescriptor {
  type: string;
  /** Used when the provider entry gives no `base_url`. */
  defaultBaseUrl?: string;
  requiresApiKey: boolean;
  createChatModel(args: CreateModelArgs): LanguageModelV4;
  /** Present when the provider has an embeddings API. */
  createEmbeddingModel?(args: CreateModelArgs): EmbeddingModelV4;
  /** Where a chat model's `params.extra` goes in the AI SDK's provider options. Unset: the provider entry's id (OpenAI-style adapters send those as body fields). */
  providerOptionsKey?: string;
  /** Chat params this provider type takes; one it does not is reported by `problems()`. Unset: all. */
  chatParams?: readonly string[];
  /** Extra "prompt too long" wordings beyond the common ones. */
  overflowSignatures?: RegExp[];
  /** The provider caches a prompt prefix only where requests mark it. */
  cacheMarkers?: 'anthropic' | 'bedrock';
  /** Present when the provider can make images (models of kind `image`). */
  images?: ImageApi;
  /** Present when the provider has a video job API (models of kind `video`). */
  videos?: VideoApi;
  /** Present when the provider has the OpenAI audio API (models of kind `transcription` and `speech`). */
  audio?: AudioApi;
  /** Audio types its chat models can be sent (transcription with `api: chat`); empty: none. Unset: wav and mp3. */
  hearsAudio?: readonly string[];
}

/** Extension point: plugins add providers with `ctx.register(LLM_PROVIDERS, type, descriptor)`. */
export const LLM_PROVIDERS = registryKind<ProviderDescriptor>('llm-provider');

/**
 * Ollama serves the OpenAI protocol under /v1. A root address (http://host:11434), with or
 * without /api, gets /v1 once (spec 05 LLM-030), so entries written either way work.
 */
export function ollamaBase(url: string): string {
  const root = url.replace(/\/+$/, '').replace(/\/(v1|api)$/, '');
  return `${root}/v1`;
}

/** The API root a provider entry talks to, with the type's default and Ollama's /v1 applied. */
export function providerBaseUrl(descriptor: Pick<ProviderDescriptor, 'type' | 'defaultBaseUrl'>, provider: Pick<ProviderEntry, 'base_url'>): string | undefined {
  const url = provider.base_url ?? descriptor.defaultBaseUrl;
  if (!url) return undefined;
  return descriptor.type === 'ollama' || descriptor.type === 'ollama-cloud' ? ollamaBase(url) : url.replace(/\/+$/, '');
}

function openAiCompatible(type: string, defaultBaseUrl: string | undefined, requiresApiKey: boolean, images?: ImageApi, audio?: AudioApi): ProviderDescriptor {
  const baseOf = (url: string) => (type === 'ollama' || type === 'ollama-cloud' ? ollamaBase(url) : url.replace(/\/+$/, ''));
  return {
    type,
    defaultBaseUrl,
    requiresApiKey,
    ...(images ? { images } : {}),
    ...(audio ? { audio } : {}),
    // The AI SDK's OpenAI-compatible adapter sends only these as input_audio.
    hearsAudio: ['audio/wav', 'audio/mpeg'],
    createChatModel({ provider, model, apiKey, fetch }) {
      const baseURL = provider.base_url ?? defaultBaseUrl;
      if (!baseURL) throw new Error(`provider '${provider.id}' (${type}) needs a base_url`);
      return createOpenAICompatible({ name: provider.id, baseURL: baseOf(baseURL), apiKey, headers: provider.headers, fetch, includeUsage: true }).chatModel(model);
    },
    createEmbeddingModel({ provider, model, apiKey, fetch }) {
      const baseURL = provider.base_url ?? defaultBaseUrl;
      if (!baseURL) throw new Error(`provider '${provider.id}' (${type}) needs a base_url`);
      return createOpenAICompatible({ name: provider.id, baseURL: baseOf(baseURL), apiKey, headers: provider.headers, fetch }).embeddingModel(model);
    },
  };
}

/**
 * Built-in providers: native Anthropic, Gemini and Bedrock adapters, and the providers that
 * speak the OpenAI chat-completions protocol.
 */
const anthropic: ProviderDescriptor = {
  type: 'anthropic',
  defaultBaseUrl: 'https://api.anthropic.com/v1',
  requiresApiKey: true,
  cacheMarkers: 'anthropic',
  providerOptionsKey: 'anthropic',
  hearsAudio: [],
  createChatModel: ({ provider, model, apiKey, fetch }) =>
    createAnthropic({ apiKey, headers: provider.headers, fetch, ...(provider.base_url ? { baseURL: provider.base_url.replace(/\/+$/, '') } : {}) }).languageModel(model),
};

const gemini: ProviderDescriptor = {
  type: 'gemini',
  defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  requiresApiKey: true,
  providerOptionsKey: 'google',
  hearsAudio: ['audio/wav', 'audio/mpeg', 'audio/aiff', 'audio/aac', 'audio/ogg', 'audio/flac'],
  createChatModel: ({ provider, model, apiKey, fetch }) =>
    createGoogle({ apiKey, headers: provider.headers, fetch, ...(provider.base_url ? { baseURL: provider.base_url.replace(/\/+$/, '') } : {}) }).languageModel(model),
  createEmbeddingModel: ({ provider, model, apiKey, fetch }) =>
    createGoogle({ apiKey, headers: provider.headers, fetch, ...(provider.base_url ? { baseURL: provider.base_url.replace(/\/+$/, '') } : {}) }).embeddingModel(model),
  images: {
    style: 'sdk',
    optionsKey: 'google',
    create: ({ provider, model, apiKey, fetch }) =>
      createGoogle({ apiKey, headers: provider.headers, fetch, ...(provider.base_url ? { baseURL: provider.base_url.replace(/\/+$/, '') } : {}) }).image(model),
  },
};

/** AWS credentials come from `api_key` (a Bedrock API key) or the usual AWS environment and profile chain. */
const bedrock: ProviderDescriptor = {
  type: 'bedrock',
  requiresApiKey: false,
  cacheMarkers: 'bedrock',
  providerOptionsKey: 'bedrock',
  createChatModel: ({ provider, model, apiKey, fetch }) =>
    createAmazonBedrock({ region: provider.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1', ...(apiKey ? { apiKey } : {}), headers: provider.headers, fetch, ...(provider.base_url ? { baseURL: provider.base_url } : {}) }).languageModel(model),
  createEmbeddingModel: ({ provider, model, apiKey, fetch }) =>
    createAmazonBedrock({ region: provider.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1', ...(apiKey ? { apiKey } : {}), headers: provider.headers, fetch, ...(provider.base_url ? { baseURL: provider.base_url } : {}) }).embeddingModel(model),
  images: {
    style: 'sdk',
    optionsKey: 'bedrock',
    quality: true,
    create: ({ provider, model, apiKey, fetch }) =>
      createAmazonBedrock({ region: provider.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1', ...(apiKey ? { apiKey } : {}), headers: provider.headers, fetch, ...(provider.base_url ? { baseURL: provider.base_url } : {}) }).image(model),
  },
};

export const BUILTIN_PROVIDERS: ProviderDescriptor[] = [
  anthropic,
  gemini,
  bedrock,
  openAiCompatible('openai-compatible', undefined, false, { style: 'openai' }, { style: 'openai' }),
  openAiCompatible('openai', 'https://api.openai.com/v1', true, { style: 'openai' }, { style: 'openai' }),
  openAiCompatible('ollama', 'http://localhost:11434/v1', false, { style: 'openai' }),
  openAiCompatible('ollama-cloud', 'https://ollama.com/v1', true, { style: 'openai' }),
  { ...openAiCompatible('openrouter', 'https://openrouter.ai/api/v1', true, { style: 'http', path: 'images' }, { style: 'openai' }), videos: { style: 'openrouter' } },
  openAiCompatible('groq', 'https://api.groq.com/openai/v1', true, undefined, { style: 'openai' }),
  openAiCompatible('xai', 'https://api.x.ai/v1', true, { style: 'openai' }),
  openAiCompatible('nvidia', 'https://integrate.api.nvidia.com/v1', true),
];

export function registerLlmSchema(registry: SchemaRegistry): void {
  registry.section(
    'providers',
    z
      .array(
        z.object({
          id: z.string().min(1).meta(meta({ description: 'Your name for this connection; models refer to it.' })),
          type: z.string().min(1).meta(meta({ description: 'Provider kind: anthropic, gemini, bedrock, ollama, ollama-cloud, openai, openrouter, groq, xai, nvidia, openai-compatible, or one added by a plugin.' })),
          region: z.string().optional().meta(meta({ description: 'AWS region (bedrock). Default: AWS_REGION, else us-east-1.' })),
          base_url: z.string().url().optional().meta(meta({ description: 'Address of the API. Unset: the provider\'s own. Needed for openai-compatible.' })),
          api_key: secretRef('API key, as a ${secret:NAME} reference.'),
          auth: OutboundAuth.optional().meta(meta({ description: 'Instead of api_key, for models behind a gateway of your company: `oauth_client` (a short-lived token from a login server), `header` (a key in a header of its own), `basic` or `identity`.' })),
          headers: z.record(z.string(), z.string()).default({}).meta(meta({ description: 'Extra HTTP headers sent with every request. Secrets are not filled in here; for a key use auth.' })),
        }).superRefine((p, ctx) => {
          if (!p.auth) return;
          if (p.api_key) ctx.addIssue({ code: 'custom', path: ['auth'], message: 'use api_key or auth, not both' });
          if (!PROVIDER_AUTH_MODES.includes(p.auth.mode)) ctx.addIssue({ code: 'custom', path: ['auth', 'mode'], message: `mode '${p.auth.mode}' does not work for models; use ${PROVIDER_AUTH_MODES.join(', ')}` });
        }),
      )
      .default([])
      .meta(meta({ impact: 'next_turn', mutableBy: 'agent_with_approval', description: 'Connections to model providers.' })),
  );
  registry.section(
    'models',
    z
      .array(
        z.object({
          id: z.string().min(1).meta(meta({ description: 'Your name for the model; positions, agents and fallbacks refer to it.' })),
          provider: z.string().min(1).meta(meta({ description: 'Id of an entry under providers.' })),
          model: z.string().min(1).meta(meta({ description: 'The provider\'s name for the model.' })),
          kind: z.enum(['chat', 'embedding', 'image', 'video', 'transcription', 'speech']).default('chat').meta(meta({ description: 'chat, embedding, image, video, transcription (speech to text) or speech (text to speech).' })),
          params: z
            .object({
              temperature: z.number().min(0).max(2).optional().meta(meta({ description: 'Chat models: how varied answers are, 0 to 2. Unset: the provider\'s default.' })),
              max_output_tokens: z.number().int().positive().optional().meta(meta({ description: 'Chat models: longest answer, in tokens. Unset: the provider\'s default.' })),
              top_p: z.number().min(0).max(1).optional().meta(meta({ description: 'Chat models: choose only among the likeliest words, 0 to 1. Unset: the provider\'s default.' })),
              reasoning: z.enum(REASONING_LEVELS).optional().meta(meta({ description: 'Chat models: reasoning effort (none, minimal, low, medium, high, xhigh, max). Sent as reasoning_effort to OpenAI-style providers, as a thinking budget to Anthropic, Gemini and Bedrock. Unset: the provider\'s default.' })),
              timeout_seconds: z.number().positive().optional().meta(meta({ description: 'Chat models: seconds to wait for the model to start answering, or between two parts of its answer. Unset: llm.timeout_seconds.' })),
              dimensions: z.number().int().positive().optional().meta(meta({ description: 'Embedding models: shorter vectors, where the model supports it.' })),
              query_prefix: z.string().optional().meta(meta({ description: 'Embedding models: text put before each search query (e.g. "query: ").' })),
              document_prefix: z.string().optional().meta(meta({ description: 'Embedding models: text put before each stored text (e.g. "passage: ").' })),
              batch_size: z.number().int().min(1).max(2048).optional().meta(meta({ description: 'Embedding models: texts per request (default 64).' })),
              size: z.string().min(1).optional().meta(meta({ description: 'Image and video models: size when a call names none, e.g. 1024x1024 (videos also 720p). Unset: the provider\'s default.' })),
              quality: z.string().min(1).optional().meta(meta({ description: 'Image models: quality when a call names none (OpenAI gpt-image: low, medium, high; DALL·E 3: standard, hd). Unset: the provider\'s default.' })),
              extra: z.record(z.string(), z.unknown()).optional().meta(meta({ description: 'Chat models: provider options, sent with every call — extra body fields for OpenAI-style providers (e.g. { provider: { order: [groq] } } for OpenRouter), the AI SDK\'s options for anthropic, gemini and bedrock. Image, video and audio models: extra request fields sent with every call (they never replace what a call sets), e.g. { aspect_ratio: "16:9" } for OpenRouter, { output_format: webp } for OpenAI, { duration: 8 } as a video default. Generic video endpoints also take control keys here: task_id_field, poll_base_url, status_field, done_values, failed_values, output_url_field, continue_url.' })),
              endpoint: z.string().min(1).optional().meta(meta({ description: 'Image, video and audio models: where requests go, a full URL or a path under the provider\'s base_url. Images: the body is {model, prompt, n, ...extra} and the answer must be {data:[{b64_json, media_type?}]}. Videos: a job API (submit, poll, download; see extra). Transcription and speech: the OpenAI audio API shape (default <base_url>/audio/transcriptions and /audio/speech). Needed for providers without a built-in API.' })),
              voice: z.string().min(1).optional().meta(meta({ description: 'Speech models: the voice when a call names none (most providers need one, e.g. OpenAI alloy, Groq Orpheus troy).' })),
              format: z.enum(SPEECH_FORMATS).optional().meta(meta({ description: 'Speech models: audio format, mp3 (default), wav, opus, aac or flac. Some providers make only wav (Groq).' })),
              api: z.enum(['audio', 'chat']).optional().meta(meta({ description: 'Transcription models: audio uses the provider\'s /audio/transcriptions (OpenAI, OpenRouter, Groq, OpenAI-compatible servers); chat sends the audio to a chat model that can hear (Gemini, OpenRouter audio-input models). Unset: audio where the provider has it, else chat.' })),
              language: z.string().regex(/^[a-z]{2,3}$/).optional().meta(meta({ description: 'Transcription models: the language spoken (ISO-639-1, e.g. en), when a call names none. Unset: detected.' })),
            })
            .prefault({}),
          context_window: z.number().int().positive().optional().meta(meta({ description: 'Tokens the model can take in one request. Unset: asked from the provider, else a built-in list, else llm.windows.default_tokens.' })),
          vision: z.boolean().optional().meta(meta({ description: 'Chat models: whether the model can see images (pictures people send, read_image). Unset: guessed from the model name (gpt-4o, gpt-4.1, gpt-5, claude, gemini, llama 4, qwen-vl, llava, …).' })),
          fallback: z.array(z.string()).default([]).meta(meta({ description: 'Model ids to try, in order, if this one fails before producing output.' })),
        }),
      )
      .default([])
      .meta(meta({ impact: 'next_turn', mutableBy: 'agent_with_approval', description: 'Registered models. Nothing is assumed: an empty list means no model is configured.' })),
  );
  registry.crossRef('llm-references', (config) => {
    const providers = new Set(((config.providers ?? []) as { id: string }[]).map((p) => p.id));
    const models = (config.models ?? []) as { id: string; provider: string; fallback?: string[] }[];
    const ids = new Set(models.map((m) => m.id));
    const out: { path: string; message: string }[] = [];
    for (const m of models) {
      if (!providers.has(m.provider)) out.push({ path: `models[${m.id}].provider`, message: `model '${m.id}' uses provider '${m.provider}', which is not defined under providers` });
      for (const f of m.fallback ?? []) if (!ids.has(f)) out.push({ path: `models[${m.id}].fallback`, message: `fallback '${f}' is not a registered model` });
    }
    for (const [position, id] of Object.entries((config.positions ?? {}) as Record<string, string>)) {
      if (!ids.has(id)) out.push({ path: `positions.${position}`, message: `points at model '${id}', which is not registered` });
    }
    return out;
  }, 'llm');
  registry.section(
    'positions',
    z
      .record(z.string(), z.string())
      .default({})
      .meta(meta({ impact: 'next_turn', mutableBy: 'agent_with_approval', description: 'Which model each consumer uses, e.g. agent, summarizer, heartbeat.' })),
  );
}
