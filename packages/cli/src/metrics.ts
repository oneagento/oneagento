import { HUB } from '@oneagento/engine';
import { processMetrics } from '@oneagento/kernel';
import type { ComponentStatus, Kernel, Metrics } from '@oneagento/kernel';
import { LLM } from '@oneagento/llm';
import { LIVE_CONNECTIONS } from '@oneagento/server';
import { CONVERSATIONS, PENDING_CALLS } from '@oneagento/store';
import { VERSION } from './version.ts';

/** `notice` is something left to set up, not a fault. */
const LEVEL: Record<ComponentStatus, number> = { ok: 0, disabled: 0, notice: 0, degraded: 1, failed: 2 };

/** What `/metrics` looks up at the moment it is read. Counts and timings come from where things happen. Returns a function that ends it. */
export function instanceMetrics(metrics: Metrics, kernel: Kernel): () => void {
  const s = kernel.services;
  metrics.gauge('agento_info', 'The release that is running.', () => [{ labels: { version: VERSION }, value: 1 }]);
  metrics.gauge('agento_component_problem', 'What /health says about each part: 0 fine, 1 degraded, 2 failed.', () => kernel.diagnostics.snapshot().components.map((c) => ({ labels: { component: c.component }, value: LEVEL[c.status] })));
  metrics.gauge('agento_live_conversations', 'Conversations held in memory.', () => s.tryGet(HUB)?.liveActors ?? 0);
  metrics.gauge('agento_live_connections', 'Open WebSocket and event-stream connections.', () => s.tryGet(LIVE_CONNECTIONS)?.size ?? 0);
  metrics.gauge('agento_inbox_waiting', 'Stored commands whose turn is running or has yet to start.', async () => (await s.get(CONVERSATIONS).sessionsWithPendingCommands()).reduce((n, w) => n + w.count, 0));
  metrics.gauge('agento_approvals_waiting', 'Approval requests nobody has answered yet.', async () => (await s.get(PENDING_CALLS).waiting({ kind: 'approval' })).length);
  metrics.gauge('agento_provider_paused', '1 while the circuit breaker keeps calls away from a provider.', () => s.get(LLM).circuits().map((c) => ({ labels: { provider: c.provider }, value: c.open ? 1 : 0 })));
  return processMetrics(metrics);
}
