import { z } from 'zod';
import { CONFIG, ownerTimezone } from '@oneagento/config';
import { MAX_ID_CHARS, MAX_NAME_CHARS, hasScope } from '@oneagento/contracts';
import type { Principal } from '@oneagento/contracts';
import type { ServiceContainer } from '@oneagento/kernel';
import { AGENTS } from '@oneagento/engine';
import { HttpProblem, notFound } from '@oneagento/server';
import type { RouteModule, Router } from '@oneagento/server';
import { CONVERSATIONS, SECURITY_EVENTS } from '@oneagento/store';
import type { RunAs, Schedule, ScheduleStatus, ScheduleTarget } from '@oneagento/store';
import { isoSeconds } from './rules.ts';
import { SCHEDULER, ScheduleError } from './scheduler.ts';
import type { NewScheduleInput, Scheduler } from './scheduler.ts';

const STATUS_FILTERS = ['pending', 'paused', 'fired', 'cancelled', 'done', 'active', 'all'] as const;

const runAsOf = (p: Principal): RunAs => ({ userId: p.userId, role: p.role, memoryMode: p.memoryMode, trust: p.trust });
const seesAll = (p: Principal) => hasScope(p, 'sessions:all');

function unavailable(services: ServiceContainer): Scheduler {
  const s = services.tryGet(SCHEDULER);
  if (!s) throw new HttpProblem(503, 'Service Unavailable', 'the scheduler is not available (the database is unavailable)', { code: 'unavailable' });
  return s;
}

/** The scheduler while it is on; 503 otherwise (NTF-131). */
function running(services: ServiceContainer): Scheduler {
  const s = unavailable(services);
  if (!services.get(CONFIG).get<boolean>('scheduler.enabled')) throw new HttpProblem(503, 'Service Unavailable', 'Task scheduler is disabled (scheduler.enabled is false).', { code: 'unavailable' });
  return s;
}

/** A schedule the caller may see: their own, or anyone's with `sessions:all`. Others are "not found". */
async function visible(scheduler: Scheduler, id: string, principal: Principal): Promise<Schedule> {
  const s = await scheduler.get(id);
  if (!s || (s.ownerUserId !== principal.userId && !seesAll(principal))) throw notFound(`Scheduled job '${id}' not found.`);
  return s;
}

function refused(err: unknown): never {
  if (err instanceof ScheduleError) throw new HttpProblem(422, 'Unprocessable Content', err.message, { code: 'invalid' });
  throw err;
}

/** NTF-136: every change is recorded. */
function audit(services: ServiceContainer, action: string, detail: Record<string, unknown>, principal: Principal): void {
  services.tryGet(SECURITY_EVENTS)?.append(`scheduler.${action}`, detail, principal.id).catch(() => undefined);
}

/** Where a run goes when the caller names a conversation: it, if theirs; else a conversation by that name. */
async function targetFor(services: ServiceContainer, principal: Principal, sessionId: string | undefined): Promise<Pick<NewScheduleInput, 'target' | 'sessionId' | 'targetName'>> {
  if (!sessionId) return { target: 'new_session' };
  const session = await services.get(CONVERSATIONS).getSession(sessionId);
  if (session && (session.ownerUserId === principal.userId || seesAll(principal))) return { target: 'origin_session', sessionId };
  return { target: 'named_session', targetName: sessionId };
}

// ── v2 ───────────────────────────────────────────────────────────────────────

const ScheduleView = z.object({
  id: z.string(), ownerUserId: z.string(), sessionId: z.string().optional(), agent: z.string().optional(), description: z.string(), notes: z.string(),
  rule: z.string(), timezone: z.string(), firstFireAt: z.number().int(), nextFireAt: z.number().int().optional(), followingFireAt: z.number().int().optional(),
  status: z.enum(['pending', 'paused', 'fired', 'done', 'cancelled']), target: z.enum(['origin_session', 'new_session', 'named_session']), targetName: z.string().optional(),
  catchUp: z.enum(['latest', 'none']), createdBy: z.enum(['agent', 'api', 'config']), lastFiredAt: z.number().int().optional(), lastDoneAt: z.number().int().optional(),
  fireCount: z.number().int(), createdAt: z.number().int(), updatedAt: z.number().int(),
});

function view(scheduler: Scheduler, s: Schedule): z.infer<typeof ScheduleView> {
  const { runAs: _runAs, configId: _configId, ...rest } = s;
  const following = scheduler.following(s);
  return { ...rest, ...(following !== undefined ? { followingFireAt: following } : {}) };
}

// Request strings are bounded: times and zones are short, a cron rule a line.
const Time = z.string().max(64);
const Rule = z.string().max(500);
const Zone = z.string().max(100);

const CreateBody = z.object({
  description: z.string().min(1).max(4000),
  notes: z.string().max(4000).default(''),
  fireAt: Time.optional().describe('ISO-8601 with Z or an offset.'),
  inSeconds: z.number().int().min(1).optional(),
  rule: Rule.default('').describe('"" (once), "interval:<s ≥ 60>", "daily:HH:MM", "weekly:D:HH:MM" (D 0=Mon … 6=Sun), "cron:<expression>".'),
  timezone: Zone.optional().describe('IANA timezone for daily, weekly and cron rules; default scheduler.timezone.'),
  sessionId: z.string().max(MAX_ID_CHARS).optional().describe('Deliver into this conversation (yours); without it each run opens a new one.'),
  agent: z.string().max(MAX_NAME_CHARS).optional(),
  catchUp: z.enum(['latest', 'none']).optional(),
});

const PatchBody = z.object({
  description: z.string().min(1).max(4000).optional(),
  notes: z.string().max(4000).optional(),
  fireAt: Time.optional(),
  rule: Rule.optional().describe('"" makes it run once.'),
  timezone: Zone.optional(),
});

/** Scheduled tasks (spec 15 §4.11 in v2 form): the caller's own; all with `sessions:all`. */
export const schedulerRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'GET', path: '/api/v2/schedules', scope: 'scheduler:read', errors: [503], summary: 'Scheduled tasks: yours, or everyone\'s with sessions:all',
    query: z.object({ status: z.enum(STATUS_FILTERS).default('active'), sessionId: z.string().max(MAX_ID_CHARS).optional() }),
    response: z.object({ enabled: z.boolean(), pollIntervalSeconds: z.number().int(), timezone: z.string(), schedules: z.array(ScheduleView) }),
    handler: async ({ query, principal }) => {
      const scheduler = unavailable(services);
      const config = services.get(CONFIG);
      const list = await scheduler.list({ ...(seesAll(principal) ? {} : { ownerUserId: principal.userId }), ...(query.status === 'all' ? {} : { status: query.status as ScheduleStatus | 'active' }), ...(query.sessionId ? { sessionId: query.sessionId } : {}) });
      return { enabled: config.get<boolean>('scheduler.enabled'), pollIntervalSeconds: config.get<number>('scheduler.poll_interval_seconds'), timezone: config.get<string>('scheduler.timezone') || ownerTimezone(config), schedules: list.map((s) => view(scheduler, s)) };
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/schedules', scope: 'scheduler:write', status: 201, errors: [403, 422, 503], summary: 'Schedule a task; the run acts as you', body: CreateBody, response: ScheduleView,
    handler: async ({ body, principal }) => {
      const scheduler = running(services);
      if (body.agent) {
        if (!hasScope(principal, 'agents:choose')) throw new HttpProblem(403, 'Forbidden', 'this credential may not choose an agent', { code: 'forbidden' });
        if (!services.get(AGENTS).has(body.agent)) throw new HttpProblem(422, 'Unprocessable Content', `no agent named '${body.agent}'`, { code: 'invalid' });
      }
      const target = await targetFor(services, principal, body.sessionId);
      const s = await scheduler.create({
        description: body.description, notes: body.notes, rule: body.rule, runAs: runAsOf(principal), createdBy: 'api', ...target,
        ...(body.fireAt ? { fireAt: body.fireAt } : {}), ...(body.inSeconds !== undefined ? { inSeconds: body.inSeconds } : {}), ...(body.timezone ? { timezone: body.timezone } : {}),
        ...(body.agent ? { agent: body.agent } : {}), ...(body.catchUp ? { catchUp: body.catchUp } : {}),
      }).catch(refused);
      audit(services, 'create', { id: s.id, rule: s.rule, target: s.target }, principal);
      return view(scheduler, s);
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/schedules/:id', scope: 'scheduler:read', errors: [503], summary: 'One scheduled task', response: ScheduleView,
    handler: async ({ params, principal }) => {
      const scheduler = unavailable(services);
      return view(scheduler, await visible(scheduler, params.id ?? '', principal));
    },
  });
  router.add({
    method: 'PATCH', path: '/api/v2/schedules/:id', scope: 'scheduler:write', errors: [409, 422, 503], summary: 'Change a pending scheduled task', body: PatchBody, response: ScheduleView,
    handler: async ({ params, body, principal }) => {
      const scheduler = running(services);
      const s = await visible(scheduler, params.id ?? '', principal);
      if (s.status !== 'pending') throw new HttpProblem(409, 'Conflict', `only a pending task can be changed; this one is ${s.status}`, { code: 'conflict' });
      const after = await scheduler.edit(s.id, body as Parameters<Scheduler['edit']>[1]).catch(refused);
      audit(services, 'edit', { id: s.id, fields: Object.keys(body) }, principal);
      return view(scheduler, after);
    },
  });
  for (const action of ['pause', 'resume'] as const) {
    router.add({
      method: 'POST', path: `/api/v2/schedules/:id/${action}`, scope: 'scheduler:write', errors: [409, 503], response: ScheduleView,
      summary: action === 'pause' ? 'Pause a pending task (a repeating one: the whole series)' : 'Resume a paused task (a repeating one that is overdue moves to its next time)',
      handler: async ({ params, principal }) => {
        const scheduler = running(services);
        const s = await visible(scheduler, params.id ?? '', principal);
        const ok = action === 'pause' ? await scheduler.pause(s.id) : await scheduler.resume(s.id);
        if (!ok) throw new HttpProblem(409, 'Conflict', `Job '${s.id}' has status '${(await scheduler.get(s.id))?.status ?? s.status}' — only ${action === 'pause' ? 'pending' : 'paused'} jobs can be ${action}d.`, { code: 'conflict' });
        audit(services, action, { id: s.id }, principal);
        return view(scheduler, (await scheduler.get(s.id)) as Schedule);
      },
    });
  }
  router.add({
    method: 'DELETE', path: '/api/v2/schedules/:id', scope: 'scheduler:write', status: 204, errors: [409, 503], summary: 'Cancel a task (kept as history; cannot be resumed)',
    handler: async ({ params, principal }) => {
      const scheduler = running(services);
      const s = await visible(scheduler, params.id ?? '', principal);
      if (!(await scheduler.cancel(s.id))) throw new HttpProblem(409, 'Conflict', `Job '${s.id}' has status '${s.status}' and cannot be cancelled.`, { code: 'conflict' });
      audit(services, 'cancel', { id: s.id }, principal);
    },
  });
};

// ── v1 (the web app's Automations page) ──────────────────────────────────────

function v1Job(scheduler: Scheduler, s: Schedule) {
  const following = scheduler.following(s);
  // The time it is (or was) due, not when it was delivered: a fired one-time task shows its own time.
  const fireAt = s.nextFireAt ?? (s.rule ? (s.lastFiredAt ?? s.firstFireAt) : s.firstFireAt);
  return {
    id: s.id, session_id: s.sessionId ?? s.targetName ?? '', task_description: s.description, fire_at: isoSeconds(fireAt), created_at: isoSeconds(s.createdAt),
    status: s.status, notes: s.notes, recurrence_rule: s.rule, next_fire: s.status === 'pending' && s.nextFireAt !== undefined ? isoSeconds(s.nextFireAt) : null,
    next_recurrence: following !== undefined ? isoSeconds(following) : null,
  };
}

/** `/engine/scheduler/jobs*` as Python served them (spec 15 NTF-130..136); times are UTC. */
export function schedulerV1Routes(router: Router, services: ServiceContainer): void {
  router.add({
    method: 'GET', path: '/engine/scheduler/jobs', scope: 'scheduler:read', summary: 'v1: scheduled jobs and scheduler state (always 200)',
    query: z.object({ status: z.string().max(50).optional(), session_id: z.string().max(MAX_ID_CHARS).optional() }),
    handler: async ({ query, principal }) => {
      if (query.status !== undefined && !(STATUS_FILTERS as readonly string[]).includes(query.status)) {
        throw new HttpProblem(422, 'Unprocessable Content', `Invalid status '${query.status}'. Valid: ${STATUS_FILTERS.join(', ')}.`, { code: 'invalid' });
      }
      const scheduler = services.tryGet(SCHEDULER);
      const config = services.get(CONFIG);
      if (!scheduler || !config.get<boolean>('scheduler.enabled')) {
        return { enabled: false, poll_interval_seconds: null, detail: scheduler ? 'Task scheduler is disabled (scheduler.enabled is false).' : 'Engine not started.', jobs: [] };
      }
      const status = query.status ?? 'all';
      const list = await scheduler.list({ ...(seesAll(principal) ? {} : { ownerUserId: principal.userId }), ...(status === 'all' ? {} : { status: status as ScheduleStatus | 'active' }) });
      const jobs = list.filter((s) => !query.session_id || s.sessionId === query.session_id || s.targetName === query.session_id);
      return { enabled: true, poll_interval_seconds: config.get<number>('scheduler.poll_interval_seconds'), detail: null, jobs: jobs.map((s) => v1Job(scheduler, s)) };
    },
  });
  router.add({
    method: 'POST', path: '/engine/scheduler/jobs', scope: 'scheduler:write', status: 201, summary: 'v1: create a job (UTC rules)',
    body: z.object({ task_description: z.string().max(4000), fire_at_utc: Time, recurrence_rule: Rule.default(''), session_id: z.string().max(MAX_ID_CHARS).default('default'), notes: z.string().max(4000).default('') }),
    handler: async ({ body, principal }) => {
      const scheduler = running(services);
      const sessionId = body.session_id.trim() || 'default';
      const target: Pick<NewScheduleInput, 'target' | 'sessionId' | 'targetName'> = await targetFor(services, principal, sessionId);
      const s = await scheduler.create({
        description: body.task_description, fireAt: body.fire_at_utc, rule: body.recurrence_rule, notes: body.notes, timezone: 'UTC', runAs: runAsOf(principal), createdBy: 'api', ...target,
      }).catch(refused);
      audit(services, 'create', { id: s.id, rule: s.rule, target: s.target as ScheduleTarget }, principal);
      return v1Job(scheduler, s);
    },
  });
  router.add({
    method: 'GET', path: '/engine/scheduler/jobs/:id', scope: 'scheduler:read', summary: 'v1: one job',
    handler: async ({ params, principal }) => {
      const scheduler = running(services);
      return v1Job(scheduler, await visible(scheduler, params.id ?? '', principal));
    },
  });
  for (const action of ['pause', 'resume'] as const) {
    router.add({
      method: 'POST', path: `/engine/scheduler/jobs/:id/${action}`, scope: 'scheduler:write', summary: `v1: ${action} a job`,
      handler: async ({ params, principal }) => {
        const scheduler = running(services);
        const s = await visible(scheduler, params.id ?? '', principal);
        const need = action === 'pause' ? 'pending' : 'paused';
        if (s.status !== need) throw new HttpProblem(409, 'Conflict', `Job '${s.id}' has status '${s.status}' — only ${need} jobs can be ${action}d.`, { code: 'conflict' });
        const ok = action === 'pause' ? await scheduler.pause(s.id) : await scheduler.resume(s.id);
        if (!ok) throw new HttpProblem(409, 'Conflict', `Job '${s.id}' is no longer ${need}${action === 'pause' ? ' (it may have just fired)' : ''}.`, { code: 'conflict' });
        audit(services, action, { id: s.id }, principal);
        return v1Job(scheduler, (await scheduler.get(s.id)) as Schedule);
      },
    });
  }
  router.add({
    method: 'DELETE', path: '/engine/scheduler/jobs/:id', scope: 'scheduler:write', summary: 'v1: cancel a job',
    handler: async ({ params, principal }) => {
      const scheduler = running(services);
      const s = await visible(scheduler, params.id ?? '', principal);
      if (s.status !== 'pending' && s.status !== 'paused') throw new HttpProblem(409, 'Conflict', `Job '${s.id}' has status '${s.status}' and cannot be cancelled.`, { code: 'conflict' });
      if (!(await scheduler.cancel(s.id))) throw new HttpProblem(409, 'Conflict', `Job '${s.id}' is no longer pending or paused (it may have just fired).`, { code: 'conflict' });
      audit(services, 'cancel', { id: s.id }, principal);
      return { detail: `Job '${s.id}' cancelled.` };
    },
  });
}
