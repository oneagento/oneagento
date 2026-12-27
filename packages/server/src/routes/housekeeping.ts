import { z } from 'zod';
import { HOUSEKEEPING } from '@oneagento/engine';
import { SECURITY_EVENTS } from '@oneagento/store';
import { HttpProblem } from '../http.ts';
import type { RouteModule } from '../http.ts';

const Report = z.object({ sessions: z.number().int(), files: z.number().int(), records: z.record(z.string(), z.number().int()) });
const Confirm = z.object({ confirm: z.literal('yes', { message: 'add ?confirm=yes: this cannot be undone' }) });

/**
 * Erasure and retention (architecture 10 §6): an operator erases a user's data; anyone
 * signed in erases their own (a public chatbot's "forget me"); an operator runs a retention
 * sweep now. Accounts, keys and devices stay; so does the security log.
 */
export const housekeepingRoutes: RouteModule = (router, services) => {
  const erase = async (userId: string, by: string) => {
    const report = await services.get(HOUSEKEEPING).eraseUser(userId);
    services.tryGet(SECURITY_EVENTS)?.append('user.data_erased', { userId, sessions: report.sessions, files: report.files }, by).catch(() => undefined);
    return report;
  };
  router.add({
    method: 'DELETE', path: '/api/v2/users/:userId/data', scope: 'auth:manage', query: Confirm, errors: [400],
    summary: "Erase a user's data: conversations (with files, logs, sub-agents), memory, schedules, alerts, notes",
    response: Report,
    handler: ({ params, principal }) => erase(params.userId ?? '', principal.id),
  });
  router.add({
    method: 'DELETE', path: '/api/v2/me/data', scope: 'sessions:own', query: Confirm, errors: [400],
    summary: 'Erase everything stored for you (conversations, files, memory, schedules, alerts)', response: Report,
    handler: ({ principal }) => erase(principal.userId, principal.id),
  });
  router.add({
    method: 'POST', path: '/api/v2/housekeeping/sweep', scope: 'config:write', summary: 'Run the retention sweep now (it also runs every retention.sweep_interval_minutes)',
    response: z.object({
      emptySessions: z.number().int(), idleSessions: z.number().int(), events: z.number().int(), inbox: z.number().int(), jobs: z.number().int(), records: z.record(z.string(), z.number().int()),
    }),
    handler: async () => {
      const h = services.tryGet(HOUSEKEEPING);
      if (!h) throw new HttpProblem(503, 'Service Unavailable', 'housekeeping is not available', { code: 'unavailable' });
      return h.sweep();
    },
  });
};
