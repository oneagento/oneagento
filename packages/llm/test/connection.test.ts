import { describe, expect, it } from 'vitest';
import { Outbound } from '@oneagento/auth';
import { ConfigService, MemoryOverlayStore, MemorySecretStore, SchemaRegistry, SecretResolver, registerCoreSchema } from '@oneagento/config';
import { Registry, silentLogger } from '@oneagento/kernel';
import { FakeClock, userMessage } from '@oneagento/testkit';
import { BUILTIN_PROVIDERS, Gateway, ModelInfoService, registerLlmSchema } from '../src/index.ts';
import type { ProviderDescriptor } from '../src/index.ts';

/** Models behind a company's gateway, which wants a short-lived token of a login server instead of a key. */
const LOGIN = 'https://login.example.com/oauth2/token';
const oauth = { mode: 'oauth_client', token_url: LOGIN, client_id: 'agent', client_secret: '${secret:MODELS_SECRET}', scope: 'models' };
interface Seen { url: string; headers: Record<string, string>; body: string }
const stream = `data: ${JSON.stringify({ id: 'x', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello' } }] })}\n\ndata: ${JSON.stringify({ id: 'x', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;

function setup(provider: Record<string, unknown>, opts: { models?: Record<string, unknown>[]; secrets?: Record<string, string> } = {}) {
  const calls: Seen[] = [];
  const clock = new FakeClock(1_798_620_000_000);
  const state = { tokens: 0, good: (token: string) => token === `Bearer t${state.tokens}`, login: () => Response.json({ access_token: `t${++state.tokens}`, expires_in: 3600 }) as Response };
  const net: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers));
    calls.push({ url, headers, body: typeof init?.body === 'string' ? init.body : '' });
    if (url === LOGIN) return state.login();
    if (url.startsWith('https://pictures.example.net/')) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } });
    if (headers.authorization !== undefined && !state.good(headers.authorization)) return Response.json({ error: { message: 'invalid token' } }, { status: 401 });
    if (url.endsWith('/chat/completions')) return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    if (url.endsWith('/embeddings')) return Response.json({ data: [{ index: 0, embedding: [1, 2] }], usage: { prompt_tokens: 1 } });
    if (url.endsWith('/images/generations')) return Response.json({ data: [{ url: 'https://pictures.example.net/1.png' }] });
    if (url.includes('/models')) return Response.json({ data: [{ id: 'm', context_length: 99_000 }] });
    return Response.json({ error: { message: 'no such address' } }, { status: 404 });
  };
  const registry = new SchemaRegistry();
  registerCoreSchema(registry);
  registerLlmSchema(registry);
  const models = opts.models ?? [{ id: 'chat', provider: 'company', model: 'm' }];
  const text = JSON.stringify({ providers: [{ id: 'company', type: 'openai-compatible', base_url: 'https://gateway.example.com/llm/v1', ...provider }], models });
  const config = new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text, source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
  const secrets = new SecretResolver([new MemorySecretStore(opts.secrets ?? { MODELS_SECRET: 's3cret', SUBSCRIPTION: 'sub-1' })]);
  const out = new Outbound({ interpolate: (v) => secrets.interpolate(v), identity: () => undefined, now: () => clock.now(), fetch: net });
  const providers = new Registry<ProviderDescriptor>('llm-provider');
  for (const d of BUILTIN_PROVIDERS) providers.add(d.type, d, 'llm');
  const gateway = new Gateway({ config, secrets, providers, clock, fetch: net, outbound: () => out, retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 } });
  const windows = new ModelInfoService({ config, secrets, clock, logger: silentLogger, fetch: net, outbound: () => out });
  const say = async (id = 'chat') => {
    let answer = '';
    for await (const c of gateway.stream({ model: { id }, messages: [userMessage('hi')] })) {
      if (c.type === 'text_delta') answer += c.text;
      if (c.type === 'retry') queueMicrotask(() => void clock.advance(c.delayMs));
    }
    return answer;
  };
  return { gateway, windows, config, calls, state, clock, say, to: (part: string) => calls.filter((c) => c.url.includes(part)) };
}

describe('a provider with `auth`', () => {
  it('sends a short-lived token instead of a key, and asks for a new one only when it ends', async () => {
    const { say, calls, clock, to } = setup({ auth: oauth });
    expect(await say()).toBe('Hello');
    expect(await say()).toBe('Hello');
    expect(calls.map((c) => c.url)).toEqual([LOGIN, 'https://gateway.example.com/llm/v1/chat/completions', 'https://gateway.example.com/llm/v1/chat/completions']);
    expect(calls[0]).toMatchObject({ body: 'grant_type=client_credentials&scope=models', headers: { authorization: `Basic ${Buffer.from('agent:s3cret').toString('base64')}` } });
    expect(to('/chat/')[0]?.headers.authorization).toBe('Bearer t1');
    await clock.advance(3_600_000);
    expect(await say()).toBe('Hello');
    expect(to('/chat/')[2]?.headers.authorization).toBe('Bearer t2');
    expect(JSON.stringify(calls)).not.toContain('agento-signs-in');
  });

  it('gets another token when the gateway took this one back, once', async () => {
    const { say, state, to } = setup({ auth: oauth });
    await say();
    state.good = (t) => t === 'Bearer t2';
    expect(await say()).toBe('Hello');
    state.good = () => false;
    await expect(say()).rejects.toMatchObject({ kind: 'auth', message: expect.stringContaining("check auth of provider 'company'") });
    expect(to(LOGIN)).toHaveLength(3);
  });

  it('works for every kind of model, and takes the token to the gateway only', async () => {
    const models = [{ id: 'emb', provider: 'company', model: 'e', kind: 'embedding' }, { id: 'img', provider: 'company', model: 'i', kind: 'image' }];
    const { gateway, calls, to, windows, config } = setup({ auth: oauth }, { models: [...models, { id: 'chat', provider: 'company', model: 'm' }] });
    expect((await gateway.embed({ texts: ['a'], purpose: 'query' })).vectors).toEqual([[1, 2]]);
    expect((await gateway.generateImage({ prompt: 'a cat', n: 1 })).images).toHaveLength(1);
    expect(to('pictures.example.net')[0]?.headers.authorization).toBeUndefined();
    await windows.warm();
    expect(calls.filter((c) => c.url !== LOGIN && c.url.startsWith('https://gateway.')).every((c) => c.headers.authorization === 'Bearer t1')).toBe(true);
    expect(to('/models').length).toBeGreaterThan(0);
    expect(gateway.problems(['agent'])).toEqual([]);
    expect(config.issues()).toEqual([]);
  });

  it.each(['anthropic', 'gemini', 'bedrock', 'openai'])('replaces the key of %s, wherever that provider wants it', async (type) => {
    const { say, calls } = setup({ type, auth: oauth });
    await say().catch(() => undefined);
    const call = calls.find((c) => c.url !== LOGIN);
    expect(call?.headers).toMatchObject({ authorization: 'Bearer t1' });
    expect(call?.headers).not.toHaveProperty('x-api-key');
    expect(call?.headers).not.toHaveProperty('x-goog-api-key');
    expect(JSON.stringify(calls)).not.toContain('agento-signs-in');
  });

  it('sends a key in a header of its own', async () => {
    const { say, calls } = setup({ auth: { mode: 'header', name: 'Subscription-Key', value: '${secret:SUBSCRIPTION}' } });
    expect(await say()).toBe('Hello');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers).toMatchObject({ 'subscription-key': 'sub-1' });
    expect(calls[0]?.headers).not.toHaveProperty('authorization');
  });

  it('tells a wrong setting from a login server that is down for a moment', async () => {
    const wrong = setup({ auth: oauth });
    wrong.state.login = () => Response.json({ error: 'invalid_client' }, { status: 401 });
    await expect(wrong.say()).rejects.toMatchObject({ kind: 'auth', message: expect.stringMatching(/HTTP 401 \(invalid_client\).*check auth of provider 'company'/) });
    expect(wrong.calls).toHaveLength(1);

    const down = setup({ auth: oauth });
    const answers = [new Response('', { status: 503 })];
    const { login } = down.state;
    down.state.login = () => answers.pop() ?? login();
    expect(await down.say()).toBe('Hello');

    const missing = setup({ auth: oauth }, { secrets: {} });
    await expect(missing.say()).rejects.toMatchObject({ kind: 'auth', message: expect.stringContaining("secret 'MODELS_SECRET' for provider 'company'") });
    expect(missing.gateway.problems(['agent'])[0]?.message).toContain('MODELS_SECRET');
    expect(missing.calls).toEqual([]);
  });

  it('reports settings that cannot work', () => {
    const wrong = (provider: Record<string, unknown>) => setup(provider).config.issues().map((i) => `${i.severity}: ${i.message}`).join(' ');
    expect(wrong({ auth: oauth, api_key: '${secret:MODELS_SECRET}' })).toContain('not both');
    expect(wrong({ auth: { mode: 'signature', secret: '${secret:MODELS_SECRET}' } })).toContain("mode 'signature' does not work for models");
    expect(wrong({ auth: { mode: 'none' } })).toContain('oauth_client, header, basic, identity');
    expect(wrong({ auth: { mode: 'oauth_client' } })).toContain('needs token_url');
  });
});
