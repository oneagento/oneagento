import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { EngineEvent } from '@oneagento/contracts';
import type { AlertLevel } from '@oneagento/store';

export interface ScheduleAlertsDeps {
  subscribeAll(listener: (e: EngineEvent) => void): () => void;
  /** Whether anyone sees this conversation right now: an open chat, a connected app, a bot's chat. */
  hasAudience(sessionId: string): boolean;
  ownerOf(sessionId: string): Promise<string | undefined>;
  notify(input: { userId: string; source: string; level: AlertLevel; text: string; handover?: string; originSessionId: string }): Promise<unknown>;
  enabled(): boolean;
  logger: Logger;
}

const MAX_CHARS = 1000;

/**
 * The answer of a scheduled run (a reminder, a briefing) goes into a conversation. When nobody
 * is looking at that conversation, it is also raised as an alert, so that it reaches the person
 * through whatever channels they set up. The agent need not know or remember to do this.
 */
export class ScheduleAlerts {
  private readonly deps: ScheduleAlertsDeps;
  /** Conversations with a scheduled run in them. `told`: the agent alerted the person itself. */
  private readonly running = new Map<string, { told: boolean; asked: boolean }>();
  private unsubscribe?: () => void;

  constructor(deps: ScheduleAlertsDeps) {
    this.deps = deps;
  }

  start(): void {
    this.unsubscribe ??= this.deps.subscribeAll((e) => this.onEvent(e));
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.running.clear();
  }

  private onEvent(e: EngineEvent): void {
    const id = e.sessionId;
    if (e.type === 'turn.started') {
      // Outside text must not be able to put alerts in front of the person (as with notify_user).
      if (e.payload.trigger === 'schedule' && e.payload.trust === 'trusted') this.running.set(id, { told: false, asked: false });
      return;
    }
    const run = this.running.get(id);
    if (!run) return;
    switch (e.type) {
      case 'tool.result':
        if (e.payload.name === 'notify_user' && e.payload.status === 'ok') run.told = true;
        return;
      case 'approval.requested':
        // One alert per run, however many steps wait.
        if (!run.asked) this.raise(id, 'warning', `A scheduled task is waiting for your approval: ${e.payload.summary ?? e.payload.tool}`);
        run.asked = true;
        return;
      case 'turn.completed':
        // Suspended: it waits for an approval, a timer or a sub-agent, and goes on in another turn.
        if (e.payload.suspended) return;
        this.running.delete(id);
        if (!run.told && e.payload.text.trim()) this.raise(id, 'info', e.payload.text.trim());
        return;
      case 'turn.failed':
        this.running.delete(id);
        this.raise(id, 'warning', `A scheduled task failed: ${e.payload.message}`);
        return;
      case 'turn.cancelled':
      case 'session.closed':
        this.running.delete(id);
        return;
      default:
    }
  }

  private raise(sessionId: string, level: AlertLevel, text: string): void {
    if (!this.deps.enabled() || this.deps.hasAudience(sessionId)) return;
    void (async () => {
      const userId = await this.deps.ownerOf(sessionId);
      if (userId) await this.deps.notify({ userId, source: 'schedule', level, text: text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS - 1)}…` : text, originSessionId: sessionId });
    })().catch((err: unknown) => this.deps.logger.warn('the result of a scheduled task could not be raised as an alert', { sessionId, error: describeError(err) }));
  }
}
