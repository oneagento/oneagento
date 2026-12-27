import { z } from 'zod';
import { KNOWLEDGE } from '@oneagento/memory';
import { HttpProblem, notFound } from '../http.ts';
import type { RouteModule } from '../http.ts';
import { OPERATIONS } from '../operations.ts';

const BaseStatus = z.object({
  id: z.string(), description: z.string(), collection: z.string(), files: z.number().int(), chunks: z.number().int(),
  lastSyncedAt: z.number().int().optional(), watching: z.boolean(), syncing: z.boolean(), problem: z.string().optional(),
});

/**
 * Knowledge bases for operators (spec 13 Q10, architecture 07 §5): status per base, a sync
 * run as an operation (big bases take a while), and a search to check what the agent finds.
 */
export const knowledgeRoutes: RouteModule = (router, services) => {
  const kb = () => {
    const k = services.tryGet(KNOWLEDGE);
    if (!k) throw new HttpProblem(503, 'Service Unavailable', 'knowledge bases are not available (the memory feature is not loaded, or the database is unavailable)', { code: 'unavailable' });
    return k;
  };
  router.add({
    method: 'GET', path: '/api/v2/knowledge', scope: 'config:read', errors: [503], summary: 'Knowledge bases: files, chunks, last sync and problems',
    response: z.object({ bases: z.array(BaseStatus) }),
    handler: async () => ({ bases: await kb().status() }),
  });
  router.add({
    method: 'POST', path: '/api/v2/knowledge/:id/sync', scope: 'config:write:knowledge', status: 202, errors: [404, 503],
    summary: 'Re-index a knowledge base now (incremental): answers at once with the operation to follow',
    response: z.object({ operationId: z.string() }),
    handler: ({ params, principal }) => {
      const id = params.id ?? '';
      if (!kb().base(id)) throw notFound(`no knowledge base '${id}'`);
      const ops = services.get(OPERATIONS);
      const op = ops.start({ kind: 'knowledge.sync', title: `Sync knowledge base '${id}'`, ownerUserId: principal.userId, detail: 'indexing changed files' });
      void kb().sync(id).then((counts) => ops.succeed(op.id, counts), (err: unknown) => ops.fail(op.id, err instanceof Error ? err.message : String(err)));
      return { operationId: op.id };
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/knowledge/search', scope: 'config:read', errors: [503], summary: 'Search the knowledge bases as the agent would (to check what it finds)',
    query: z.object({ q: z.string().min(1), base: z.string().optional(), top_k: z.coerce.number().int().min(1).max(20).optional() }),
    response: z.object({ hits: z.array(z.object({ base: z.string(), source: z.string(), section: z.string().optional(), score: z.number(), text: z.string() })), notices: z.array(z.object({ base: z.string(), kind: z.enum(['words_only', 'indexing', 'unread', 'failed']) })) }),
    handler: async ({ query }) => {
      const { hits, notices } = await kb().find(query.q, { ...(query.base ? { bases: [query.base] } : {}), ...(query.top_k ? { topK: query.top_k } : {}) });
      return { hits: hits.map((h) => ({ base: h.base, source: h.source, ...(h.section ? { section: h.section } : {}), score: h.score, text: h.text })), notices };
    },
  });
};
