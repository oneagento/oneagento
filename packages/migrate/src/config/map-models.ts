import { isDict } from './pyconfig.ts';
import type { Dict } from './pyconfig.ts';
import { bool, num, str } from './ctx.ts';
import type { ConvertCtx } from './ctx.ts';

/**
 * Python's four model registries (chat, embedding, image, video) and the legacy `model:` block →
 * Node `providers[]`, `models[]` (one list, `kind`) and `positions` (ADR 0029 decision 5,
 * spec 02 CFG-055/070-072, ADR 0021/0022 decision 1).
 */

/** Python `_PROVIDER_API_KEY_ENV` (config_loader.py:125-143); anything else used `API_KEY`. */
const PROVIDER_ENV: Record<string, string> = {
  openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', nvidia: 'NVIDIA_API_KEY', groq: 'GROQ_API_KEY',
  xai: 'XAI_API_KEY', grok: 'XAI_API_KEY', openrouter: 'OPENROUTER_API_KEY', 'open router': 'OPENROUTER_API_KEY', ollama: 'OLLAMA_API_KEY',
  google_genai: 'GEMINI_API_KEY', azure_openai: 'AZURE_OPENAI_API_KEY', cohere: 'COHERE_API_KEY', mistralai: 'MISTRAL_API_KEY',
  voyageai: 'VOYAGE_API_KEY', huggingface: 'HUGGINGFACEHUB_API_TOKEN',
};
/** Python's "no base URL" marker: the dataclass default. */
const SENTINEL = 'http://localhost:11434';
const KNOWN_CHAT = new Set(['openai', 'gemini', 'anthropic', 'openrouter', 'open router', 'groq', 'xai', 'grok', 'nvidia', 'bedrock', 'ollama']);

interface NodeProvider {
  id: string;
  type: string;
  base_url?: string;
  api_key?: string;
  region?: string;
  headers?: Record<string, string>;
}

type Kind = 'chat' | 'embedding' | 'image' | 'video';

const isLocal = (url: string) => !url || /localhost|127\.0\.0\.1|\[::1\]/.test(url);
const baseOrNone = (url: string) => (url && url !== SENTINEL ? url : undefined);

export class ModelMapper {
  private readonly ctx: ConvertCtx;
  readonly providers: NodeProvider[] = [];
  readonly models: Dict[] = [];
  private readonly taken = new Set<string>();

  constructor(ctx: ConvertCtx) {
    this.ctx = ctx;
  }

  /** The provider an entry talks to: deduped on (type, base_url, key, region, headers). */
  private provider(p: Omit<NodeProvider, 'id'>, modelId: string): string {
    const key = JSON.stringify([p.type, p.base_url ?? '', p.api_key ?? '', p.region ?? '', p.headers ?? {}]);
    const found = this.providers.find((x) => JSON.stringify([x.type, x.base_url ?? '', x.api_key ?? '', x.region ?? '', x.headers ?? {}]) === key);
    if (found) return found.id;
    const id = this.providers.some((x) => x.id === p.type) ? `${p.type}-${modelId}` : p.type;
    this.providers.push({ id, ...p });
    return id;
  }

  /** The API key reference Python resolved for this provider name. */
  private apiKey(provider: string, raw: unknown, path: string): string | undefined {
    const env = PROVIDER_ENV[provider] ?? 'API_KEY';
    const implicit = this.ctx.secretNames.has(env) ? env : this.ctx.secretNames.has('API_KEY') ? 'API_KEY' : undefined;
    const ref = this.ctx.secret(raw, env, implicit);
    if (!ref && provider !== 'ollama' && KNOWN_CHAT.has(provider)) this.ctx.note('action', path, `no ${env} in Python's secrets.env: set it with \`agento secrets set ${env} <value>\` (a key only in your shell environment is not copied)`);
    return ref;
  }

  private nodeId(kind: Kind, pyId: string): string {
    let id = pyId;
    if (this.taken.has(id)) id = `${kind}-${pyId}`;
    for (let i = 2; this.taken.has(id); i++) id = `${kind}-${pyId}-${i}`;
    this.taken.add(id);
    this.ctx.modelIds.set(`${kind}:${pyId}`, id);
    if (id !== pyId) this.ctx.note('info', `${kind} model ${pyId}`, `renamed to '${id}': Node keeps all models in one list, and '${pyId}' was taken`);
    return id;
  }

  /** A chat entry (models.registry[] or the legacy `model:` block). */
  chat(e: Dict, path: string): string | undefined {
    const pyId = str(e.id);
    if (!pyId) return undefined;
    const provider = str(e.provider, 'ollama').toLowerCase();
    const base = str(e.base_url, SENTINEL);
    const id = this.nodeId('chat', pyId);
    let p: Omit<NodeProvider, 'id'>;
    if (provider === 'bedrock') {
      const region = str(e.aws_region) || 'us-east-1';
      p = { type: 'bedrock', region };
      if (this.ctx.secretNames.has('AWS_ACCESS_KEY_ID') || typeof e.aws_access_key_id === 'string') {
        this.ctx.note('action', path, 'Bedrock: Node reads AWS keys from the environment or ~/.aws/credentials (or a Bedrock API key as api_key), not from secrets.env: export AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY for the agent');
      }
    } else if (['gemini', 'google_genai', 'anthropic', 'openrouter', 'open router'].includes(provider)) {
      p = { type: provider === 'open router' ? 'openrouter' : provider === 'google_genai' ? 'gemini' : provider, ...this.withKey(provider, e, path) };
    } else if (['openai', 'groq', 'xai', 'grok', 'nvidia'].includes(provider)) {
      p = { type: provider === 'grok' ? 'xai' : provider, ...(baseOrNone(base) ? { base_url: base } : {}), ...this.withKey(provider, e, path) };
    } else {
      if (provider !== 'ollama') this.ctx.note('warn', path, `provider '${provider}' is unknown; Python ran it as Ollama, so it is converted to an ollama provider (use openai-compatible if the server is not Ollama)`);
      if (isLocal(base)) p = { type: 'ollama', ...(base && base !== SENTINEL ? { base_url: base } : {}) };
      else if (/^https?:\/\/(www\.)?ollama\.com/.test(base)) p = { type: 'ollama-cloud', ...this.withKey('ollama', e, path) };
      else p = { type: 'ollama', base_url: base, ...this.withKey('ollama', e, path) };
      const numCtx = isDict(e.params) ? num(e.params.num_ctx, 0) : 0;
      const cap = num(this.ctx.get('models.ollama.default_num_ctx', 32768), 32768);
      if (p.type === 'ollama' && isLocal(base) && (numCtx || cap)) {
        this.ctx.note('action', path, `Python asked the local Ollama for a context of ${numCtx || `up to ${cap}`} tokens on each call; Node cannot, so set OLLAMA_CONTEXT_LENGTH on the Ollama server (and models[${id}].context_window to match)`);
      }
    }
    const params: Dict = { temperature: Math.min(2, Math.max(0, num(e.temperature, 0))) };
    if (isDict(e.params)) {
      if (num(e.params.max_tokens, 0) > 0) params.max_output_tokens = Math.trunc(num(e.params.max_tokens, 0));
      const dropped = Object.keys(e.params).filter((k) => !['max_tokens', 'num_ctx'].includes(k));
      if (dropped.length) this.ctx.note('info', `${path}.params`, `${dropped.join(', ')}: Python did not send these to the model either; not carried over`);
    }
    const model: Dict = { id, provider: this.provider(p, id), model: str(e.model_name, 'llama3.2'), kind: 'chat', params };
    if (num(e.context_length, 0) > 0) model.context_window = Math.trunc(num(e.context_length, 0));
    this.models.push(model);
    return id;
  }

  private withKey(provider: string, e: Dict, path: string): { api_key?: string } {
    const key = this.apiKey(provider, e.api_key, path);
    return key ? { api_key: key } : {};
  }

  /** An embedding entry; undefined when Node has no such provider (ONNX, Azure, Cohere, …). */
  embedding(e: Dict, path: string): string | undefined {
    const pyId = str(e.id);
    const provider = str(e.provider, 'onnx').toLowerCase();
    const base = str(e.base_url, SENTINEL);
    let p: Omit<NodeProvider, 'id'> | undefined;
    if (provider === 'ollama') p = isLocal(base) ? { type: 'ollama', ...(base !== SENTINEL ? { base_url: base } : {}) } : { type: /ollama\.com/.test(base) ? 'ollama-cloud' : 'ollama', ...(!/ollama\.com/.test(base) ? { base_url: base } : {}), ...this.withKey('ollama', e, path) };
    else if (provider === 'openai') p = { type: 'openai', ...(baseOrNone(base) ? { base_url: base } : {}), ...this.withKey('openai', e, path) };
    else if (provider === 'openrouter' || provider === 'open router') p = { type: 'openrouter', ...this.withKey('openrouter', e, path) };
    else if (provider === 'openai_compatible') {
      if (!baseOrNone(base)) {
        this.ctx.note('warn', path, 'openai_compatible embedding without a base_url: not converted');
        return undefined;
      }
      const key = typeof e.api_key === 'string' && e.api_key ? this.ctx.secret(e.api_key, 'API_KEY') : undefined;
      p = { type: 'openai-compatible', base_url: base, ...(key ? { api_key: key } : {}) };
    } else if (['gemini', 'google_genai', 'google'].includes(provider)) p = { type: 'gemini', ...this.withKey('gemini', e, path) };
    else if (provider === 'nvidia') p = { type: 'nvidia', ...(baseOrNone(base) ? { base_url: base } : {}), ...this.withKey('nvidia', e, path) };
    else if (provider === 'bedrock') p = { type: 'bedrock', region: str(e.aws_region) || 'us-east-1' };
    if (!p) {
      const why = provider === 'onnx' ? 'Node has no built-in (ONNX) embedder' : `Node has no '${provider}' embedding provider`;
      this.ctx.note('warn', path, `${why}: memory and knowledge search by words until you add an embedding model (e.g. Ollama nomic-embed-text) and run \`agento memory reindex\``);
      return undefined;
    }
    const headers: Record<string, string> = {};
    if (str(e.site_url)) headers['HTTP-Referer'] = str(e.site_url);
    if (str(e.site_name)) headers['X-OpenRouter-Title'] = str(e.site_name);
    if (isDict(e.params)) {
      if (isDict(e.params.headers)) for (const [k, v] of Object.entries(e.params.headers)) headers[k] = str(v);
      const other = Object.keys(e.params).filter((k) => k !== 'headers' && k !== 'input_format');
      if (other.length) this.ctx.note('warn', `${path}.params`, `${other.join(', ')}: no Node equivalent; not carried over`);
    }
    if (Object.keys(headers).length) p.headers = headers;
    const id = this.nodeId('embedding', pyId || 'default');
    const params: Dict = {};
    if (num(e.dimensions, 0) > 0) params.dimensions = Math.trunc(num(e.dimensions, 0));
    if (str(e.query_prefix)) params.query_prefix = str(e.query_prefix);
    if (str(e.document_prefix)) params.document_prefix = str(e.document_prefix);
    if (e.batch_size !== undefined) params.batch_size = Math.min(2048, Math.max(1, Math.trunc(num(e.batch_size, 64))));
    this.models.push({ id, provider: this.provider(p, id), model: str(e.model_name, 'all-MiniLM-L6-v2'), kind: 'embedding', ...(Object.keys(params).length ? { params } : {}) });
    return id;
  }

  /** An image or video generation entry. */
  media(kind: 'image' | 'video', e: Dict, path: string): string | undefined {
    const pyId = str(e.id);
    if (!pyId) return undefined;
    const provider = str(e.provider, 'openai').toLowerCase();
    const base = str(e.base_url);
    const params: Dict = {};
    let p: Omit<NodeProvider, 'id'>;
    if (kind === 'video' && ['openai', 'google', 'gemini'].includes(provider)) {
      this.ctx.note('warn', path, `${provider === 'openai' ? 'OpenAI Sora' : 'Google Veo'} video models are not supported by Node (those APIs are gone); not converted. Use the same model family through OpenRouter`);
      return undefined;
    }
    if (provider === 'openai') p = { type: 'openai', ...(base ? { base_url: base } : {}), ...this.withKey('openai', e, path) };
    else if (provider === 'gemini' || provider === 'google') p = { type: 'gemini', ...this.withKey('gemini', e, path) };
    else if (provider === 'openrouter' || provider === 'open router') {
      p = { type: 'openrouter', ...this.withKey('openrouter', e, path) };
      if (kind === 'image' && base) params.endpoint = base;
    } else {
      // Any other name: a plain HTTP API at base_url (ADR 0021/0022 decision 2).
      if (!base) {
        this.ctx.note('warn', path, `provider '${provider}' needs a base_url; not converted`);
        return undefined;
      }
      const key = this.ctx.secret(e.api_key, PROVIDER_ENV[provider] ?? 'API_KEY', this.ctx.secretNames.has(PROVIDER_ENV[provider] ?? 'API_KEY') ? (PROVIDER_ENV[provider] ?? 'API_KEY') : undefined);
      p = { type: 'openai-compatible', base_url: new URL(base).origin, ...(key ? { api_key: key } : {}) };
      params.endpoint = base;
    }
    const id = this.nodeId(kind, pyId);
    // Only what Python's YAML set: Node has no size or quality defaults of its own (ADR 0021 decision 3).
    if (str(e.size)) params.size = str(e.size);
    if (kind === 'image' && str(e.quality)) params.quality = str(e.quality);
    const extra: Dict = isDict(e.extra_params) ? { ...e.extra_params } : {};
    if (kind === 'video') {
      if (extra.duration === undefined) extra.duration = num(e.duration, 5);
      if (extra.aspect_ratio === undefined) extra.aspect_ratio = str(e.aspect_ratio) || '16:9';
    }
    if (Object.keys(extra).length) params.extra = extra;
    this.models.push({ id, provider: this.provider(p, id), model: str(e.model_name, kind === 'image' ? 'gpt-image-1' : 'sora-preview'), kind, ...(Object.keys(params).length ? { params } : {}) });
    return id;
  }
}

/** Python's chat registry, after the legacy-shape migration (CFG-070/071). */
function chatEntries(ctx: ConvertCtx): { entries: Dict[]; legacy: boolean; summarizerId?: string } {
  const models = ctx.dict('models');
  const hasRegistry = 'registry' in models || 'roles' in models;
  if (hasRegistry) {
    const entries = (Array.isArray(models.registry) ? models.registry : []).filter((e): e is Dict => isDict(e) && Boolean(str(e.id)));
    if (ctx.has('model')) ctx.note('info', 'model', 'the legacy `model:` block is ignored: a models.registry exists (as in Python)');
    if (isDict(models.roles) && Object.keys(models.roles).length) ctx.note('info', 'models.roles', 'deprecated and unused by Python; not carried over');
    return { entries, legacy: false };
  }
  const m = ctx.dict('model');
  const primary: Dict = {
    id: 'primary', provider: str(m.provider, 'ollama'), model_name: str(m.model_name, 'llama3.2'), temperature: num(m.temperature, 0),
    base_url: str(m.base_url, SENTINEL), api_key: m.api_key, aws_region: m.aws_region, aws_access_key_id: m.aws_access_key_id,
  };
  if (!ctx.has('model')) ctx.note('warn', 'model', 'Python had no model configured and ran Ollama llama3.2 on localhost; converted as such');
  const entries = [primary];
  const s = ctx.dict('summarizer.model');
  if (ctx.has('summarizer.model')) {
    const sm: Dict = {
      id: 'summarizer', provider: str(s.provider, str(primary.provider)), model_name: str(s.model_name, str(primary.model_name)), temperature: num(s.temperature, 0),
      base_url: str(s.base_url, str(primary.base_url)), api_key: s.api_key ?? primary.api_key, aws_region: primary.aws_region,
    };
    if (sm.provider !== primary.provider || sm.model_name !== primary.model_name || sm.temperature !== primary.temperature) {
      entries.push(sm);
      return { entries, legacy: true, summarizerId: 'summarizer' };
    }
  }
  return { entries, legacy: true, summarizerId: 'primary' };
}

/** Python's effective embedding entries and which one memory uses (CFG-072). */
function embeddingEntries(ctx: ConvertCtx): { entries: Dict[]; effective?: Dict } {
  const block = ctx.dict('embedding_models');
  const inline = ctx.has('memory.rag.embedding') ? ctx.dict('memory.rag.embedding') : undefined;
  const fallbackInline: Dict = inline ?? { provider: 'onnx', model_name: 'all-MiniLM-L6-v2' };
  if (!ctx.has('embedding_models')) {
    const entry = { ...fallbackInline, id: 'default' };
    return { entries: [entry], effective: entry };
  }
  const entries = (Array.isArray(block.registry) ? block.registry : []).filter((e): e is Dict => isDict(e) && Boolean(str(e.id)));
  const named = str(ctx.get('memory.rag.embedding_model', ''));
  const byName = named ? entries.find((e) => e.id === named) : undefined;
  if (named && !byName) ctx.note('warn', 'memory.rag.embedding_model', `'${named}' is not in embedding_models.registry (Python warned too)`);
  if (byName) return { entries, effective: byName };
  if (inline) {
    const entry = { ...inline, id: 'memory' };
    return { entries: [...entries, entry], effective: entry };
  }
  return { entries, effective: entries[0] };
}

/** Converts every registry; sets providers, models, positions and llm.windows. */
export function mapModels(ctx: ConvertCtx): ModelMapper {
  const mm = new ModelMapper(ctx);
  const chat = chatEntries(ctx);
  chat.entries.forEach((e, i) => mm.chat(e, chat.legacy ? (e.id === 'primary' ? 'model' : 'summarizer.model') : `models.registry[${i}]`));
  const chatId = (py: string) => ctx.modelIds.get(`chat:${py}`);
  const first = chat.entries[0] ? chatId(str(chat.entries[0].id)) : undefined;
  const pick = (key: string, legacyDefault?: string): string | undefined => {
    const py = str(ctx.get(key, '')) || (chat.legacy ? legacyDefault : '');
    if (!py) return first;
    const id = chatId(py);
    if (!id) ctx.note('warn', key, `'${py}' is not a registered model; Python fell back to the first one`);
    return id ?? first;
  };
  const positions: Dict = {};
  const agent = pick('agent.model_id', 'primary');
  if (agent) positions.agent = agent;
  const summarizer = pick('summarizer.model_id', chat.summarizerId);
  // Unset in Node means "the conversation's own model"; Python used the first model.
  if (summarizer) positions.summarizer = summarizer;
  const heartbeatPy = str(ctx.get('heartbeat.model_id', '')) || (chat.legacy ? (chat.summarizerId ?? '') : '');
  if (heartbeatPy) {
    const hb = chatId(heartbeatPy);
    if (hb) ctx.set('heartbeat.model_id', hb);
    else ctx.note('warn', 'heartbeat.model_id', `'${heartbeatPy}' is not a registered model; the heartbeat uses the agent's model`);
  }
  const fallbacks = (Array.isArray(ctx.get('agent.fallback_model_ids', [])) ? ctx.get<unknown[]>('agent.fallback_model_ids', []) : []).map((f) => chatId(str(f))).filter((f): f is string => Boolean(f));
  ctx.agentFallback = fallbacks;

  const emb = embeddingEntries(ctx);
  for (const [i, e] of emb.entries.entries()) {
    const id = mm.embedding(e, e.id === 'default' && !ctx.has('embedding_models') ? 'memory.rag.embedding' : `embedding_models.registry[${i}]`);
    if (id && e === emb.effective) positions.embedding = id;
  }
  ctx.get<unknown[]>('image_gen_models.registry', []).forEach((e, i) => isDict(e) && mm.media('image', e, `image_gen_models.registry[${i}]`));
  ctx.get<unknown[]>('video_gen_models.registry', []).forEach((e, i) => isDict(e) && mm.media('video', e, `video_gen_models.registry[${i}]`));

  const imageModel = str(ctx.get('image_gen_tools.model_id', ''));
  if (imageModel && ctx.modelIds.get(`image:${imageModel}`)) positions.image_gen = ctx.modelIds.get(`image:${imageModel}`);
  for (const [key, pos] of [['video_gen_tools.model_id', 'video_gen'], ['video_gen_tools.edit_model_id', 'video_edit'], ['video_gen_tools.upscale_model_id', 'video_upscale']] as const) {
    const py = str(ctx.get(key, ''));
    if (py && ctx.modelIds.get(`video:${py}`)) positions[pos] = ctx.modelIds.get(`video:${py}`);
  }

  ctx.set('providers', mm.providers);
  ctx.set('models', mm.models);
  ctx.set('positions', positions);

  const w = ctx.dict('models.window');
  const d = isDict(w.discovery) ? w.discovery : {};
  const windows: Dict = {};
  if (w.default_tokens !== undefined) windows.default_tokens = Math.max(1, Math.trunc(num(w.default_tokens, 32000)));
  if (d.enabled !== undefined) windows.discovery = bool(d.enabled, true);
  if (d.ttl_hours !== undefined) windows.discovery_ttl_hours = num(d.ttl_hours, 168) > 0 ? num(d.ttl_hours, 168) : 0.01;
  if (d.timeout_seconds !== undefined) windows.discovery_timeout_seconds = num(d.timeout_seconds, 3) > 0 ? num(d.timeout_seconds, 3) : 3;
  if (Object.keys(windows).length) ctx.set('llm.windows', windows);
  if (w.sources !== undefined) ctx.note('info', 'models.window.sources', 'Node uses a fixed order for context-window sources; not carried over');
  return mm;
}
