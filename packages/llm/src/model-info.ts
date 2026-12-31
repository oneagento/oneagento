import type { Outbound } from '@oneagento/auth';
import type { SecretResolver } from '@oneagento/config';
import type { Clock } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import { STAND_IN, signedFetch } from './connection.ts';
import type { ModelEntry, ProviderEntry } from './providers.ts';

export type WindowSource = 'config' | 'learned' | 'discovered' | 'known' | 'default';

export interface WindowInfo {
  modelId: string;
  /** Tokens the model accepts (input, or input + output when `limitIncludesOutput`). */
  window: number;
  maxOutputTokens?: number;
  limitIncludesOutput: boolean;
  /** Input tokens a request may use, leaving room for the answer. */
  effectiveBudget: number;
  source: WindowSource;
  observedAt?: number;
  /** What to do when nothing knows the window. */
  hint?: string;
}

export interface LimitRecord {
  key: string;
  kind: 'learned' | 'discovered';
  entryId: string;
  maxInputTokens: number;
  maxOutputTokens?: number;
  limitIncludesOutput?: boolean;
  detail: string;
  observedAt: number;
}

/** Where learned and discovered windows are kept between restarts (a table in the instance database). */
export interface LimitStore {
  load(): Promise<LimitRecord[]>;
  save(record: LimitRecord): Promise<void>;
  delete(match: { key?: string; entryId?: string }): Promise<number>;
}

export interface ModelInfoDeps {
  config: { get<T = unknown>(path: string): T };
  secrets: SecretResolver;
  clock: Clock;
  logger: Logger;
  store?: LimitStore;
  fetch?: typeof fetch;
  /** Signs in at providers that have `auth`. */
  outbound?: () => Outbound | undefined;
}

/** Bundled snapshot of well-known model families (D-MODELINFO); a provider's own answer wins. */
const KNOWN: { match: RegExp; window: number; maxOutput?: number }[] = [
  { match: /gpt-4\.1/i, window: 1_047_576, maxOutput: 32_768 },
  { match: /gpt-4o|gpt-4-turbo/i, window: 128_000, maxOutput: 16_384 },
  { match: /gpt-5/i, window: 400_000, maxOutput: 128_000 },
  { match: /\bo[134](-mini)?\b/i, window: 200_000, maxOutput: 100_000 },
  { match: /gpt-oss/i, window: 131_072 },
  { match: /claude/i, window: 200_000, maxOutput: 64_000 },
  { match: /gemini-(1\.5|2|2\.5|3)/i, window: 1_048_576, maxOutput: 65_536 },
  { match: /llama-?3\.[123]|llama3\.[123]/i, window: 131_072 },
  { match: /llama-?4/i, window: 1_048_576 },
  { match: /qwen3/i, window: 40_960 },
  { match: /qwen2\.5/i, window: 32_768 },
  { match: /deepseek/i, window: 128_000 },
  { match: /mistral-large|mistral-medium/i, window: 128_000 },
  { match: /grok-[34]/i, window: 131_072 },
];

/** What is known of a model from its name alone. */
export const knownFamily = (model: string): { window: number; maxOutput?: number } | undefined => KNOWN.find((k) => k.match.test(model));


/** Whether a provider's window counts the answer too (spec 05 LLM-114). Our providers speak the OpenAI protocol: yes. */
const INCLUDES_OUTPUT: Record<string, boolean> = { anthropic: false, gemini: false };

const positive = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined);

/**
 * How many tokens each registered model accepts (spec 05 §4.11). Answers synchronously from
 * memory on the hot path; discovery runs in the background and learning only ever lowers.
 */
export class ModelInfoService {
  private readonly deps: ModelInfoDeps;
  private readonly records = new Map<string, LimitRecord>();
  private loaded?: Promise<void>;

  constructor(deps: ModelInfoDeps) {
    this.deps = deps;
  }

  private models(): ModelEntry[] {
    return this.deps.config.get<ModelEntry[] | undefined>('models') ?? [];
  }

  private providers(): ProviderEntry[] {
    return this.deps.config.get<ProviderEntry[] | undefined>('providers') ?? [];
  }

  private providerOf(entry: ModelEntry): ProviderEntry | undefined {
    return this.providers().find((p) => p.id === entry.provider);
  }

  /** A model at a provider: changing the provider type, base URL or model name starts afresh. */
  key(entry: ModelEntry): string {
    const p = this.providerOf(entry);
    // Headers can change the window (Anthropic's 1M-context beta header): part of the key (spec 05 LLM-117).
    const headers = Object.entries(p?.headers ?? {}).filter(([k]) => /beta|context/i.test(k)).sort().map(([k, v]) => `${k.toLowerCase()}=${v}`).join(',');
    return [p?.type ?? '?', entry.model, (p?.base_url ?? '').replace(/\/+$/, ''), ...(headers ? [headers] : [])].join('|');
  }

  private setting<T>(path: string, fallback: T): T {
    return this.deps.config.get<T | undefined>(`llm.windows.${path}`) ?? fallback;
  }

  /** Loads stored records once; safe to call again. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      for (const r of (await this.deps.store?.load().catch(() => [])) ?? []) this.records.set(`${r.key}#${r.kind}`, r);
    })();
    return this.loaded;
  }

  /** The window for a model id (or its entry). Never throws; offline. */
  resolve(modelIdOrEntry: string | ModelEntry): WindowInfo {
    const entry = typeof modelIdOrEntry === 'string' ? this.models().find((m) => m.id === modelIdOrEntry) : modelIdOrEntry;
    const fallback = this.setting<number>('default_tokens', 32_000);
    if (!entry) return { modelId: String(modelIdOrEntry), window: fallback, limitIncludesOutput: true, effectiveBudget: Math.floor(fallback * 0.75), source: 'default', hint: 'no such model is registered' };
    const includes = INCLUDES_OUTPUT[this.providerOf(entry)?.type ?? ''] ?? true;
    const key = this.key(entry);
    const learned = this.records.get(`${key}#learned`);
    const discovered = this.records.get(`${key}#discovered`);
    const known = knownFamily(entry.model);
    const candidates: { source: WindowSource; window: number; maxOutput?: number; includes?: boolean; at?: number }[] = [];
    if (positive(entry.context_window)) candidates.push({ source: 'config', window: entry.context_window as number });
    if (discovered) candidates.push({ source: 'discovered', window: discovered.maxInputTokens, maxOutput: discovered.maxOutputTokens, includes: discovered.limitIncludesOutput, at: discovered.observedAt });
    if (known) candidates.push({ source: 'known', window: known.window, maxOutput: known.maxOutput });
    candidates.push({ source: 'default', window: fallback });
    let pick = candidates[0] as (typeof candidates)[number];
    // Learned values come from a real overflow, so they may only lower what the next source says.
    if (learned && pick.source !== 'config' && learned.maxInputTokens < pick.window) {
      pick = { source: 'learned', window: learned.maxInputTokens, maxOutput: pick.maxOutput, includes: learned.limitIncludesOutput ?? pick.includes, at: learned.observedAt };
    }
    // Local Ollama: until the server says what it runs the model with (/api/ps), assume its smallest
    // default context rather than the model's maximum, so compaction never counts on room Ollama
    // does not give (it truncates silently).
    if (this.providerOf(entry)?.type === 'ollama' && pick.source !== 'config' && !(pick.source === 'discovered' && discovered?.detail === 'ollama /api/ps')) {
      const cap = this.setting<number>('ollama_context_length', 4096);
      if (pick.window > cap) pick = { ...pick, window: cap };
    }
    const limitIncludesOutput = pick.includes ?? includes;
    const maxOutputTokens = entry.params?.max_output_tokens ?? pick.maxOutput;
    const reserve = Math.min(maxOutputTokens ?? 0, Math.floor(pick.window * 0.25));
    return {
      modelId: entry.id, window: pick.window, ...(maxOutputTokens ? { maxOutputTokens } : {}), limitIncludesOutput,
      effectiveBudget: limitIncludesOutput ? pick.window - reserve : pick.window, source: pick.source, ...(pick.at ? { observedAt: pick.at } : {}),
      ...(pick.source === 'default' ? { hint: `nothing knows this model's window; using llm.windows.default_tokens. Set models[${entry.id}].context_window to the real value.` } : {}),
    };
  }

  /** One row per chat model, for diagnostics. */
  snapshot(): WindowInfo[] {
    return this.models().filter((m) => m.kind === 'chat').map((m) => this.resolve(m));
  }

  /** Records a smaller window after an overflow; never raises one. */
  async learn(modelId: string, limit: number, detail = 'context overflow'): Promise<void> {
    const entry = this.models().find((m) => m.id === modelId);
    if (!entry || !positive(limit)) return;
    await this.load();
    const current = this.resolve(entry).window;
    if (limit >= current) return;
    const record: LimitRecord = { key: this.key(entry), kind: 'learned', entryId: entry.id, maxInputTokens: Math.floor(limit), detail, observedAt: this.deps.clock.now() };
    this.records.set(`${record.key}#learned`, record);
    this.deps.logger.info('learned a smaller context window', { model: modelId, window: record.maxInputTokens, was: current });
    await this.deps.store?.save(record).catch((err: unknown) => this.deps.logger.warn('could not store a learned window', { error: describeError(err) }));
  }

  /** Forgets learned and discovered windows for a model. */
  async reset(modelId: string): Promise<void> {
    const entry = this.models().find((m) => m.id === modelId);
    if (!entry) return;
    const key = this.key(entry);
    this.records.delete(`${key}#learned`);
    this.records.delete(`${key}#discovered`);
    await this.deps.store?.delete({ key }).catch(() => 0);
  }

  /**
   * Asks providers for the windows of models that have none configured, where the stored
   * answer is missing or older than `llm.windows.discovery_ttl_hours`. Never throws.
   */
  async warm(): Promise<void> {
    await this.load();
    if (!this.setting<boolean>('discovery', true)) return;
    const ttl = this.setting<number>('discovery_ttl_hours', 168) * 3_600_000;
    const seen = new Set<string>();
    await Promise.all(
      this.models()
        .filter((m) => m.kind === 'chat' && !positive(m.context_window))
        .map(async (entry) => {
          const key = this.key(entry);
          if (seen.has(key)) return;
          seen.add(key);
          const existing = this.records.get(`${key}#discovered`);
          // A local Ollama's running context changes as models load: look again after ten minutes.
          const fresh = this.providerOf(entry)?.type === 'ollama' ? Math.min(ttl, 600_000) : ttl;
          if (existing && this.deps.clock.now() - existing.observedAt < fresh) return;
          try {
            const found = await this.discover(entry);
            if (!found) return;
            const record: LimitRecord = { key, kind: 'discovered', entryId: entry.id, maxInputTokens: found.window, ...(found.maxOutput ? { maxOutputTokens: found.maxOutput } : {}), detail: found.detail, observedAt: this.deps.clock.now() };
            this.records.set(`${key}#discovered`, record);
            await this.deps.store?.save(record);
          } catch (err) {
            // Only the kind of failure: URLs and headers stay out of the log.
            this.deps.logger.debug('could not discover a context window', { model: entry.id, error: err instanceof Error ? err.name : 'error' });
          }
        }),
    );
  }

  private async discover(entry: ModelEntry): Promise<{ window: number; maxOutput?: number; detail: string } | undefined> {
    const provider = this.providerOf(entry);
    if (!provider) return undefined;
    const doFetch = signedFetch(provider, () => this.deps.outbound?.(), this.deps.fetch);
    const timeout = this.setting<number>('discovery_timeout_seconds', 3) * 1000;
    const key = provider.auth ? { ok: true as const, value: STAND_IN } : provider.api_key ? this.deps.secrets.resolve(provider.api_key) : undefined;
    const auth: Record<string, string> = key?.ok ? { authorization: `Bearer ${key.value}` } : {};
    const base = (provider.base_url ?? DEFAULT_BASE[provider.type] ?? '').replace(/\/+$/, '');
    if (!base) return undefined;
    const get = async (url: string, init: RequestInit = {}, ownAuth?: Record<string, string>) => {
      const res = await doFetch(url, { ...init, headers: { ...(ownAuth ?? auth), ...provider.headers, ...(init.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(timeout) });
      if (!res.ok) throw new Error(`status ${res.status}`);
      return (await res.json()) as Record<string, unknown>;
    };
    if (provider.type === 'anthropic') {
      if (!key?.ok) return undefined;
      const row = await get(`${base}/models/${encodeURIComponent(entry.model)}`, {}, { 'x-api-key': key.value, 'anthropic-version': '2023-06-01' });
      const window = positive(row.max_input_tokens);
      return window ? { window, ...(positive(row.max_tokens) ? { maxOutput: positive(row.max_tokens) } : {}), detail: 'anthropic /models' } : undefined;
    }
    if (provider.type === 'gemini') {
      if (!key?.ok) return undefined;
      const row = await get(`${base}/models/${encodeURIComponent(entry.model.replace(/^models\//, ''))}`, {}, { 'x-goog-api-key': key.value });
      const window = positive(row.inputTokenLimit);
      return window ? { window, ...(positive(row.outputTokenLimit) ? { maxOutput: positive(row.outputTokenLimit) } : {}), detail: 'gemini /models' } : undefined;
    }
    if (provider.type === 'ollama' || provider.type === 'ollama-cloud') {
      const root = base.replace(/\/(v1|api)$/, '');
      const info = (await get(`${root}/api/show`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: entry.model, name: entry.model }) })).model_info as Record<string, unknown> | undefined;
      const modelMax = positive(Object.entries(info ?? {}).find(([k]) => k.endsWith('.context_length'))?.[1]);
      if (provider.type === 'ollama-cloud') return modelMax ? { window: modelMax, detail: 'ollama /api/show' } : undefined;
      // A local server runs a model with its own context (set by memory, OLLAMA_CONTEXT_LENGTH or the app),
      // usually far below the model's maximum, and cuts longer prompts without an error. /api/ps says which.
      const running = ((await get(`${root}/api/ps`).catch((): Record<string, unknown> => ({}))).models as { name?: string; model?: string; context_length?: unknown }[] | undefined)
        ?.find((m) => m.name === entry.model || m.model === entry.model || m.name === `${entry.model}:latest`);
      const ctx = positive(running?.context_length);
      if (ctx) return { window: modelMax ? Math.min(ctx, modelMax) : ctx, detail: 'ollama /api/ps' };
      return modelMax ? { window: modelMax, detail: 'ollama /api/show (model maximum; not loaded yet)' } : undefined;
    }
    const list = (await get(`${base}/models`)).data as Record<string, unknown>[] | undefined;
    const row = list?.find((r) => r.id === entry.model);
    if (!row) return undefined;
    const top = (row.top_provider ?? {}) as Record<string, unknown>;
    const window = positive(top.context_length) ?? positive(row.context_length) ?? positive(row.context_window) ?? positive(row.max_model_len);
    const maxOutput = positive(top.max_completion_tokens) ?? positive(row.max_completion_tokens);
    return window ? { window, ...(maxOutput ? { maxOutput } : {}), detail: `${provider.type} /models` } : undefined;
  }
}

const DEFAULT_BASE: Record<string, string> = {
  openai: 'https://api.openai.com/v1', ollama: 'http://localhost:11434/v1', 'ollama-cloud': 'https://ollama.com/v1', openrouter: 'https://openrouter.ai/api/v1',
  groq: 'https://api.groq.com/openai/v1', xai: 'https://api.x.ai/v1', nvidia: 'https://integrate.api.nvidia.com/v1',
  anthropic: 'https://api.anthropic.com/v1', gemini: 'https://generativelanguage.googleapis.com/v1beta',
};
