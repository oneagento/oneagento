import type { EngineEvent, EventPayload, EventType } from '@oneagento/contracts';
import type { Decision, TuiClient } from '../src/index.ts';

export const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
export async function until(check: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await tick(10);
  }
}

export class FakeClient implements TuiClient {
  readonly baseUrl = 'http://fake';
  readonly principal = { userId: 'owner', role: 'operator', scopes: [] };
  listeners = new Set<(e: EngineEvent) => void>();
  sent: { text: string; sessionId?: string }[] = [];
  calls: { method: string; path: string; body?: unknown }[] = [];
  approved: [string, Decision][] = [];
  subscribed: string[] = [];
  routes: Record<string, unknown> = {
    '/api/v2/registries/positions': { positions: { agent: 'main' } },
    '/api/v2/registries/models': { items: [{ id: 'main', provider: 'openrouter', model: 'free-model' }, { id: 'fast', provider: 'x', model: 'y' }] },
    '/api/v2/tools': { tools: [{}, {}, {}] },
    '/api/v2/registries/agents': { items: [{ id: 'assistant' }] },
    '/api/v2/sessions?limit=100': { sessions: [{ id: 'ses_old', ownerUserId: 'owner', agent: 'assistant', kind: 'chat', visibility: 'normal', state: 'idle', title: 'Older chat', createdAt: 0, lastActiveAt: 0 }] },
    '/api/v2/sessions/ses_old': { id: 'ses_old', state: 'idle', title: 'Older chat' },
    '/api/v2/sessions/ses_old/messages?limit=100': { messages: [{ id: 'm1', sessionId: 'ses_old', seq: 1, role: 'user', parts: [{ type: 'text', text: 'what is 2+2' }], createdAt: 0 }, { id: 'm2', sessionId: 'ses_old', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'It is 4.' }], createdAt: 0 }] },
    '/api/v2/mcp/clients': { clients: [{ id: 'files', kind: 'mcp', enabled: true, state: 'connected', tools: ['a'] }] },
    '/api/v2/heartbeat/notes': {},
    '/api/v2/sessions/ses_new/compact': { status: 'completed', messagesRemoved: 3, tokensBefore: 900, tokensAfter: 200 },
  };
  emit<T extends EventType>(type: T, payload: EventPayload<T>, sessionId = 'ses_new') {
    const e = { v: 1, id: `e${Math.random()}`, seq: 1, sessionId, ts: 0, type, payload } as unknown as EngineEvent;
    for (const l of this.listeners) l(e);
  }
  onEvent(l: (e: EngineEvent) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  onClose() {
    return () => undefined;
  }
  async subscribe(id: string) {
    this.subscribed.push(id);
  }
  async unsubscribe() {}
  async send(text: string, sessionId?: string) {
    this.sent.push({ text, ...(sessionId ? { sessionId } : {}) });
    return { sessionId: sessionId ?? 'ses_new' };
  }
  async approve(id: string, d: Decision) {
    this.approved.push([id, d]);
  }
  async cancel() {
    return true;
  }
  async get<T>(path: string): Promise<T> {
    if (path.startsWith('/api/v2/approvals')) return { approvals: [{ approvalId: 'ap_77', tool: 'deploy' }] } as T;
    if (path.startsWith('/api/v2/logs?')) return { logs: [{ level: 'warn', msg: 'mcp server slow', time: Date.now() + 1000 }] } as T;
    if (path.startsWith('/api/v2/notifications') || path.startsWith('/api/v2/schedules')) return { notifications: [], schedules: [] } as T;
    if (path in this.routes) return this.routes[path] as T;
    throw new Error(`no route ${path}`);
  }
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    this.calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
    return (this.routes[path] ?? {}) as T;
  }
  close() {}
}
