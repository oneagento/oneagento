import { describe, expect, it } from 'vitest';
import { MemorySecretStore, SecretResolver } from '@oneagento/config';
import { LlmError, systemClock } from '@oneagento/contracts';
import { Registry } from '@oneagento/kernel';
import { BUILTIN_PROVIDERS, Gateway } from '../src/index.ts';
import type { ProviderDescriptor } from '../src/index.ts';

interface Sent { url: string; body: { model: string; input: string[]; dimensions?: number }; auth: string | null }

/** An OpenAI-compatible /embeddings endpoint: each vector encodes the text's length and position. */
function server(opts: { failFirst?: number; status?: number } = {}) {
  const sent: Sent[] = [];
  let failures = opts.failFirst ?? 0;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = JSON.parse(String(init?.body)) as Sent['body'];
    sent.push({ url, body, auth: new Headers(init?.headers).get('authorization') });
    if (failures > 0) {
      failures--;
      return new Response(JSON.stringify({ error: { message: 'busy' } }), { status: opts.status ?? 503, headers: { 'content-type': 'application/json' } });
    }
    const data = body.input.map((text, index) => ({ object: 'embedding', index, embedding: [text.length, index, 1] }));
    return new Response(JSON.stringify({ object: 'list', data, model: body.model, usage: { prompt_tokens: 7, total_tokens: 7 } }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { sent, fetchFn };
}

function setup(fetchFn: typeof fetch, models: Record<string, unknown>[], positions: Record<string, string> = {}) {
  const providers = new Registry<ProviderDescriptor>('llm-provider');
  for (const d of BUILTIN_PROVIDERS) providers.add(d.type, d, 'test');
  const config: Record<string, unknown> = {
    providers: [{ id: 'or', type: 'openrouter', api_key: '${secret:OR_KEY}', headers: {} }, { id: 'claude', type: 'anthropic', api_key: '${secret:OR_KEY}', headers: {} }],
    models: models.map((m) => ({ kind: 'chat', params: {}, fallback: [], ...m })),
    positions,
  };
  return new Gateway({
    config: { get: <T,>(path: string) => config[path] as T }, secrets: new SecretResolver([new MemorySecretStore({ OR_KEY: 'sk-test' })]),
    providers, clock: systemClock, fetch: fetchFn, random: () => 0.5, retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
  });
}

describe('embeddings (P4-02)', () => {
  // TST-0919
  it('embeds with the embedding model, prefixes by purpose, batches, and reports the identity', async () => {
    const { sent, fetchFn } = server();
    const gw = setup(fetchFn, [
      { id: 'chat', provider: 'or', model: 'some/chat' },
      { id: 'emb', provider: 'or', model: 'some/embed', kind: 'embedding', params: { query_prefix: 'query: ', document_prefix: 'passage: ', batch_size: 2 } },
    ]);
    expect(gw.embeddingIdentity()).toEqual({ modelId: 'emb', provider: 'openrouter', model: 'some/embed' });
    const docs = await gw.embed({ texts: ['a', 'bb', 'ccc'], purpose: 'document' });
    expect(sent.map((s) => s.body.input)).toEqual([['passage: a', 'passage: bb'], ['passage: ccc']]);
    expect(sent[0]).toMatchObject({ url: 'https://openrouter.ai/api/v1/embeddings', body: { model: 'some/embed' }, auth: 'Bearer sk-test' });
    expect(docs.vectors).toEqual([[10, 0, 1], [11, 1, 1], [12, 0, 1]]);
    expect(docs.identity).toEqual({ modelId: 'emb', provider: 'openrouter', model: 'some/embed', dims: 3 });
    expect(gw.embeddingIdentity()?.dims).toBe(3);
    const q = await gw.embed({ texts: ['hi'], purpose: 'query' });
    expect(sent.at(-1)?.body.input).toEqual(['query: hi']);
    expect(q.vectors).toEqual([[9, 0, 1]]);
  });

  it('uses positions.embedding, passes dimensions, retries transient failures and never falls back', async () => {
    const busy = server({ failFirst: 1 });
    const gw = setup(busy.fetchFn, [
      { id: 'small', provider: 'or', model: 'm/small', kind: 'embedding' },
      { id: 'big', provider: 'or', model: 'm/big', kind: 'embedding', params: { dimensions: 256 } },
    ], { embedding: 'big' });
    const r = await gw.embed({ texts: ['x'], purpose: 'document' });
    expect(busy.sent).toHaveLength(2);
    expect(busy.sent.every((s) => s.body.model === 'm/big' && s.body.dimensions === 256)).toBe(true);
    expect(r.identity).toMatchObject({ modelId: 'big', dims: 3 });

    const down = server({ failFirst: 10 });
    await expect(setup(down.fetchFn, [{ id: 'e', provider: 'or', model: 'm/e', kind: 'embedding' }]).embed({ texts: ['x'], purpose: 'query' })).rejects.toMatchObject({ kind: 'server_error' });
    expect(down.sent.every((s) => s.body.model === 'm/e')).toBe(true);
    expect(down.sent).toHaveLength(3);
  });

  it('explains what is missing: no embedding model, a chat model, a provider without embeddings', async () => {
    const { fetchFn } = server();
    const none = setup(fetchFn, [{ id: 'chat', provider: 'or', model: 'c' }]);
    expect(none.embeddingIdentity()).toBeUndefined();
    await expect(none.embed({ texts: ['x'], purpose: 'query' })).rejects.toThrow(/no embedding model is configured/);
    await expect(none.embed({ model: { id: 'chat' }, texts: ['x'], purpose: 'query' })).rejects.toThrow(/is a chat model, not an embedding model/);
    const claude = setup(fetchFn, [{ id: 'e', provider: 'claude', model: 'x', kind: 'embedding' }]);
    await expect(claude.embed({ texts: ['x'], purpose: 'query' })).rejects.toBeInstanceOf(LlmError);
    await expect(claude.embed({ texts: ['x'], purpose: 'query' })).rejects.toThrow(/has no embeddings API/);
  });
});

/** A gateway over the built-in providers with the given providers, models and stored secrets. */
function gatewayWith(fetchFn: typeof fetch, providerEntries: Record<string, unknown>[], models: Record<string, unknown>[], opts: { positions?: Record<string, string>; secrets?: Record<string, string>; wrap?: (d: ProviderDescriptor) => ProviderDescriptor } = {}) {
  const providers = new Registry<ProviderDescriptor>('llm-provider');
  for (const d of BUILTIN_PROVIDERS) providers.add(d.type, opts.wrap ? opts.wrap(d) : d, 'test');
  const config: Record<string, unknown> = {
    providers: providerEntries.map((p) => ({ headers: {}, ...p })),
    models: models.map((m) => ({ kind: 'embedding', params: {}, fallback: [], ...m })),
    positions: opts.positions ?? {},
  };
  const gw = new Gateway({
    config: { get: <T,>(path: string) => config[path] as T }, secrets: new SecretResolver([new MemorySecretStore(opts.secrets ?? {})]),
    providers, clock: systemClock, fetch: fetchFn, random: () => 0.5, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
  });
  return { gw, config };
}

describe('embedding providers and resolution (spec 13 MEM-098..103)', () => {
  // TST-0921
  it('a provider that returns a different number of vectors than texts is an error', async () => {
    const short = (async () => new Response(JSON.stringify({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [1, 2] }], model: 'm', usage: { prompt_tokens: 1, total_tokens: 1 } }), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const { gw } = gatewayWith(short, [{ id: 'local', type: 'ollama' }], [{ id: 'e', provider: 'local', model: 'nomic-embed-text' }]);
    await expect(gw.embed({ texts: ['a', 'b'], purpose: 'document' })).rejects.toThrow('returned 1 vectors for 2 texts');
  });

  // TST-0924
  it('openai-compatible needs a base_url but no key', async () => {
    const { sent, fetchFn } = server();
    const without = gatewayWith(fetchFn, [{ id: 'vllm', type: 'openai-compatible' }], [{ id: 'e', provider: 'vllm', model: 'bge' }]);
    await expect(without.gw.embed({ texts: ['x'], purpose: 'query' })).rejects.toThrow(/needs a base_url/);
    const withBase = gatewayWith(fetchFn, [{ id: 'vllm', type: 'openai-compatible', base_url: 'http://vllm:8000/v1' }], [{ id: 'e', provider: 'vllm', model: 'bge' }]);
    expect((await withBase.gw.embed({ texts: ['x'], purpose: 'query' })).vectors).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: 'http://vllm:8000/v1/embeddings', auth: null });
  });

  // TST-0925
  it('a missing key is a configuration error that names the secret or the provider, not a crash', async () => {
    const { sent, fetchFn } = server();
    const unset = gatewayWith(fetchFn, [{ id: 'or', type: 'openrouter', api_key: '${secret:OPENROUTER_API_KEY}' }], [{ id: 'e', provider: 'or', model: 'm' }]);
    await expect(unset.gw.embed({ texts: ['x'], purpose: 'query' })).rejects.toMatchObject({ kind: 'auth', message: expect.stringMatching(/OPENROUTER_API_KEY.* is not set/) });
    const none = gatewayWith(fetchFn, [{ id: 'or', type: 'openrouter' }], [{ id: 'e', provider: 'or', model: 'm' }]);
    await expect(none.gw.embed({ texts: ['x'], purpose: 'query' })).rejects.toMatchObject({ kind: 'auth', message: expect.stringMatching(/^provider 'or' \(openrouter\) needs an api_key — add api_key: \$\{secret:OPENROUTER_API_KEY\}/) });
    expect(sent).toEqual([]);
  });

  // TST-0926
  it('a remote Ollama with a key gets Authorization: Bearer, the model and the dimensions', async () => {
    const { sent, fetchFn } = server();
    const { gw } = gatewayWith(fetchFn, [{ id: 'box', type: 'ollama', base_url: 'http://gpu-box:11434', api_key: '${secret:OLLAMA_KEY}' }], [{ id: 'e', provider: 'box', model: 'qwen3-embedding', params: { dimensions: 256 } }], { secrets: { OLLAMA_KEY: 'ol-secret' } });
    await gw.embed({ texts: ['x'], purpose: 'document' });
    expect(sent[0]).toMatchObject({ url: 'http://gpu-box:11434/v1/embeddings', auth: 'Bearer ol-secret', body: { model: 'qwen3-embedding', dimensions: 256 } });
  });

  // TST-0927
  it('a local Ollama without a key never gets an authorization header', async () => {
    const { sent, fetchFn } = server();
    const { gw } = gatewayWith(fetchFn, [{ id: 'local', type: 'ollama' }], [{ id: 'e', provider: 'local', model: 'nomic-embed-text' }]);
    await gw.embed({ texts: ['x'], purpose: 'document' });
    expect(sent[0]).toMatchObject({ url: 'http://localhost:11434/v1/embeddings', auth: null });
  });

  // TST-0928
  it('gemini, bedrock and nvidia have embedding builders', async () => {
    for (const type of ['gemini', 'bedrock', 'nvidia']) expect(typeof BUILTIN_PROVIDERS.find((d) => d.type === type)?.createEmbeddingModel, type).toBe('function');
    const { sent, fetchFn } = server();
    const { gw } = gatewayWith(fetchFn, [{ id: 'nv', type: 'nvidia', api_key: '${secret:NV}' }], [{ id: 'e', provider: 'nv', model: 'nvidia/nv-embedqa-e5-v5' }], { secrets: { NV: 'nv-key' } });
    await gw.embed({ texts: ['x'], purpose: 'document' });
    expect(sent[0]).toMatchObject({ url: 'https://integrate.api.nvidia.com/v1/embeddings', auth: 'Bearer nv-key' });
  });

  // TST-0929
  it('an unknown provider type is a configuration error', async () => {
    const { fetchFn } = server();
    const { gw } = gatewayWith(fetchFn, [{ id: 'odd', type: 'carrier-pigeon' }], [{ id: 'e', provider: 'odd', model: 'm' }]);
    await expect(gw.embed({ texts: ['x'], purpose: 'query' })).rejects.toMatchObject({ kind: 'bad_request', message: expect.stringContaining("provider type 'carrier-pigeon' is not available (provider 'odd'; known: ") });
  });

  // TST-0931
  it('keeps one embedding model per model, and builds a new one when the model changes', async () => {
    const { fetchFn } = server();
    const created: string[] = [];
    const wrap = (d: ProviderDescriptor): ProviderDescriptor => (d.createEmbeddingModel ? { ...d, createEmbeddingModel: (args) => (created.push(args.model), (d.createEmbeddingModel as NonNullable<ProviderDescriptor['createEmbeddingModel']>)(args)) } : d);
    const { gw, config } = gatewayWith(fetchFn, [{ id: 'local', type: 'ollama' }], [{ id: 'a', provider: 'local', model: 'model-a' }, { id: 'b', provider: 'local', model: 'model-b' }], { wrap });
    await gw.embed({ model: { id: 'a' }, texts: ['x'], purpose: 'query' });
    await gw.embed({ model: { id: 'a' }, texts: ['y'], purpose: 'query' });
    await gw.embed({ model: { id: 'b' }, texts: ['x'], purpose: 'query' });
    await gw.embed({ model: { id: 'a' }, texts: ['z'], purpose: 'query' });
    expect(created).toEqual(['model-a', 'model-b']);
    (config.models as { model: string }[])[0] = { ...(config.models as { model: string }[])[0], model: 'model-a2' } as { model: string };
    await gw.embed({ model: { id: 'a' }, texts: ['x'], purpose: 'query' });
    expect(created).toEqual(['model-a', 'model-b', 'model-a2']);
  });

  // TST-0935
  it('without positions.embedding the first embedding model in the registry is used', async () => {
    const { sent, fetchFn } = server();
    const { gw } = gatewayWith(fetchFn, [{ id: 'local', type: 'ollama' }], [
      { id: 'chat', provider: 'local', model: 'llama3', kind: 'chat' }, { id: 'first', provider: 'local', model: 'emb-first' }, { id: 'second', provider: 'local', model: 'emb-second' },
    ]);
    expect((await gw.embed({ texts: ['x'], purpose: 'query' })).identity.modelId).toBe('first');
    expect(sent.map((s) => s.body.model)).toEqual(['emb-first']);
  });
});
