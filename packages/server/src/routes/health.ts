import { hasScope } from '@oneagento/contracts';
import { HUB } from '@oneagento/engine';
import { CONFIG } from '@oneagento/config';
import { DIAGNOSTICS, METRICS } from '@oneagento/kernel';
import { AUTHENTICATED, notFound } from '../http.ts';
import type { RouteModule } from '../http.ts';
import { z } from 'zod';
import { Health, Me } from '../schemas.ts';
import { RELEASE_VERSION } from '../feature.ts';

export const healthRoutes: RouteModule = (router, services) => {
  const diagnostics = () => services.get(DIAGNOSTICS).snapshot();

  router.add({ method: 'GET', path: '/health/live', public: 'liveness probe', surface: 'public', summary: 'The process answers', response: z.object({ status: z.literal('ok') }), handler: () => ({ status: 'ok' }) });
  router.add({
    method: 'GET', path: '/health/ready', public: 'readiness probe', summary: 'Ready to take work (503 when not)', response: z.object({ ready: z.boolean() }), errors: [503],
    handler: ({ reply }) => {
      const { ready } = diagnostics();
      void reply.status(ready ? 200 : 503);
      return { ready };
    },
  });
  router.add({
    method: 'GET', path: '/health', public: 'overall status; component detail only for callers with diagnostics:read', summary: 'Overall status, and with `diagnostics:read` each component', response: Health,
    handler: async ({ identify }) => {
      const s = diagnostics();
      // `status: ok` means the process answers (what the existing web and mobile apps check);
      // how well it is doing is `health`.
      const base = { status: 'ok', health: s.status, ready: s.ready, engine: services.has(HUB) ? 'active' : 'standalone' };
      // Health is there for the moments when something is down.
      const caller = await identify().catch(() => undefined);
      if (!caller || !hasScope(caller, 'diagnostics:read')) return base;
      // The release only to operators: to anyone else it would only help match known flaws.
      const version = services.tryGet(RELEASE_VERSION);
      const warnings = s.components
        .filter((c) => c.status === 'degraded' || c.status === 'failed')
        .map((c) => ({ component: c.component, level: c.status === 'failed' ? 'error' : 'warning', message: c.summary, since: new Date(c.updatedAt).toISOString() }));
      return { ...base, ...(version ? { version } : {}), warnings, components: s.components };
    },
  });
  router.add({
    method: 'GET', path: '/metrics', scope: 'diagnostics:read', produces: 'text/plain', summary: 'Counts and timings of this process in the Prometheus text format',
    handler: async ({ reply }) => {
      const metrics = services.tryGet(METRICS);
      if (!metrics || !services.get(CONFIG).get<boolean>('server.metrics')) throw notFound('metrics are turned off (server.metrics)');
      return reply.type('text/plain; version=0.0.4; charset=utf-8').send(await metrics.render());
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/me', scope: AUTHENTICATED, summary: 'Who the server thinks you are', response: Me,
    handler: ({ principal: p }) => ({ id: p.id, kind: p.kind, userId: p.userId, role: p.role, scopes: p.scopes, trust: p.trust, agentPin: p.agentPin ?? null, memoryMode: p.memoryMode }),
  });
};
