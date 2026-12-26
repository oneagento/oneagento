import { z } from 'zod';
import type { Message, ToolCallPart, Usage } from './message.ts';

export const LlmErrorKind = z.enum([
  'context_overflow', 'tool_validation', 'bad_request', 'auth', 'rate_limit', 'server_error', 'network', 'cancelled', 'budget', 'unknown',
]);
export type LlmErrorKind = z.infer<typeof LlmErrorKind>;

const TRANSIENT: ReadonlySet<LlmErrorKind> = new Set(['rate_limit', 'server_error', 'network']);

/** Typed model-call failure; callers branch on `kind`, never on message text. */
export class LlmError extends Error {
  readonly kind: LlmErrorKind;
  readonly transient: boolean;
  readonly retryAfterMs?: number;
  readonly limitTokens?: number;
  readonly provider?: string;
  readonly status?: number;
  /** True once the failed call had already produced text or tool calls. */
  readonly producedOutput: boolean;

  constructor(
    kind: LlmErrorKind,
    message: string,
    opts: { retryAfterMs?: number; limitTokens?: number; provider?: string; status?: number; producedOutput?: boolean; cause?: unknown } = {},
  ) {
    super(message, { cause: opts.cause });
    this.name = 'LlmError';
    this.kind = kind;
    this.transient = TRANSIENT.has(kind);
    this.retryAfterMs = opts.retryAfterMs;
    this.limitTokens = opts.limitTokens;
    this.provider = opts.provider;
    this.status = opts.status;
    this.producedOutput = opts.producedOutput ?? false;
  }
}

export interface ToolSchema {
  name: string;
  description: string;
  /** JSON Schema of the arguments object. */
  parameters: Record<string, unknown>;
}

export type ModelRef = { id: string } | { position: string };

export interface ChatRequest {
  model: ModelRef;
  messages: readonly Message[];
  tools?: readonly ToolSchema[];
  signal?: AbortSignal;
  fallback?: readonly ModelRef[];
  telemetry?: { sessionId?: string; turnId?: string; purpose?: string };
}

export type ChatChunk =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call'; call: ToolCallPart }
  | { type: 'retry'; attempt: number; delayMs: number; error: LlmErrorKind }
  | { type: 'fallback'; from: string; to: string };

export interface ChatResult {
  text: string;
  toolCalls: ToolCallPart[];
  usage: Usage;
  model: { id: string; provider: string; providerMessageId?: string };
  finishReason: 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'other';
}

export interface ChatStream extends AsyncIterable<ChatChunk> {
  /** Resolves when the stream ends; rejects with LlmError. */
  readonly result: Promise<ChatResult>;
}

/** Which model wrote a set of vectors. Vectors from different models must never be compared. */
export interface EmbeddingIdentity {
  /** Registry id (a label; not part of the compatibility check). */
  modelId: string;
  /** Provider type (openai, gemini, ollama…), lower case. */
  provider: string;
  /** The provider's model name. */
  model: string;
  /** Vector length, once known. */
  dims?: number;
}

export interface EmbedRequest {
  /** An embedding model, by id or position (default position: `embedding`). */
  model?: ModelRef;
  texts: readonly string[];
  /** Queries and stored documents may get different prefixes. */
  purpose: 'query' | 'document';
  signal?: AbortSignal;
}

export interface EmbedResult {
  vectors: number[][];
  identity: EmbeddingIdentity;
  tokens: number;
}

export interface LlmGateway {
  stream(request: ChatRequest): ChatStream;
  generate(request: ChatRequest): Promise<ChatResult>;
  /** Text embeddings. Never falls back to another model. Absent on gateways without embeddings. */
  embed?(request: EmbedRequest): Promise<EmbedResult>;
  /** The embedding model a request would use, without calling it; undefined when none is configured. */
  embeddingIdentity?(model?: ModelRef): EmbeddingIdentity | undefined;
}
