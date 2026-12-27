import { z } from 'zod';
import { CONFIG } from '@oneagento/config';
import type { ConfigService } from '@oneagento/config';
import type { PatchResult, Principal } from '@oneagento/contracts';
import { hasScope } from '@oneagento/contracts';
import { HttpProblem, notFound } from '../http.ts';
import type { RouteModule } from '../http.ts';
import { hideSecrets } from './admin.ts';
import { CatalogError, MODEL_CATALOG, MODEL_INFO } from '@oneagento/llm';
import { CatalogQuery, filterCatalog } from '../compat/config-routes.ts';
import { PatchResult as PatchResultSchema } from '../schemas.ts';

const Item = z.object({ id: z.string() }).loose();
const KIND_TEXT = 'Kind: `providers`, `models`, `agents` or `mcp`. Needs `config:write:<section>` to change (providers, models, agents, mcp).';

/** Lists in config that are edited item by item. Each item has an `id`. */
export const REGISTRIES: Record<string, { path: string; section: string }> = {
  providers: { path: 'providers', section: 'providers' },
  models: { path: 'models', section: 'models' },
  agents: { path: 'agents.catalog', section: 'agents' },
  mcp: { path: 'mcp.clients', section: 'mcp' },
};

type Item = { id: string; [key: string]: unknown };

export function registryOf(config: ConfigService, kind: string): Item[] {
  const r = REGISTRIES[kind];
  if (!r) throw notFound(`no registry '${kind}'; known: ${Object.keys(REGISTRIES).join(', ')}, positions`);
  return [...((config.get<Item[] | undefined>(r.path) ?? []) as Item[])];
}

function needWrite(principal: Principal, section: string): void {
  if (!hasScope(principal, `config:write:${section}`)) throw new HttpProblem(403, 'Forbidden', `this credential does not allow 'config:write:${section}'`, { code: 'forbidden' });
}

/** Applies one config change; a refused change answers 422 with the reasons. */
export function applyOrRefuse(config: ConfigService, principal: Principal, path: string, value: unknown, reason?: string): PatchResult {
  const result = config.patch([{ path, value, reason }], { kind: 'operator', id: principal.id, via: 'api' });
  if (result.rejected.length) {
    throw new HttpProblem(422, 'Unprocessable Content', result.rejected.map((r) => `${r.path}: ${r.reason}`).join('; '), {
      code: 'rejected', errors: result.rejected.map((r) => ({ path: r.path, message: r.reason })),
    });
  }
  return result;
}

/** Inserts or replaces one item (by id) in a registry list. */
export function upsertItem(config: ConfigService, principal: Principal, kind: string, item: Item): { result: PatchResult; created: boolean } {
  const r = REGISTRIES[kind] as { path: string; section: string };
  needWrite(principal, r.section);
  const items = registryOf(config, kind);
  const at = items.findIndex((i) => i.id === item.id);
  if (at >= 0) items[at] = item;
  else items.push(item);
  return { result: applyOrRefuse(config, principal, r.path, items), created: at < 0 };
}

export function removeItem(config: ConfigService, principal: Principal, kind: string, id: string): PatchResult {
  const r = REGISTRIES[kind] as { path: string; section: string };
  needWrite(principal, r.section);
  const items = registryOf(config, kind);
  if (!items.some((i) => i.id === id)) throw notFound(`no ${kind} entry '${id}'`);
  return applyOrRefuse(config, principal, r.path, items.filter((i) => i.id !== id));
}

/**
 * `/api/v2/registries/{kind}[/{id}]`: providers, models, agents and MCP servers, edited one
 * entry at a time. Changes are runtime config (kept in the database, shown by
 * `agento config show --source`); secret values sent here are moved into the secret store.
 */
export const registryRoutes: RouteModule = (router, services) => {
  const config = () => services.get(CONFIG);

  router.add({
    method: 'GET', path: '/api/v2/registries/positions', scope: 'config:read', summary: 'Which model each consumer uses', response: z.object({ positions: z.record(z.string(), z.string()) }),
    handler: () => ({ positions: config().get<Record<string, string> | undefined>('positions') ?? {} }),
  });
  router.add({
    method: 'PUT', path: '/api/v2/registries/positions/:name', scope: 'config:read', body: z.object({ model: z.string().min(1).max(200) }), errors: [422],
    summary: 'Point a position at a registered model (needs `config:write:positions`)', response: z.object({ result: PatchResultSchema, positions: z.record(z.string(), z.string()) }),
    handler: ({ principal, params, body }) => {
      needWrite(principal, 'positions');
      if (!registryOf(config(), 'models').some((m) => m.id === body.model)) throw new HttpProblem(422, 'Unprocessable Content', `no model '${body.model}' is registered`, { code: 'invalid' });
      const positions = { ...(config().get<Record<string, string> | undefined>('positions') ?? {}), [params.name ?? '']: body.model };
      return { result: applyOrRefuse(config(), principal, 'positions', positions), positions };
    },
  });
  const WindowRow = z.object({
    modelId: z.string(), window: z.number().int(), maxOutputTokens: z.number().int().optional(), limitIncludesOutput: z.boolean(), effectiveBudget: z.number().int(),
    source: z.enum(['config', 'learned', 'discovered', 'known', 'default']), observedAt: z.number().int().optional(), hint: z.string().optional(),
  });
  router.add({
    method: 'GET', path: '/api/v2/models/windows', scope: 'config:read', summary: "Each chat model's context window and where that number comes from",
    description: 'Sources, first that answers: `config` (models[].context_window), `learned` (a provider reported an overflow; only ever lowers), `discovered` (the provider\'s model list), `known` (bundled table), `default` (llm.windows.default_tokens).',
    response: z.object({ models: z.array(WindowRow) }),
    handler: () => ({ models: services.get(MODEL_INFO).snapshot() }),
  });
  const CatalogModel = z.object({
    id: z.string(), name: z.string(), provider: z.string(), kind: z.string(), context_length: z.number().int().nullable(), max_output_tokens: z.number().int().nullable(),
    input_modalities: z.array(z.string()), output_modalities: z.array(z.string()), capabilities: z.array(z.string()),
    pricing: z.object({ input: z.number().optional(), output: z.number().optional(), cache_read: z.number().optional(), cache_write: z.number().optional() }).nullable(),
    description: z.string().nullable(), owned_by: z.string().nullable(),
  });
  router.add({
    method: 'GET', path: '/api/v2/models/catalog', scope: 'config:write', query: CatalogQuery, errors: [422, 502],
    summary: 'The models a provider offers (cached for an hour; refresh=true asks again)',
    description: '`config:write` because the caller chooses where a stored key (`api_key_env`, a secret name) is sent. Providers: openrouter, openai (any OpenAI-compatible base_url), groq, nvidia, xai, ollama.',
    response: z.object({
      provider: z.string(), base_url: z.string().nullable(), fetched_at: z.string(), cached: z.boolean(), total: z.number().int(), count: z.number().int(),
      entry_template: z.record(z.string(), z.string()).describe('A `providers` entry to add for this listing.'), models: z.array(CatalogModel),
    }),
    handler: async ({ query }) => {
      try {
        return filterCatalog(await services.get(MODEL_CATALOG).list(query), query);
      } catch (err) {
        if (err instanceof CatalogError) throw new HttpProblem(err.status, err.status === 422 ? 'Unprocessable Content' : err.status === 400 ? 'Bad Request' : 'Bad Gateway', err.message, { code: err.code });
        throw err;
      }
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/models/catalog/providers', scope: 'config:read', summary: 'Providers whose models can be listed, and whether their key is stored',
    response: z.object({ providers: z.array(z.object({ provider: z.string(), label: z.string(), key_env: z.string(), key_set: z.boolean(), key_required: z.string(), default_base_url: z.string(), base_url_configurable: z.boolean() })) }),
    handler: () => ({ providers: services.get(MODEL_CATALOG).providers() }),
  });
  router.add({
    method: 'DELETE', path: '/api/v2/models/:id/window', scope: 'config:write:models', summary: 'Forget learned and discovered windows for a model', errors: [404],
    response: WindowRow,
    handler: async ({ params }) => {
      const id = params.id ?? '';
      if (!registryOf(config(), 'models').some((m) => m.id === id)) throw notFound(`no model '${id}'`);
      await services.get(MODEL_INFO).reset(id);
      return services.get(MODEL_INFO).resolve(id);
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/registries/:kind', scope: 'config:read', summary: 'Entries of one registry', description: KIND_TEXT, errors: [404],
    response: z.object({ items: z.array(Item) }),
    handler: ({ params }) => ({ items: hideSecrets(registryOf(config(), params.kind ?? '')) }),
  });
  router.add({
    method: 'GET', path: '/api/v2/registries/:kind/:id', scope: 'config:read', summary: 'One registry entry', description: KIND_TEXT, errors: [404], response: Item,
    handler: ({ params }) => {
      const item = registryOf(config(), params.kind ?? '').find((i) => i.id === params.id);
      if (!item) throw notFound(`no ${params.kind} entry '${params.id}'`);
      return hideSecrets(item);
    },
  });
  router.add({
    method: 'PUT', path: '/api/v2/registries/:kind/:id', scope: 'config:read', body: z.record(z.string(), z.unknown()),
    summary: 'Add (201) or replace one entry', description: `${KIND_TEXT} Secret values are moved into the secret store.`, errors: [404, 422],
    response: z.object({ result: PatchResultSchema, item: Item }),
    handler: ({ principal, params, body, reply }) => {
      registryOf(config(), params.kind ?? '');
      const { result, created } = upsertItem(config(), principal, params.kind ?? '', { ...body, id: params.id ?? '' });
      if (created) void reply.status(201);
      return { result, item: hideSecrets(registryOf(config(), params.kind ?? '').find((i) => i.id === params.id)) };
    },
  });
  router.add({
    method: 'DELETE', path: '/api/v2/registries/:kind/:id', scope: 'config:read', summary: 'Remove one entry', description: KIND_TEXT, errors: [404, 422],
    response: z.object({ result: PatchResultSchema }),
    handler: ({ principal, params }) => ({ result: removeItem(config(), principal, params.kind ?? '', params.id ?? '') }),
  });
};
