import { APICallError } from '@ai-sdk/provider';
import { LlmError } from '@oneagento/contracts';

/**
 * Wording providers use when the prompt is too long for the model (spec 05 LLM-154). The
 * specific ones name a provider's own phrasing; the loose ones are skipped when the text
 * also talks about rate limits (LLM-153), so "request too large … tokens per minute" from
 * Groq is a rate limit, not an overflow.
 */
export const OVERFLOW_SIGNATURES: RegExp[] = [
  /context[_ ]length[_ ]exceeded/i,
  /context[_ ]window[_ ]exceeded|ContextWindowExceeded/i,
  /maximum context length/i,
  /prompt is too long/i,
  /input length and `?max_tokens`? exceed context limit/i,
  /input token count\s*(?:\(?\d[\d,]*\)?\s*)?exceeds the maximum number of tokens allowed/i,
  /maximum prompt length is/i,
  /too large for model with [\d,]+ maximum context length/i,
  /exceeds the available context size/i,
  /input is too long for (the )?requested model/i,
  /input is too long/i,
  /input tokens exceed the configured limit/i,
];
const LOOSE_OVERFLOW: RegExp[] = [
  /context window/i,
  /too many (input |prompt )?tokens/i,
  /exceeds? the (model'?s? )?(maximum|max) (context|input|token)/i,
  /reduce the length of the messages/i,
  /request too large/i,
];
const RATE_WORDS = /rate.?limit|tokens per min|\bTPM\b|\bTPD\b|per minute|quota|resource.?exhausted|too many requests/i;
const TOOL_VALIDATION = /tool_use_failed|failed_generation|tool.{0,40}(validation|did not match|schema)/i;

/** Whether provider text says the prompt was too long; never for rate-limit wording. */
export function isOverflow(text: string, extra: RegExp[] = []): boolean {
  if ([...OVERFLOW_SIGNATURES, ...extra].some((re) => re.test(text))) return !RATE_WORDS.test(text) || /context[_ ]length[_ ]exceeded/i.test(text);
  return !RATE_WORDS.test(text) && LOOSE_OVERFLOW.some((re) => re.test(text));
}

function retryAfterMs(headers: Record<string, string> | undefined): number | undefined {
  if (!headers) return undefined;
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const ms = lower['retry-after-ms'];
  if (ms && Number.isFinite(Number(ms))) return Number(ms);
  const s = lower['retry-after'];
  if (!s) return undefined;
  if (Number.isFinite(Number(s))) return Number(s) * 1000;
  const date = Date.parse(s);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** The model's limit, when the wording says it (spec 05 LLM-154 table). */
export function limitFrom(text: string): number | undefined {
  const patterns = [
    /prompt is too long:\s*[\d,]+\s*tokens?\s*>\s*([\d,]+)/i,
    /exceed context limit:\s*[\d,]+\s*\+\s*[\d,]+\s*>\s*([\d,]+)/i,
    /maximum number of tokens allowed \(?([\d,]+)\)?/i,
    /maximum prompt length is\s*([\d,]+)/i,
    /too large for model with\s*([\d,]+)\s*maximum context length/i,
    /available context size \(([\d,]+)\s*tokens?\)/i,
    /(?:maximum context length is|context (?:window|length) of|limit of|max(?:imum)? (?:of )?)\s*([\d,]{4,})\s*tokens?/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    const n = m?.[1] ? Number(m[1].replace(/,/g, '')) : NaN;
    if (n > 0) return n;
  }
  return undefined;
}

/** Text of anything thrown, without ever throwing (an object without a prototype has no toString). */
function textOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return typeof err === 'string' ? err : JSON.stringify(err) ?? String(err);
  } catch {
    return Object.prototype.toString.call(err);
  }
}

/** Turns anything a provider call can throw into a typed LlmError. Never matches on our own text. */
export function classifyError(err: unknown, opts: { provider?: string; producedOutput?: boolean; extraOverflow?: RegExp[] } = {}): LlmError {
  try {
    return classify(err, opts);
  } catch (raw) {
    // Classification never fails the caller (spec 05 LLM-150).
    return new LlmError('unknown', textOf(raw).slice(0, 300), { provider: opts.provider, producedOutput: opts.producedOutput ?? false, cause: err });
  }
}

function classify(err: unknown, opts: { provider?: string; producedOutput?: boolean; extraOverflow?: RegExp[] }): LlmError {
  if (err instanceof LlmError) return err;
  const base = { provider: opts.provider, producedOutput: opts.producedOutput ?? false, cause: err };
  const name = err instanceof Error ? err.name : '';
  const message = textOf(err);

  if (name === 'AbortError' || name === 'TimeoutError') return new LlmError('cancelled', 'the model call was cancelled', base);

  if (APICallError.isInstance(err)) {
    const status = err.statusCode;
    const body = `${message}\n${err.responseBody ?? ''}`;
    const overflow = isOverflow(body, opts.extraOverflow);
    const common = { ...base, status };
    if (TOOL_VALIDATION.test(body) && (status === undefined || status === 400 || status === 422)) {
      return new LlmError('tool_validation', `the model produced a tool call the provider rejected: ${firstLine(message)}`, common);
    }
    if (overflow && (status === undefined || status === 400 || status === 413 || status === 422)) {
      return new LlmError('context_overflow', 'the conversation is too long for this model', { ...common, limitTokens: limitFrom(body) });
    }
    if (status === 401 || status === 403) return new LlmError('auth', `the provider rejected the credentials (HTTP ${status})`, common);
    if (status === 402) return new LlmError('auth', `the provider account has no credit or active plan (HTTP 402): ${firstLine(message)}`, common);
    if (status === 429) return new LlmError('rate_limit', 'the provider is rate limiting requests', { ...common, retryAfterMs: retryAfterMs(err.responseHeaders) });
    if (status === 408 || (status !== undefined && status >= 500)) return new LlmError('server_error', `the provider failed (HTTP ${status})`, { ...common, retryAfterMs: retryAfterMs(err.responseHeaders) });
    if (status === 404) return new LlmError('bad_request', `model or endpoint not found (HTTP 404): ${firstLine(message)}`, common);
    if (status !== undefined && status >= 400) return new LlmError('bad_request', `the provider rejected the request (HTTP ${status}): ${firstLine(message)}`, common);
    // A 200 whose body then broke off: the adapter only says it could not process the response.
    if (status !== undefined) return new LlmError('network', 'the connection broke while the provider was answering', common);
    return new LlmError(err.isRetryable ? 'network' : 'unknown', firstLine(message), common);
  }

  // An error the provider reports inside a stream it had already started (HTTP 200): the body says what it is.
  const reported = streamError(err);
  if (reported) {
    if (isOverflow(reported.text, opts.extraOverflow)) return new LlmError('context_overflow', 'the conversation is too long for this model', { ...base, limitTokens: limitFrom(reported.text) });
    const says = `: ${firstLine(reported.message)}`;
    if (reported.status === 429 || /rate.?limit/i.test(reported.type)) return new LlmError('rate_limit', `the provider is rate limiting requests${says}`, base);
    if (reported.status === 401 || reported.status === 403) return new LlmError('auth', `the provider rejected the credentials${says}`, base);
    if ((reported.status ?? 0) >= 500 || /overloaded|server.?error|unavailable|internal|timeout/i.test(reported.type)) return new LlmError('server_error', `the provider failed while answering${says}`, base);
    if ((reported.status ?? 0) >= 400 || /invalid.?request/i.test(reported.type)) return new LlmError('bad_request', `the provider rejected the request${says}`, base);
  }
  // Not the protocol: half a JSON document, an HTML page from a proxy, a stream without its end.
  if (BROKEN_ANSWER.has(name)) return new LlmError('server_error', 'the provider sent a broken or incomplete answer', base);

  const code = (err as { code?: string; cause?: { code?: string } } | null)?.code ?? (err as { cause?: { code?: string } } | null)?.cause?.code;
  if (name === 'TypeError' || (code && /^(ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|UND_ERR)/.test(code))) {
    return new LlmError('network', `could not reach the provider: ${firstLine(message)}`, base);
  }
  if (isOverflow(message, opts.extraOverflow)) return new LlmError('context_overflow', 'the conversation is too long for this model', { ...base, limitTokens: limitFrom(message) });
  if (TOOL_VALIDATION.test(message)) return new LlmError('tool_validation', `the model produced a tool call the provider rejected: ${firstLine(message)}`, base);
  return new LlmError('unknown', firstLine(message), base);
}

const BROKEN_ANSWER = new Set(['AI_InvalidResponseDataError', 'AI_JSONParseError', 'AI_TypeValidationError', 'AI_EmptyResponseBodyError']);

/** `{message, type, code}` as providers put it in a stream's error event, however deep the adapter leaves it. */
function streamError(err: unknown): { message: string; type: string; status?: number; text: string } | undefined {
  if (err instanceof Error || typeof err !== 'object' || err === null) return undefined;
  const nested = (err as { error?: unknown }).error;
  const e = (typeof nested === 'object' && nested !== null ? nested : err) as Record<string, unknown>;
  if (typeof e.message !== 'string') return undefined;
  const code = Number(e.code ?? e.status);
  return {
    message: e.message, type: [e.type, e.code, e.status].filter((v) => typeof v === 'string').join(' '),
    ...(Number.isInteger(code) && code >= 400 && code < 600 ? { status: code } : {}), text: textOf(err),
  };
}

function firstLine(text: string): string {
  return (text.split('\n')[0] ?? text).slice(0, 300);
}
