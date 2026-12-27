import { z } from 'zod';
import { CLOCK, CONFIG, isValidTimezone, meta, ownerTimezone } from '@oneagento/config';
import type { Feature, SchemaRegistry } from '@oneagento/config';
import { AUTH } from '@oneagento/auth';
import { Principal as PrincipalSchema } from '@oneagento/contracts';
import type { AgentSpecInput, Principal } from '@oneagento/contracts';
import { ABILITIES, AGENTS, HUB, TOOLS } from '@oneagento/engine';
import { LOCKS, Singleton, token } from '@oneagento/kernel';
import { HttpProblem } from '@oneagento/server';
import type { RouteModule, Router } from '@oneagento/server';
import { HTTP_ROUTES } from '@oneagento/server';
import { CONVERSATIONS, DB, HOUSEKEEPERS, HeartbeatRepo } from '@oneagento/store';
import { HEARTBEAT_AGENT, HEARTBEAT_CHECKS, HEARTBEAT_HISTORY, HEARTBEAT_TOOLS, Heartbeat, heartbeatStateTool, quietRangeProblem } from './heartbeat.ts';
import type { HeartbeatSettings } from './heartbeat.ts';

export const HEARTBEAT = token<Heartbeat>('heartbeat');
export const HEARTBEAT_REPO = token<HeartbeatRepo>('heartbeat-repo');

const DEFAULT_PROMPT =
  'Routine check-in. Review pending tasks, scheduled jobs due soon, and any state needing attention. ' +
  'Only act or notify if something actually needs it — otherwise respond with "nothing to do".';

export function registerHeartbeatSchema(registry: SchemaRegistry): void {
  registry.section(
    'heartbeat',
    z
      .object({
        // Off unless turned on, and restricted unless widened (fixes D-9).
        enabled: z.boolean().default(false).meta(meta({ description: 'Let the agent check in by itself every interval_seconds.' })),
        interval_seconds: z.number().int().min(60).default(1800).meta(meta({ description: 'Time between check-ins (at least 60).' })),
        prompt: z.string().min(1).default(DEFAULT_PROMPT).meta(meta({ description: 'What each check-in looks at.' })),
        quiet_hours: z
          .array(z.string().superRefine((r, ctx) => {
            const problem = quietRangeProblem(r);
            if (problem) ctx.addIssue({ code: 'custom', message: problem });
          }))
          .default([])
          .meta(meta({ description: 'Ranges with no check-ins, "HH:MM-HH:MM" in `timezone` (overnight allowed, e.g. 22:00-07:00).' })),
        timezone: z.string().default('').refine((tz) => tz === '' || isValidTimezone(tz), 'not an IANA timezone (e.g. Europe/London)').meta(meta({ description: 'Timezone of quiet_hours (IANA). Empty = identity.timezone.' })),
        tool_scope: z.enum(['restricted', 'full']).default('restricted').meta(meta({ description: '`restricted`: tools that only read, up to mid impact, plus http_check and its own; `full`: the default agent\'s tools.' })),
        model_id: z.string().default('').meta(meta({ description: 'Model for check-ins; empty = positions.heartbeat, else the agent\'s model.' })),
        timeout_seconds: z.number().int().min(10).max(3600).default(600).meta(meta({ description: 'A check-in still running after this is stopped.' })),
        max_steps: z.number().int().min(1).max(200).default(20).meta(meta({ description: 'Model calls a check-in may make.' })),
        archive_days: z.number().int().min(0).default(14).meta(meta({ description: 'Days of check-ins kept in the heartbeat-history conversation (0 = all).' })),
        run_as_role: z.string().default('operator').meta(meta({ description: 'The role whose rights a check-in has (never more than its tools allow).' })),
        user_id: z.string().default('').meta(meta({ description: 'Whose check-ins they are (memory, history); empty = identity.default_user_id.' })),
        notify_channel: z.string().default('').meta(meta({ description: 'Python setting kept for imported configs; alerts are routed by the notifier.' })),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator' })),
    'heartbeat',
  );
}

interface HeartbeatConfig {
  enabled: boolean;
  interval_seconds: number;
  prompt: string;
  quiet_hours: string[];
  timezone: string;
  tool_scope: 'restricted' | 'full';
  model_id: string;
  timeout_seconds: number;
  max_steps: number;
  archive_days: number;
  run_as_role: string;
  user_id: string;
}

const NoteBody = z.object({ text: z.string().max(4000) });

const Status = z.object({
  enabled: z.boolean(), intervalSeconds: z.number().int(), toolScope: z.enum(['restricted', 'full']), running: z.boolean(), nextCheckAt: z.number().int().optional(),
  lastCheckAt: z.number().int().optional(), lastStatus: z.string().optional(), lastError: z.string().optional(), checks: z.number().int(),
  state: z.string(), stateUpdatedAt: z.number().int().optional(), unreadNotes: z.number().int(), historySessionId: z.string(),
});

function service(services: Parameters<RouteModule>[1]): Heartbeat {
  const h = services.tryGet(HEARTBEAT);
  if (!h) throw new HttpProblem(503, 'Service Unavailable', 'the heartbeat is not available (the database is unavailable)', { code: 'unavailable' });
  return h;
}

/** Notes are written by the caller as themselves; a caller-supplied user id is ignored (D-8). */
async function leaveNote(services: Parameters<RouteModule>[1], principal: Principal, text: string, source: string) {
  if (!text.trim()) throw new HttpProblem(400, 'Bad Request', 'the note is empty', { code: 'invalid' });
  const note = await service(services).note(text, principal, source);
  return note;
}

export const heartbeatRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'GET', path: '/api/v2/heartbeat', scope: 'scheduler:read', errors: [503], summary: 'Heartbeat: settings in effect, last and next check-in, its state and unread notes', response: Status,
    handler: async () => {
      const h = service(services);
      const c = services.get(CONFIG).get<HeartbeatConfig>('heartbeat');
      const repo = services.get(HEARTBEAT_REPO);
      const st = await repo.status();
      const next = await h.nextCheckAt();
      return {
        enabled: c.enabled, intervalSeconds: c.interval_seconds, toolScope: c.tool_scope, running: h.busy, ...(next !== undefined ? { nextCheckAt: next } : {}),
        ...(st.lastFiredAt !== undefined ? { lastCheckAt: st.lastFiredAt } : {}), ...(st.lastStatus ? { lastStatus: st.lastStatus } : {}), ...(st.lastError ? { lastError: st.lastError } : {}),
        checks: st.cycles, state: st.stateMd, ...(st.stateUpdatedAt !== undefined ? { stateUpdatedAt: st.stateUpdatedAt } : {}), unreadNotes: (await repo.unread(1000)).length, historySessionId: HEARTBEAT_HISTORY,
      };
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/heartbeat/run', scope: 'scheduler:write', status: 202, errors: [409, 503], summary: 'Run a check-in now (also while the heartbeat is off); answers at once',
    response: z.object({ started: z.boolean() }),
    handler: () => {
      const h = service(services);
      if (h.busy) throw new HttpProblem(409, 'Conflict', 'a check-in is already running', { code: 'conflict' });
      void h.run();
      return { started: true };
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/heartbeat/notes', scope: 'scheduler:write', status: 201, errors: [503], body: NoteBody, summary: 'Leave a note for the next check-in',
    response: z.object({ id: z.string(), createdAt: z.number().int(), trust: z.enum(['trusted', 'untrusted']) }),
    handler: async ({ principal, body }) => {
      const n = await leaveNote(services, principal, body.text, 'api');
      return { id: n.id, createdAt: n.createdAt, trust: n.trust };
    },
  });
  router.add({
    method: 'PUT', path: '/api/v2/heartbeat/state', scope: 'scheduler:write', status: 204, errors: [503], body: z.object({ state: z.string().max(20_000) }),
    summary: 'Replace the heartbeat\'s state (what it carries between check-ins); empty clears it',
    handler: async ({ body }) => {
      service(services);
      await services.get(HEARTBEAT_REPO).setState(body.state);
    },
  });
};

/** v1 `POST /engine/heartbeat/note` (NTF-138), as the web app's Automations page sends it. */
export function heartbeatV1Routes(router: Router, services: Parameters<RouteModule>[1]): void {
  router.add({
    method: 'POST', path: '/engine/heartbeat/note', scope: 'scheduler:write', summary: 'v1: leave a note for the next check-in',
    body: z.object({ text: z.string().max(4000).default(''), channel_id: z.string().max(200).default('web-heartbeat-note'), user_id: z.string().optional() }),
    handler: async ({ principal, body }) => {
      await leaveNote(services, principal, body.text, body.channel_id || 'web-heartbeat-note');
      return { status: 'noted' };
    },
  });
}

/**
 * The heartbeat (spec 15 §4.6, architecture 12 §3): the `heartbeat` agent, its state tool,
 * the check-in loop and its routes. Its agent follows `heartbeat.*` live; an `agents.catalog`
 * entry with id `heartbeat` replaces it entirely.
 */
export function heartbeatFeature(): Feature {
  return {
    name: 'heartbeat',
    schema: registerHeartbeatSchema,
    plugin: {
      name: 'heartbeat',
      requires: ['engine', 'server'],
      setup(ctx) {
        const s = ctx.services;
        s.provide(HEARTBEAT_REPO, (c) => new HeartbeatRepo(c.get(DB), () => c.get(CLOCK).now()));
        s.provide(HEARTBEAT, (c) => {
          const config = c.get(CONFIG);
          const hub = c.get(HUB);
          const auth = c.tryGet(AUTH);
          const diagnostics = ctx.diagnostics;
          return new Heartbeat({
            repo: c.get(HEARTBEAT_REPO), store: c.get(CONVERSATIONS), clock: c.get(CLOCK), logger: ctx.logger,
            submit: (id, command, key) => hub.submit(id, command, key), idle: (id) => hub.idle(id), cancel: (id) => hub.cancel(id),
            principalFor: (userId, role) =>
              auth?.system(userId, role) ?? PrincipalSchema.parse({ id: 'heartbeat', kind: 'system', userId, role, scopes: [], trust: 'trusted', memoryMode: 'read_only' }),
            settings: (): HeartbeatSettings => {
              const h = config.get<HeartbeatConfig>('heartbeat');
              return {
                enabled: h.enabled, intervalMs: h.interval_seconds * 1000, prompt: h.prompt, quietHours: h.quiet_hours, timezone: h.timezone || ownerTimezone(config), timeoutMs: h.timeout_seconds * 1000,
                archiveDays: h.archive_days, runAs: { userId: h.user_id || config.get<string>('identity.default_user_id') || 'owner', role: h.run_as_role },
              };
            },
            report: (problem) => {
              if (problem) diagnostics.degraded(problem, { fix: { kind: 'config', path: 'heartbeat', hint: 'see the heartbeat-history conversation and the log' } });
              else diagnostics.ok('checking in');
            },
          });
        });
        ctx.register(HOUSEKEEPERS, 'heartbeat-notes', {
          eraseUser: async (userId) => (s.has(DB) ? s.get(HEARTBEAT_REPO).deleteNotesForUser(userId) : 0),
        });
        ctx.register(ABILITIES, 'heartbeat', {
          title: 'Regular check-ins', about: 'you wake up by yourself every so often, look at what you were told to watch, and alert the owner if something needs it.',
          state: () => { const h = s.get(CONFIG).get<HeartbeatConfig>('heartbeat'); return { on: h.enabled, ...(h.enabled ? { detail: `Every ${Math.round(h.interval_seconds / 60)} minutes.` } : {}) }; },
          setup: 'set heartbeat: { enabled: true, interval_seconds: 1800, prompt: <what to look at> }. Every check-in uses the model, which may cost money.',
        });
        ctx.register(HTTP_ROUTES, 'heartbeat', heartbeatRoutes);
        ctx.register(HTTP_ROUTES, 'heartbeat-compat-v1', (router, c) => {
          if (c.get(CONFIG).get<boolean>('server.compat_v1') === false) return;
          heartbeatV1Routes(router, c);
        });
        let singleton: Singleton | undefined;
        ctx.onStart(() => {
          const config = s.get(CONFIG);
          const agents = s.get(AGENTS);
          // The heartbeat's agent: the default agent's instruction and model, with the heartbeat's limits.
          agents.define(HEARTBEAT_AGENT, (): AgentSpecInput => {
            const h = config.get<HeartbeatConfig>('heartbeat');
            const base = agents.defaultId === HEARTBEAT_AGENT ? undefined : agents.get(agents.defaultId);
            const positions = config.get<Record<string, string> | undefined>('positions') ?? {};
            const model = h.model_id ? { id: h.model_id, fallback: [] } : positions.heartbeat ? { position: 'heartbeat', fallback: [] } : (base?.model ?? { position: 'agent', fallback: [] });
            return {
              id: HEARTBEAT_AGENT, description: 'Routine check-ins (heartbeat)', ...(base?.instruction ? { instruction: base.instruction } : {}), model,
              tools: h.tool_scope === 'restricted' ? { modes: ['r'], maxCriticality: 'mid', always: [...HEARTBEAT_TOOLS, ...HEARTBEAT_CHECKS], ...(base?.tools.exclude ? { exclude: base.tools.exclude } : {}) } : { ...(base?.tools ?? {}), always: [...(base?.tools.always ?? []), ...HEARTBEAT_TOOLS] },
              memory: base?.memory ?? { mode: 'read_only' },
              budget: { maxSteps: h.max_steps, timeoutS: h.timeout_seconds },
            };
          });
          if (!s.has(DB)) {
            ctx.diagnostics.failed('the heartbeat needs the database, which is unavailable');
            return;
          }
          s.get(TOOLS).add(heartbeatStateTool(() => s.tryGet(HEARTBEAT_REPO)), { source: 'builtin:heartbeat', priority: 20 });
          const heartbeat = s.get(HEARTBEAT);
          config.subscribe('heartbeat', () => heartbeat.poke());
          // Several replicas: one runs the check-ins (ADR 0030 step 4); the others wait on standby.
          singleton = new Singleton({
            name: 'heartbeat', locks: () => s.tryGet(LOCKS), logger: ctx.logger,
            start: () => heartbeat.start(), stop: () => heartbeat.stop(),
            onState: (state, problem) => {
              const h = config.get<HeartbeatConfig>('heartbeat');
              // Taken over from another replica: no longer on standby (check-ins report their own outcome).
              if (state === 'active') return h.enabled ? ctx.diagnostics.ok(`on: every ${Math.round(h.interval_seconds / 60)} min, ${h.tool_scope} tools`) : undefined;
              if (state !== 'standby' || !h.enabled) return;
              const text = `on standby: another replica runs the check-ins${problem ? ` (${problem})` : ''}`;
              if (problem) ctx.diagnostics.degraded(text);
              else ctx.diagnostics.ok(text);
            },
          });
          return singleton.begin();
        });
        ctx.onStop(async () => {
          await singleton?.end();
          await s.tryGet(HEARTBEAT)?.stop();
        });
        ctx.onCheck(() => {
          const h = s.get(CONFIG).get<HeartbeatConfig>('heartbeat');
          if (!s.has(DB)) ctx.diagnostics.failed('the heartbeat needs the database, which is unavailable');
          else if (!h.enabled) ctx.diagnostics.ok('off (heartbeat.enabled is false)');
          else ctx.diagnostics.ok(`on: every ${Math.round(h.interval_seconds / 60)} min, ${h.tool_scope} tools`);
        });
      },
    },
  };
}
