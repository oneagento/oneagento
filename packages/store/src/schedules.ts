import { newId } from '@oneagento/contracts';
import type { MemoryMode, TrustLevel } from '@oneagento/contracts';
import type { Db } from './driver.ts';
import { JobQueue } from './jobs.ts';
import type { EnqueueOptions } from './jobs.ts';
import type { SchedulesTable } from './schema.ts';

/**
 * `pending` (will fire), `paused`, `fired` (a one-time schedule that fired and waits for the
 * agent's `mark_task_done`), `done`, `cancelled`. A recurring schedule stays `pending`.
 */
export type ScheduleStatus = 'pending' | 'paused' | 'fired' | 'done' | 'cancelled';
export type ScheduleTarget = 'origin_session' | 'new_session' | 'named_session';

/** Who a scheduled run acts as: the creator's rules, so a restricted role's job stays restricted. */
export interface RunAs {
  userId: string;
  role: string;
  memoryMode: MemoryMode;
  trust: TrustLevel;
}

export interface Schedule {
  id: string;
  ownerUserId: string;
  /** The conversation it was made in (origin), if any. */
  sessionId?: string;
  agent?: string;
  description: string;
  notes: string;
  rule: string;
  timezone: string;
  /** The first fire time: the anchor of an interval's grid. */
  firstFireAt: number;
  /** Undefined once it will not fire again. */
  nextFireAt?: number;
  status: ScheduleStatus;
  target: ScheduleTarget;
  targetName?: string;
  catchUp: 'latest' | 'none';
  runAs: RunAs;
  createdBy: 'agent' | 'api' | 'config';
  configId?: string;
  lastFiredAt?: number;
  /** When the agent last said a run was done (`mark_task_done`). */
  lastDoneAt?: number;
  fireCount: number;
  createdAt: number;
  updatedAt: number;
}

export type NewSchedule = Omit<Schedule, 'id' | 'status' | 'fireCount' | 'createdAt' | 'updatedAt' | 'lastFiredAt' | 'lastDoneAt' | 'nextFireAt'> & { id?: string; nextFireAt: number };

const toSchedule = (r: SchedulesTable): Schedule => ({
  id: r.id, ownerUserId: r.owner_user_id, description: r.description, notes: r.notes, rule: r.rule, timezone: r.timezone, firstFireAt: r.first_fire_at,
  status: r.status as ScheduleStatus, target: r.target as ScheduleTarget, catchUp: r.catch_up === 'none' ? 'none' : 'latest', runAs: JSON.parse(r.run_as) as RunAs,
  createdBy: r.created_by as Schedule['createdBy'], fireCount: r.fire_count, createdAt: r.created_at, updatedAt: r.updated_at,
  ...(r.session_id ? { sessionId: r.session_id } : {}), ...(r.agent ? { agent: r.agent } : {}), ...(r.next_fire_at !== null ? { nextFireAt: r.next_fire_at } : {}),
  ...(r.target_name ? { targetName: r.target_name } : {}), ...(r.config_id ? { configId: r.config_id } : {}), ...(r.last_fired_at !== null ? { lastFiredAt: r.last_fired_at } : {}),
  ...(r.last_done_at !== null ? { lastDoneAt: r.last_done_at } : {}),
});

/**
 * Schedules (spec 15 §4.8, one table in the instance database: D-21). Rows are history: a
 * finished or cancelled schedule stays, with its status. Changes of state are compare-and-set,
 * so two pollers never fire the same occurrence (NTF-102).
 */
export class SchedulesRepo {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  async create(input: NewSchedule): Promise<Schedule> {
    const at = this.now();
    const row: SchedulesTable = {
      id: input.id ?? newId('sch', at), owner_user_id: input.ownerUserId, session_id: input.sessionId ?? null, agent: input.agent ?? null,
      description: input.description, notes: input.notes, rule: input.rule, timezone: input.timezone, first_fire_at: input.firstFireAt, next_fire_at: input.nextFireAt,
      status: 'pending', target: input.target, target_name: input.targetName ?? null, catch_up: input.catchUp, run_as: JSON.stringify(input.runAs),
      created_by: input.createdBy, config_id: input.configId ?? null, last_fired_at: null, last_done_at: null, fire_count: 0, created_at: at, updated_at: at,
    };
    await this.db.insertInto('schedules').values(row).execute();
    return toSchedule(row);
  }

  async get(id: string): Promise<Schedule | undefined> {
    const r = await this.db.selectFrom('schedules').selectAll().where('id', '=', id).executeTakeFirst();
    return r ? toSchedule(r) : undefined;
  }

  async byConfigId(configId: string): Promise<Schedule | undefined> {
    const r = await this.db.selectFrom('schedules').selectAll().where('config_id', '=', configId).executeTakeFirst();
    return r ? toSchedule(r) : undefined;
  }

  /**
   * A task is done: a one-time schedule becomes `done` with no next run, also before it has come
   * due; a series records when and keeps its next runs.
   */
  async markDone(id: string): Promise<Schedule | undefined> {
    const at = this.now();
    await this.db.updateTable('schedules').set({ status: 'done', last_done_at: at, updated_at: at }).where('id', '=', id).where('status', '=', 'fired').execute();
    await this.db.updateTable('schedules').set({ status: 'done', next_fire_at: null, last_done_at: at, updated_at: at }).where('id', '=', id).where('status', 'in', ['pending', 'paused']).where('rule', '=', '').execute();
    await this.db.updateTable('schedules').set({ last_done_at: at, updated_at: at }).where('id', '=', id).where('status', 'in', ['pending', 'paused']).execute();
    return this.get(id);
  }

  /** `status`: one status, `active` (pending + paused + fired), or all when absent. Ordered by next fire time. */
  async list(filter: { ownerUserId?: string; sessionId?: string; status?: ScheduleStatus | 'active'; createdBy?: Schedule['createdBy'] } = {}): Promise<Schedule[]> {
    let q = this.db.selectFrom('schedules').selectAll();
    if (filter.ownerUserId) q = q.where('owner_user_id', '=', filter.ownerUserId);
    if (filter.sessionId) q = q.where('session_id', '=', filter.sessionId);
    if (filter.createdBy) q = q.where('created_by', '=', filter.createdBy);
    if (filter.status === 'active') q = q.where('status', 'in', ['pending', 'paused', 'fired']);
    else if (filter.status) q = q.where('status', '=', filter.status);
    return (await q.orderBy('next_fire_at').orderBy('created_at').execute()).map(toSchedule);
  }

  /** Pending schedules whose next fire time has come, oldest first. */
  async due(now: number, limit = 50): Promise<Schedule[]> {
    return (await this.db.selectFrom('schedules').selectAll().where('status', '=', 'pending').where('next_fire_at', '<=', now).orderBy('next_fire_at').limit(limit).execute()).map(toSchedule);
  }

  /**
   * Records a fire: moves `next_fire_at` from `expected` to `next` (or finishes a one-time
   * schedule) — only if no one else did it first. True when this caller won.
   */
  async advance(id: string, expected: number, next: number | undefined, firedAt: number): Promise<boolean> {
    const r = await this.db
      .updateTable('schedules')
      .set((eb) => ({ next_fire_at: next ?? null, status: next === undefined ? 'fired' : 'pending', last_fired_at: firedAt, fire_count: eb('fire_count', '+', 1), updated_at: this.now() }))
      .where('id', '=', id).where('status', '=', 'pending').where('next_fire_at', '=', expected)
      .executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  /**
   * Claims an occurrence (as `advance`) and queues its run in the same transaction, so a crash
   * can never leave a claimed occurrence without its run (lost) or a run without its claim.
   */
  async fire<P>(id: string, expected: number, next: number | undefined, firedAt: number, run: EnqueueOptions<P>): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      if (!(await new SchedulesRepo(tx, this.now).advance(id, expected, next, firedAt))) return false;
      await new JobQueue(tx, { now: this.now }).enqueue(run);
      return true;
    });
  }

  /** Moves a schedule forward without firing (catch_up: none, resume of an overdue recurring one). */
  async reschedule(id: string, expected: number, next: number | undefined): Promise<boolean> {
    const r = await this.db
      .updateTable('schedules').set({ next_fire_at: next ?? null, ...(next === undefined ? { status: 'done' } : {}), updated_at: this.now() })
      .where('id', '=', id).where('next_fire_at', '=', expected).executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  /** Compare-and-set of the status (pause, resume, cancel, done). */
  async setStatus(id: string, to: ScheduleStatus, from: readonly ScheduleStatus[], extra: { nextFireAt?: number } = {}): Promise<boolean> {
    const r = await this.db
      .updateTable('schedules').set({ status: to, ...('nextFireAt' in extra ? { next_fire_at: extra.nextFireAt ?? null } : {}), updated_at: this.now() })
      .where('id', '=', id).where('status', 'in', [...from]).executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  /** Changes what and when; only while pending (NTF-101). */
  async update(id: string, patch: Partial<Pick<Schedule, 'description' | 'notes' | 'rule' | 'timezone' | 'firstFireAt' | 'nextFireAt'>>): Promise<boolean> {
    const set: Partial<SchedulesTable> = {};
    if (patch.description !== undefined) set.description = patch.description;
    if (patch.notes !== undefined) set.notes = patch.notes;
    if (patch.rule !== undefined) set.rule = patch.rule;
    if (patch.timezone !== undefined) set.timezone = patch.timezone;
    if (patch.firstFireAt !== undefined) set.first_fire_at = patch.firstFireAt;
    if ('nextFireAt' in patch) set.next_fire_at = patch.nextFireAt ?? null;
    if (!Object.keys(set).length) return false;
    const r = await this.db.updateTable('schedules').set({ ...set, updated_at: this.now() }).where('id', '=', id).where('status', '=', 'pending').executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  /** Retention: done and cancelled schedules last changed before `before`. */
  async deleteFinishedBefore(before: number): Promise<number> {
    const r = await this.db.deleteFrom('schedules').where('status', 'in', ['done', 'cancelled']).where('updated_at', '<', before).executeTakeFirst();
    return Number(r.numDeletedRows);
  }

  /** Erasure (spec 13 D20): everything a user scheduled. */
  async deleteForUser(userId: string): Promise<number> {
    const r = await this.db.deleteFrom('schedules').where('owner_user_id', '=', userId).executeTakeFirst();
    return Number(r.numDeletedRows);
  }
}
