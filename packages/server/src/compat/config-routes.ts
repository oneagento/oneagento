import { z } from 'zod';
import { CONFIG, REDACTOR, SECRETS } from '@oneagento/config';
import type { ConfigService } from '@oneagento/config';
import type { ConfigImpact, PatchResult, Principal } from '@oneagento/contracts';
import { hasScope } from '@oneagento/contracts';
import { AGENTS } from '@oneagento/engine';
import { LOGS } from '@oneagento/kernel';
import type { LogRecord } from '@oneagento/kernel';
import { HttpProblem, notFound } from '../http.ts';
import { CatalogError, MODEL_CATALOG } from '@oneagento/llm';
import type { CatalogResult } from '@oneagento/llm';
import type { RouteModule } from '../http.ts';
import { hideSecrets, reloadConfig } from '../routes/admin.ts';
import { listLogFiles, sessionLog } from '../routes/logs.ts';
import { applyOrRefuse, registryOf, removeItem, upsertItem } from '../routes/registries.ts';
import { sessionTools, setSessionTools, toggled } from '../routes/tools.ts';
import { impactV1, notYet, toV1Secret, toV2Secret } from './v1.ts';

type Item = { id: string; [k: string]: unknown };
type CompactionOverrideV2 = { enabled?: boolean; trigger_percent?: number; tail_percent?: number; instructions?: string };
/** Surfaces a conversation can start on, for /config/channels/{type} (v1 listed web, cli, mcp, telegram, discord, heartbeat). */
const CHANNEL_TYPES = ['web', 'api', 'cli', 'mcp', 'telegram', 'discord', 'scheduler'];

const worst = (results: PatchResult[]): ConfigImpact =>
  results.map((r) => r.impact).reduce<ConfigImpact>((a, b) => (['live', 'next_turn', 'new_session', 'restart'].indexOf(b) > ['live', 'next_turn', 'new_session', 'restart'].indexOf(a) ? b : a), 'live');

function needWrite(principal: Principal, section: string): void {
  if (!hasScope(principal, `config:write:${section}`)) throw new HttpProblem(403, 'Forbidden', `this credential does not allow 'config:write:${section}'`, { code: 'forbidden' });
}

/** Model entries as v1 listed them: the provider's type, address and key folded into each model. */
function v1Models(config: ConfigService, kind: 'chat' | 'embedding' | 'image') {
  const providers = registryOf(config, 'providers');
  return registryOf(config, 'models')
    .filter((m) => ((m.kind as string | undefined) ?? 'chat') === kind)
    .map((m) => {
      const p = providers.find((x) => x.id === m.provider);
      const params = (m.params ?? {}) as { temperature?: number };
      return {
        id: m.id, provider: (p?.type as string | undefined) ?? (m.provider as string), provider_id: m.provider, model_name: m.model,
        base_url: (p?.base_url as string | undefined) ?? null, temperature: params.temperature ?? null, api_key: toV1Secret(p?.api_key) ?? null,
        context_length: (m.context_window as number | undefined) ?? null,
      };
    });
}

const V1Model = z.object({
  id: z.string().regex(/^[A-Za-z0-9._-]+$/),
  provider: z.string().min(1),
  model_name: z.string().min(1),
  temperature: z.number().min(0).max(2).nullish(),
  context_length: z.number().int().positive().nullish(),
  base_url: z.string().nullish(),
  api_key: z.string().nullish(),
  aws_region: z.string().max(50).nullish(),
});

/**
 * Stores a v1 model entry: finds (or adds) a provider entry with the same type, address and
 * key, then adds or replaces the model that uses it.
 */
function saveV1Model(config: ConfigService, principal: Principal, body: z.infer<typeof V1Model>, kind: 'chat' | 'embedding' | 'image', knownTypes: () => string[]): PatchResult[] {
  needWrite(principal, 'providers');
  needWrite(principal, 'models');
  // Checked when the model plugin is loaded (it registers the provider types it can talk to).
  const types = knownTypes();
  if (types.length && !types.includes(body.provider)) notYet(`provider type '${body.provider}'`);
  let baseUrl = body.base_url || undefined;
  if (body.provider === 'ollama' && baseUrl && !/\/v1\/?$/.test(baseUrl)) baseUrl = `${baseUrl.replace(/\/+$/, '')}/v1`;
  const apiKey = body.api_key ? (toV2Secret(body.api_key) as string) : undefined;
  const providers = registryOf(config, 'providers');
  const region = body.aws_region?.trim() || undefined;
  let provider = providers.find((p) => p.type === body.provider && (p.base_url ?? undefined) === baseUrl && (p.api_key ?? undefined) === apiKey && (p.region ?? undefined) === region);
  const results: PatchResult[] = [];
  if (!provider) {
    const id = providers.some((p) => p.id === body.provider) ? `${body.provider}-${body.id}` : body.provider;
    provider = { id, type: body.provider, ...(baseUrl ? { base_url: baseUrl } : {}), ...(apiKey ? { api_key: apiKey } : {}), ...(region ? { region } : {}) };
    results.push(upsertItem(config, principal, 'providers', provider).result);
  }
  const existing = registryOf(config, 'models').find((m) => m.id === body.id);
  const params = { ...((existing?.params ?? {}) as object), ...(body.temperature != null ? { temperature: body.temperature } : {}) };
  const model: Item = {
    ...(existing ?? {}), id: body.id, provider: provider.id, model: body.model_name, kind, params,
    ...(body.context_length ? { context_window: body.context_length } : {}),
  };
  results.push(upsertItem(config, principal, 'models', model).result);
  return results;
}

function setPosition(config: ConfigService, principal: Principal, position: string, modelId: string | null): PatchResult {
  needWrite(principal, 'positions');
  const current = config.get<Record<string, string> | undefined>('positions') ?? {};
  const positions = Object.fromEntries(Object.entries(current).filter(([k]) => k !== position));
  if (modelId !== null) {
    if (!registryOf(config, 'models').some((m) => m.id === modelId)) throw new HttpProblem(422, 'Unprocessable Content', `no model '${modelId}' is registered`, { code: 'invalid' });
    positions[position] = modelId;
  }
  return applyOrRefuse(config, principal, 'positions', positions);
}

/** Marks keys nobody may change at runtime as `protected` (the web app's editor leaves them alone). */
function v1Schema(config: ConfigService): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const n = Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)])) as Record<string, unknown>;
    if (n.mutableBy === 'none') n.protected = true;
    if (n.anyOf && !n.type) n.freeform = true;
    return n;
  };
  return walk(config.schema()) as Record<string, unknown>;
}

const LEVELS_V1: Record<string, 'debug' | 'info' | 'warn' | 'error'> = { DEBUG: 'debug', INFO: 'info', WARNING: 'warn', WARN: 'warn', ERROR: 'error' };
const levelV1 = (l: string) => (l === 'warn' ? 'WARNING' : l.toUpperCase());

/** A log line as the web app's log views read it: `ts`, `event`, `level`, `message`, and anything else as extra fields. */
function v1LogRow(r: LogRecord): Record<string, unknown> {
  const { time, level, msg, event, ...rest } = r;
  const source = [rest.subsystem, rest.plugin, rest.service].filter((x): x is string => typeof x === 'string').join('/');
  return { ts: new Date(time).toISOString(), event: typeof event === 'string' ? event : source ? source.toUpperCase() : 'LOG', level: levelV1(level), message: msg, ...rest };
}

export const CatalogQuery = z.object({
  provider: z.string().min(1), base_url: z.string().max(500).optional(), api_key_env: z.string().max(100).optional(), region: z.string().max(50).optional(),
  kind: z.string().default('chat'), q: z.string().max(200).optional(), refresh: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
});

/** Narrows a listing to a kind (`all` keeps everything) and a search text. */
export function filterCatalog(result: CatalogResult, query: { kind: string; q?: string }): CatalogResult {
  const q = query.q?.trim().toLowerCase();
  const models = result.models.filter((m) => (query.kind === 'all' || m.kind === query.kind) && (!q || m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)));
  return { ...result, count: models.length, models };
}

export function compatConfigRoutes(knownProviderTypes: () => string[]): RouteModule {
  return (router, services) => {
    const config = () => services.get(CONFIG);

    // ── models and positions ──
    router.add({
      method: 'GET', path: '/engine/models', scope: 'config:read',
      handler: () => {
        const positions = config().get<Record<string, string> | undefined>('positions') ?? {};
        return { registry: v1Models(config(), 'chat'), positions: { agent: positions.agent ?? null, summarizer: positions.summarizer ?? null, heartbeat: positions.heartbeat ?? null, ...positions } };
      },
    });
    router.add({
      method: 'POST', path: '/engine/models', scope: 'config:read', body: V1Model, status: 201,
      handler: ({ principal, body }) => ({ ok: true, change_impact: impactV1(worst(saveV1Model(config(), principal, body, 'chat', knownProviderTypes))), id: body.id }),
    });
    // The model picker: what a provider offers. `config:write` because the caller chooses where a stored key is sent.
    router.add({
      method: 'GET', path: '/engine/models/catalog', scope: 'config:write', query: CatalogQuery,
      handler: async ({ query, reply }) => {
        try {
          return filterCatalog(await services.get(MODEL_CATALOG).list(query), query);
        } catch (err) {
          if (!(err instanceof CatalogError)) throw err;
          // The web app reads `detail.code`.
          return reply.status(err.status).type('application/json').send(JSON.stringify({ detail: { code: err.code, message: err.message } }));
        }
      },
    });
    router.add({ method: 'GET', path: '/engine/models/catalog/providers', scope: 'config:read', handler: () => ({ providers: services.get(MODEL_CATALOG).providers() }) });
    router.add({
      method: 'DELETE', path: '/engine/models/:id', scope: 'config:read',
      handler: ({ principal, params }) => ({ ok: true, change_impact: impactV1(removeItem(config(), principal, 'models', params.id ?? '').impact), id: params.id }),
    });
    router.add({
      method: 'PATCH', path: '/engine/models/positions/:position', scope: 'config:read', body: z.object({ model_id: z.string().nullable() }),
      handler: ({ principal, params, body }) => {
        const position = params.position ?? '';
        if (!['agent', 'summarizer', 'heartbeat'].includes(position)) throw notFound(`no position '${position}'`);
        return { ok: true, change_impact: impactV1(setPosition(config(), principal, position, body.model_id).impact), position, model_id: body.model_id };
      },
    });
    for (const [path, kind, position, field] of [['/engine/embedding-models', 'embedding', 'embedding', 'embedding_model_id'], ['/engine/image-gen-models', 'image', 'image_gen', 'image_gen_model_id']] as const) {
      router.add({
        method: 'GET', path, scope: 'config:read',
        handler: () => ({ registry: v1Models(config(), kind), default: config().get<Record<string, string> | undefined>('positions')?.[position] ?? null }),
      });
      router.add({
        method: 'POST', path, scope: 'config:read', body: V1Model, status: 201,
        handler: ({ principal, body }) => ({ ok: true, change_impact: impactV1(worst(saveV1Model(config(), principal, body, kind, knownProviderTypes))), id: body.id }),
      });
      router.add({
        method: 'DELETE', path: `${path}/:id`, scope: 'config:read',
        handler: ({ principal, params }) => ({ ok: true, change_impact: impactV1(removeItem(config(), principal, 'models', params.id ?? '').impact), id: params.id }),
      });
      router.add({
        method: 'PATCH', path: `${path}/default`, scope: 'config:read', body: z.record(z.string(), z.string().nullable()),
        handler: ({ principal, body }) => ({ ok: true, change_impact: impactV1(setPosition(config(), principal, position, body[field] ?? null).impact) }),
      });
    }
    router.add({
      method: 'GET', path: '/config/model', scope: 'config:read', summary: "v1: the agent position's model",
      handler: () => {
        const id = config().get<Record<string, string> | undefined>('positions')?.agent;
        const m = v1Models(config(), 'chat').find((x) => x.id === id);
        return { provider: m?.provider ?? null, model_name: m?.model_name ?? null, temperature: m?.temperature ?? null, base_url: m?.base_url ?? null, id: id ?? null };
      },
    });
    router.add({
      method: 'PATCH', path: '/config/model', scope: 'config:read',
      body: z.object({ provider: z.string().optional(), model_name: z.string().min(1).optional(), temperature: z.number().min(0).max(2).nullish(), base_url: z.string().nullish() }),
      handler: ({ principal, body }) => {
        const id = config().get<Record<string, string> | undefined>('positions')?.agent;
        const current = v1Models(config(), 'chat').find((x) => x.id === id);
        if (!id || !current) throw new HttpProblem(422, 'Unprocessable Content', 'no model is set for the agent position; add one under Models first', { code: 'invalid' });
        const merged = { id, provider: body.provider ?? current.provider, model_name: body.model_name ?? (current.model_name as string), temperature: body.temperature ?? current.temperature, base_url: body.base_url === undefined ? current.base_url : body.base_url, api_key: current.api_key as string | null, context_length: current.context_length };
        return { ok: true, change_impact: impactV1(worst(saveV1Model(config(), principal, merged, 'chat', knownProviderTypes))), config: merged };
      },
    });

    // ── secrets ──
    router.add({
      method: 'GET', path: '/env', scope: 'secrets:manage',
      handler: () => ({ keys: services.get(SECRETS).names().map((n) => n.name), secrets_file: services.get(SECRETS).writableLocation() ?? '' }),
    });
    router.add({
      method: 'GET', path: '/env/all', scope: 'secrets:manage', summary: 'v1: secrets grouped by what uses them (a bare array)',
      handler: () => {
        const secrets = services.get(SECRETS);
        const masked = (name: string) => {
          const v = secrets.lookup(name);
          return v ? (v.length >= 16 ? `••••${v.slice(-4)}` : '••••') : '';
        };
        const key = (name: string, description: string, required: boolean) => ({ name, required, description, status: secrets.lookup(name) ? 'set' : 'missing', masked_value: masked(name) });
        const used = new Set<string>();
        const groups = registryOf(config(), 'providers').flatMap((p) => {
          const name = /^\$\{secret:([^}]+)\}$/.exec(String(p.api_key ?? ''))?.[1];
          if (!name) return [];
          used.add(name);
          return [{ provider: p.id, label: `${p.id} (${String(p.type)})`, category: 'llm_provider', keys: [key(name, `API key for provider '${p.id}'`, true)] }];
        });
        const rest = secrets.names().map((n) => n.name).filter((n) => !used.has(n));
        if (rest.length) groups.push({ provider: 'custom', label: 'Other secrets', category: 'custom', keys: rest.map((n) => key(n, '', false)) });
        return groups;
      },
    });
    router.add({
      method: 'POST', path: '/env', scope: 'secrets:manage', body: z.object({ key: z.string(), value: z.string() }),
      handler: ({ body }) => {
        const k = body.key.trim();
        if (!/^[A-Za-z0-9_]+$/.test(k)) throw new HttpProblem(422, 'Unprocessable Content', 'a secret name may contain letters, digits and _ only', { code: 'invalid' });
        services.tryGet(REDACTOR)?.add(body.value);
        services.get(SECRETS).store(k, body.value);
        return { ok: true, key: k, status: 'set' };
      },
    });
    router.add({
      method: 'DELETE', path: '/env/:key', scope: 'secrets:manage',
      handler: ({ params }) => {
        if (!services.get(SECRETS).remove(params.key ?? '')) throw notFound('no stored secret with that name');
        return { ok: true, key: params.key, status: 'deleted' };
      },
    });

    // ── whole config, schema, raw edits ──
    router.add({
      method: 'GET', path: '/config', scope: 'config:read', summary: 'v1: the effective config, plus the sections the web app expects',
      handler: () => {
        const values = hideSecrets(config().snapshot().values) as Record<string, unknown>;
        const agents = services.get(AGENTS);
        const spec = agents.get(agents.defaultId);
        const v1: Record<string, unknown> = {
          agent: { name: agents.defaultId, system_prompt: spec.instruction ?? '', max_iterations: spec.budget.maxSteps, debug: false },
          memory: { enabled: false, backend: 'none', max_context_entries: 0 },
          heartbeat: { enabled: false, interval_seconds: 0, prompt: '', quiet_hours: [], tool_scope: 'full', model_id: null },
          scheduler: { enabled: false },
          skills: { self_config_enabled: false, self_config_always_allow: [] },
        };
        return { ...v1, ...values };
      },
    });
    router.add({ method: 'GET', path: '/config/schema', scope: 'config:read', handler: () => v1Schema(config()) });
    router.add({
      method: 'PATCH', path: '/config/raw/:section', scope: 'config:read', body: z.record(z.string(), z.unknown()),
      summary: 'v1: change several keys of one section (dotted names allowed)',
      handler: ({ principal, params, body }) => {
        const section = params.section ?? '';
        const top = section.split('.')[0] ?? '';
        if (!config().schema()[top]) notYet(`the '${top}' settings`);
        needWrite(principal, top);
        if (Object.keys(body).length === 0) throw new HttpProblem(422, 'Unprocessable Content', 'nothing to change', { code: 'invalid' });
        const current = (config().get<Record<string, unknown> | undefined>(section) ?? {}) as Record<string, unknown>;
        // Unchanged keys are skipped so an editor that sends the whole section does not pin every value.
        const ops = Object.entries(body).filter(([k, v]) => JSON.stringify(current[k]) !== JSON.stringify(v)).map(([k, v]) => ({ path: `${section}.${k}`, value: toV2Secret(v) }));
        if (ops.length === 0) return { ok: true, change_impact: 'safe', config: hideSecrets(current) };
        const result = config().patch(ops, { kind: 'operator', id: principal.id, via: 'api' });
        if (result.rejected.length) throw new HttpProblem(422, 'Unprocessable Content', result.rejected.map((r) => `${r.path}: ${r.reason}`).join('; '), { code: 'rejected' });
        return { ok: true, change_impact: impactV1(result.impact), config: hideSecrets(config().get(section) ?? {}) };
      },
    });
    router.add({
      method: 'POST', path: '/config/reload', scope: 'config:write',
      handler: () => {
        const { refused } = reloadConfig(config());
        if (refused) throw refused;
        return { ok: true, config_source: 'yaml+runtime' };
      },
    });
    router.add({
      method: 'POST', path: '/config/reset', scope: 'config:write',
      handler: () => {
        config().reset();
        return { ok: true, config_source: 'yaml', message: 'Runtime changes removed; settings are back to agento.yaml.' };
      },
    });

    // ── named sections the settings pages edit ──
    router.add({
      method: 'GET', path: '/config/agent', scope: 'config:read',
      handler: () => {
        const agents = services.get(AGENTS);
        const spec = agents.get(agents.defaultId);
        return { name: agents.defaultId, system_prompt: spec.instruction ?? '', max_iterations: spec.budget.maxSteps, debug: false };
      },
    });
    router.add({
      method: 'PATCH', path: '/config/agent', scope: 'config:read',
      body: z.object({ name: z.string().optional(), system_prompt: z.string().optional(), max_iterations: z.number().int().positive().nullish(), debug: z.boolean().optional() }),
      handler: ({ principal, body }) => {
        const agents = services.get(AGENTS);
        const results: PatchResult[] = [];
        if (body.name && body.name !== agents.defaultId) {
          if (!agents.has(body.name)) throw new HttpProblem(422, 'Unprocessable Content', `no agent named '${body.name}'; the name selects an agent from agents.catalog`, { code: 'invalid' });
          needWrite(principal, 'agents');
          results.push(applyOrRefuse(config(), principal, 'agents.default', body.name));
        }
        if (body.system_prompt !== undefined || body.max_iterations) {
          const id = agents.defaultId;
          const existing = registryOf(config(), 'agents').find((a) => a.id === id) ?? { id };
          const budget = { ...((existing.budget ?? {}) as object), ...(body.max_iterations ? { maxSteps: body.max_iterations } : {}) };
          results.push(upsertItem(config(), principal, 'agents', { ...existing, ...(body.system_prompt !== undefined ? { instruction: body.system_prompt } : {}), budget }).result);
        }
        const spec = agents.get(agents.defaultId);
        return { ok: true, change_impact: impactV1(worst(results)), config: { name: agents.defaultId, system_prompt: spec.instruction ?? '', max_iterations: spec.budget.maxSteps, debug: false } };
      },
    });
    // Memory (spec 13 MEM-152): one store, by meaning with an embedding model and by words without;
    // `backend` says which and cannot be set. `max_context_entries` is the auto-feed count.
    const memoryView = () => {
      const m = config().get<{ enabled: boolean; max_save_length: number; auto_feed: { top_k: number; min_score: number; category: string } } | undefined>('memory');
      if (!m) return { enabled: false, backend: 'none', max_context_entries: 0 }; // the memory feature is not loaded
      const embedded = (config().get<{ kind?: string }[] | undefined>('models') ?? []).some((x) => x.kind === 'embedding');
      return {
        enabled: m.enabled, backend: embedded ? 'rag' : 'keyword', max_context_entries: m.auto_feed.top_k, max_save_length: m.max_save_length,
        auto_feed_top_k: m.auto_feed.top_k, auto_feed_min_score: m.auto_feed.min_score, auto_feed_category: m.auto_feed.category,
      };
    };
    router.add({ method: 'GET', path: '/config/memory', scope: 'config:read', handler: memoryView });
    router.add({
      method: 'PATCH', path: '/config/memory', scope: 'config:write:memory',
      body: z.object({
        enabled: z.boolean().optional(), max_context_entries: z.number().int().min(0).max(20).optional(), max_save_length: z.number().int().min(50).max(4000).optional(),
        auto_feed_top_k: z.number().int().min(0).max(20).optional(), auto_feed_min_score: z.number().min(0).max(1).optional(),
      }).loose(),
      handler: ({ principal, body }) => {
        if (!config().get('memory')) notYet('Memory');
        const topK = body.auto_feed_top_k ?? body.max_context_entries;
        const results = Object.entries({ enabled: body.enabled, max_save_length: body.max_save_length, 'auto_feed.top_k': topK, 'auto_feed.min_score': body.auto_feed_min_score })
          .filter(([, v]) => v !== undefined).map(([k, value]) => applyOrRefuse(config(), principal, `memory.${k}`, value));
        if (!results.length) throw new HttpProblem(422, 'Unprocessable Content', 'nothing to change: send enabled, max_save_length, auto_feed_top_k or auto_feed_min_score', { code: 'invalid' });
        return { ok: true, change_impact: impactV1(worst(results)), config: memoryView() };
      },
    });
    // Compaction here works by the share of the model's window used, not by message counts: only
    // `enabled` maps onto it. The count fields are shown as 0 and accepted without effect.
    const summarizerView = () => ({
      enabled: config().get<boolean>('compaction.enabled'), trigger_mode: 'context_cap', summarize_every_n_messages: 0, keep_recent_messages: 0,
      save_to_memory: false, trigger_percent: config().get<number>('compaction.trigger_percent'), tail_percent: config().get<number>('compaction.tail_percent'),
      instructions: config().get<string>('compaction.instructions'), model_id: config().get<Record<string, string> | undefined>('positions')?.summarizer ?? '',
    });
    router.add({ method: 'GET', path: '/config/summarizer', scope: 'config:read', handler: summarizerView });
    router.add({
      method: 'PATCH', path: '/config/summarizer', scope: 'config:write:compaction',
      body: z.object({ enabled: z.boolean().optional(), trigger_percent: z.number().min(10).max(95).optional(), tail_percent: z.number().min(5).max(60).optional(), instructions: z.string().optional() }).loose(),
      handler: ({ principal, body }) => {
        const results = Object.entries({ enabled: body.enabled, trigger_percent: body.trigger_percent, tail_percent: body.tail_percent, instructions: body.instructions })
          .filter(([, v]) => v !== undefined).map(([k, value]) => applyOrRefuse(config(), principal, `compaction.${k}`, value));
        return { ok: true, change_impact: results.length ? impactV1(worst(results)) : 'safe', config: summarizerView() };
      },
    });
    // Per-channel overrides (spec 10 CH-160) live in compaction.by_channel.<type>; `heartbeat` is a
    // conversation kind here, so it maps to compaction.by_kind.heartbeat. Null = inherit the global
    // value. As above, the message-count fields are shown as null and accepted without effect;
    // trigger_mode 'never' turns compaction off for the channel, any other mode turns it on.
    const overridePath = (type: string): string => {
      if (type === 'heartbeat') return 'compaction.by_kind.heartbeat';
      if (!CHANNEL_TYPES.includes(type)) throw notFound(`no channel type '${type}' (one of ${[...CHANNEL_TYPES, 'heartbeat'].join(', ')})`);
      return `compaction.by_channel.${type}`;
    };
    const overrideView = (type: string) => {
      const o = config().get<CompactionOverrideV2 | undefined>(overridePath(type)) ?? {};
      return {
        channel_type: type, enabled: o.enabled ?? null, trigger_mode: o.enabled === false ? 'never' : null, trigger_percent: o.trigger_percent ?? null,
        tail_percent: o.tail_percent ?? null, instructions: o.instructions ?? null,
        summarize_every_n_messages: null, context_cap_tokens: null, keep_recent_messages: null, model_id: null,
      };
    };
    router.add({ method: 'GET', path: '/config/channels/:type', scope: 'config:read', handler: ({ params }) => overrideView(params.type ?? '') });
    router.add({
      method: 'PATCH', path: '/config/channels/:type', scope: 'config:write:compaction',
      body: z.object({
        enabled: z.boolean().nullable().optional(), trigger_mode: z.string().nullable().optional(),
        trigger_percent: z.number().min(10).max(95).nullable().optional(), tail_percent: z.number().min(5).max(60).nullable().optional(),
        instructions: z.string().nullable().optional(),
      }).loose(),
      handler: ({ principal, params, body }) => {
        const type = params.type ?? '';
        const path = overridePath(type);
        const enabled = body.enabled !== undefined ? body.enabled : typeof body.trigger_mode === 'string' ? body.trigger_mode !== 'never' : body.trigger_mode === null ? null : undefined;
        const changes: Record<string, unknown> = { enabled, trigger_percent: body.trigger_percent, tail_percent: body.tail_percent, instructions: body.instructions };
        // Unchanged fields keep their value; a null one is dropped, so it inherits again.
        const next = Object.fromEntries(
          Object.entries({ ...(config().get<CompactionOverrideV2 | undefined>(path) ?? {}), ...Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)) })
            .filter(([, v]) => v !== null),
        );
        const result = applyOrRefuse(config(), principal, path, next);
        return { ok: true, change_impact: impactV1(result.impact), config: overrideView(type) };
      },
    });

    // ── logs ──
    router.add({
      method: 'GET', path: '/logs/api', scope: 'logs:read',
      query: z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), level: z.string().optional(), event: z.string().optional(), session_id: z.string().optional() }),
      handler: ({ query }) => {
        let rows = services.get(LOGS).recent().map(v1LogRow);
        if (query.level) rows = rows.filter((r) => r.level === query.level?.toUpperCase());
        if (query.event) rows = rows.filter((r) => String(r.event).toLowerCase().includes(query.event?.toLowerCase() ?? ''));
        if (query.session_id) rows = rows.filter((r) => r.sessionId === query.session_id || r.session_id === query.session_id);
        const logs = rows.slice(-query.limit);
        return { count: logs.length, logs };
      },
    });
    router.add({
      method: 'GET', path: '/logs/level', scope: 'logs:read',
      handler: () => ({ level: levelV1(config().get<string>('logging.level')) }),
    });
    router.add({
      method: 'PATCH', path: '/logs/level', scope: 'config:write', body: z.object({ level: z.string() }),
      handler: ({ principal, body }) => {
        const level = LEVELS_V1[body.level.toUpperCase()];
        if (!level) throw new HttpProblem(422, 'Unprocessable Content', 'level must be DEBUG, INFO, WARNING or ERROR', { code: 'invalid' });
        applyOrRefuse(config(), principal, 'logging.level', level);
        return { ok: true, level: levelV1(level) };
      },
    });
    router.add({
      method: 'GET', path: '/logs/sessions', scope: 'logs:read',
      handler: () => ({ sessions: listLogFiles(services.get(LOGS).sessionsDir, '.jsonl').map((f) => f.name.replace(/\.jsonl$/, '')) }),
    });
    router.add({
      method: 'GET', path: '/logs/sessions/:id', scope: 'logs:read', query: z.object({ tail: z.coerce.number().int().min(1).max(500).default(100), event: z.string().optional() }),
      summary: "v1: a conversation's messages from its log file",
      handler: ({ params, query }) => {
        const lines = sessionLog(services.get(LOGS).sessionsDir, params.id ?? '', 5000, query.event);
        const ROLE: Record<string, string> = { user: 'human', assistant: 'ai', tool: 'tool', system_event: 'system' };
        const messages = lines.flatMap((l) => {
          const m = (l.payload as { message?: { role: string; parts: { type: string; text?: string; name?: string }[] } } | undefined)?.message;
          if (l.type !== 'message.saved' || !m) return [];
          const content = m.parts.map((p) => p.text ?? (p.type === 'tool_call' ? `[${p.name}]` : p.type === 'tool_result' ? `[${p.name} result]` : '')).filter(Boolean).join('\n');
          return [{ role: ROLE[m.role] ?? m.role, timestamp: l.time, content }];
        });
        return { session_id: params.id, count: Math.min(messages.length, query.tail), messages: messages.slice(-query.tail) };
      },
    });
    router.add({
      method: 'GET', path: '/logs/jobs', scope: 'logs:read',
      handler: () => ({ jobs: listLogFiles(services.get(LOGS).jobsDir, '.log').map((f) => f.name) }),
    });
    router.add({
      method: 'GET', path: '/logs/jobs/:file', scope: 'logs:read',
      handler: ({ params }) => {
        if (!/^[\w.-]+\.log$/.test(params.file ?? '')) throw new HttpProblem(400, 'Bad Request', 'invalid file name', { code: 'invalid' });
        throw notFound('no such job log');
      },
    });

    // ── per-conversation tool switches ──
    for (const action of ['enable', 'disable'] as const) {
      router.add({
        method: 'PATCH', path: `/engine/sessions/:sessionId/tools/:tool/${action}`, scope: 'sessions:tools', session: true,
        handler: async ({ session, params }) => {
          const tool = params.tool ?? '';
          if (!sessionTools(services, session).some((t) => t.name === tool)) throw notFound(`no tool '${tool}' in this conversation`);
          const updated = await setSessionTools(services, session.id, toggled(session.toolSelector, { [action]: [tool] }));
          return { ok: true, session_id: session.id, tool_name: tool, enabled: sessionTools(services, updated ?? session).find((t) => t.name === tool)?.enabled ?? false };
        },
      });
    }
  };
}

