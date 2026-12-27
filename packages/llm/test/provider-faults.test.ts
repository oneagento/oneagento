/** Real HTTP and SSE failures through the real provider client (P8-05 chaos). */
import { afterEach, describe, expect, it } from 'vitest';
import { MemorySecretStore, SecretResolver } from '@oneagento/config';
import { LlmError, systemClock } from '@oneagento/contracts';
import type { ChatChunk, ChatResult } from '@oneagento/contracts';
import { Registry } from '@oneagento/kernel';
import { FaultModelServer, userMessage } from '@oneagento/testkit';
import type { ModelStep } from '@oneagento/testkit';
import { BUILTIN_PROVIDERS, Gateway } from '../src/index.ts';
import type { ProviderDescriptor } from '../src/index.ts';

const servers: FaultModelServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

/** Each model has its own server, answering from its list and then with "ok". */
async function setup(steps: Record<string, ModelStep[]>, opts: { fallback?: string[]; attempts?: number; breaker?: { failures: number; cooldownMs: number } } = {}) {
  const at: Record<string, FaultModelServer> = {};
  const providers: unknown[] = [];
  for (const [id, list] of Object.entries(steps)) {
    const s = new FaultModelServer((_r, n) => list[n - 1] ?? { do: 'answer', text: 'ok' });
    servers.push(s);
    at[id] = s;
    providers.push({ id, type: 'openai-compatible', base_url: await s.listen(), headers: {} });
  }
  const config: Record<string, unknown> = {
    providers, positions: { agent: 'main' },
    models: Object.keys(steps).map((id) => ({ id, provider: id, model: id, kind: 'chat', params: { timeout_seconds: 0.25 }, fallback: id === 'main' ? opts.fallback ?? [] : [] })),
  };
  const registry = new Registry<ProviderDescriptor>('llm-provider');
  for (const d of BUILTIN_PROVIDERS) registry.add(d.type, d, 'test');
  const gateway = new Gateway({
    config: { get: <T,>(path: string) => config[path] as T }, secrets: new SecretResolver([new MemorySecretStore({})]), providers: registry, clock: systemClock,
    retry: { maxAttempts: opts.attempts ?? 2, baseDelayMs: 1 }, ...(opts.breaker ? { breaker: () => opts.breaker as { failures: number; cooldownMs: number } } : {}),
  });
  return { gateway, at };
}

async function ask(gateway: Gateway): Promise<{ result?: ChatResult; error?: LlmError; chunks: ChatChunk[] }> {
  const chunks: ChatChunk[] = [];
  const stream = gateway.stream({ model: { id: 'main' }, messages: [userMessage('hi')] });
  stream.result.catch(() => undefined);
  try {
    for await (const c of stream) chunks.push(c);
    return { result: await stream.result, chunks };
  } catch (err) {
    return { error: err as LlmError, chunks };
  }
}
const idle = (s: FaultModelServer | undefined) => expect.poll(() => s?.open).toBe(0);

describe('provider failures before any output are retried', () => {
  it.each<[string, ModelStep]>([
    ['429 with Retry-After', { do: 'status', status: 429, headers: { 'retry-after': '0' } }],
    ['429 without', { do: 'status', status: 429 }],
    ['500', { do: 'status', status: 500 }],
    ['502 with an HTML body', { do: 'status', status: 502, body: '<html>Bad gateway</html>' }],
    ['503', { do: 'status', status: 503 }],
    ['a dropped connection', { do: 'reset' }],
    ['no answer at all', { do: 'hang' }],
    ['a connection dropped after the headers', { do: 'cut' }],
    ['a stream that ends with nothing in it', { do: 'truncate' }],
    ['half a JSON document', { do: 'garbage' }],
    ['an HTML page with status 200', { do: 'garbage', body: '<html>sign in to the wifi</html>' }],
    ['an overloaded error inside the stream', { do: 'error-event', message: 'Overloaded', code: 502 }],
    ['a rate limit inside the stream', { do: 'error-event', message: 'Slow down', code: 429 }],
    ['a finished but empty answer', { do: 'empty' }],
  ])('%s', async (_name, step) => {
    const { gateway, at } = await setup({ main: [step] });
    const { result, chunks } = await ask(gateway);
    expect(result?.text).toBe('ok');
    expect(at.main?.requests).toHaveLength(2);
    expect(chunks.filter((c) => c.type === 'retry')).toHaveLength(1);
    await idle(at.main);
  });
});

describe('failures after output', () => {
  it.each<[string, ModelStep]>([
    ['a dropped connection', { do: 'cut', text: 'half an ' }],
    ['a stream that ends without its finish reason', { do: 'truncate', text: 'half an ' }],
    ['an error inside the stream', { do: 'error-event', text: 'half an ', message: 'Overloaded', code: 502 }],
  ])('%s is an error, never a shorter answer, and is not asked again', async (_name, step) => {
    const { gateway, at } = await setup({ main: [step], other: [] }, { fallback: ['other'] });
    const { result, error } = await ask(gateway);
    expect(result).toBeUndefined();
    expect(error).toMatchObject({ producedOutput: true });
    expect(['network', 'server_error']).toContain(error?.kind);
    expect(error?.message).not.toMatch(/process successful response|finish reason|[{}]/);
    expect(at.main?.requests).toHaveLength(1);
    expect(at.other?.requests).toHaveLength(0);
  });

  // The engine runs tools from the result only, so a call that is not in one cannot run.
  it('a tool call cut off half way gives an error and no result, so it never runs', async () => {
    const { gateway } = await setup({ main: [{ do: 'truncate', toolCall: { name: 'delete_file', partialArgs: '{"file_path":"a' } }] }, { attempts: 1 });
    const { result, error } = await ask(gateway);
    expect(result).toBeUndefined();
    expect(error).toBeInstanceOf(LlmError);
  });

  it('a slow answer that keeps coming is not cut', async () => {
    const { gateway } = await setup({ main: [{ do: 'answer', text: 'one two three four five', trickleMs: 90 }] });
    expect((await ask(gateway)).result?.text).toBe('one two three four five');
  });
});

describe('empty answers', () => {
  it('are asked for once more, then of the fallback model, and every try counts as used tokens', async () => {
    const { gateway, at } = await setup({ main: [{ do: 'empty' }, { do: 'empty' }], other: [] }, { fallback: ['other'], attempts: 5 });
    const { result } = await ask(gateway);
    expect(result).toMatchObject({ text: 'ok', model: { id: 'other' }, usage: { inputTokens: 30, outputTokens: 5 } });
    expect(at.main?.requests).toHaveLength(2);
  });

  it('are returned as they are when nothing better comes', async () => {
    const { gateway } = await setup({ main: [{ do: 'empty' }, { do: 'empty' }, { do: 'empty' }], other: [{ do: 'status', status: 401 }] }, { fallback: ['other'] });
    expect((await ask(gateway)).result).toMatchObject({ text: '', toolCalls: [], usage: { inputTokens: 20 } });
  });
});

describe('the circuit breaker', () => {
  it('takes many calls failing at the same moment for one failure, and still opens when they go on failing', async () => {
    // Ten calls under way when the connection breaks; the provider is fine again right after.
    const hiccup = await setup({ main: Array.from({ length: 10 }, (): ModelStep => ({ do: 'reset' })) }, { attempts: 3, breaker: { failures: 3, cooldownMs: 60_000 } });
    const answers = await Promise.all(Array.from({ length: 10 }, () => ask(hiccup.gateway)));
    expect(answers.map((a) => a.result?.text ?? a.error?.message)).toEqual(Array.from({ length: 10 }, () => 'ok'));

    const down = await setup({ main: Array.from({ length: 200 }, (): ModelStep => ({ do: 'reset' })) }, { attempts: 5, breaker: { failures: 3, cooldownMs: 60_000 } });
    const failed = await Promise.all(Array.from({ length: 10 }, () => ask(down.gateway)));
    expect(failed.every((a) => a.error)).toBe(true);
    expect((await ask(down.gateway)).error?.message).toContain('are paused');
    // Three rounds of ten at most, not five.
    expect(down.at.main?.requests.length).toBeLessThanOrEqual(35);
  });

  it('lets another probe through when the first one was abandoned mid-answer', async () => {
    const down: ModelStep = { do: 'status', status: 503 };
    const { gateway, at } = await setup({ main: [down, { do: 'answer', text: 'a long answer nobody reads to the end', trickleMs: 20 }] }, { attempts: 1, breaker: { failures: 1, cooldownMs: 30 } });
    expect((await ask(gateway)).error?.kind).toBe('server_error');
    expect((await ask(gateway)).error?.message).toContain('are paused');
    await new Promise((r) => setTimeout(r, 40));
    const probe = gateway.stream({ model: { id: 'main' }, messages: [userMessage('hi')] });
    probe.result.catch(() => undefined);
    for await (const c of probe) if (c.type === 'text_delta') break;
    await idle(at.main);
    expect((await ask(gateway)).result?.text).toBe('ok');
  });
});
