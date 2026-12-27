import { describe, expect, it } from 'vitest';
import { MemorySecretStore, SecretResolver } from '@oneagento/config';
import type { Message } from '@oneagento/contracts';
import { Registry } from '@oneagento/kernel';
import { FakeClock, systemEvent, userMessage } from '@oneagento/testkit';
import { BUILTIN_PROVIDERS, Gateway, markCachePoints, toProviderPrompt } from '../src/index.ts';
import type { ProviderDescriptor } from '../src/index.ts';

/** Records what a native adapter sends, then answers with a server error so the call ends. */
async function sent(type: string, providerExtra: Record<string, unknown> = {}, params: Record<string, unknown> = {}, last: Message = userMessage('second')) {
  const requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fake = (async (url: string | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    requests.push({ url: String(url), headers, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    return new Response(JSON.stringify({ error: { message: 'stop here' } }), { status: 500, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const providers = new Registry<ProviderDescriptor>('llm-provider');
  for (const d of BUILTIN_PROVIDERS) providers.add(d.type, d, 'test');
  const config: Record<string, unknown> = {
    providers: [{ id: 'p', type, api_key: '${secret:KEY}', headers: {}, ...providerExtra }],
    models: [{ id: 'm', provider: 'p', model: type === 'gemini' ? 'gemini-2.5-flash' : type === 'bedrock' ? 'anthropic.claude-3-5-sonnet-20240620-v1:0' : 'claude-sonnet-4', kind: 'chat', params, fallback: [] }],
    positions: { agent: 'm' },
  };
  const gateway = new Gateway({ config: { get: <T,>(p: string) => config[p] as T }, secrets: new SecretResolver([new MemorySecretStore({ KEY: 'native-key' })]), providers, clock: new FakeClock(0), retry: { maxAttempts: 1 }, fetch: fake });
  const history = [
    { ...userMessage('x'), role: 'system_prompt' as const, author: undefined, parts: [{ type: 'text' as const, text: 'Be brief.' }] },
    userMessage('first'), { ...userMessage('answer'), role: 'assistant' as const, author: { kind: 'agent' as const } }, last,
  ];
  await gateway.generate({ model: { position: 'agent' }, messages: history }).catch(() => undefined);
  return requests;
}

describe('native providers (#15)', () => {
  // TST-0324 TST-0325
  it('Anthropic: native API, x-api-key, and cache markers on the system prompt and the last history message', async () => {
    const [r] = await sent('anthropic');
    expect(r?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(r?.headers['x-api-key']).toBe('native-key');
    expect(JSON.stringify(r?.body.system)).toContain('"cache_control":{"type":"ephemeral"}');
    const messages = r?.body.messages as { role: string; content: { cache_control?: unknown }[] }[];
    expect(messages.at(-2)?.content.at(-1)?.cache_control).toEqual({ type: 'ephemeral' });
    expect(messages.at(-1)?.content.at(-1)?.cache_control).toBeUndefined();
  });

  // TST-0143
  it('Anthropic: an engine event stays in its place as user text, and never joins the system prompt', async () => {
    const [r] = await sent('anthropic', {}, {}, systemEvent('job', 'The nightly job finished.'));
    const messages = r?.body.messages as { role: string }[];
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(JSON.stringify(messages.at(-1))).toContain('The nightly job finished.');
    expect(JSON.stringify(r?.body.system)).not.toContain('nightly');
  });

  it('Gemini: native API with its key header', async () => {
    const [r] = await sent('gemini');
    expect(r?.url).toMatch(/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.5-flash:streamGenerateContent/);
    expect(r?.headers['x-goog-api-key']).toBe('native-key');
  });

  // TST-0358
  it('Anthropic: a reply that stops because the window filled up is an answer, not an overflow error', async () => {
    const events = [
      { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial answer' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ];
    const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    const fake = (async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;
    const providers = new Registry<ProviderDescriptor>('llm-provider');
    for (const d of BUILTIN_PROVIDERS) providers.add(d.type, d, 'test');
    const config: Record<string, unknown> = {
      providers: [{ id: 'p', type: 'anthropic', api_key: '${secret:KEY}', headers: {} }],
      models: [{ id: 'm', provider: 'p', model: 'claude-sonnet-4', kind: 'chat', params: {}, fallback: [] }],
    };
    const gateway = new Gateway({ config: { get: <T,>(k: string) => config[k] as T }, secrets: new SecretResolver([new MemorySecretStore({ KEY: 'native-key' })]), providers, clock: new FakeClock(0), retry: { maxAttempts: 1 }, fetch: fake });
    const r = await gateway.generate({ model: { id: 'm' }, messages: [userMessage('hi')] });
    expect(r.text).toBe('Partial answer');
    expect(['length', 'other']).toContain(r.finishReason);
  });

  // TST-0281
  it('Bedrock: the region from the provider entry', async () => {
    const [r] = await sent('bedrock', { region: 'eu-west-1' });
    expect(r?.url).toMatch(/^https:\/\/bedrock-runtime\.eu-west-1\.amazonaws\.com\//);
  });

  // TST-0328 TST-0331
  it('leaves the prompt alone for providers that cache without markers', () => {
    const prompt = toProviderPrompt([{ ...userMessage('x'), role: 'system_prompt', author: undefined, parts: [{ type: 'text', text: 'S' }] }, userMessage('a'), userMessage('b')]);
    expect(markCachePoints(prompt, undefined)).toBe(prompt);
    const marked = markCachePoints(prompt, 'anthropic');
    expect(marked.map((m) => Boolean(m.providerOptions))).toEqual([true, true, false]);
    expect(prompt.every((m) => !m.providerOptions)).toBe(true);
  });
});

describe('provider addresses (spec 05 §4.1)', () => {
  // TST-0274
  it.each([
    ['openai', 'https://api.openai.com/v1/chat/completions'],
    ['openrouter', 'https://openrouter.ai/api/v1/chat/completions'],
    ['groq', 'https://api.groq.com/openai/v1/chat/completions'],
    ['xai', 'https://api.x.ai/v1/chat/completions'],
    ['nvidia', 'https://integrate.api.nvidia.com/v1/chat/completions'],
    ['ollama-cloud', 'https://ollama.com/v1/chat/completions'],
    ['anthropic', 'https://api.anthropic.com/v1/messages'],
  ])('%s sends chat requests to %s', async (type, url) => {
    const [r] = await sent(type);
    expect(r?.url).toBe(url);
  });

  // TST-0274
  it('gemini and bedrock send chat requests to their native endpoints', async () => {
    expect((await sent('gemini'))[0]?.url).toMatch(/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.5-flash:streamGenerateContent/);
    expect((await sent('bedrock', { region: 'ap-south-1' }))[0]?.url).toMatch(/^https:\/\/bedrock-runtime\.ap-south-1\.amazonaws\.com\/model\//);
  });

  // TST-0277
  it.each([
    ['openai', 'https://proxy.example.com/v1/', 'https://proxy.example.com/v1/chat/completions'],
    ['openai-compatible', 'http://vllm:8000/v1', 'http://vllm:8000/v1/chat/completions'],
    ['openrouter', 'https://llm-proxy.example.com/openrouter/v1/', 'https://llm-proxy.example.com/openrouter/v1/chat/completions'],
    ['anthropic', 'https://gateway.example.com/anthropic/v1/', 'https://gateway.example.com/anthropic/v1/messages'],
  ])('%s uses a custom base_url %s', async (type, base, url) => {
    const [r] = await sent(type, { base_url: base });
    expect(r?.url).toBe(url);
  });

  // TST-0279
  it('Bedrock without a region and without AWS_REGION uses us-east-1', async () => {
    const saved = { AWS_REGION: process.env.AWS_REGION, AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION };
    delete process.env.AWS_REGION;
    delete process.env.AWS_DEFAULT_REGION;
    try {
      expect((await sent('bedrock'))[0]?.url).toMatch(/^https:\/\/bedrock-runtime\.us-east-1\.amazonaws\.com\//);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    }
  });

  // TST-0283
  it('Ollama with no base_url is the local server at http://localhost:11434/v1', async () => {
    const [r] = await sent('ollama');
    expect(r?.url).toBe('http://localhost:11434/v1/chat/completions');
  });
});

describe('cache points (spec 05 §4.12)', () => {
  const sys = { ...userMessage('x'), role: 'system_prompt' as const, author: undefined, parts: [{ type: 'text' as const, text: 'S' }] };
  const promptOf = (n: number) => toProviderPrompt([sys, ...Array.from({ length: n }, (_, i) => userMessage(`m${i}`))]);
  const marked = (p: ReturnType<typeof markCachePoints>) => p.map((m) => Boolean(m.providerOptions));

  // TST-0326
  it('marks the system prompt and the message before the newest, leaving the middle untagged', () => {
    expect(marked(markCachePoints(promptOf(5), 'anthropic'))).toEqual([true, false, false, false, true, false]);
  });

  // TST-0327
  it('marks the same places for Bedrock, with its own cache point, and the request carries it', async () => {
    const [r] = await sent('bedrock', { region: 'eu-west-1' });
    expect(JSON.stringify(r?.body)).toContain('"cachePoint":{"type":"default"}');
    const out = markCachePoints(promptOf(5), 'bedrock');
    expect(marked(out)).toEqual([true, false, false, false, true, false]);
    expect(out[0]?.providerOptions).toEqual({ bedrock: { cachePoint: { type: 'default' } } });
    expect(markCachePoints(promptOf(5), 'anthropic')[0]?.providerOptions).toEqual({ anthropic: { cacheControl: { type: 'ephemeral' } } });
  });

  // TST-0329
  it('a first turn (system prompt and one message) only marks the system prompt, once', () => {
    const out = markCachePoints(promptOf(1), 'anthropic');
    expect(marked(out)).toEqual([true, false]);
    expect(out[0]?.providerOptions).toEqual({ anthropic: { cacheControl: { type: 'ephemeral' } } });
  });

  // TST-0330
  it('fewer than two messages is left alone', () => {
    for (const prompt of [promptOf(0), toProviderPrompt([userMessage('only')]), toProviderPrompt([])]) {
      expect(markCachePoints(prompt, 'anthropic')).toBe(prompt);
      expect(markCachePoints(prompt, 'bedrock')).toBe(prompt);
    }
  });
});

describe('per-model params on the wire (spec 05 D5)', () => {
  it('reasoning becomes reasoning_effort and extra becomes body fields for OpenAI-style providers', async () => {
    const [r] = await sent('openrouter', {}, { reasoning: 'high', extra: { provider: { order: ['groq'] }, transforms: ['middle-out'] } });
    expect(r?.body).toMatchObject({ reasoning_effort: 'high', provider: { order: ['groq'] }, transforms: ['middle-out'] });
  });

  it('reasoning becomes a thinking budget for Anthropic, and extra its provider options', async () => {
    const [r] = await sent('anthropic', {}, { reasoning: 'low', max_output_tokens: 8000 });
    expect(r?.body.thinking).toMatchObject({ type: expect.any(String) });
    const [x] = await sent('anthropic', {}, { extra: { thinking: { type: 'enabled', budgetTokens: 2048 } }, max_output_tokens: 8000 });
    expect(x?.body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
  });

  it('reasoning becomes thinkingConfig for Gemini', async () => {
    const [r] = await sent('gemini', {}, { reasoning: 'medium' });
    expect(JSON.stringify((r?.body as { generationConfig?: unknown }).generationConfig)).toMatch(/thinking/i);
  });
});

describe('keys and error messages (spec 17 ISS-053, ISS-131)', () => {
  function twoProviders(answer: (url: string) => Response) {
    const requests: { url: string; headers: Record<string, string> }[] = [];
    const fake = (async (url: string | URL, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
      requests.push({ url: String(url), headers });
      return answer(String(url));
    }) as typeof fetch;
    const providers = new Registry<ProviderDescriptor>('llm-provider');
    for (const d of BUILTIN_PROVIDERS) providers.add(d.type, d, 'test');
    const config: Record<string, unknown> = {
      providers: [
        { id: 'router', type: 'openrouter', api_key: '${secret:OPENROUTER_API_KEY}', headers: {} },
        { id: 'box', type: 'openai-compatible', base_url: 'http://vllm.local:8000/v1', headers: {} },
      ],
      models: [
        { id: 'paid', provider: 'router', model: 'vendor/big', kind: 'chat', params: {}, fallback: [] },
        { id: 'local', provider: 'box', model: 'qwen3', kind: 'chat', params: {}, fallback: [] },
      ],
    };
    const gateway = new Gateway({ config: { get: <T,>(k: string) => config[k] as T }, secrets: new SecretResolver([new MemorySecretStore({ OPENROUTER_API_KEY: 'sk-or-secret' })]), providers, clock: new FakeClock(0), retry: { maxAttempts: 1 }, fetch: fake });
    return { gateway, requests };
  }
  const failing = (status: number) => () => new Response(JSON.stringify({ error: { message: status === 401 ? 'No auth credentials found' : 'model not found' } }), { status, headers: { 'content-type': 'application/json' } });

  it('a provider without an api_key never gets another provider\'s key or a vendor environment variable', async () => {
    const saved = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-from-env';
    try {
      const { gateway, requests } = twoProviders(failing(401));
      await gateway.generate({ model: { id: 'local' }, messages: [userMessage('hi')] }).catch(() => undefined);
      await gateway.generate({ model: { id: 'paid' }, messages: [userMessage('hi')] }).catch(() => undefined);
      expect(requests.map((r) => [r.url, r.headers.authorization ?? null])).toEqual([
        ['http://vllm.local:8000/v1/chat/completions', null],
        ['https://openrouter.ai/api/v1/chat/completions', 'Bearer sk-or-secret'],
      ]);
    } finally {
      if (saved === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = saved;
    }
  });

  it('a rejected key names the model, the provider type, its base_url and the secret to set', async () => {
    const { gateway } = twoProviders(failing(401));
    await expect(gateway.generate({ model: { id: 'paid' }, messages: [userMessage('hi')] })).rejects.toMatchObject({
      kind: 'auth',
      message: expect.stringMatching(/^model 'paid' \(vendor\/big\) at provider 'router' \(openrouter, https:\/\/openrouter\.ai\/api\/v1\): the provider rejected the credentials \(HTTP 401\) — check the key in secret OPENROUTER_API_KEY/),
    });
  });

  it('an unknown model and an unreachable server say which address to check', async () => {
    const { gateway } = twoProviders(failing(404));
    await expect(gateway.generate({ model: { id: 'local' }, messages: [userMessage('hi')] })).rejects.toMatchObject({
      kind: 'bad_request',
      message: expect.stringMatching(/^model 'local' \(qwen3\) at provider 'box' \(openai-compatible, http:\/\/vllm\.local:8000\/v1\): model or endpoint not found \(HTTP 404\).* — check that 'qwen3' is a model this provider serves and that base_url is right$/),
    });
    const down = twoProviders(() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
    await expect(down.gateway.generate({ model: { id: 'local' }, messages: [userMessage('hi')] })).rejects.toMatchObject({
      kind: 'network',
      message: expect.stringMatching(/^model 'local' \(qwen3\) at provider 'box' \(openai-compatible, http:\/\/vllm\.local:8000\/v1\): .* — check base_url and that the server is reachable$/),
    });
  });
});
