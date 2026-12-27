import { describe, expect, it } from 'vitest';
import { EnvSecretStore, SecretResolver } from '@oneagento/config';
import { systemClock } from '@oneagento/contracts';
import { silentLogger } from '@oneagento/kernel';
import { ModelCatalog, ModelInfoService } from '../src/index.ts';

// Live contract test for model discovery (spec 05 D21), against the real providers. Off unless
// AGENTO_LIVE_DISCOVERY=1: it needs the owner's keys in the environment (OPENROUTER_API_KEY,
// OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, GROQ_API_KEY, XAI_API_KEY) and, for a local
// Ollama, AGENTO_LIVE_OLLAMA_URL (e.g. http://localhost:11434) with AGENTO_LIVE_OLLAMA_MODEL.
// Each provider runs only when its key is set. Listing models and reading a model's window are free calls.
// Owner run: issue #62.

const live = process.env.AGENTO_LIVE_DISCOVERY === '1';
const secrets = new SecretResolver([new EnvSecretStore()]);

/** Provider type, its key, a model it is known to serve, and whether its model list gives windows (OpenAI's and xAI's do not). */
const PROVIDERS: { type: string; keyEnv: string; model: string; windows?: false }[] = [
  { type: 'openrouter', keyEnv: 'OPENROUTER_API_KEY', model: 'openai/gpt-4o-mini' },
  { type: 'openai', keyEnv: 'OPENAI_API_KEY', model: 'gpt-4o-mini', windows: false },
  { type: 'anthropic', keyEnv: 'ANTHROPIC_API_KEY', model: 'claude-3-5-haiku-latest' },
  { type: 'gemini', keyEnv: 'GEMINI_API_KEY', model: 'gemini-2.5-flash' },
  { type: 'groq', keyEnv: 'GROQ_API_KEY', model: 'llama-3.1-8b-instant' },
  { type: 'xai', keyEnv: 'XAI_API_KEY', model: 'grok-3-mini', windows: false },
];

function windowOf(provider: Record<string, unknown>, model: string): Promise<ReturnType<ModelInfoService['resolve']>> {
  const values: Record<string, unknown> = {
    providers: [{ headers: {}, ...provider, id: 'p' }],
    models: [{ id: 'm', provider: 'p', model, kind: 'chat', params: {}, fallback: [] }],
    'llm.windows.discovery_timeout_seconds': 15,
  };
  const info = new ModelInfoService({ config: { get: <T,>(k: string) => values[k] as T }, secrets, clock: systemClock, logger: silentLogger });
  return info.warm().then(() => info.resolve('m'));
}

describe.runIf(live)('model discovery against the real providers (spec 05 D21; owner run #62)', () => {
  for (const p of PROVIDERS) {
    it.runIf(Boolean(process.env[p.keyEnv]))(`${p.type}: the catalog lists models${p.windows === false ? '' : ` and the window of ${p.model} is discovered`}`, async () => {
      const catalog = new ModelCatalog({ secrets, clock: systemClock, timeoutMs: 15_000 });
      const listed = await catalog.list({ provider: p.type });
      expect(listed.count).toBeGreaterThan(0);
      expect(listed.models.every((m) => typeof m.id === 'string' && m.id.length > 0)).toBe(true);
      if (p.windows === false) return;
      const window = await windowOf({ type: p.type, api_key: `\${secret:${p.keyEnv}}` }, p.model);
      expect(window.source).toBe('discovered');
      expect(window.window).toBeGreaterThan(1000);
    }, 30_000);
  }

  it.runIf(Boolean(process.env.AGENTO_LIVE_OLLAMA_URL && process.env.AGENTO_LIVE_OLLAMA_MODEL))('a local Ollama: the running context from /api/ps, else the model maximum', async () => {
    const window = await windowOf({ type: 'ollama', base_url: process.env.AGENTO_LIVE_OLLAMA_URL }, process.env.AGENTO_LIVE_OLLAMA_MODEL as string);
    expect(window.source).toBe('discovered');
    expect(window.window).toBeGreaterThan(511);
  }, 30_000);
});

// Keeps the file a valid suite when the live run is off.
describe.skipIf(live)('model discovery live test (off)', () => {
  it('runs only with AGENTO_LIVE_DISCOVERY=1', () => {
    expect(live).toBe(false);
  });
});
