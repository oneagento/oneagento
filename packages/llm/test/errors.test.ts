import { APICallError } from '@ai-sdk/provider';
import { describe, expect, it } from 'vitest';
import { classifyError } from '../src/index.ts';

const api = (statusCode: number | undefined, message: string, responseBody = '') =>
  new APICallError({ message, url: 'https://example.test/v1/chat/completions', requestBodyValues: {}, statusCode, responseBody, isRetryable: statusCode === undefined || statusCode >= 500 });

describe('context overflow wordings (spec 05 LLM-150..155)', () => {
  // TST-0333 TST-0335 TST-0337 TST-0338 TST-0340 TST-0342 TST-0343 TST-0344 TST-0345 TST-0346 TST-0347 TST-0348 TST-0349 TST-0350
  it.each([
    ['openai', 400, "This model's maximum context length is 128000 tokens. However, your messages resulted in 130512 tokens.", 128000],
    ['openai code only', 400, '{"error":{"code":"context_length_exceeded","message":"something new"}}', undefined],
    ['xai', 400, 'This model\'s maximum prompt length is 131072 but the request contains 200000 tokens.', 131072],
    ['anthropic', 400, 'prompt is too long: 210000 tokens > 200000 maximum', 200000],
    ['anthropic with output', 400, 'input length and `max_tokens` exceed context limit: 195000 + 8192 > 200000, decrease input length or `max_tokens` and try again', 200000],
    ['gemini', 400, 'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).', 1048576],
    ['gemini bare', 400, 'The input token count exceeds the maximum number of tokens allowed.', undefined],
    ['bedrock', 400, 'ValidationException: Input is too long for requested model.', undefined],
    ['groq', 400, 'Please reduce the length of the messages or completion.', undefined],
    ['openrouter', 400, 'This endpoint\'s maximum context length is 32768 tokens. However, you requested about 40000 tokens.', 32768],
    ['mistral / vllm', 400, 'Prompt contains 40000 tokens and 0 draft tokens, too large for model with 32768 maximum context length', 32768],
    ['llama.cpp', 400, 'the request exceeds the available context size (8192 tokens), try increasing it', 8192],
    ['litellm', 400, 'litellm.ContextWindowExceededError: ContextWindowExceeded', undefined],
    ['no provider, plain error', undefined, 'maximum context length is 8,192 tokens', 8192],
  ])('%s → context_overflow', (_name, status, message, limit) => {
    const e = classifyError(api(status as number | undefined, message as string));
    expect(e.kind).toBe('context_overflow');
    expect(e.limitTokens).toBe(limit);
  });

  // TST-0354 TST-0355 TST-0356 TST-0357 TST-0359 TST-0360 TST-0361 TST-0362 TST-0365
  it.each([
    ['invalid api key', 401, 'Incorrect API key provided', 'auth'],
    ['bad parameter', 400, "Unsupported parameter: 'foo'", 'bad_request'],
    ['output max_tokens too large', 400, 'max_tokens: 99999 > 8192, which is the maximum allowed number of output tokens for this model', 'bad_request'],
    ['anthropic output window stop', 400, 'max_tokens is too large for this model', 'bad_request'],
    ['rate limit TPM', 429, 'Rate limit reached for model in organization on tokens per min (TPM): Limit 30000', 'rate_limit'],
    ['groq request too large for TPM', 413, 'Request too large for model `llama-3.3-70b` in organization on tokens per minute (TPM): Limit 6000, Requested 9000', 'bad_request'],
    ['content filter', 400, "The response was filtered due to the prompt triggering the content management policy", 'bad_request'],
    ['gemini invalid argument', 400, 'Request contains an invalid argument.', 'bad_request'],
    ['groq tool validation', 400, '{"error":{"code":"tool_use_failed","failed_generation":"<function=x>"}}', 'tool_validation'],
  ])('%s → %s', (_name, status, message, kind) => {
    expect(classifyError(api(status as number, message as string)).kind).toBe(kind);
  });

  // TST-0363
  it('never throws, whatever it is given', () => {
    for (const odd of [Object.create(null), null, undefined, 42, { toString: () => { throw new Error('no'); } }, Symbol('s')]) {
      expect(() => classifyError(odd)).not.toThrow();
    }
    expect(classifyError(Object.create(null)).kind).toBe('unknown');
  });
});
