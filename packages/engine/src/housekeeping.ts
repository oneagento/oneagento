import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Clock, Session, SessionCommand } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { ConversationStore, EraseReason, Housekeeper, JobQueue, MediaStore, RetentionSettings } from '@oneagento/store';

export { HOUSEKEEPERS } from '@oneagento/store';
export type { Housekeeper, RetentionSettings } from '@oneagento/store';

export interface ErasureReport {
  sessions: number;
  /** Records each feature removed, or unlinked from the conversation when it keeps them (alerts, P2P contacts), by its registered name. */
  records: Record<string, number>;
  files: number;
}

export interface SweepReport {
  emptySessions: number;
  idleSessions: number;
  events: number;
  inbox: number;
  jobs: number;
  records: Record<string, number>;
}

export interface HousekeepingDeps {
  store: ConversationStore;
  jobs?: JobQueue;
  media?: () => MediaStore | undefined;
  submit(sessionId: string, command: SessionCommand): Promise<unknown>;
  idle(sessionId: string): Promise<void>;
  cancel(sessionId: string): boolean;
  /** In use right now (in memory, or by another replica): an empty conversation someone just opened is not swept. */
  isLive?(sessionId: string): boolean | Promise<boolean>;
  housekeepers: () => readonly { name: string; value: Housekeeper }[];
  /** Where per-conversation logs are written (`<id>.jsonl`). */
  sessionLogDir?: string;
  clock: Clock;
  logger: Logger;
  settings: () => RetentionSettings;
}

const DAY = 86_400_000;

/**
 * Housekeeping (spec 08 §4.11, architecture 10 §6): retention sweeps on a timer, and erasure of
 * a conversation or of everything a user has (fixes spec 09 D4: deleting a session used to leave
 * events, files, logs and memory behind).
 */
export class Housekeeping {
  private readonly deps: HousekeepingDeps;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(deps: HousekeepingDeps) {
    this.deps = deps;
  }

  /**
   * Erases a conversation and its children: stops it, removes its files, its log, what features
   * keep for it (memory summaries of it, …), then the rows (messages, events, inbox, tool calls
   * go with it).
   */
  async eraseSession(session: Session, report: ErasureReport = { sessions: 0, records: {}, files: 0 }, reason: EraseReason = 'request'): Promise<ErasureReport> {
    for (const child of await this.deps.store.childSessions(session.id)) await this.eraseSession(child, report, reason);
    this.deps.cancel(session.id);
    if (session.state !== 'closed') {
      await this.deps.submit(session.id, { t: 'close', reason: 'erased' });
      await Promise.race([this.deps.idle(session.id), new Promise((r) => setTimeout(r, 10_000).unref())]);
    }
    await this.removeStopped(session.id, report, reason);
    return report;
  }

  /**
   * What erasing a conversation that is no longer running removes: its files, its log, what
   * features keep for it, then its rows. The empty-conversation sweep comes here too, so a file
   * uploaded to a conversation that never got a message goes with it (spec 09 D4).
   */
  private async removeStopped(sessionId: string, report: ErasureReport, reason: EraseReason): Promise<void> {
    report.files += (await this.deps.media?.()?.removeForSession(sessionId)) ?? 0;
    if (this.deps.sessionLogDir) await rm(join(this.deps.sessionLogDir, `${sessionId}.jsonl`), { force: true }).catch(() => undefined);
    for (const { name, value } of this.deps.housekeepers()) {
      if (!value.eraseSession) continue;
      try {
        report.records[name] = (report.records[name] ?? 0) + (await value.eraseSession(sessionId, reason));
      } catch (err) {
        this.deps.logger.warn('erasure step failed', { housekeeper: name, sessionId, error: describeError(err) });
        throw err;
      }
    }
    if (await this.deps.store.deleteSession(sessionId)) report.sessions++;
  }

  /** Erases everything stored for a user (spec 13 D20, architecture 10 §6). Their account and keys stay. */
  async eraseUser(userId: string): Promise<ErasureReport> {
    const report: ErasureReport = { sessions: 0, records: {}, files: 0 };
    const features = async () => {
      for (const { name, value } of this.deps.housekeepers()) {
        if (!value.eraseUser) continue;
        report.records[name] = (report.records[name] ?? 0) + (await value.eraseUser(userId));
      }
    };
    // Feature records go first, so erasing the conversations below counts only what it unlinks
    // for others (an alert removed here is not also counted as unlinked), and again at the
    // end, for anything a conversation wrote while it was being closed.
    await features();
    const tried = new Set<string>();
    for (;;) {
      // Children go with their parent; a session that could not be deleted is not tried again.
      const batch = (await this.deps.store.listSessions({ ownerUserId: userId, limit: 200 })).filter((s) => !s.parentId && !tried.has(s.id));
      if (!batch.length) break;
      for (const s of batch) {
        tried.add(s.id);
        await this.eraseSession(s, report);
      }
    }
    report.files += (await this.deps.media?.()?.removeForUser(userId)) ?? 0;
    await features();
    this.deps.logger.info('user data erased', { userId, sessions: report.sessions, files: report.files, records: report.records });
    return report;
  }

  /** One retention pass. Each step failing is logged and the rest still run. */
  async sweep(): Promise<SweepReport> {
    const s = this.deps.settings();
    const now = this.deps.clock.now();
    const out: SweepReport = { emptySessions: 0, idleSessions: 0, events: 0, inbox: 0, jobs: 0, records: {} };
    const step = async (what: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        this.deps.logger.warn('housekeeping step failed', { step: what, error: describeError(err) });
      }
    };
    if (s.emptyConversationMinutes > 0) {
      await step('empty conversations', async () => {
        for (const e of await this.deps.store.emptySessions(now - s.emptyConversationMinutes * 60_000)) {
          if (await this.deps.isLive?.(e.id)) continue;
          const r: ErasureReport = { sessions: 0, records: {}, files: 0 };
          await this.removeStopped(e.id, r, 'retention');
          out.emptySessions += r.sessions;
        }
      });
    }
    if (s.conversationDays > 0) {
      await step('idle conversations', async () => {
        for (const c of await this.deps.store.idleSessions(now - s.conversationDays * DAY, s.conversationKinds)) {
          const r = await this.eraseSession(c, undefined, 'retention');
          out.idleSessions += r.sessions;
        }
      });
    }
    await step('events', async () => {
      out.events = await this.deps.store.pruneAllEvents({ keep: s.events.keep, olderThan: now - s.events.days * DAY });
    });
    await step('inbox', async () => {
      out.inbox = await this.deps.store.pruneInbox(now - s.inboxDays * DAY);
    });
    if (this.deps.jobs) await step('jobs', async () => {
      out.jobs = await (this.deps.jobs as JobQueue).prune(now - s.jobsDays * DAY);
    });
    for (const { name, value } of this.deps.housekeepers()) {
      if (value.sweep) await step(name, async () => {
        out.records[name] = await (value.sweep as NonNullable<Housekeeper['sweep']>)(now, s);
      });
    }
    const total = out.emptySessions + out.idleSessions + out.events + out.inbox + out.jobs + Object.values(out.records).reduce((a, b) => a + b, 0);
    if (total) this.deps.logger.info('housekeeping removed old data', { ...out });
    return out;
  }

  /** Sweeps at start and then every `sweepIntervalMs` (re-read each time). */
  start(): void {
    const loop = async () => {
      if (!this.running) {
        this.running = true;
        await this.sweep().catch(() => undefined);
        this.running = false;
      }
      this.timer = setTimeout(() => void loop(), Math.max(60_000, this.deps.settings().sweepIntervalMs));
      this.timer.unref();
    };
    this.timer = setTimeout(() => void loop(), 5_000);
    this.timer.unref();
  }

  stop(): void {
    clearTimeout(this.timer);
  }
}
