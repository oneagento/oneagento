import { Principal as PrincipalSchema, minMemoryMode } from '@oneagento/contracts';
import type { Clock, ContentPart, Principal, Session, SessionCommand } from '@oneagento/contracts';
import { describeError, token } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { ConversationStore, JobQueue, RunAs, Schedule, ScheduleTarget, SchedulesRepo } from '@oneagento/store';
import { isValidTimezone } from '@oneagento/config';
import { isoSeconds, localTime, nextFire, parseInstant, parseRule } from './rules.ts';
import type { Rule } from './rules.ts';

export const FIRE_JOB = 'trigger.fire';

/** The scheduler service (provided by the triggers feature). */
export const SCHEDULER = token<Scheduler>('scheduler');
const SCHEDULER_SURFACE = 'scheduler';

export interface SchedulerSettings {
  enabled: boolean;
  pollIntervalMs: number;
  /** IANA timezone for schedules that do not name one. */
  timezone: string;
  leaseMs: number;
  maxAttempts: number;
  /** For schedules that do not say: after downtime run a missed one once, or skip it. */
  catchUp?: 'latest' | 'none';
}

export interface SchedulerDeps {
  schedules: SchedulesRepo;
  jobs: JobQueue;
  store: ConversationStore;
  /** Puts a command in a session's inbox; the key makes a repeat harmless. */
  submit(sessionId: string, command: SessionCommand, idempotencyKey: string): Promise<unknown>;
  /** Opens a new conversation for someone, with the usual agent rules. */
  open(principal: Principal, opts: { title: string; agent?: string; id?: string; surface?: string }): Promise<Session>;
  clock: Clock;
  logger: Logger;
  settings: () => SchedulerSettings;
  /**
   * The creator's principal now, from their role's current policy (`auth.system`), so a role
   * that lost rights since the schedule was made runs with less. Absent: built from `runAs`.
   */
  principalFor?: (runAs: RunAs) => Principal | undefined;
  /** Diagnostics (`scheduler`): a problem, or undefined when fine again. */
  report?: (problem: string | undefined) => void;
}

export interface NewScheduleInput {
  description: string;
  notes?: string;
  /** ISO-8601 with a zone; or `inSeconds` from now. */
  fireAt?: string;
  inSeconds?: number;
  rule?: string;
  timezone?: string;
  target?: ScheduleTarget;
  targetName?: string;
  sessionId?: string;
  agent?: string;
  catchUp?: 'latest' | 'none';
  runAs: RunAs;
  createdBy: Schedule['createdBy'];
  configId?: string;
}

/** A refusal with a message for the caller (tool text, HTTP 422). */
export class ScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleError';
  }
}

interface FirePayload {
  scheduleId: string;
  fireAt: number;
  /** When it was claimed, if that was later than it was due (downtime or sleep). */
  claimedAt?: number;
  /** Later occurrences that were also missed and are folded into this run (`catch_up: latest`). */
  folded?: number;
}

/** How many occurrences of `rule` fall after `at` and no later than `now` (capped). */
function missedAfter(rule: Rule, anchor: number, at: number, now: number, timezone: string, cap = 1000): number {
  let n = 0;
  for (let t = nextFire(rule, anchor, at, timezone); t !== undefined && t <= now && n < cap; t = nextFire(rule, anchor, t, timezone)) n++;
  return n;
}

/** Tells the agent a run is late, and that missed runs were folded into it, so it does it once. */
function lateNote(lateMs: number, folded: number): string {
  const more = folded ? ` ${folded >= 1000 ? 'At least 1000' : folded} later run${folded === 1 ? ' was' : 's were'} missed too and ${folded === 1 ? 'is' : 'are'} folded into this one: do it once, for now.` : '';
  return `This run is ${span(lateMs)} late: the scheduler was not running when it was due.${more}`;
}

function span(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 120) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} hours` : `${Math.round(h / 24)} days`;
}

/**
 * The scheduler (spec 15 §4.7–4.9, architecture 12 §2): schedules live in the database; a poll
 * turns each due occurrence into a job (keyed by schedule and fire time, so it is enqueued once);
 * a dispatcher delivers jobs into the target conversation's inbox under the same key. Delivery is
 * at least once (D-DELIVERY): a crash between steps is retried, never lost, and the inbox's key
 * keeps a retried delivery from running twice (fixes D-16, D-17).
 */
export class Scheduler {
  private readonly deps: SchedulerDeps;
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  private settings(): SchedulerSettings {
    return this.deps.settings();
  }

  /** Validates and stores a new schedule (NTF-092: one rule set for the tool and the API). */
  async create(input: NewScheduleInput): Promise<Schedule> {
    const now = this.deps.clock.now();
    const description = input.description.trim();
    if (!description) throw new ScheduleError('the task description is empty');
    const timezone = input.timezone?.trim() || this.settings().timezone;
    if (!isValidTimezone(timezone)) throw new ScheduleError(`unknown timezone '${timezone}' (use an IANA name such as Europe/London or Asia/Colombo)`);
    let rule;
    try {
      rule = parseRule(input.rule ?? '');
    } catch (err) {
      throw new ScheduleError(describeError(err));
    }
    let first: number;
    if (input.inSeconds !== undefined) {
      if (!(input.inSeconds > 0)) throw new ScheduleError('in_seconds must be more than 0');
      first = Math.floor((now + input.inSeconds * 1000) / 1000) * 1000;
    } else if (input.fireAt?.trim()) {
      try {
        first = parseInstant(input.fireAt);
      } catch (err) {
        throw new ScheduleError(describeError(err));
      }
      if (first <= now) throw new ScheduleError(`${isoSeconds(first)} is not in the future (now is ${isoSeconds(now)})`);
    } else if (rule.kind !== 'once') {
      // A recurring rule alone: its first occurrence from now.
      first = nextFire(rule, now, now, timezone) as number;
    } else throw new ScheduleError('say when: fire_at (ISO-8601 with a zone), in_seconds, or a recurrence');
    const target: ScheduleTarget = input.target ?? (input.sessionId ? 'origin_session' : input.targetName ? 'named_session' : 'new_session');
    if (target === 'named_session' && !input.targetName) throw new ScheduleError('a named_session target needs a name');
    return this.deps.schedules.create({
      ownerUserId: input.runAs.userId, description, notes: input.notes?.trim() ?? '', rule: input.rule?.trim() ?? '', timezone, firstFireAt: first, nextFireAt: first,
      target, catchUp: input.catchUp ?? this.settings().catchUp ?? 'latest', runAs: input.runAs, createdBy: input.createdBy,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.agent ? { agent: input.agent } : {}),
      ...(input.targetName ? { targetName: input.targetName } : {}), ...(input.configId ? { configId: input.configId } : {}),
    });
  }

  /**
   * One poll: every due occurrence becomes a job, once. After downtime a recurring schedule
   * fires once and continues on its grid (`catch_up: latest`), or skips the missed ones
   * (`catch_up: none`, when it is late by more than two poll intervals). Returns jobs enqueued.
   */
  async tick(): Promise<number> {
    const now = this.deps.clock.now();
    const grace = Math.max(60_000, 2 * this.settings().pollIntervalMs);
    let queued = 0;
    for (const s of await this.deps.schedules.due(now)) {
      const at = s.nextFireAt as number;
      let rule;
      try {
        rule = parseRule(s.rule);
      } catch {
        rule = { kind: 'once' as const };
      }
      const next = nextFire(rule, s.firstFireAt, now, s.timezone);
      if (s.catchUp === 'none' && rule.kind !== 'once' && now - at > grace) {
        if (await this.deps.schedules.reschedule(s.id, at, next)) this.deps.logger.info('missed run skipped (catch_up: none)', { schedule: s.id, missed: isoSeconds(at) });
        continue;
      }
      // Claim the occurrence and queue its run together: only one poller wins it, and a crash loses neither.
      const late = now - at > grace;
      const folded = late && rule.kind !== 'once' ? missedAfter(rule, s.firstFireAt, at, now, s.timezone) : 0;
      const payload: FirePayload = { scheduleId: s.id, fireAt: at, ...(late ? { claimedAt: now } : {}), ...(folded ? { folded } : {}) };
      const run = { kind: FIRE_JOB, payload, key: `sched:${s.id}:${at}`, maxAttempts: this.settings().maxAttempts };
      if (await this.deps.schedules.fire(s.id, at, next, now, run)) queued++;
    }
    return queued;
  }

  /** Delivers due fire jobs into conversations. Returns how many were delivered. */
  async dispatch(limit = 20): Promise<number> {
    const jobs = await this.deps.jobs.lease<FirePayload>([FIRE_JOB], this.settings().leaseMs, limit);
    let delivered = 0;
    for (const job of jobs) {
      try {
        await this.deliver(job.payload);
        await this.deps.jobs.complete(job.id);
        delivered++;
      } catch (err) {
        const status = await this.deps.jobs.fail(job.id, describeError(err), Math.min(300_000, 5_000 * 2 ** (job.attempts - 1)));
        this.deps.logger.warn('scheduled run could not be delivered', { schedule: job.payload.scheduleId, attempt: job.attempts, retry: status === 'pending', error: describeError(err) });
        if (status === 'dead') this.deps.report?.(`a scheduled run of '${job.payload.scheduleId}' could not be delivered after ${job.attempts} attempts: ${describeError(err)}`);
      }
    }
    return delivered;
  }

  /** Never more than when it was made: trust and memory are the lower of then and now (D-19). */
  private principalOf(s: Schedule): Principal {
    const current = this.deps.principalFor?.(s.runAs);
    const base = current ?? PrincipalSchema.parse({ id: 'system', kind: 'system', userId: s.runAs.userId, role: s.runAs.role, scopes: ['chat:send'], trust: s.runAs.trust, memoryMode: s.runAs.memoryMode });
    return {
      ...base,
      id: `scheduler:${s.id}`, kind: 'system', userId: s.runAs.userId,
      trust: s.runAs.trust === 'untrusted' || base.trust === 'untrusted' ? 'untrusted' : 'trusted',
      memoryMode: minMemoryMode(s.runAs.memoryMode, base.memoryMode),
    };
  }

  /** The conversation a run goes to (architecture 12 §2; spec 15 D-18: the origin, rehydrated). */
  private async targetSession(s: Schedule, principal: Principal, fireAt: number): Promise<Session> {
    const { store } = this.deps;
    // A new conversation per run has an id made from the run, so a retried delivery finds the
    // one it opened before instead of opening (and running in) a second one.
    const runSessionId = `ses_${s.id.replace(/^sch_/, '')}_${fireAt.toString(36)}`;
    const open = async () =>
      (await store.getSession(runSessionId)) ??
      this.deps.open(principal, { id: runSessionId, surface: 'scheduler', title: `Scheduled: ${s.description.slice(0, 60)}`, ...(s.agent ? { agent: s.agent } : {}) });
    if (s.target === 'origin_session' && s.sessionId) {
      const origin = await store.getSession(s.sessionId);
      // The conversation it was made in, loaded again if it is not in memory; a new one if it was closed or deleted.
      if (origin && origin.state !== 'closed') return origin;
      return open();
    }
    if (s.target === 'named_session') {
      const name = s.targetName ?? s.id;
      const bound = await store.boundSession(SCHEDULER_SURFACE, s.ownerUserId, name);
      if (bound && bound.state !== 'closed') return bound;
      const created = await open();
      await store.bindSession(SCHEDULER_SURFACE, s.ownerUserId, name, created.id);
      return created;
    }
    return open();
  }

  private async deliver(p: FirePayload): Promise<void> {
    const s = await this.deps.schedules.get(p.scheduleId);
    // Cancelled or paused after this run was queued: nothing to deliver.
    if (!s || s.status === 'cancelled' || s.status === 'paused') return;
    const principal = this.principalOf(s);
    const session = await this.targetSession(s, principal, p.fireAt);
    const when = localTime(p.fireAt, s.timezone);
    const text = [
      `[Scheduled task ${s.id} is due — ${when}]`,
      ...(p.claimedAt ? [lateNote(p.claimedAt - p.fireAt, p.folded ?? 0)] : []),
      'Do it now: use the tools it needs and complete every step. Do not just acknowledge it.',
      'If it is a reminder, your answer is the reminder: say to the person what they wanted to be reminded of, not that a task ran.',
      '',
      `Task: ${s.description}`,
      ...(s.notes ? [`Notes: ${s.notes}`] : []),
      '',
      `${s.rule ? `This repeats (${s.rule}, ${s.timezone}).` : 'This runs once.'} When it is done, call mark_task_done with job_id="${s.id}".`,
    ].join('\n');
    const content: ContentPart[] = [{ type: 'text', text }];
    await this.deps.submit(session.id, { t: 'trigger_fire', jobId: s.id, source: 'schedule', content, trust: principal.trust, principal }, `sched:${s.id}:${p.fireAt}`);
  }

  /** Starts polling (NTF-110/111): the interval is read on every pass, and `poke` applies a change at once. */
  start(): void {
    this.stopped = false;
    void this.loop();
  }

  /** Settings changed: drop the current wait and look again now (TST-1134). A pass in progress finishes first. */
  poke(): void {
    if (this.stopped || this.running) return;
    clearTimeout(this.timer);
    void this.loop();
  }

  private readonly loop = async (): Promise<void> => {
    if (this.stopped) return;
    if (this.settings().enabled && !this.running) {
      this.running = true;
      try {
        await this.tick();
        await this.dispatch();
        this.deps.report?.(undefined);
      } catch (err) {
        this.deps.logger.warn('scheduler pass failed', { error: describeError(err) });
        this.deps.report?.(`the scheduler could not run: ${describeError(err)}`);
      } finally {
        this.running = false;
      }
    }
    if (!this.stopped) {
      clearTimeout(this.timer);
      // Never faster than once a second, whatever the setting says (TST-1135).
      this.timer = setTimeout(() => void this.loop(), Math.max(1000, this.settings().pollIntervalMs));
      this.timer.unref();
    }
  };

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  // ── changes (tools and HTTP share these) ───────────────────────────────────

  /** Pause a pending schedule (the whole series for a recurring one; NTF-133). */
  async pause(id: string): Promise<boolean> {
    return this.deps.schedules.setStatus(id, 'paused', ['pending']);
  }

  /** Resume a paused schedule; an overdue recurring one moves to its next slot (NTF-134). */
  async resume(id: string): Promise<boolean> {
    const s = await this.deps.schedules.get(id);
    if (!s || s.status !== 'paused') return false;
    const now = this.deps.clock.now();
    let next = s.nextFireAt;
    if (next !== undefined && next <= now && s.rule) next = nextFire(parseRule(s.rule), s.firstFireAt, now, s.timezone);
    return this.deps.schedules.setStatus(id, 'pending', ['paused'], { ...(next !== undefined ? { nextFireAt: next } : {}) });
  }

  /** Cancel: terminal (NTF-135). */
  async cancel(id: string): Promise<boolean> {
    return this.deps.schedules.setStatus(id, 'cancelled', ['pending', 'paused', 'fired']);
  }

  /** Edit a pending schedule (NTF-123): a new time must be in the future; `rule: ''` makes it one-time. */
  async edit(id: string, change: { fireAt?: string; description?: string; notes?: string; rule?: string; timezone?: string }): Promise<Schedule> {
    const s = await this.deps.schedules.get(id);
    if (!s) throw new ScheduleError(`no schedule '${id}'`);
    if (s.status !== 'pending') throw new ScheduleError(`only a pending schedule can be changed; this one is ${s.status}`);
    const patch: Parameters<SchedulesRepo['update']>[1] = {};
    if (change.description !== undefined) {
      if (!change.description.trim()) throw new ScheduleError('the task description is empty');
      patch.description = change.description.trim();
    }
    if (change.notes !== undefined) patch.notes = change.notes.trim();
    const timezone = change.timezone?.trim() || s.timezone;
    if (!isValidTimezone(timezone)) throw new ScheduleError(`unknown timezone '${timezone}'`);
    if (change.timezone !== undefined) patch.timezone = timezone;
    if (change.rule !== undefined) {
      try {
        parseRule(change.rule);
      } catch (err) {
        throw new ScheduleError(describeError(err));
      }
      patch.rule = change.rule.trim();
    }
    if (change.fireAt?.trim()) {
      let at;
      try {
        at = parseInstant(change.fireAt);
      } catch (err) {
        throw new ScheduleError(describeError(err));
      }
      if (at <= this.deps.clock.now()) throw new ScheduleError(`${isoSeconds(at)} is not in the future`);
      patch.firstFireAt = at;
      patch.nextFireAt = at;
    } else if ((patch.rule !== undefined && patch.rule !== s.rule) || patch.timezone !== undefined) {
      const now = this.deps.clock.now();
      const rule = parseRule(patch.rule ?? s.rule);
      if (rule.kind !== 'once') {
        const next = nextFire(rule, now, now, timezone) as number;
        patch.firstFireAt = next;
        patch.nextFireAt = next;
      }
    }
    if (!(await this.deps.schedules.update(id, patch))) throw new ScheduleError('No changes were applied (nothing to change, or it fired meanwhile).');
    return (await this.deps.schedules.get(id)) as Schedule;
  }

  async get(id: string): Promise<Schedule | undefined> {
    return this.deps.schedules.get(id);
  }

  async list(filter: Parameters<SchedulesRepo['list']>[0] = {}): Promise<Schedule[]> {
    return this.deps.schedules.list(filter);
  }

  /** The run after the next one, for display (v1 `next_recurrence`). */
  following(s: Schedule): number | undefined {
    if (s.status !== 'pending' || !s.rule || s.nextFireAt === undefined) return undefined;
    try {
      return nextFire(parseRule(s.rule), s.firstFireAt, s.nextFireAt, s.timezone);
    } catch {
      return undefined;
    }
  }

  async markDone(id: string): Promise<Schedule | undefined> {
    return this.deps.schedules.markDone(id);
  }

  /**
   * `schedules:` in config (architecture 12 §2), seeded by id: new ones are created, changed
   * ones updated, ones removed from config cancelled. Runs as the configured user.
   */
  async seed(defs: readonly { id: string; description: string; rule: string; timezone?: string; agent?: string; notes?: string; enabled: boolean; runAs: RunAs }[]): Promise<void> {
    const seen = new Set<string>();
    for (const d of defs) {
      seen.add(d.id);
      const existing = await this.deps.schedules.byConfigId(d.id);
      if (!d.enabled) {
        if (existing && (existing.status === 'pending' || existing.status === 'paused')) await this.cancel(existing.id);
        continue;
      }
      if (!existing || existing.status === 'cancelled' || existing.status === 'done') {
        if (existing) continue; // a cancelled config schedule is not brought back until its id changes
        await this.create({ description: d.description, rule: d.rule, ...(d.timezone ? { timezone: d.timezone } : {}), ...(d.agent ? { agent: d.agent } : {}), ...(d.notes ? { notes: d.notes } : {}), target: 'named_session', targetName: `config:${d.id}`, runAs: d.runAs, createdBy: 'config', configId: d.id });
        continue;
      }
      if (existing.description !== d.description || existing.rule !== d.rule || existing.timezone !== (d.timezone ?? this.settings().timezone) || existing.notes !== (d.notes ?? '')) {
        await this.edit(existing.id, { description: d.description, rule: d.rule, notes: d.notes ?? '', ...(d.timezone ? { timezone: d.timezone } : { timezone: this.settings().timezone }) }).catch((err: unknown) =>
          this.deps.logger.warn('could not update a configured schedule', { schedule: d.id, error: describeError(err) }));
      }
    }
    for (const s of await this.deps.schedules.list({ createdBy: 'config', status: 'active' })) {
      if (s.configId && !seen.has(s.configId)) await this.cancel(s.id);
    }
  }
}
