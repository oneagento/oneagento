import { z } from 'zod';
import { defineTool } from '@oneagento/engine';
import type { ToolDefinition } from '@oneagento/engine';
import type { EgressGuard } from './egress.ts';

export function httpCheckTool(egress: EgressGuard): ToolDefinition {
  return defineTool({
    name: 'http_check',
    description: 'Check that a web address responds with the expected HTTP status. For monitoring; it does not return the page content. The user is asked first, unless the site is on their list.',
    input: z.object({ url: z.string(), expected_status: z.number().int().default(200), timeout: z.number().positive().max(120).default(10).describe('Seconds.') }),
    meta: { group: 'utility', modes: ['r', 'net'], criticality: 'mid', permission: 'approval_required', idempotent: true },
    approvalPolicy: ({ url }) => (egress.asks(url) ? 'ask' : 'skip'),
    async execute({ url, expected_status, timeout }, ctx) {
      const started = ctx.clock.now();
      const fail = (detail: string) => ({ status: 'error' as const, content: `FAIL: ${detail}`, ledger: [{ kind: 'network_call' as const, detail: `GET ${url}`, ok: false }] });
      try {
        const response = await egress.fetch(url, { method: 'GET', signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(timeout * 1000)]) }, { approved: ctx.approved === true });
        await response.body?.cancel();
        if (response.status !== expected_status) return fail(`GET ${url} returned ${response.status}, expected ${expected_status}`);
        return { content: `OK: GET ${url} returned ${response.status} (${ctx.clock.now() - started}ms)`, ledger: [{ kind: 'network_call' as const, detail: `GET ${url}` }] };
      } catch (err) {
        const e = err as Error;
        if (e.name === 'TimeoutError') return fail(`GET ${url} timed out after ${timeout}s`);
        return fail(e.name === 'EgressError' ? e.message : `GET ${url} failed: ${e.cause instanceof Error ? e.cause.message : e.message}`);
      }
    },
  });
}
