import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { hasScope } from '@oneagento/contracts';
import { token } from '@oneagento/kernel';
import { AUTHENTICATED, notFound } from './http.ts';
import type { RouteModule } from './http.ts';

export type OperationStatus = 'running' | 'succeeded' | 'failed';

export interface Operation {
  id: string;
  /** What kind of work: `mcp.sign_in`, later `compaction`, `reindex`, … */
  kind: string;
  title: string;
  status: OperationStatus;
  /** 0–1 when the work knows how far it is. */
  progress?: number;
  /** A short line on what is happening now. */
  detail?: string;
  result?: unknown;
  error?: string;
  ownerUserId: string;
  createdAt: number;
  updatedAt: number;
}

export const OperationView = z.object({
  id: z.string(), kind: z.string(), title: z.string(), status: z.enum(['running', 'succeeded', 'failed']), progress: z.number().optional(), detail: z.string().optional(),
  result: z.unknown().optional(), error: z.string().optional(), createdAt: z.number().int(), updatedAt: z.number().int(),
}).meta({ id: 'Operation' });

/**
 * Long-running work anyone can follow by id (architecture 08 "operations"): started by a
 * request that answers at once, finished in the background. Kept in memory; finished
 * operations are forgotten after `ttlMs`, so the registry cannot grow without bound.
 */
export class Operations {
  private readonly ops = new Map<string, Operation>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(opts: { now: () => number; ttlMs?: number }) {
    this.now = opts.now;
    this.ttlMs = opts.ttlMs ?? 3_600_000;
  }

  start(input: { kind: string; title: string; ownerUserId: string; detail?: string }): Operation {
    this.sweep();
    const at = this.now();
    const op: Operation = { id: `op_${randomBytes(12).toString('base64url')}`, kind: input.kind, title: input.title, status: 'running', ownerUserId: input.ownerUserId, createdAt: at, updatedAt: at, ...(input.detail ? { detail: input.detail } : {}) };
    this.ops.set(op.id, op);
    return op;
  }

  update(id: string, change: { progress?: number; detail?: string; result?: unknown }): void {
    const op = this.ops.get(id);
    if (!op || op.status !== 'running') return;
    Object.assign(op, change, { updatedAt: this.now() });
  }

  succeed(id: string, result?: unknown): void {
    const op = this.ops.get(id);
    if (!op || op.status !== 'running') return;
    Object.assign(op, { status: 'succeeded', progress: 1, updatedAt: this.now(), ...(result !== undefined ? { result } : {}) });
  }

  fail(id: string, error: string): void {
    const op = this.ops.get(id);
    if (!op || op.status !== 'running') return;
    Object.assign(op, { status: 'failed', error, updatedAt: this.now() });
  }

  get(id: string): Operation | undefined {
    this.sweep();
    return this.ops.get(id);
  }

  list(ownerUserId?: string): Operation[] {
    this.sweep();
    return [...this.ops.values()].filter((o) => !ownerUserId || o.ownerUserId === ownerUserId).sort((a, b) => b.createdAt - a.createdAt);
  }

  private sweep(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, op] of this.ops) if (op.status !== 'running' && op.updatedAt < cutoff) this.ops.delete(id);
  }
}

export const OPERATIONS = token<Operations>('operations');

const view = (o: Operation) => {
  const { ownerUserId: _owner, ...rest } = o;
  return rest;
};

/** `GET /api/v2/operations[/{id}]`: your own operations; `sessions:all` sees everyone's. */
export const operationRoutes: RouteModule = (router, services) => {
  const ops = () => services.get(OPERATIONS);
  router.add({
    method: 'GET', path: '/api/v2/operations', scope: AUTHENTICATED, summary: 'Your long-running operations, newest first', response: z.object({ operations: z.array(OperationView) }),
    handler: ({ principal }) => ({ operations: ops().list(hasScope(principal, 'sessions:all') ? undefined : principal.userId).map(view) }),
  });
  router.add({
    method: 'GET', path: '/api/v2/operations/:id', scope: AUTHENTICATED, summary: 'One long-running operation: status, progress, result or error', errors: [404], response: OperationView,
    handler: ({ principal, params }) => {
      const op = ops().get(params.id ?? '');
      // Someone else's operation looks the same as one that does not exist.
      if (!op || (op.ownerUserId !== principal.userId && !hasScope(principal, 'sessions:all'))) throw notFound('no such operation (finished ones are kept for an hour)');
      return view(op);
    },
  });
};
