import { describe, expect, it } from 'vitest';
import { MemorySecretStore, SecretResolver } from '@oneagento/config';
import { FakeClock } from '@oneagento/testkit';
import type { CatalogError} from '../src/index.ts';
import { ModelCatalog, kindFromId } from '../src/index.ts';

function catalog(routes: Record<string, (init?: RequestInit) => Response>, keys: Record<string, string> = {}) {
  const calls: string[] = [];
  const fake = (async (url: string | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
    const route = routes[String(url)];
    return route ? route(init) : new Response('nope', { status: 404 });
  }) as typeof fetch;
  const clock = new FakeClock(1_000_000);
  return { c: new ModelCatalog({ secrets: new SecretResolver([new MemorySecretStore(keys)]), clock, fetch: fake }), calls, clock };
}
const json = (body: unknown) => () => new Response(JSON.stringify(body));

describe('model catalogue (#23)', () => {
  // TST-0425 TST-0441
  it('lists OpenRouter models with context, prices and capabilities, and caches them for an hour', async () => {
    const { c, calls, clock } = catalog({
      'https://openrouter.ai/api/v1/models': json({ data: [
        { id: 'vendor/chat-1', name: 'Chat One', context_length: 64000, top_provider: { context_length: 128000, max_completion_tokens: 8000 }, pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: ['tools', 'reasoning'], architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
        { id: 'vendor/painter', architecture: { output_modalities: ['image'] } },
      ] }),
    }, { OPENROUTER_API_KEY: 'k' });
    const r = await c.list({ provider: 'OpenRouter' });
    expect(r).toMatchObject({ provider: 'openrouter', base_url: null, cached: false, total: 2, entry_template: { provider: 'openrouter', api_key: '${secret:OPENROUTER_API_KEY}' } });
    expect(r.models[0]).toMatchObject({ id: 'vendor/chat-1', name: 'Chat One', kind: 'chat', context_length: 128000, max_output_tokens: 8000, capabilities: ['tools', 'reasoning', 'vision'], pricing: { input: 1, output: 2 }, owned_by: 'vendor' });
    expect(r.models[1]?.kind).toBe('image');
    expect((await c.list({ provider: 'openrouter' })).cached).toBe(true);
    expect((await c.list({ provider: 'openrouter', refresh: true })).cached).toBe(false);
    clock.advance(3_600_001);
    expect((await c.list({ provider: 'openrouter' })).cached).toBe(false);
    expect(calls).toHaveLength(3);
  });

  // TST-0438
  it('says what is wrong without leaking keys: missing key, unsupported provider, refused key', async () => {
    const { c } = catalog({ 'https://api.groq.com/openai/v1/models': () => new Response('{}', { status: 401 }) }, { GROQ_API_KEY: 'secret-groq-key' });
    await expect(c.list({ provider: 'xai' })).rejects.toMatchObject({ code: 'missing_credentials', status: 422 });
    await expect(c.list({ provider: 'bedrock' })).rejects.toMatchObject({ code: 'unsupported_provider', status: 400 });
    await expect(c.list({ provider: 'anthropic' })).rejects.toMatchObject({ code: 'missing_credentials', status: 422 });
    const refused = await c.list({ provider: 'groq' }).catch((e: unknown) => e as CatalogError);
    expect(refused).toMatchObject({ code: 'auth_failed', status: 502 });
    expect(String((refused as CatalogError).message)).not.toContain('secret-groq-key');
  });

  // TST-0430 TST-0432 TST-0434
  it('lists a local Ollama with details, and an OpenAI-compatible server at /v1/models', async () => {
    const { c } = catalog({
      'http://box:11434/api/tags': json({ models: [{ name: 'qwen3:8b' }, { name: 'nomic-embed-text' }] }),
      'http://box:11434/api/show': (init) => json(JSON.parse(String(init?.body)).model === 'qwen3:8b' ? { model_info: { 'qwen3.context_length': 40960 }, capabilities: ['completion', 'tools'] } : { capabilities: ['embedding'] })(),
      'http://vllm:8000/v1/models': json({ data: [{ id: 'my-model', max_model_len: 32768, owned_by: 'me' }, { id: 'old', active: false }] }),
    });
    const ollama = await c.list({ provider: 'ollama', base_url: 'http://box:11434/v1' });
    expect(ollama.entry_template).toEqual({ provider: 'ollama', base_url: 'http://box:11434' });
    expect(ollama.models.find((m) => m.id === 'qwen3:8b')).toMatchObject({ kind: 'chat', context_length: 40960, capabilities: ['tools'] });
    expect(ollama.models.find((m) => m.id === 'nomic-embed-text')?.kind).toBe('embedding');
    const vllm = await c.list({ provider: 'openai', base_url: 'http://vllm:8000' });
    expect(vllm.models).toEqual([expect.objectContaining({ id: 'my-model', context_length: 32768, owned_by: 'me' })]);
    expect(kindFromId('text-embedding-3-small')).toBe('embedding');
  });

  it('lists Anthropic and Gemini models with their own key headers', async () => {
    const seen: Record<string, string | null> = {};
    const { c } = catalog({
      'https://api.anthropic.com/v1/models?limit=1000': (init) => { seen.anthropic = new Headers(init?.headers).get('x-api-key'); return json({ data: [{ id: 'claude-x', display_name: 'Claude X', max_input_tokens: 200000, max_tokens: 64000 }], has_more: false })(); },
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000': (init) => { seen.gemini = new Headers(init?.headers).get('x-goog-api-key'); return json({ models: [{ name: 'models/gemini-x', displayName: 'Gemini X', inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ['generateContent'] }, { name: 'models/embed-x', supportedGenerationMethods: ['embedContent'] }] })(); },
    }, { ANTHROPIC_API_KEY: 'a-key', GEMINI_API_KEY: 'g-key' });
    expect((await c.list({ provider: 'anthropic' })).models).toEqual([expect.objectContaining({ id: 'claude-x', name: 'Claude X', context_length: 200000, max_output_tokens: 64000 })]);
    const g = await c.list({ provider: 'google' });
    expect(g.models.map((m) => [m.id, m.kind, m.context_length])).toEqual([['gemini-x', 'chat', 1048576], ['embed-x', 'embedding', null]]);
    expect(seen).toEqual({ anthropic: 'a-key', gemini: 'g-key' });
  });
});

/** Like `catalog`, but records headers too, and lets a route see the request. */
function recording(routes: Record<string, (init?: RequestInit) => Response>, keys: Record<string, string> = {}) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fake = (async (url: string | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    seen.push({ url: String(url), headers });
    const route = routes[String(url)];
    return route ? route(init) : new Response('nope', { status: 404 });
  }) as typeof fetch;
  return { c: new ModelCatalog({ secrets: new SecretResolver([new MemorySecretStore(keys)]), clock: new FakeClock(1_000_000), fetch: fake }), seen };
}

describe('model catalogue: providers, paging and failures (spec 05 §4.18)', () => {
  // TST-0426
  it('lists OpenRouter without a key; the entry template then has no api_key', async () => {
    const { c, seen } = recording({ 'https://openrouter.ai/api/v1/models': json({ data: [{ id: 'vendor/m' }] }) });
    const r = await c.list({ provider: 'openrouter' });
    expect(r.models.map((m) => m.id)).toEqual(['vendor/m']);
    expect(r.entry_template).toEqual({ provider: 'openrouter' });
    expect(seen[0]?.headers.authorization).toBeUndefined();
  });

  // TST-0429
  it('OpenAI: every kind is recognised from the id, and the window of a well-known model is filled in', async () => {
    const ids = ['gpt-4o', 'text-embedding-3-small', 'whisper-1', 'gpt-image-1', 'omni-moderation-latest'];
    const { c } = recording({ 'https://api.openai.com/v1/models': json({ data: ids.map((id) => ({ id, owned_by: 'openai' })) }) }, { OPENAI_API_KEY: 'o' });
    const r = await c.list({ provider: 'openai' });
    expect(Object.fromEntries(r.models.map((m) => [m.id, m.kind]))).toEqual({ 'gpt-4o': 'chat', 'text-embedding-3-small': 'embedding', 'whisper-1': 'audio', 'gpt-image-1': 'image', 'omni-moderation-latest': 'moderation' });
    expect(r.models.find((m) => m.id === 'gpt-4o')?.context_length).toBe(128000);
  });

  // TST-0427
  it('Anthropic: follows after_id pages and sends x-api-key and anthropic-version', async () => {
    const { c, seen } = recording({
      'https://api.anthropic.com/v1/models?limit=1000': json({ data: [{ id: 'claude-a' }], has_more: true, last_id: 'claude-a' }),
      'https://api.anthropic.com/v1/models?limit=1000&after_id=claude-a': json({ data: [{ id: 'claude-b' }], has_more: false, last_id: 'claude-b' }),
    }, { ANTHROPIC_API_KEY: 'a-key' });
    const r = await c.list({ provider: 'anthropic' });
    expect(r.models.map((m) => [m.id, m.input_modalities])).toEqual([['claude-a', ['text', 'image']], ['claude-b', ['text', 'image']]]);
    expect(seen).toHaveLength(2);
    for (const s of seen) expect(s.headers).toMatchObject({ 'x-api-key': 'a-key', 'anthropic-version': '2023-06-01' });
  });

  // TST-0428
  it('Gemini: follows page tokens, classifies by method, and keeps the key in a header, never in the URL', async () => {
    const { c, seen } = recording({
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000': json({ models: [
        { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] }, { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
      ], nextPageToken: 'p2' }),
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=p2': json({ models: [
        { name: 'models/imagen-4.0-generate-001', supportedGenerationMethods: ['predict'] }, { name: 'models/veo-3.0-generate-001', supportedGenerationMethods: ['predictLongRunning'] },
      ] }),
    }, { GEMINI_API_KEY: 'g-secret-key' });
    const r = await c.list({ provider: 'gemini' });
    expect(r.models.map((m) => [m.id, m.kind])).toEqual([['gemini-2.5-pro', 'chat'], ['text-embedding-004', 'embedding'], ['imagen-4.0-generate-001', 'image'], ['veo-3.0-generate-001', 'video']]);
    expect(seen).toHaveLength(2);
    for (const s of seen) {
      expect(s.url).not.toContain('g-secret-key');
      expect(s.headers['x-goog-api-key']).toBe('g-secret-key');
    }
  });

  // TST-0431
  it('uses a custom key name, and puts it in the entry template', async () => {
    const { c, seen } = recording({ 'https://api.deepseek.com/models': json({ data: [{ id: 'deepseek-chat' }] }) }, { DEEPSEEK_API_KEY: 'ds-key' });
    const r = await c.list({ provider: 'openai', base_url: 'https://api.deepseek.com', api_key_env: 'DEEPSEEK_API_KEY' });
    expect(seen[0]?.headers.authorization).toBe('Bearer ds-key');
    expect(r.entry_template).toEqual({ provider: 'openai', base_url: 'https://api.deepseek.com', api_key: '${secret:DEEPSEEK_API_KEY}' });
  });

  // TST-0433
  it('xAI: /language-models first, the plain list when that is missing', async () => {
    const rich = recording({ 'https://api.x.ai/v1/language-models': json({ models: [{ id: 'grok-4', aliases: ['grok-latest'] }] }) }, { XAI_API_KEY: 'x' });
    expect((await rich.c.list({ provider: 'grok' })).models.map((m) => m.id)).toEqual(['grok-4']);
    expect(rich.seen.map((s) => s.url)).toEqual(['https://api.x.ai/v1/language-models']);
    const plain = recording({ 'https://api.x.ai/v1/models': json({ data: [{ id: 'grok-3' }] }) }, { XAI_API_KEY: 'x' });
    expect((await plain.c.list({ provider: 'xai' })).models.map((m) => m.id)).toEqual(['grok-3']);
    expect(plain.seen.map((s) => s.url)).toEqual(['https://api.x.ai/v1/language-models', 'https://api.x.ai/v1/models']);
  });

  // TST-0435
  it('Ollama Cloud needs a key, and says which', async () => {
    const { c, seen } = recording({});
    for (const provider of ['ollama', 'ollama-cloud']) {
      await expect(c.list({ provider, base_url: 'https://ollama.com' })).rejects.toMatchObject({ code: 'missing_credentials', message: expect.stringContaining('OLLAMA_API_KEY') });
    }
    // Without a base_url, ollama-cloud means ollama.com (it used to list the local server, keyless).
    await expect(c.list({ provider: 'ollama-cloud' })).rejects.toMatchObject({ code: 'missing_credentials' });
    expect(seen).toEqual([]);
  });

  // TST-0439
  it.each([[401, 'auth_failed'], [404, 'not_found'], [429, 'rate_limited'], [500, 'upstream_error']])('HTTP %s is %s and never shows the key', async (status, code) => {
    const { c } = recording({ 'https://api.groq.com/openai/v1/models': () => new Response('{"error":"x"}', { status }) }, { GROQ_API_KEY: 'gsk-very-secret' });
    const err = await c.list({ provider: 'groq' }).catch((e: unknown) => e as CatalogError);
    expect(err).toMatchObject({ code, status: 502 });
    expect(JSON.stringify({ message: (err as CatalogError).message, err })).not.toContain('gsk-very-secret');
  });

  // TST-0440
  it('an unreachable server and an answer that is not JSON have their own codes', async () => {
    const down = new ModelCatalog({ secrets: new SecretResolver([new MemorySecretStore({ GROQ_API_KEY: 'k-secret' })]), clock: new FakeClock(0), fetch: (async () => { throw new TypeError('fetch failed: k-secret'); }) as typeof fetch });
    const unreachable = (await down.list({ provider: 'groq' }).catch((e: unknown) => e)) as CatalogError;
    expect(unreachable).toMatchObject({ code: 'unreachable' });
    expect(unreachable.message).not.toContain('k-secret');
    const { c } = recording({ 'https://api.groq.com/openai/v1/models': () => new Response('<html>not json</html>') }, { GROQ_API_KEY: 'k' });
    await expect(c.list({ provider: 'groq' })).rejects.toMatchObject({ code: 'bad_response' });
  });

  // TST-0443
  it.each(['BAD-NAME', '1KEY', 'KEY NAME', '$(whoami)'])('refuses the key name %s', async (name) => {
    const { c, seen } = recording({});
    await expect(c.list({ provider: 'openai', api_key_env: name })).rejects.toMatchObject({ code: 'missing_credentials', message: 'the API key name is not valid' });
    expect(seen).toEqual([]);
  });

  // TST-0444
  it('providers() says whether a key is set, never what it is', () => {
    const { c } = recording({}, { OPENAI_API_KEY: 'sk-the-real-key' });
    const list = c.providers();
    expect(list.map((p) => p.provider)).toEqual(expect.arrayContaining(['openrouter', 'openai', 'anthropic', 'gemini', 'groq', 'xai', 'nvidia', 'ollama']));
    expect(list.find((p) => p.provider === 'openai')?.key_set).toBe(true);
    expect(list.find((p) => p.provider === 'groq')?.key_set).toBe(false);
    for (const p of list) expect(typeof p.key_set).toBe('boolean');
    expect(JSON.stringify(list)).not.toContain('sk-the-real-key');
  });

  // TST-0446
  it.each([
    ['gpt-4o', 'chat'], ['text-embedding-3-large', 'embedding'], ['nvidia/nv-rerankqa-mistral-4b-v3', 'rerank'], ['tts-1-hd', 'audio'],
    ['gpt-image-1', 'image'], ['meta/llama-guard-4-12b', 'moderation'], ['babbage-002', 'completion'],
  ])('kindFromId(%s) is %s', (id, kind) => {
    expect(kindFromId(id)).toBe(kind);
  });
});
