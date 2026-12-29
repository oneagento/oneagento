import { newId } from '@oneagento/contracts';
import type { Db } from './driver.ts';
import { JobQueue } from './jobs.ts';
import type { EnqueueOptions } from './jobs.ts';
import type { NotificationsTable, PushSubscriptionsTable } from './schema.ts';

export type AlertLevel = 'info' | 'warning' | 'critical';
/** `unread` until someone reads or continues it; `actioned` once continued (an incident conversation exists). */
export type NotificationStatus = 'unread' | 'read' | 'actioned';

export interface Notification {
  id: string;
  /** Whom it is for. */
  userId: string;
  /** What raised it: `heartbeat`, `agent`, `schedule`, … (fixes D-11: not always "heartbeat"). */
  source: string;
  level: AlertLevel;
  text: string;
  /** What the agent should be told when someone continues it. */
  handover: string;
  status: NotificationStatus;
  originSessionId?: string;
  /** The incident conversation, once continued. */
  sessionId?: string;
  actionedBy?: string;
  createdAt: number;
  actionedAt?: number;
}

export type DeliveryStatus = 'pending' | 'sent' | 'failed';

export interface Delivery {
  notificationId: string;
  sink: string;
  status: DeliveryStatus;
  attempts: number;
  error?: string;
  updatedAt: number;
}

const toNotification = (r: NotificationsTable): Notification => ({
  id: r.id, userId: r.user_id, source: r.source, level: r.level as AlertLevel, text: r.text, handover: r.handover, status: r.status as NotificationStatus, createdAt: r.created_at,
  ...(r.origin_session_id ? { originSessionId: r.origin_session_id } : {}), ...(r.session_id ? { sessionId: r.session_id } : {}),
  ...(r.actioned_by ? { actionedBy: r.actioned_by } : {}), ...(r.actioned_at !== null ? { actionedAt: r.actioned_at } : {}),
});

/** Outbound alerts and their deliveries (spec 09 DAT-090; one table per sink outcome, architecture 12 §5). */
export class NotificationsRepo {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  /** Always stored first, whatever happens to its delivery (NTF-050). */
  async create(input: Pick<Notification, 'userId' | 'source' | 'level' | 'text' | 'handover'> & { originSessionId?: string }): Promise<Notification> {
    const at = this.now();
    const row: NotificationsTable = {
      id: newId('ntf', at), user_id: input.userId, source: input.source, level: input.level, text: input.text, handover: input.handover, status: 'unread',
      origin_session_id: input.originSessionId ?? null, session_id: null, actioned_by: null, created_at: at, actioned_at: null,
    };
    await this.db.insertInto('notifications').values(row).execute();
    return toNotification(row);
  }

  /**
   * Stores the alert and queues its delivery jobs in one transaction, so a crash right after
   * storing it cannot leave an alert that is never pushed (G5). Returns the job ids in order.
   */
  async createQueued(
    input: Pick<Notification, 'userId' | 'source' | 'level' | 'text' | 'handover'> & { originSessionId?: string },
    runs: (n: Notification) => EnqueueOptions<unknown>[],
  ): Promise<{ notification: Notification; jobIds: string[] }> {
    return this.db.transaction().execute(async (tx) => {
      const notification = await new NotificationsRepo(tx, this.now).create(input);
      const jobs = new JobQueue(tx, { now: this.now });
      const jobIds: string[] = [];
      for (const run of runs(notification)) jobIds.push(await jobs.enqueue(run));
      return { notification, jobIds };
    });
  }

  async get(id: string): Promise<Notification | undefined> {
    const r = await this.db.selectFrom('notifications').selectAll().where('id', '=', id).executeTakeFirst();
    return r ? toNotification(r) : undefined;
  }

  /** The alert this conversation was opened from. */
  async openedAs(sessionId: string): Promise<Notification | undefined> {
    const r = await this.db.selectFrom('notifications').selectAll().where('session_id', '=', sessionId).orderBy('created_at', 'desc').limit(1).executeTakeFirst();
    return r ? toNotification(r) : undefined;
  }

  /** Newest first (NTF-137). */
  async list(filter: { userId?: string; status?: NotificationStatus; source?: string; limit?: number; offset?: number; before?: { at: number; id: string } } = {}): Promise<{ items: Notification[]; total: number }> {
    let q = this.db.selectFrom('notifications');
    if (filter.userId) q = q.where('user_id', '=', filter.userId);
    if (filter.status) q = q.where('status', '=', filter.status);
    if (filter.source) q = q.where('source', '=', filter.source);
    const total = Number((await q.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n);
    const before = filter.before;
    if (before) q = q.where((eb) => eb.or([eb('created_at', '<', before.at), eb.and([eb('created_at', '=', before.at), eb('id', '<', before.id)])]));
    const rows = await q.selectAll().orderBy('created_at', 'desc').orderBy('id', 'desc').limit(filter.limit ?? 30).offset(filter.offset ?? 0).execute();
    return { items: rows.map(toNotification), total };
  }

  async markRead(id: string): Promise<boolean> {
    const r = await this.db.updateTable('notifications').set({ status: 'read' }).where('id', '=', id).where('status', '=', 'unread').executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  /**
   * Claims a notification for an incident conversation: compare-and-set, so two people (or two
   * clicks) continuing it at once get the same conversation (fixes the race noted in NTF-060).
   */
  async claim(id: string, sessionId: string, by: string): Promise<boolean> {
    const r = await this.db
      .updateTable('notifications').set({ session_id: sessionId, status: 'actioned', actioned_by: by, actioned_at: this.now() })
      .where('id', '=', id).where('session_id', 'is', null).executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  async setDelivery(notificationId: string, sink: string, status: DeliveryStatus, error?: string): Promise<void> {
    const at = this.now();
    await this.db
      .insertInto('notification_deliveries')
      .values({ notification_id: notificationId, sink, status, attempts: status === 'pending' ? 0 : 1, error: error ?? null, updated_at: at })
      .onConflict((oc) => oc.columns(['notification_id', 'sink']).doUpdateSet((eb) => ({
        status, error: error ?? null, updated_at: at, attempts: status === 'pending' ? eb.ref('notification_deliveries.attempts') : eb('notification_deliveries.attempts', '+', 1),
      })))
      .execute();
  }

  async deliveries(notificationId: string): Promise<Delivery[]> {
    const rows = await this.db.selectFrom('notification_deliveries').selectAll().where('notification_id', '=', notificationId).orderBy('sink').execute();
    return rows.map((r) => ({ notificationId: r.notification_id, sink: r.sink, status: r.status as DeliveryStatus, attempts: r.attempts, updatedAt: r.updated_at, ...(r.error ? { error: r.error } : {}) }));
  }

  /** Retention and erasure. */
  async deleteBefore(before: number): Promise<number> {
    const r = await this.db.deleteFrom('notifications').where('created_at', '<', before).executeTakeFirst();
    return Number(r.numDeletedRows);
  }

  /**
   * A conversation was erased (spec 09 D4): alerts that came from it or were continued in it
   * keep no link to it. Continuing such an alert again opens a fresh incident conversation.
   */
  async forgetSession(sessionId: string): Promise<number> {
    const a = await this.db.updateTable('notifications').set({ session_id: null }).where('session_id', '=', sessionId).executeTakeFirst();
    const b = await this.db.updateTable('notifications').set({ origin_session_id: null }).where('origin_session_id', '=', sessionId).executeTakeFirst();
    return Number(a.numUpdatedRows) + Number(b.numUpdatedRows);
  }

  async deleteForUser(userId: string): Promise<number> {
    const r = await this.db.deleteFrom('notifications').where('user_id', '=', userId).executeTakeFirst();
    return Number(r.numDeletedRows);
  }
}

/** A browser that gets a person's alerts while the page is closed. */
export interface StoredPushSubscription {
  id: string;
  userId: string;
  /** The address at the push service of the browser's maker. Whoever knows it and the key below can push. */
  endpoint: string;
  p256dh: string;
  auth: string;
  /** The public key of this instance it was made for. */
  vapidKey: string;
  /** Who subscribed (`device:…`, `apikey:…`, `operator`), to stop when that access is taken back. */
  principalId?: string;
  createdAt: number;
}

const toSubscription = (r: PushSubscriptionsTable): StoredPushSubscription => ({ id: r.id, userId: r.user_id, endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth, vapidKey: r.vapid_key, ...(r.principal_id ? { principalId: r.principal_id } : {}), createdAt: Number(r.created_at) });

/** More than this many browsers of one person: the oldest is dropped. */
export const MAX_PUSH_SUBSCRIPTIONS = 20;

export class PushSubscriptionsRepo {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  /** A browser that subscribes again, or for another person, replaces what was known of it. */
  async save(input: Omit<StoredPushSubscription, 'id' | 'createdAt'>): Promise<StoredPushSubscription> {
    const at = this.now();
    const fields = { user_id: input.userId, p256dh: input.p256dh, auth: input.auth, vapid_key: input.vapidKey, principal_id: input.principalId ?? null, created_at: at };
    await this.db.insertInto('push_subscriptions').values({ id: newId('psh', at), endpoint: input.endpoint, ...fields })
      .onConflict((oc) => oc.column('endpoint').doUpdateSet(fields)).execute();
    const all = await this.list(input.userId);
    for (const old of all.slice(MAX_PUSH_SUBSCRIPTIONS)) await this.delete(old.id, old.userId);
    return all.find((s) => s.endpoint === input.endpoint) as StoredPushSubscription;
  }

  /** Newest first. */
  async list(userId: string): Promise<StoredPushSubscription[]> {
    return (await this.db.selectFrom('push_subscriptions').selectAll().where('user_id', '=', userId).orderBy('created_at', 'desc').orderBy('id', 'desc').execute()).map(toSubscription);
  }

  async delete(id: string, userId: string): Promise<boolean> {
    const r = await this.db.deleteFrom('push_subscriptions').where('id', '=', id).where('user_id', '=', userId).executeTakeFirst();
    return Number(r.numDeletedRows) > 0;
  }

  async deleteForUser(userId: string): Promise<number> {
    const r = await this.db.deleteFrom('push_subscriptions').where('user_id', '=', userId).executeTakeFirst();
    return Number(r.numDeletedRows);
  }
}
