import { z } from 'zod';
import { hasScope } from '@oneagento/contracts';
import { defineTool, failure } from '@oneagento/engine';
import type { ToolContext, ToolDefinition, ToolOutput } from '@oneagento/engine';
import type { RunAs, Schedule } from '@oneagento/store';
import { isoSeconds, localTime } from './rules.ts';
import { ScheduleError } from './scheduler.ts';
import type { Scheduler } from './scheduler.ts';

const UNCHANGED = '__unchanged__';

/** Who a schedule made in this turn runs as: this caller, at this turn's trust (D-19). */
export const runAsOf = (ctx: ToolContext): RunAs => ({ userId: ctx.principal.userId, role: ctx.principal.role, memoryMode: ctx.principal.memoryMode, trust: ctx.trust });

function when(s: Schedule): string {
  // The local time comes first: it is the one the agent repeats to the person.
  const at = (ms: number) => (s.timezone === 'UTC' ? isoSeconds(ms) : `${localTime(ms, s.timezone)} (${isoSeconds(ms)})`);
  if (s.nextFireAt === undefined) return s.lastFiredAt !== undefined ? `fired ${at(s.lastFiredAt)}` : '-';
  return at(s.nextFireAt);
}

export function summary(s: Schedule): string {
  return [
    `job_id=${s.id}`,
    `Status: ${s.status}`,
    `Next run: ${when(s)}`,
    `Recurrence: ${s.rule ? `${s.rule} (${s.timezone})` : 'once'}`,
    `Task: ${s.description}`,
    ...(s.notes ? [`Notes: ${s.notes}`] : []),
  ].join('\n');
}

/** What the scheduler refuses is a failed call, with a reason the agent can act on. */
async function answer(run: () => Promise<ToolOutput>): Promise<ToolOutput> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ScheduleError) return failure(`Error: ${err.message}`);
    throw err;
  }
}

/**
 * The agent's scheduling tools (spec 15 NTF-120..124). Everything is owned by the user who
 * made it: a schedule of another user is "not found", `mark_task_done` included (D-19 fixed).
 */
export function schedulerTools(scheduler: () => Scheduler | undefined, options: { endsWithCaller?: boolean } = {}): ToolDefinition[] {
  const closing = options.endsWithCaller
    ? '\nTell the user: this agent runs only while this window is open. If it is closed at that time, the task runs when the agent is next started. `agento run` keeps it running.'
    : '';
  const svc = () => {
    const s = scheduler();
    if (!s) throw new ScheduleError('the scheduler is not available on this instance');
    return s;
  };
  const own = async (id: string, ctx: ToolContext): Promise<Schedule> => {
    const s = await svc().get(id);
    if (!s || s.ownerUserId !== ctx.principal.userId) throw new ScheduleError(`no scheduled task '${id}' of yours`);
    return s;
  };
  return [
    defineTool({
      name: 'schedule_task',
      description:
        'Schedule a task for yourself to do later, once or repeatedly: a reminder, a report, a check. When it is due you get the task as a message and do it with your tools. ' +
        'Give the time as fire_at_utc (ISO-8601 with an offset or Z; the time and offset next to the user\'s message are theirs, so 9:00 for them can be 2026-12-27T09:00:00+05:30) or as in_seconds from now. ' +
        'recurrence_rule: "" (once), "interval:<seconds ≥ 60>", "daily:HH:MM", "weekly:D:HH:MM" (D 0=Mon … 6=Sun) or "cron:<expression>"; times of day are read in `timezone` (IANA, default the instance\'s). ' +
        'By default the result comes back to this conversation.',
      input: z.object({
        task_description: z.string().min(1).max(4000).describe('What to do, written so that you can act on it later without this conversation.'),
        fire_at_utc: z.string().default('').describe('When to run first: ISO-8601 with Z or an offset. Empty with in_seconds or a recurrence.'),
        in_seconds: z.number().int().min(1).optional().describe('Run this many seconds from now instead of at fire_at_utc.'),
        recurrence_rule: z.string().default(''),
        timezone: z.string().default('').describe('IANA timezone for daily, weekly and cron rules, e.g. Asia/Colombo. Empty = the instance default.'),
        notes: z.string().max(4000).default('').describe('Anything worth knowing when it runs.'),
        deliver_to: z.enum(['this_conversation', 'new_conversation']).default('this_conversation'),
      }),
      meta: { group: 'scheduler', modes: ['w'], criticality: 'mid', permission: 'auto' },
      execute: (input, ctx) => answer(async () => {
        const s = await svc().create({
          description: input.task_description, notes: input.notes, rule: input.recurrence_rule, runAs: runAsOf(ctx), createdBy: 'agent',
          // A run in a new conversation keeps this agent where the caller may choose agents; otherwise their default (or pinned) one.
          ...(hasScope(ctx.principal, 'agents:choose') ? { agent: ctx.session.agent } : {}),
          ...(input.fire_at_utc.trim() ? { fireAt: input.fire_at_utc } : {}), ...(input.in_seconds !== undefined ? { inSeconds: input.in_seconds } : {}),
          ...(input.timezone.trim() ? { timezone: input.timezone } : {}),
          ...(input.deliver_to === 'this_conversation' ? { sessionId: ctx.session.id, target: 'origin_session' as const } : { target: 'new_session' as const }),
        });
        return `Scheduled!\n${summary(s)}\nDelivered to: ${input.deliver_to === 'this_conversation' ? 'this conversation' : 'a new conversation'}${closing}`;
      }),
    }) as ToolDefinition,
    defineTool({
      name: 'list_scheduled_tasks',
      description: 'List your scheduled tasks with their job ids, status and next run.',
      input: z.object({
        status_filter: z.enum(['pending', 'paused', 'fired', 'done', 'cancelled', 'active', 'all']).default('active').describe('`active` = pending, paused and fired (waiting for mark_task_done).'),
        only_this_conversation: z.boolean().default(false),
      }),
      meta: { group: 'scheduler', modes: ['r'], criticality: 'low', permission: 'auto', idempotent: true },
      execute: ({ status_filter, only_this_conversation }, ctx) => answer(async () => {
        const scope = { ownerUserId: ctx.principal.userId, ...(only_this_conversation ? { sessionId: ctx.session.id } : {}) };
        const list = await svc().list({ ...scope, ...(status_filter === 'all' ? {} : { status: status_filter }) });
        // Paused tasks left out by the filter are pointed at, so the agent does not think they are gone (TST-1128).
        const hidden = ['pending', 'fired'].includes(status_filter) ? (await svc().list({ ...scope, status: 'paused' })).length : 0;
        const hint = hidden ? `\n${hidden} paused task(s) not shown; use status_filter "paused" or "active" to see them.` : '';
        if (!list.length) return `No scheduled tasks found (filter: ${status_filter}).${hint}`;
        const rows = list.map((s) => {
          const desc = s.description.length > 60 ? `${s.description.slice(0, 59)}…` : s.description;
          return `- ${s.id} | ${s.status} | ${s.rule || 'once'} | ${when(s)} | ${desc}${s.sessionId === ctx.session.id ? ' (this conversation)' : ''}`;
        });
        return [`${list.length} scheduled task(s):`, ...rows].join('\n') + hint;
      }),
    }) as ToolDefinition,
    defineTool({
      name: 'cancel_scheduled_task',
      description: 'Cancel one of your scheduled tasks (for a repeating one, every future run). It cannot be resumed.',
      input: z.object({ job_id: z.string().min(1) }),
      meta: { group: 'scheduler', modes: ['w'], criticality: 'mid', permission: 'auto' },
      execute: ({ job_id }, ctx) => answer(async () => {
        const s = await own(job_id, ctx);
        if (s.status === 'cancelled' || s.status === 'done') return `Task ${job_id} is already ${s.status}.`;
        return (await svc().cancel(job_id)) ? `Cancelled task ${job_id}.` : failure(`Task ${job_id} could not be cancelled (it changed meanwhile); list it to see its state.`);
      }),
    }) as ToolDefinition,
    defineTool({
      name: 'edit_scheduled_task',
      description:
        'Change one of your pending scheduled tasks. Leave a field empty to keep it. recurrence_rule "" makes it run once; leave it out to keep the rule.',
      input: z.object({
        job_id: z.string().min(1),
        fire_at_utc: z.string().default(''),
        task_description: z.string().default(''),
        notes: z.string().default(''),
        recurrence_rule: z.string().default(UNCHANGED),
        timezone: z.string().default(''),
      }),
      meta: { group: 'scheduler', modes: ['w'], criticality: 'mid', permission: 'auto' },
      execute: (input, ctx) => answer(async () => {
        await own(input.job_id, ctx);
        const s = await svc().edit(input.job_id, {
          ...(input.fire_at_utc.trim() ? { fireAt: input.fire_at_utc } : {}), ...(input.task_description.trim() ? { description: input.task_description } : {}),
          ...(input.notes.trim() ? { notes: input.notes } : {}), ...(input.recurrence_rule !== UNCHANGED ? { rule: input.recurrence_rule } : {}),
          ...(input.timezone.trim() ? { timezone: input.timezone } : {}),
        });
        return `Updated.\n${summary(s)}`;
      }),
    }) as ToolDefinition,
    defineTool({
      name: 'mark_task_done',
      description: 'Say a scheduled task you were given is done. A one-time task is then finished; a repeating one keeps its next runs.',
      input: z.object({ job_id: z.string().min(1) }),
      meta: { group: 'scheduler', modes: ['w'], criticality: 'low', permission: 'auto' },
      execute: ({ job_id }, ctx) => answer(async () => {
        const s = await own(job_id, ctx);
        if (s.status === 'cancelled' || s.status === 'done') return `Task ${job_id} is already ${s.status}.`;
        const after = await svc().markDone(job_id);
        // A one-time task is finished, also one that had not come due yet: it will not run.
        if (after?.status === 'done') return s.status === 'fired' ? `Task ${job_id} marked done.` : `Task ${job_id} marked done before it came due; it is finished and will not run.`;
        return `Run of task ${job_id} recorded as done; it repeats (${s.rule}), next ${after ? when(after) : '-'}.`;
      }),
    }) as ToolDefinition,
  ];
}
