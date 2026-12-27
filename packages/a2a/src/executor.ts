import { randomBytes, randomUUID } from 'node:crypto';
import { Role, TaskState } from '@a2a-js/sdk';
import type { Message, Part } from '@a2a-js/sdk';
import { AgentEvent } from '@a2a-js/sdk/server';
import type { AgentExecutor, ExecutionEventBus, RequestContext } from '@a2a-js/sdk/server';
import { CONFIG } from '@oneagento/config';
import type { EngineEvent, Principal, Session } from '@oneagento/contracts';
import { ENGINE, HUB, INGRESS, IngressError } from '@oneagento/engine';
import { silentLogger } from '@oneagento/kernel';
import type { Logger, ServiceContainer } from '@oneagento/kernel';
import { CONVERSATIONS } from '@oneagento/store';
import { serverSettings } from './config.ts';

/** Conversations started by A2A callers carry this surface; their context ids bind under it. */
export const A2A_SURFACE = 'a2a';
/** Where the /a2a route leaves the signed-in caller for the executor. */
export const PRINCIPAL_KEY = 'agento.principal';

/** Refusals that mean "this agent will not do it", not "it went wrong" (ADR 0018 §6). */
const REFUSALS = new Set<IngressError['code']>(['forbidden', 'rate_limited', 'budget_exceeded', 'busy']);

const textPart = (text: string): Part => ({ content: { $case: 'text', value: text }, metadata: undefined, filename: '', mediaType: 'text/plain' });

function agentMessage(taskId: string, contextId: string, text: string): Message {
  return { messageId: randomUUID(), contextId, taskId, role: Role.ROLE_AGENT, parts: [textPart(text)], metadata: undefined, extensions: [], referenceTaskIds: [] };
}

/** The text of a message's text parts; other kinds of part are not taken (NET-205). */
export function messageText(message: Message | undefined): string {
  return (message?.parts ?? []).flatMap((p) => (p.content?.$case === 'text' ? [p.content.value] : [])).join('\n').trim();
}

/** Who the caller is, as the model sees them. */
export const callerName = (p: Principal): string => p.attributes.name || p.userId || 'unknown';

/**
 * Runs an A2A task as a turn in the caller's conversation for that context id (NET-205…207,
 * ADR 0018 §6): working → completed with the reply as an artifact; input-required while a step
 * waits for an operator's approval; canceled stops the turn itself; rejected when Ingress
 * refuses (limits, budget, not allowed); failed otherwise.
 */
export class AgentoExecutor implements AgentExecutor {
  private readonly services: ServiceContainer;
  private readonly logger: Logger;
  private readonly running = new Map<string, { contextId: string; sessionId?: string; cancelled: boolean }>();
  private readonly opening = new Map<string, Promise<Session>>();

  constructor(services: ServiceContainer, logger: Logger = silentLogger) {
    this.services = services;
    this.logger = logger;
  }

  /**
   * What a remote caller is told when its task fails: a generic line and a reference the
   * operator finds in the log next to the real error, never the error itself.
   */
  private failure(taskId: string, detail: string, sessionId?: string): string {
    const ref = `a2a-${randomBytes(6).toString('hex')}`;
    this.logger.warn('a2a: task failed', { ref, taskId, ...(sessionId ? { sessionId } : {}), error: detail });
    return `The agent could not complete this task (reference ${ref}).`;
  }

  /** The caller's conversation for this context id, made on first use. */
  private session(principal: Principal, contextId: string): Promise<Session> {
    const key = `${principal.userId}\n${contextId}`;
    const running = this.opening.get(key);
    if (running) return running;
    const store = this.services.get(CONVERSATIONS);
    const p = (async () => {
      const existing = await store.boundSession(A2A_SURFACE, principal.userId, contextId);
      if (existing && existing.state !== 'closed') return existing;
      const session = await this.services.get(INGRESS).open(principal, { surface: A2A_SURFACE, title: `A2A: ${callerName(principal)}` });
      await store.bindSession(A2A_SURFACE, principal.userId, contextId, session.id);
      return session;
    })().finally(() => this.opening.delete(key));
    this.opening.set(key, p);
    return p;
  }

  async execute(rc: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const { taskId, contextId } = rc;
    const status = (state: TaskState, text?: string) =>
      bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: { state, message: text === undefined ? undefined : agentMessage(taskId, contextId, text), timestamp: new Date().toISOString() }, metadata: undefined }));
    const entry: { contextId: string; sessionId?: string; cancelled: boolean } = { contextId, cancelled: false };
    this.running.set(taskId, entry);
    try {
      if (!rc.task) {
        bus.publish(AgentEvent.task({ id: taskId, contextId, status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: new Date().toISOString() }, artifacts: [], history: [rc.userMessage], metadata: undefined }));
      }
      status(TaskState.TASK_STATE_WORKING, 'Working…');
      const text = messageText(rc.userMessage);
      if (!text) {
        status(TaskState.TASK_STATE_FAILED, 'Only text parts are supported.');
        return;
      }
      const principal = rc.context.state.get(PRINCIPAL_KEY) as Principal | undefined;
      if (!principal) throw new Error('no signed-in caller');
      const session = await this.session(principal, contextId);
      entry.sessionId = session.id;
      const progress = serverSettings(this.services.get(CONFIG)).progress;
      const onEvent = (e: EngineEvent) => {
        if (progress === 'summary' && e.type === 'tool.call' && !entry.cancelled) status(TaskState.TASK_STATE_WORKING, `[tool_call] ${e.payload.name}`);
      };
      const reply = await this.services.get(ENGINE).ask(
        { surface: A2A_SURFACE, principal, target: { sessionId: session.id }, content: [{ type: 'text', text }], author: { kind: 'agent', displayName: callerName(principal) } },
        onEvent,
      );
      // cancelTask has already said so.
      if (entry.cancelled) return;
      if (reply.status === 'ok') {
        bus.publish(AgentEvent.artifactUpdate({
          taskId, contextId, append: false, lastChunk: true, metadata: undefined,
          artifact: { artifactId: randomUUID(), name: 'reply', description: '', parts: [textPart(reply.text)], metadata: undefined, extensions: [] },
        }));
        status(TaskState.TASK_STATE_COMPLETED, 'Done.');
      } else if (reply.status === 'suspended') {
        status(TaskState.TASK_STATE_INPUT_REQUIRED, `${reply.text ? `${reply.text}\n\n` : ''}A step is waiting for the operator's approval. Send another message on this task once it is approved to continue.`);
      } else if (reply.status === 'cancelled') {
        status(TaskState.TASK_STATE_CANCELED, 'The turn was cancelled.');
      } else {
        status(TaskState.TASK_STATE_FAILED, this.failure(taskId, reply.text || 'the turn failed', session.id));
      }
    } catch (err) {
      if (entry.cancelled) return;
      if (err instanceof IngressError && REFUSALS.has(err.code)) status(TaskState.TASK_STATE_REJECTED, err.message);
      else status(TaskState.TASK_STATE_FAILED, this.failure(taskId, err instanceof Error ? err.message : String(err), entry.sessionId));
    } finally {
      this.running.delete(taskId);
      bus.finished();
    }
  }

  /** Stops the running turn (Python only marked the task, NET-207) and says canceled at once. */
  async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
    const entry = this.running.get(taskId);
    if (entry) {
      entry.cancelled = true;
      if (entry.sessionId) await this.services.get(HUB).submit(entry.sessionId, { t: 'cancel', reason: 'cancelled by the A2A caller' }).catch(() => undefined);
    }
    const contextId = entry?.contextId ?? '';
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: { state: TaskState.TASK_STATE_CANCELED, message: agentMessage(taskId, contextId, 'Cancelled.'), timestamp: new Date().toISOString() }, metadata: undefined }));
  }
}
