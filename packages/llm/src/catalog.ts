import { createHash } from 'node:crypto';
import type { SecretResolver } from '@oneagento/config';
import type { Clock } from '@oneagento/contracts';
import { knownFamily } from './model-info.ts';

export interface CatalogModel {
  id: string;
  name: string;
  provider: string;
  kind: string;
  context_length: number | null;
  max_output_tokens: number | null;
  input_modalities: string[];
  output_modalities: string[];
  capabilities: string[];
  pricing: { input?: number; output?: number; cache_read?: number; cache_write?: number } | null;
  description: string | null;
  owned_by: string | null;
}

export interface CatalogResult {
  provider: string;
  base_url: string | null;
  fetched_at: string;
  cached: boolean;
  total: number;
  count: number;
  entry_template: Record<string, string>;
  models: CatalogModel[];
}

export type CatalogErrorCode = 'unsupported_provider' | 'missing_credentials' | 'auth_failed' | 'not_found' | 'rate_limited' | 'upstream_error' | 'unreachable' | 'bad_response';

/** A listing failure; the message never contains credentials (spec 05 LLM-243). */
export class CatalogError extends Error {
  readonly code: CatalogErrorCode;
  constructor(code: CatalogErrorCode, message: string) {
    super(message);
    this.name = 'CatalogError';
    this.code = code;
  }
  get status(): number {
    return this.code === 'unsupported_provider' ? 400 : this.code === 'missing_credentials' ? 422 : 502;
  }
}

interface ProviderSpec {
  label: string;
  keyEnv: string;
  /** When a key is needed: always, only for the default base URL, or never. */
  key: 'required' | 'default_base' | 'optional';
  defaultBase: string;
  baseConfigurable: boolean;
  style: 'openrouter' | 'openai' | 'ollama' | 'xai' | 'anthropic' | 'gemini';
}

const SPECS: Record<string, ProviderSpec> = {
  openrouter: { label: 'OpenRouter', keyEnv: 'OPENROUTER_API_KEY', key: 'optional', defaultBase: 'https://openrouter.ai/api/v1', baseConfigurable: false, style: 'openrouter' },
  openai: { label: 'OpenAI', keyEnv: 'OPENAI_API_KEY', key: 'default_base', defaultBase: 'https://api.openai.com/v1', baseConfigurable: true, style: 'openai' },
  groq: { label: 'Groq', keyEnv: 'GROQ_API_KEY', key: 'required', defaultBase: 'https://api.groq.com/openai/v1', baseConfigurable: true, style: 'openai' },
  nvidia: { label: 'NVIDIA', keyEnv: 'NVIDIA_API_KEY', key: 'default_base', defaultBase: 'https://integrate.api.nvidia.com/v1', baseConfigurable: true, style: 'openai' },
  xai: { label: 'xAI', keyEnv: 'XAI_API_KEY', key: 'required', defaultBase: 'https://api.x.ai/v1', baseConfigurable: true, style: 'xai' },
  ollama: { label: 'Ollama', keyEnv: 'OLLAMA_API_KEY', key: 'optional', defaultBase: 'http://localhost:11434', baseConfigurable: true, style: 'ollama' },
  // Ollama's cloud: same API, at ollama.com, and it needs a key (it listed the local server before).
  'ollama-cloud': { label: 'Ollama Cloud', keyEnv: 'OLLAMA_API_KEY', key: 'required', defaultBase: 'https://ollama.com', baseConfigurable: true, style: 'ollama' },
  anthropic: { label: 'Anthropic', keyEnv: 'ANTHROPIC_API_KEY', key: 'required', defaultBase: 'https://api.anthropic.com/v1', baseConfigurable: false, style: 'anthropic' },
  gemini: { label: 'Google Gemini', keyEnv: 'GEMINI_API_KEY', key: 'required', defaultBase: 'https://generativelanguage.googleapis.com/v1beta', baseConfigurable: false, style: 'gemini' },
};
const ALIASES: Record<string, string> = { 'open router': 'openrouter', grok: 'xai', 'openai-compatible': 'openai', google: 'gemini' };
/** Callable, but listing needs the AWS SDK's control-plane client, which this server does not carry. */
const NOT_YET = new Set(['bedrock']);

/** Model kind from its id (LLM-245). */
export function kindFromId(id: string): string {
  const s = id.toLowerCase();
  if (/embed/.test(s)) return 'embedding';
  if (/rerank/.test(s)) return 'rerank';
  if (/whisper|tts|transcribe|realtime|speech|orpheus|playai|-audio/.test(s)) return 'audio';
  if (/dall-e|gpt-image|imagen|flux|stable-diffusion|sdxl/.test(s)) return 'image';
  if (/sora|veo-/.test(s)) return 'video';
  if (/moderation|guard|safety/.test(s)) return 'moderation';
  if (/^(babbage-002|davinci-002)$|-instruct-0914$/.test(s)) return 'completion';
  return 'chat';
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null);
const perMillion = (v: unknown) => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1e6) / 1e6 : undefined;
};

function blank(provider: string, id: string): CatalogModel {
  return { id, name: id, provider, kind: kindFromId(id), context_length: null, max_output_tokens: null, input_modalities: ['text'], output_modalities: ['text'], capabilities: [], pricing: null, description: null, owned_by: id.includes('/') ? (id.split('/')[0] ?? null) : null };
}

/**
 * The models a provider offers, for the settings pages' model picker (spec 05 §4.18):
 * normalised, cached for an hour per provider, address and key.
 */
export class ModelCatalog {
  private readonly cache = new Map<string, { at: number; result: CatalogResult }>();
  private readonly inflight = new Map<string, Promise<CatalogResult>>();
  private readonly deps: { secrets: SecretResolver; clock: Clock; fetch?: typeof fetch; timeoutMs?: number };

  constructor(deps: { secrets: SecretResolver; clock: Clock; fetch?: typeof fetch; timeoutMs?: number }) {
    this.deps = deps;
  }

  /** What each provider needs, and whether its key is stored — never the key itself. */
  providers(): { provider: string; label: string; key_env: string; key_set: boolean; key_required: string; default_base_url: string; base_url_configurable: boolean }[] {
    return Object.entries(SPECS).map(([provider, s]) => ({
      provider, label: s.label, key_env: s.keyEnv, key_set: Boolean(this.deps.secrets.lookup(s.keyEnv)), key_required: s.key, default_base_url: s.defaultBase, base_url_configurable: s.baseConfigurable,
    }));
  }

  async list(q: { provider: string; base_url?: string; api_key_env?: string; refresh?: boolean }): Promise<CatalogResult> {
    const name = ALIASES[q.provider.toLowerCase()] ?? q.provider.toLowerCase();
    if (NOT_YET.has(name)) throw new CatalogError('unsupported_provider', `listing ${name} models is not supported by this server yet — type the model name instead`);
    const spec = SPECS[name];
    if (!spec) throw new CatalogError('unsupported_provider', `unknown provider '${q.provider}'`);
    const base = (spec.baseConfigurable && q.base_url?.trim() ? q.base_url.trim() : spec.defaultBase).replace(/\/+$/, '');
    const envName = q.api_key_env?.trim() || spec.keyEnv;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) throw new CatalogError('missing_credentials', 'the API key name is not valid');
    const isDefault = base === spec.defaultBase.replace(/\/+$/, '');
    const local = name === 'ollama' && !/ollama\.com/.test(base);
    const key = local ? undefined : this.deps.secrets.lookup(envName);
    const keyNeeded = spec.key === 'required' || (spec.key === 'default_base' && isDefault) || (name === 'ollama' && /ollama\.com/.test(base));
    if (keyNeeded && !key) throw new CatalogError('missing_credentials', `${spec.label} needs an API key to list models. Set ${envName} under Environment / secrets.`);
    const cacheKey = [name, base, key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : ''].join('|');
    const hit = this.cache.get(cacheKey);
    if (hit && !q.refresh && this.deps.clock.now() - hit.at < 3_600_000) return { ...hit.result, cached: true };
    let running = this.inflight.get(cacheKey);
    if (!running) {
      running = this.fetchList(name, spec, base, key).then((listed) => {
        // What the provider does not say is filled in for well-known chat models.
        const models = listed.map((m) => {
          const known = m.kind === 'chat' && m.context_length === null ? knownFamily(m.id) : undefined;
          return known ? { ...m, context_length: known.window, max_output_tokens: m.max_output_tokens ?? known.maxOutput ?? null } : m;
        });
        const template: Record<string, string> = { provider: name };
        if (!isDefault || name === 'ollama') template.base_url = name === 'ollama' ? base.replace(/\/(v1|api)$/, '') : base;
        if (key) template.api_key = `\${secret:${envName}}`;
        const result: CatalogResult = { provider: name, base_url: isDefault && name !== 'ollama' ? null : base, fetched_at: new Date(this.deps.clock.now()).toISOString(), cached: false, total: models.length, count: models.length, entry_template: template, models };
        this.cache.set(cacheKey, { at: this.deps.clock.now(), result });
        return result;
      }).finally(() => this.inflight.delete(cacheKey));
      this.inflight.set(cacheKey, running);
    }
    return running;
  }

  private async get(url: string, key: string | undefined, init: RequestInit = {}, keyHeader?: Record<string, string>): Promise<unknown> {
    let res: Response;
    try {
      const auth = keyHeader ?? (key ? { authorization: `Bearer ${key}` } : {});
      res = await (this.deps.fetch ?? fetch)(url, { ...init, headers: { accept: 'application/json', ...auth, ...(init.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(this.deps.timeoutMs ?? 15_000) });
    } catch {
      throw new CatalogError('unreachable', 'the provider could not be reached; check the base URL and that the server is running');
    }
    if (res.status === 401 || res.status === 403) throw new CatalogError('auth_failed', 'the provider refused the API key');
    if (res.status === 404) throw new CatalogError('not_found', 'the provider has no model list at that address');
    if (res.status === 429) throw new CatalogError('rate_limited', 'the provider is rate limiting; try again shortly');
    if (!res.ok) throw new CatalogError('upstream_error', `the provider answered ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new CatalogError('bad_response', 'the provider answered something that is not a model list');
    }
  }

  private async fetchList(name: string, spec: ProviderSpec, base: string, key: string | undefined): Promise<CatalogModel[]> {
    if (spec.style === 'ollama') {
      const root = base.replace(/\/(v1|api)$/, '');
      const tags = ((await this.get(`${root}/api/tags`, key)) as { models?: { name?: string; model?: string; details?: { family?: string } }[] }).models ?? [];
      const models = tags.map((t) => blank(name, String(t.name ?? t.model ?? ''))).filter((m) => m.id);
      // Context length and capabilities come from /api/show, eight at a time, first hundred models.
      const queue = models.slice(0, 100);
      await Promise.all(Array.from({ length: 8 }, async () => {
        for (let m = queue.shift(); m; m = queue.shift()) {
          try {
            const show = (await this.get(`${root}/api/show`, key, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: m.id }) })) as { model_info?: Record<string, unknown>; capabilities?: string[] };
            m.context_length = num(Object.entries(show.model_info ?? {}).find(([k]) => k.endsWith('.context_length'))?.[1]);
            const caps = show.capabilities ?? [];
            m.capabilities = caps.map((c) => (c === 'completion' ? '' : c)).filter(Boolean);
            if (caps.length && caps.every((c) => c === 'embedding')) m.kind = 'embedding';
          } catch {
            // details are optional
          }
        }
      }));
      return models;
    }
    if (spec.style === 'anthropic') {
      const out: CatalogModel[] = [];
      let after: string | undefined;
      for (let page = 0; page < 20; page++) {
        const body = (await this.get(`${base}/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`, key, {}, { 'x-api-key': key ?? '', 'anthropic-version': '2023-06-01' })) as { data?: Record<string, unknown>[]; has_more?: boolean; last_id?: string };
        for (const r of body.data ?? []) {
          const id = String(r.id ?? '');
          out.push({ ...blank(name, id), name: String(r.display_name ?? id), owned_by: 'anthropic', context_length: num(r.max_input_tokens), max_output_tokens: num(r.max_tokens), capabilities: ['tools', 'vision'], input_modalities: ['text', 'image'] });
        }
        if (!body.has_more || !body.last_id) break;
        after = body.last_id;
      }
      return out;
    }
    if (spec.style === 'gemini') {
      const out: CatalogModel[] = [];
      let token: string | undefined;
      for (let page = 0; page < 20; page++) {
        const body = (await this.get(`${base}/models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, key, {}, { 'x-goog-api-key': key ?? '' })) as { models?: Record<string, unknown>[]; nextPageToken?: string };
        for (const r of body.models ?? []) {
          const id = String(r.name ?? '').replace(/^models\//, '');
          const methods = (r.supportedGenerationMethods ?? []) as string[];
          const kind = methods.includes('generateContent') ? 'chat' : methods.some((m) => m === 'embedContent' || m === 'embedText') ? 'embedding' : methods.includes('predictLongRunning') ? 'video' : methods.includes('predict') ? 'image' : kindFromId(id);
          out.push({ ...blank(name, id), name: String(r.displayName ?? id), kind, owned_by: 'google', context_length: num(r.inputTokenLimit), max_output_tokens: num(r.outputTokenLimit), description: typeof r.description === 'string' ? r.description : null, capabilities: kind === 'chat' ? ['tools', 'vision'] : [] });
        }
        if (!body.nextPageToken) break;
        token = body.nextPageToken;
      }
      return out;
    }
    if (spec.style === 'openrouter') {
      const rows = ((await this.get(`${base}/models`, key)) as { data?: Record<string, unknown>[] }).data ?? [];
      return rows.map((r) => {
        const id = String(r.id ?? '');
        const arch = (r.architecture ?? {}) as { input_modalities?: string[]; output_modalities?: string[] };
        const params = (r.supported_parameters ?? []) as string[];
        const top = (r.top_provider ?? {}) as Record<string, unknown>;
        const price = (r.pricing ?? {}) as Record<string, unknown>;
        const out = arch.output_modalities ?? ['text'];
        const input = arch.input_modalities ?? ['text'];
        const caps = [...(params.includes('tools') ? ['tools'] : []), ...(params.includes('reasoning') ? ['reasoning'] : []), ...(params.some((p) => p === 'structured_outputs' || p === 'response_format') ? ['structured_outputs'] : []), ...(input.includes('image') ? ['vision'] : [])];
        const pricing = { input: perMillion(price.prompt), output: perMillion(price.completion), cache_read: perMillion(price.input_cache_read), cache_write: perMillion(price.input_cache_write) };
        return {
          ...blank(name, id), name: String(r.name ?? id), kind: out.includes('text') ? kindFromId(id) : out.includes('image') ? 'image' : out.includes('audio') ? 'audio' : 'other',
          context_length: num(top.context_length) ?? num(r.context_length), max_output_tokens: num(top.max_completion_tokens), input_modalities: input, output_modalities: out, capabilities: caps,
          pricing: Object.values(pricing).some((v) => v !== undefined) ? pricing : null, description: typeof r.description === 'string' ? r.description : null,
        };
      });
    }
    let body: unknown;
    if (spec.style === 'xai') {
      try {
        body = await this.get(`${base}/language-models`, key);
      } catch (err) {
        if (!(err instanceof CatalogError) || err.code !== 'not_found') throw err;
      }
    }
    if (!body) {
      try {
        body = await this.get(`${base}/models`, key);
      } catch (err) {
        // Some servers want /v1 in front.
        if (err instanceof CatalogError && err.code === 'not_found' && !/\/v1$/.test(base)) body = await this.get(`${base}/v1/models`, key);
        else throw err;
      }
    }
    const b = body as { data?: Record<string, unknown>[]; models?: Record<string, unknown>[] };
    const rows = (b.data ?? b.models ?? []).filter((r) => r.active !== false);
    return rows.map((r) => {
      const id = String(r.id ?? '');
      const top = (r.top_provider ?? {}) as Record<string, unknown>;
      return {
        ...blank(name, id),
        context_length: num(r.context_length) ?? num(r.context_window) ?? num(r.max_model_len) ?? num(r.max_context_length) ?? num(top.context_length),
        max_output_tokens: num(r.max_completion_tokens) ?? num(r.max_output_tokens) ?? num(r.max_tokens),
        owned_by: typeof r.owned_by === 'string' ? r.owned_by : blank(name, id).owned_by,
      };
    });
  }
}
