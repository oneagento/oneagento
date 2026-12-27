import { describe, expect, it } from 'vitest';
import { MemorySecretStore, SecretResolver } from '@oneagento/config';
import { silentLogger } from '@oneagento/kernel';
import { FakeClock } from '@oneagento/testkit';
import { ModelInfoService } from '../src/index.ts';
import type { LimitRecord, LimitStore } from '../src/index.ts';

function memoryStore(): LimitStore & { rows: LimitRecord[] } {
  const rows: LimitRecord[] = [];
  return {
    rows,
    load: async () => [...rows],
    save: async (r) => {
      const i = rows.findIndex((x) => x.key === r.key && x.kind === r.kind);
      if (i >= 0) rows[i] = r;
      else rows.push(r);
    },
    delete: async ({ key }) => {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i]?.key === key) rows.splice(i, 1);
      return before - rows.length;
    },
  };
}

function service(values: Record<string, unknown>, opts: { store?: LimitStore; fetch?: typeof fetch; clock?: FakeClock } = {}) {
  const config = { get: <T,>(path: string) => values[path] as T };
  return new ModelInfoService({ config, secrets: new SecretResolver([new MemorySecretStore({ KEY: 'k' })]), clock: opts.clock ?? new FakeClock(1_000_000), logger: silentLogger, store: opts.store, fetch: opts.fetch });
}

const model = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, provider: 'p', model: name, kind: 'chat', params: {}, fallback: [], ...extra });

describe('model windows (#16)', () => {
  // TST-0377 TST-0389
  it('takes config first, then a known family, then the default, and leaves room for the answer', () => {
    const s = service({
      providers: [{ id: 'p', type: 'openrouter', headers: {} }],
      models: [model('cfg', 'anything', { context_window: 50_000, params: { max_output_tokens: 4000 } }), model('known', 'anthropic/claude-sonnet-4'), model('odd', 'my-local-thing')],
    });
    expect(s.resolve('cfg')).toMatchObject({ window: 50_000, source: 'config', effectiveBudget: 46_000, limitIncludesOutput: true });
    expect(s.resolve('known')).toMatchObject({ window: 200_000, source: 'known' });
    expect(s.resolve('odd')).toMatchObject({ window: 32_000, source: 'default', hint: expect.stringContaining('models[odd].context_window') });
    expect(s.resolve('missing').source).toBe('default');
  });

  // TST-0382 TST-0387 TST-0391
  it('learns a smaller window from an overflow, never a larger one, and keeps it across restarts', async () => {
    const store = memoryStore();
    const values = { providers: [{ id: 'p', type: 'openrouter', headers: {} }], models: [model('m', 'meta-llama/llama-3.3-70b')] };
    const s = service(values, { store });
    expect(s.resolve('m')).toMatchObject({ window: 131_072, source: 'known' });
    await s.learn('m', 200_000);
    expect(s.resolve('m').source).toBe('known');
    await s.learn('m', 60_000);
    expect(s.resolve('m')).toMatchObject({ window: 60_000, source: 'learned' });
    const again = service(values, { store });
    await again.load();
    expect(again.resolve('m')).toMatchObject({ window: 60_000, source: 'learned' });
    await again.reset('m');
    expect(again.resolve('m').source).toBe('known');
    expect(store.rows).toEqual([]);
  });

  // TST-0392
  it('discovers windows from the provider for models without one, and refreshes them after the TTL', async () => {
    const calls: string[] = [];
    const fake = (async (url: string | URL, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
      if (String(url).endsWith('/api/show')) return new Response(JSON.stringify({ model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 262_144 } }));
      return new Response(JSON.stringify({ data: [{ id: 'vendor/model-x', context_length: 64_000, top_provider: { context_length: 96_000, max_completion_tokens: 8000 } }] }));
    }) as typeof fetch;
    const clock = new FakeClock(1_000_000);
    const values = {
      providers: [{ id: 'or', type: 'openrouter', api_key: '${secret:KEY}', headers: {} }, { id: 'ol', type: 'ollama', base_url: 'http://box:11434/v1', headers: {} }],
      models: [
        { ...model('x', 'vendor/model-x'), provider: 'or' }, { ...model('q', 'qwen3:8b'), provider: 'ol' }, { ...model('fixed', 'vendor/model-x', { context_window: 1000 }), provider: 'or' },
      ],
    };
    const s = service(values, { fetch: fake, clock, store: memoryStore() });
    await s.warm();
    expect(s.resolve('x')).toMatchObject({ window: 96_000, maxOutputTokens: 8000, source: 'discovered' });
    // A local Ollama model that is not loaded yet: its maximum is known, what the server gives is not (#35).
    expect(s.resolve('q')).toMatchObject({ window: 4096, source: 'discovered' });
    expect(s.resolve('fixed')).toMatchObject({ window: 1000, source: 'config' });
    expect(calls.sort()).toEqual(['GET http://box:11434/api/ps', 'GET https://openrouter.ai/api/v1/models', 'POST http://box:11434/api/show']);
    await s.warm();
    expect(calls).toHaveLength(3);
    clock.advance(169 * 3_600_000);
    await s.warm();
    expect(calls).toHaveLength(6);
  });
});

describe('local Ollama windows (#35, spec 05 LLM-111/125)', () => {
  // TST-0370 TST-0284 TST-0285 TST-0371
  it('uses the context the server runs the model with, never more than the model allows', async () => {
    let ps: { name: string; context_length: number }[] = [];
    const calls: string[] = [];
    const fake = (async (url: string | URL) => {
      calls.push(String(url));
      if (String(url).endsWith('/api/show')) return new Response(JSON.stringify({ model_info: { 'llama.context_length': 131_072 } }));
      if (String(url).endsWith('/api/ps')) return new Response(JSON.stringify({ models: ps }));
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    const clock = new FakeClock(1_000_000);
    const values = {
      providers: [{ id: 'ol', type: 'ollama', base_url: 'http://box:11434', headers: {} }, { id: 'cloud', type: 'ollama-cloud', headers: {} }],
      models: [{ ...model('l', 'llama3.2'), provider: 'ol' }, { ...model('c', 'gpt-oss:120b'), provider: 'cloud' }],
      'llm.windows.ollama_context_length': 8192,
    };
    const s = service(values, { fetch: fake, clock, store: memoryStore() });
    // Before anything is known: the known family (131k) is capped by the configured default context.
    expect(s.resolve('l')).toMatchObject({ window: 8192 });
    await s.warm();
    expect(s.resolve('l')).toMatchObject({ window: 8192, source: 'discovered' });
    expect(calls).toContain('http://box:11434/api/ps'); // root address: /v1 is not part of it
    // Loaded with 32k: that is the window, rechecked within ten minutes rather than a week.
    ps = [{ name: 'llama3.2:latest', context_length: 32_768 }];
    clock.advance(11 * 60_000);
    await s.warm();
    expect(s.resolve('l')).toMatchObject({ window: 32_768, source: 'discovered' });
    // Cloud Ollama runs models at their maximum.
    expect(s.resolve('c').window).toBe(131_072);
    const { ollamaBase } = await import('../src/index.ts');
    expect(['http://box:11434', 'http://box:11434/', 'http://box:11434/v1', 'http://box:11434/api', 'https://ollama.com/v1/'].map(ollamaBase))
      .toEqual(['http://box:11434/v1', 'http://box:11434/v1', 'http://box:11434/v1', 'http://box:11434/v1', 'https://ollama.com/v1']);
  });
});

describe('window keys and settings', () => {
  // TST-0386
  it('treats a header that changes the window (an Anthropic beta) as a different model', () => {
    const values = { providers: [{ id: 'a', type: 'anthropic', headers: {} }], models: [model('c', 'claude-sonnet-4', { provider: 'a' })] };
    const s = service(values);
    const before = s.key((values.models as ReturnType<typeof model>[])[0] as never);
    (values.providers[0] as { headers: Record<string, string> }).headers = { 'anthropic-beta': 'context-1m-2025-08-07' };
    expect(s.key((values.models as ReturnType<typeof model>[])[0] as never)).not.toBe(before);
  });

  // TST-0396
  it('parses llm.windows, Ollama context included', async () => {
    const { SchemaRegistry, buildConfig, registerCoreSchema } = await import('@oneagento/config');
    const { registerLlmSchema } = await import('../src/index.ts');
    const { llmFeature } = await import('../src/index.ts');
    const registry = new SchemaRegistry();
    registerCoreSchema(registry);
    registerLlmSchema(registry);
    llmFeature().schema?.(registry);
    const text = 'llm:\n  windows: {default_tokens: 16000, ollama_context_length: 32768, discovery: false}\n  retry: {max_attempts: 5, backoff_seconds: [1, 3]}\n';
    const built = buildConfig(registry, { instance: { text, source: 'agento.yaml' }, env: {} });
    expect((built.config as { llm: unknown }).llm).toMatchObject({ windows: { default_tokens: 16000, ollama_context_length: 32768, discovery: false }, retry: { enabled: true, max_attempts: 5, backoff_seconds: [1, 3] } });
    const bad = buildConfig(registry, { instance: { text: 'llm:\n  windows: {ollama_context_length: 10}\n', source: 'agento.yaml' }, env: {} });
    expect(bad.issues.some((i) => i.path?.includes('ollama_context_length'))).toBe(true);
  });
});

describe('model references in config (#24)', () => {
  it('reports positions, fallbacks and providers that point at nothing', async () => {
    const { SchemaRegistry, buildConfig, registerCoreSchema } = await import('@oneagento/config');
    const { registerLlmSchema } = await import('../src/index.ts');
    const registry = new SchemaRegistry();
    registerCoreSchema(registry);
    registerLlmSchema(registry);
    const text = 'providers:\n  - {id: p, type: openrouter}\nmodels:\n  - {id: a, provider: p, model: x, fallback: [ghost]}\n  - {id: b, provider: nowhere, model: y}\npositions:\n  agent: a\n  summarizer: missing\n';
    const issues = buildConfig(registry, { instance: { text, source: 'agento.yaml' }, env: {} }).issues.map((i) => `${i.path}: ${i.message}`);
    expect(issues).toEqual(expect.arrayContaining([
      "models[b].provider: model 'b' uses provider 'nowhere', which is not defined under providers",
      "models[a].fallback: fallback 'ghost' is not a registered model",
      "positions.summarizer: points at model 'missing', which is not registered",
    ]));
  });
});

describe('window sources, discovery and learning (spec 05 §4.11)', () => {
  // TST-0374
  it('resolves a Bedrock-prefixed Claude id offline from the family table', () => {
    const s = service({ providers: [{ id: 'aws', type: 'bedrock', headers: {} }], models: [{ ...model('b', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0'), provider: 'aws' }] });
    expect(s.resolve('b')).toMatchObject({ window: 200_000, source: 'known' });
  });

  // TST-0378
  it('a discovery HTTP error falls through to the next source', async () => {
    const fake = (async () => new Response('{"error":"boom"}', { status: 500 })) as typeof fetch;
    const s = service({ providers: [{ id: 'p', type: 'openrouter', headers: {} }], models: [model('m', 'openai/gpt-4o')] }, { fetch: fake, store: memoryStore() });
    await s.warm();
    expect(s.resolve('m')).toMatchObject({ window: 128_000, source: 'known' });
  });

  // TST-0379 TST-0404 TST-0409
  it('with every discovery source down, warm() does not throw and the profile or default is used', async () => {
    const fake = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
    const s = service({
      providers: [{ id: 'p', type: 'openrouter', headers: {} }, { id: 'a', type: 'anthropic', api_key: '${secret:KEY}', headers: {} }, { id: 'o', type: 'ollama', base_url: 'http://box:11434', headers: {} }],
      models: [model('m', 'openai/gpt-4o'), { ...model('c', 'claude-sonnet-4-5'), provider: 'a' }, { ...model('x', 'mystery-model'), provider: 'o' }],
    }, { fetch: fake, store: memoryStore() });
    await expect(s.warm()).resolves.toBeUndefined();
    expect(s.resolve('m').source).toBe('known');
    expect(s.resolve('c').source).toBe('known');
    expect(s.resolve('x').source).toBe('default');
  });

  // TST-0380
  it('Anthropic discovery sends x-api-key and anthropic-version and reads max_input_tokens', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fake = (async (url: string | URL, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
      seen.push({ url: String(url), headers });
      return new Response(JSON.stringify({ id: 'claude-sonnet-4-5', max_input_tokens: 200_000, max_tokens: 64_000 }));
    }) as typeof fetch;
    const s = service({ providers: [{ id: 'a', type: 'anthropic', api_key: '${secret:KEY}', headers: {} }], models: [{ ...model('c', 'claude-sonnet-4-5'), provider: 'a' }] }, { fetch: fake, store: memoryStore() });
    await s.warm();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe('https://api.anthropic.com/v1/models/claude-sonnet-4-5');
    expect(seen[0]?.headers).toMatchObject({ 'x-api-key': 'k', 'anthropic-version': '2023-06-01' });
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(s.resolve('c')).toMatchObject({ window: 200_000, maxOutputTokens: 64_000, limitIncludesOutput: false, source: 'discovered', effectiveBudget: 200_000 });
  });

  // TST-0381
  it('with llm.windows.discovery off, warm() calls no source', async () => {
    const calls: string[] = [];
    const fake = (async (url: string | URL) => (calls.push(String(url)), new Response('{}'))) as typeof fetch;
    const s = service({ providers: [{ id: 'p', type: 'openrouter', headers: {} }], models: [model('m', 'vendor/x')], 'llm.windows.discovery': false }, { fetch: fake, store: memoryStore() });
    await s.warm();
    expect(calls).toEqual([]);
    expect(s.resolve('m').source).toBe('default');
  });

  // TST-0383
  it('a learned window never exceeds a lower source that comes later', async () => {
    let window = 150_000;
    const fake = (async () => new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-x', context_length: window }] }))) as typeof fetch;
    const clock = new FakeClock(1_000_000);
    const s = service({ providers: [{ id: 'p', type: 'openrouter', headers: {} }], models: [model('m', 'anthropic/claude-x')] }, { fetch: fake, store: memoryStore(), clock });
    await s.learn('m', 120_000);
    expect(s.resolve('m')).toMatchObject({ window: 120_000, source: 'learned' });
    window = 100_000;
    await s.warm();
    expect(s.resolve('m')).toMatchObject({ window: 100_000, source: 'discovered' });
  });

  // TST-0384
  it.each([0, -1000, Number.NaN, Number.POSITIVE_INFINITY, 'abc'])('learn(%s) is a no-op', async (limit) => {
    const store = memoryStore();
    const s = service({ providers: [{ id: 'p', type: 'openrouter', headers: {} }], models: [model('m', 'openai/gpt-4o')] }, { store });
    await s.learn('m', limit as number);
    expect(store.rows).toEqual([]);
    expect(s.resolve('m')).toMatchObject({ window: 128_000, source: 'known' });
  });

  // TST-0385
  it('changing the provider type, model or base_url starts afresh: learned and discovered values no longer apply', async () => {
    const fake = (async () => new Response(JSON.stringify({ data: [{ id: 'openai/gpt-4o', context_length: 90_000 }] }))) as typeof fetch;
    const values: Record<string, unknown> = {
      providers: [{ id: 'p', type: 'openrouter', base_url: 'https://openrouter.ai/api/v1', headers: {} }],
      models: [model('m', 'openai/gpt-4o')],
    };
    const s = service(values, { fetch: fake, store: memoryStore() });
    await s.warm();
    expect(s.resolve('m')).toMatchObject({ window: 90_000, source: 'discovered' });
    await s.learn('m', 50_000);
    expect(s.resolve('m')).toMatchObject({ window: 50_000, source: 'learned' });
    const before = s.key((values.models as never[])[0] as never);
    values.providers = [{ id: 'p', type: 'openrouter', base_url: 'https://my-proxy.example/v1', headers: {} }];
    expect(s.key((values.models as never[])[0] as never)).not.toBe(before);
    expect(s.resolve('m')).toMatchObject({ window: 128_000, source: 'known' });
    values.providers = [{ id: 'p', type: 'openai', base_url: 'https://openrouter.ai/api/v1', headers: {} }];
    expect(s.resolve('m').source).toBe('known');
    values.providers = [{ id: 'p', type: 'openrouter', base_url: 'https://openrouter.ai/api/v1', headers: {} }];
    values.models = [model('m', 'openai/gpt-4o-mini')];
    expect(s.resolve('m').source).toBe('known');
  });

  // TST-0388
  it.each([
    ['anthropic', 8000, 100_000],
    ['openrouter', 8000, 92_000],
    ['openrouter', 4000, 96_000],
    ['openrouter', 64_000, 75_000],
    ['openrouter', undefined, 100_000],
  ])('effective budget: %s window 100k with max output %s → %s', (type, maxOut, budget) => {
    const s = service({ providers: [{ id: 'p', type, headers: {} }], models: [model('m', 'my-model', { context_window: 100_000, params: maxOut ? { max_output_tokens: maxOut } : {} })] });
    expect(s.resolve('m')).toMatchObject({ window: 100_000, limitIncludesOutput: type !== 'anthropic', effectiveBudget: budget });
  });

  // TST-0393
  it('snapshot() has one row per chat model, each naming its source', async () => {
    const s = service({
      providers: [{ id: 'p', type: 'openrouter', headers: {} }],
      models: [model('main', 'anthropic/claude-sonnet-4-5', { context_window: 32_768 }), model('alt', 'openai/gpt-4o'), model('odd', 'my-thing'), { ...model('emb', 'text-embedding-3-small'), kind: 'embedding' }],
    });
    expect(s.snapshot().map((r) => [r.modelId, r.window, r.source])).toEqual([['main', 32_768, 'config'], ['alt', 128_000, 'known'], ['odd', 32_000, 'default']]);
  });

  // TST-0395
  it('resolve() never throws on garbage: unknown ids, odd values and odd model names', () => {
    const s = service({
      providers: [{ id: 'p', type: 'openrouter', headers: {} }],
      models: [model('neg', 'x', { context_window: -5 }), model('str', 'x', { context_window: 'big' }), model('nan', 'x', { context_window: Number.NaN }), model('weird', '((([[[*+?'), model('noprov', 'x', { provider: 'ghost' })],
    });
    // An entry that skipped validation (no params) must not throw either.
    expect(() => s.resolve({ id: 'raw', provider: 'p', model: 'x' } as never)).not.toThrow();
    for (const id of ['neg', 'str', 'nan', 'weird', 'noprov', '', 'missing']) {
      const r = s.resolve(id);
      expect(r.window, id).toBeGreaterThan(0);
      expect(r.effectiveBudget, id).toBeGreaterThan(0);
    }
    expect(s.resolve(undefined as unknown as string).source).toBe('default');
    expect(s.resolve(null as unknown as string).source).toBe('default');
  });
});

describe('llm.windows config (spec 05 §4.11)', () => {
  // TST-0397
  it('defaults to 32000 tokens with discovery on; a bad value warns and falls back to the default', async () => {
    const { SchemaRegistry, buildConfig, registerCoreSchema } = await import('@oneagento/config');
    const { llmFeature } = await import('../src/index.ts');
    const registry = new SchemaRegistry();
    registerCoreSchema(registry);
    llmFeature().schema?.(registry);
    const plain = buildConfig(registry, { instance: { text: '', source: 'agento.yaml' }, env: {} });
    expect(plain.config.llm).toMatchObject({ windows: { default_tokens: 32_000, discovery: true } });
    const bad = buildConfig(registry, { instance: { text: 'llm:\n  windows:\n    default_tokens: -5\n', source: 'agento.yaml' }, env: {} });
    expect(bad.issues.map((i) => i.path)).toContain('llm.windows.default_tokens');
    expect((bad.config.llm as { windows: { default_tokens: number } }).windows.default_tokens).toBe(32_000);
  });
});
