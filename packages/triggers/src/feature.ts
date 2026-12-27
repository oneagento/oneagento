import { z } from 'zod';
import { CLOCK, CONFIG, isValidTimezone, meta, ownerTimezone } from '@oneagento/config';
import type { Feature, SchemaRegistry } from '@oneagento/config';
import { AUTH } from '@oneagento/auth';
import { ABILITIES, HUB, INGRESS, TOOLS } from '@oneagento/engine';
import { describeError } from '@oneagento/kernel';
import { CONVERSATIONS, DB, HOUSEKEEPERS, JOBS, SchedulesRepo } from '@oneagento/store';
import type { RunAs } from '@oneagento/store';
import { HTTP_ROUTES } from '@oneagento/server';
import { parseRule } from './rules.ts';
import { schedulerRoutes, schedulerV1Routes } from './routes.ts';
import { SCHEDULER, Scheduler } from './scheduler.ts';
import type { SchedulerSettings } from './scheduler.ts';
import { schedulerTools } from './tools.ts';

const ScheduleConfig = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, 'lowercase letters, digits, _ and -').meta(meta({ description: 'Name of the schedule; changing an entry with the same id updates it.' })),
    description: z.string().min(1).meta(meta({ description: 'What the agent should do each time, written so it can act on it alone.' })),
    rule: z.string().min(1).meta(meta({ description: '"interval:<seconds>", "daily:HH:MM", "weekly:D:HH:MM" (D 0=Mon … 6=Sun) or "cron:<expression>".' })),
    timezone: z.string().optional().meta(meta({ description: 'IANA name; default scheduler.timezone.' })),
    agent: z.string().optional().meta(meta({ description: 'Agent that does it; unset = the default.' })),
    notes: z.string().default('').meta(meta({ description: 'Anything the agent should know each time.' })),
    enabled: z.boolean().default(true).meta(meta({ description: 'Off: the schedule is kept in the list but does not run.' })),
    run_as_role: z.string().default('operator').meta(meta({ description: 'The role the run acts with (its tools, memory and limits).' })),
    user_id: z.string().default('').meta(meta({ description: 'Whose run it is; empty = identity.default_user_id.' })),
  })
  .superRefine((s, ctx) => {
    try {
      if (parseRule(s.rule).kind === 'once') ctx.addIssue({ code: 'custom', path: ['rule'], message: 'a configured schedule must repeat' });
    } catch (err) {
      ctx.addIssue({ code: 'custom', path: ['rule'], message: describeError(err) });
    }
    if (s.timezone && !isValidTimezone(s.timezone)) ctx.addIssue({ code: 'custom', path: ['timezone'], message: `unknown timezone '${s.timezone}'` });
  });
type ScheduleConfig = z.infer<typeof ScheduleConfig>;

export function registerTriggersSchema(registry: SchemaRegistry): void {
  registry.section(
    'scheduler',
    z
      .object({
        enabled: z.boolean().default(true).meta(meta({ description: 'Run scheduled tasks, and give the agent its scheduling tools.' })),
        poll_interval_seconds: z.number().int().min(1).max(3600).default(15).meta(meta({ description: 'How often due tasks are looked for.' })),
        timezone: z.string().default('').refine((tz) => tz === '' || isValidTimezone(tz), 'not an IANA timezone (e.g. Europe/London)').meta(meta({ description: 'Timezone for daily, weekly and cron rules that do not name one. Empty = identity.timezone.' })),
        alert_results: z.enum(['unseen', 'never']).default('unseen').meta(meta({ description: '`unseen`: when nobody is looking at the conversation a scheduled task answers in, the answer is also raised as an alert (notify_router says where it goes). `never`: it is only in the conversation.' })),
        catch_up: z.enum(['latest', 'none']).default('latest').meta(meta({ description: 'After downtime: `latest` runs a missed task once; `none` skips to its next time.' })),
        max_attempts: z.number().int().min(1).max(20).default(5).meta(meta({ description: 'Tries to deliver a due run before giving up (and reporting it).' })),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator' })),
    'triggers',
  );
  registry.section(
    'schedules',
    z
      .array(ScheduleConfig)
      .default([])
      .superRefine((list, ctx) => {
        const seen = new Set<string>();
        list.forEach((s, i) => {
          if (seen.has(s.id)) ctx.addIssue({ code: 'custom', path: [i, 'id'], message: `id '${s.id}' is used twice` });
          seen.add(s.id);
        });
      })
      .meta(meta({ impact: 'live', mutableBy: 'operator', description: 'Repeating tasks the agent runs, each in its own conversation. Matched by id: changing one updates it, removing one cancels it.' })),
    'triggers',
  );
}

interface SchedulerConfig {
  enabled: boolean;
  poll_interval_seconds: number;
  timezone: string;
  catch_up: 'latest' | 'none';
  max_attempts: number;
}

/**
 * Scheduled work (spec 15 §4.7–4.11, architecture 12 §2): the scheduler service, its agent
 * tools, HTTP routes (v2, and the v1 ones the web app's Automations page calls) and
 * `schedules:` from config.
 */
/** `endsWithCaller`: this process stops when the chat or task that started it ends, so the agent says so when it schedules something. */
export function triggersFeature(options: { endsWithCaller?: boolean } = {}): Feature {
  return {
    name: 'triggers',
    schema: registerTriggersSchema,
    plugin: {
      name: 'triggers',
      requires: ['engine', 'server'],
      setup(ctx) {
        const s = ctx.services;
        s.provide(SCHEDULER, (c) => {
          const config = c.get(CONFIG);
          const diagnostics = ctx.diagnostics;
          const auth = c.tryGet(AUTH);
          return new Scheduler({
            schedules: new SchedulesRepo(c.get(DB), () => c.get(CLOCK).now()), jobs: c.get(JOBS), store: c.get(CONVERSATIONS),
            submit: (sessionId, command, key) => c.get(HUB).submit(sessionId, command, key),
            open: (principal, opts) => c.get(INGRESS).open(principal, opts),
            clock: c.get(CLOCK), logger: ctx.logger,
            ...(auth ? { principalFor: (r: RunAs) => auth.system(r.userId, r.role) } : {}),
            settings: (): SchedulerSettings => {
              const k = config.get<SchedulerConfig>('scheduler');
              return { enabled: k.enabled, pollIntervalMs: k.poll_interval_seconds * 1000, timezone: k.timezone || ownerTimezone(config), leaseMs: 5 * 60_000, maxAttempts: k.max_attempts, catchUp: k.catch_up };
            },
            report: (problem) => {
              if (problem) diagnostics.degraded(problem, { fix: { kind: 'config', path: 'scheduler', hint: 'see the log for the scheduled run that failed' } });
              else diagnostics.ok('running');
            },
          });
        });
        ctx.register(HOUSEKEEPERS, 'schedules', {
          eraseUser: async (userId) => (s.has(DB) ? new SchedulesRepo(s.get(DB)).deleteForUser(userId) : 0),
          sweep: async (now, r) => (s.has(DB) && r.schedulesDays > 0 ? new SchedulesRepo(s.get(DB)).deleteFinishedBefore(now - r.schedulesDays * 86_400_000) : 0),
        });
        ctx.register(ABILITIES, 'schedules', {
          title: 'Reminders and schedules', about: 'a task or reminder once at a time, or again and again (every hour, daily, weekly, cron).', tools: ['schedule_task'],
          state: () => ({ on: ctx.services.get(CONFIG).get<boolean>('scheduler.enabled'), detail: 'They run only while the agent runs: `agento run` keeps it going after a chat is closed. One that was missed runs at the next start.' }),
          setup: 'set scheduler.enabled: true.',
        });
        ctx.register(HTTP_ROUTES, 'scheduler', schedulerRoutes);
        ctx.register(HTTP_ROUTES, 'scheduler-compat-v1', (router, c) => {
          if (c.get(CONFIG).get<boolean>('server.compat_v1') === false) return;
          schedulerV1Routes(router, c);
        });
        ctx.onStart(() => {
          if (!s.has(DB)) {
            ctx.diagnostics.failed('the scheduler needs the database, which is unavailable');
            return;
          }
          const config = s.get(CONFIG);
          const scheduler = s.get(SCHEDULER);
          const registry = s.get(TOOLS);
          // The tools exist while the scheduler is on (NTF-110).
          const syncTools = () => {
            registry.removeSource('builtin:scheduler');
            if (config.get<boolean>('scheduler.enabled')) for (const t of schedulerTools(() => s.tryGet(SCHEDULER), options)) registry.add(t, { source: 'builtin:scheduler', priority: 20 });
          };
          const seed = () => {
            const defaultUser = config.get<string>('identity.default_user_id') || 'owner';
            const defs = config.get<ScheduleConfig[]>('schedules').map((d) => ({
              id: d.id, description: d.description, rule: d.rule, notes: d.notes, enabled: d.enabled,
              ...(d.timezone ? { timezone: d.timezone } : {}), ...(d.agent ? { agent: d.agent } : {}),
              runAs: { userId: d.user_id || defaultUser, role: d.run_as_role, memoryMode: 'private' as const, trust: 'trusted' as const },
            }));
            void scheduler.seed(defs).then(
              () => undefined,
              (err: unknown) => {
                ctx.logger.warn('configured schedules could not be applied', { error: describeError(err) });
                ctx.diagnostics.degraded(`configured schedules could not be applied: ${describeError(err)}`, { fix: { kind: 'config', path: 'schedules', hint: 'check each schedule\'s rule and timezone' } });
              },
            );
          };
          syncTools();
          config.subscribe('scheduler', () => {
            syncTools();
            seed();
            scheduler.poke();
          });
          seed();
          config.subscribe('schedules', seed);
          // Entries without a timezone of their own follow the owner's.
          config.subscribe('identity', seed);
          scheduler.start();
        });
        ctx.onStop(() => {
          s.tryGet(SCHEDULER)?.stop();
        });
        ctx.onCheck(() => {
          if (!s.has(DB)) ctx.diagnostics.failed('the scheduler needs the database, which is unavailable');
          else if (!s.get(CONFIG).get<boolean>('scheduler.enabled')) ctx.diagnostics.ok('off (scheduler.enabled is false)');
          else ctx.diagnostics.ok(`on: checks every ${s.get(CONFIG).get<number>('scheduler.poll_interval_seconds')} s`);
        });
      },
    },
  };
}
