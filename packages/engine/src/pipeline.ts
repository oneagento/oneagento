import { z } from 'zod';
import { ToolResult, hasScope } from '@oneagento/contracts';
import type { Clock, ContentPart, Principal, ToolCallPart, TrustLevel } from '@oneagento/contracts';
import { NOOP_TRACER, describeError } from '@oneagento/kernel';
import type { Tracer } from '@oneagento/kernel';
import type { RegisteredTool, ToolContext, ToolOutput, ToolRegistry, ToolView } from './tools.ts';

export interface ApprovalRequest {
  sessionId: string;
  turnId: string;
  callId: string;
  tool: string;
  /** Who provides the tool (`builtin`, `mcp:github`). The approval is for this one only. */
  source: string;
  /** Exactly what will run if approved. Never changed after the request is made. */
  args: unknown;
  preview: unknown;
  /** Who the call was made for. */
  principal: Principal;
  trust: TrustLevel;
  /** Set when only this person may answer, because the tool acts with their account. */
  account?: { service: string; connect?: string; asks: boolean };
}

/** Decides whether a call may run now, and records requests for a human to answer. */
export interface ApprovalGate {
  /** `userId`: the yes counts for calls of this person only (tools that act with their account). */
  isGranted(sessionId: string, tool: string, args: unknown, source: string, userId?: string): Promise<boolean> | boolean;
  request(request: ApprovalRequest): Promise<{ approvalId: string; expiresAt?: number }>;
}

export interface PipelineOutcome {
  result: ToolResult;
  /** Set when the call is waiting for a human decision. */
  approval?: { approvalId: string; preview: unknown; expiresAt?: number; own?: boolean; connect?: { service: string; title: string } };
  /** The tool was permitted but its schema had not been shown to the model yet. */
  autoExposed: boolean;
}

export interface PipelineDeps {
  registry: ToolRegistry;
  approvals: ApprovalGate;
  clock: Clock;
  /** Masks secrets in tool output before it is stored or shown. */
  redact?: (text: string) => string;
  maxResultChars?: number;
  /** A span per tool run. Default: none recorded. */
  tracer?: Tracer;
}

const errorResult = (text: string): ToolResult => ({ status: 'error', content: [{ type: 'text', text }] });

/**
 * The one path every tool call takes, whatever provided the tool:
 * exists → permitted → arguments valid → approval → run → normalise.
 * A failure at any step is a result the model can read and react to, never an exception.
 */
export class ToolPipeline {
  private readonly deps: PipelineDeps;

  constructor(deps: PipelineDeps) {
    this.deps = deps;
  }

  async run(
    call: ToolCallPart, view: ToolView,
    baseCtx: Omit<ToolContext, 'callId' | 'progress'> & { reportProgress?: (callId: string, name: string, update: { progress?: number; total?: number; message?: string }) => void },
    /** `approvedSource`: who provided the tool when a person approved the call. */
    opts: { approved?: boolean; approvedSource?: string } = {},
  ): Promise<PipelineOutcome> {
    const { reportProgress, ...rest } = baseCtx;
    const ctx: ToolContext = { ...rest, callId: call.callId, ...(reportProgress ? { progress: (u) => reportProgress(call.callId, call.name, u) } : {}) };
    const known = this.deps.registry.get(call.name);
    const tool = view.permitted.get(call.name);
    if (!tool) {
      const available = view.exposed.map((t) => t.name).join(', ') || 'none';
      const text = known ? `Tool '${call.name}' is not available in this conversation.` : `There is no tool named '${call.name}'. Available tools: ${available}.`;
      return { result: errorResult(text), autoExposed: false };
    }
    const autoExposed = !view.exposed.includes(tool);
    if (opts.approvedSource && opts.approvedSource !== tool.source) {
      return { result: errorResult(`'${call.name}' was not run: the approval was for the tool of ${opts.approvedSource}, and that name now belongs to ${tool.source}. If this is still the right tool, call it again, so that the user is asked about it.`), autoExposed };
    }

    if (typeof call.args === 'string') {
      return { result: errorResult(`The arguments for '${call.name}' were not valid JSON. Send a JSON object that matches the tool's schema.`), autoExposed };
    }
    const parsed = tool.input.safeParse(call.args ?? {});
    if (!parsed.success) {
      const problems = parsed.error.issues.map((i) => `${i.path.join('.') || '(arguments)'}: ${i.message}`).join('; ');
      return { result: errorResult(`Invalid arguments for '${call.name}': ${problems}`), autoExposed };
    }
    const args: unknown = parsed.data;
    const ignored = ignoredKeys(tool.input, call.args);

    let approved = opts.approved === true;
    if (!opts.approved) {
      let decision: 'skip' | 'ask' | 'deny';
      try {
        decision = tool.approvalPolicy?.(args, ctx) ?? (tool.meta.permission === 'approval_required' ? 'ask' : 'skip');
      } catch (err) {
        return { result: errorResult(`'${call.name}' could not be checked for approval: ${describeError(err)}`), autoExposed };
      }
      if (decision === 'deny') return { result: errorResult(`'${call.name}' is not allowed with these arguments.`), autoExposed };
      const { account } = tool;
      // Their own account, their own yes. The question goes to them and to nobody else.
      const own = account !== undefined && answersFor(ctx);
      const asks = decision === 'ask' && !(await this.deps.approvals.isGranted(ctx.session.id, tool.name, args, tool.source, own ? ctx.principal.userId : undefined));
      if (decision === 'ask' && !asks) approved = true;
      let connect: string | undefined;
      try {
        if (account?.connected && !(await account.connected(ctx.principal))) connect = account.title;
      } catch (err) {
        return { result: errorResult(`'${call.name}' was not run: ${describeError(err)}`), autoExposed };
      }
      if (account && connect !== undefined) {
        const why = cannotConnect(ctx, own);
        if (why) return { result: errorResult(`'${call.name}' was not run: it works with the ${account.title} account of the person who asks, which is not connected. ${why}`), autoExposed };
      }
      if (asks || connect !== undefined) {
        // Input from an untrusted source must not be able to put approval prompts in front of the owner.
        if (ctx.trust === 'untrusted' && !own) {
          return { result: errorResult(`'${call.name}' needs human approval, which is not available for untrusted input.`), autoExposed };
        }
        // Nobody is asked to approve something other than what the model meant.
        if (ignored.length) return { result: errorResult(`'${call.name}' was not run: it ${ignoredText(ignored, tool.input)} Correct the call and send it again.`), autoExposed };
        let preview: unknown;
        try {
          preview = tool.preview ? tool.preview(args, ctx) : args;
        } catch {
          preview = args;
        }
        const { approvalId, expiresAt } = await this.deps.approvals.request({
          sessionId: ctx.session.id, turnId: ctx.turnId, callId: call.callId, tool: tool.name, source: tool.source, args, preview, principal: ctx.principal, trust: ctx.trust,
          ...(account && own ? { account: { service: account.service, asks, ...(connect !== undefined ? { connect } : {}) } } : {}),
        });
        return {
          result: { status: 'pending', content: [], pending: { kind: 'approval', ref: approvalId, suspend: true, ...(expiresAt ? { expiresAt } : {}) } },
          approval: { approvalId, preview, expiresAt, ...(own ? { own } : {}), ...(account && connect !== undefined ? { connect: { service: account.service, title: account.title } } : {}) },
          autoExposed,
        };
      }
    }

    const result = await this.execute(tool, args, { ...ctx, approved });
    if (ignored.length && result.status !== 'pending') result.content.push({ type: 'text', text: `Note: '${call.name}' ${ignoredText(ignored, tool.input)} It ran without that.` });
    return { result, autoExposed };
  }

  private async execute(tool: RegisteredTool, args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const span = (this.deps.tracer ?? NOOP_TRACER).startSpan(`execute_tool ${tool.name}`, {
      parent: ctx.traceparent, attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': tool.name, 'gen_ai.tool.call.id': ctx.callId, 'agento.tool.source': tool.source },
    });
    const result = await this.executeTraced(tool, args, { ...ctx, traceparent: span.traceparent });
    span.set({ 'agento.tool.status': result.status });
    span.end(result.status === 'error' ? new Error(result.content[0]?.type === 'text' ? result.content[0].text : 'tool failed') : undefined);
    return result;
  }

  private async executeTraced(tool: RegisteredTool, args: unknown, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) return errorResult(`'${tool.name}' was cancelled before it started.`);
    const timer = new AbortController();
    const signal = AbortSignal.any([ctx.signal, timer.signal]);
    const timeout = this.deps.clock.sleep(tool.timeoutMs, signal).then(() => 'timeout' as const, () => 'aborted' as const);
    try {
      const work = Promise.resolve().then(() => tool.execute(args, { ...ctx, signal }));
      work.catch(() => undefined);
      const winner = await Promise.race([work.then((output) => ({ output })), timeout]);
      if (winner === 'timeout') {
        timer.abort();
        return errorResult(`'${tool.name}' did not finish within ${Math.round(tool.timeoutMs / 1000)} seconds and was stopped.`);
      }
      if (winner === 'aborted') return errorResult(`'${tool.name}' was cancelled.`);
      return this.normalise(tool, winner.output);
    } catch (err) {
      if (ctx.signal.aborted) return errorResult(`'${tool.name}' was cancelled.`);
      // An exception can carry anything (a URL with a key, a whole response): mask known secrets and keep it short.
      const detail = describeError(err);
      const masked = this.deps.redact ? this.deps.redact(detail) : detail;
      return errorResult(`'${tool.name}' failed: ${masked.length > ERROR_CHARS ? `${masked.slice(0, ERROR_CHARS)}…` : masked}`);
    } finally {
      timer.abort();
    }
  }

  private normalise(tool: RegisteredTool, output: ToolOutput): ToolResult {
    const limit = this.deps.maxResultChars ?? 50_000;
    const clean = (text: string): string => {
      const redacted = this.deps.redact ? this.deps.redact(text) : text;
      return redacted.length > limit ? `${redacted.slice(0, limit)}\n[output cut: ${redacted.length - limit} more characters]` : redacted;
    };
    const cleanParts = (parts: ContentPart[]): ContentPart[] => parts.map((p) => (p.type === 'text' ? { ...p, text: clean(p.text) } : p));

    if (typeof output === 'string') return { status: 'ok', content: [{ type: 'text', text: clean(output) }] };
    if (output === null || typeof output !== 'object') return errorResult(`'${tool.name}' returned nothing usable.`);
    const content = typeof output.content === 'string' ? [{ type: 'text' as const, text: output.content }] : (output.content ?? []);
    const candidate = {
      status: output.pending ? 'pending' : (output.status ?? 'ok'),
      content: cleanParts(content),
      ...(output.pending ? { pending: output.pending } : {}),
      ...(output.ledger ? { ledger: output.ledger } : {}),
    };
    const checked = ToolResult.safeParse(candidate);
    return checked.success ? checked.data : errorResult(`'${tool.name}' returned a result in an unexpected shape.`);
  }
}

/** Kinds of callers that are a person who is there. Not visitors: nobody knows who they are. */
const PEOPLE: ReadonlySet<Principal['kind']> = new Set(['operator', 'local', 'device', 'login', 'jwt', 'channel_user']);

/** Whether the person can be asked about their own account: they are there, are known, and may use accounts of their own. */
export const mayUseOwnAccounts = (p: Principal): boolean => PEOPLE.has(p.kind) && hasScope(p, 'connections:own');
// A sub-agent works in a conversation of its own, which the person does not see.
const answersFor = (ctx: ToolContext): boolean => mayUseOwnAccounts(ctx.principal) && !ctx.session.parentId;

function cannotConnect(ctx: ToolContext, own: boolean): string | undefined {
  const { kind } = ctx.principal;
  if (kind === 'system') return 'This work was not started by a person, so nobody can be asked now. They can connect it in a conversation, and then it works here too.';
  if (kind === 'channel_user') return 'That needs a browser: ask them to connect it in the web app of this agent, under Settings.';
  if (own) return undefined;
  if (ctx.session.parentId) return 'It can be connected only from the main conversation: say in your answer that the tool has to be called there.';
  return PEOPLE.has(kind) ? 'This person may not connect accounts here (their role lacks `connections:own`).' : 'Only people who have signed in can connect an account.';
}

/**
 * Paths of the parameters a tool does not know. Zod drops them without a word, and the call then
 * runs as if they had not been sent.
 */
function ignoredKeys(schema: z.core.$ZodType, value: unknown, path = ''): string[] {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault) return ignoredKeys(schema.unwrap(), value, path);
  if (schema instanceof z.ZodArray) return Array.isArray(value) ? value.flatMap((v, i) => ignoredKeys(schema.element, v, `${path}[${i}]`)) : [];
  if (!(schema instanceof z.ZodObject) || schema.def.catchall || value === null || typeof value !== 'object') return [];
  const shape = schema.shape as Record<string, z.core.$ZodType>;
  return Object.entries(value).flatMap(([key, v]) => {
    const at = path ? `${path}.${key}` : key;
    const known = Object.hasOwn(shape, key) ? shape[key] : undefined;
    return known ? ignoredKeys(known, v, at) : [at];
  });
}

function ignoredText(ignored: string[], schema: z.ZodType): string {
  const shown = ignored.slice(0, 10).map((k) => (k.length > 80 ? `${k.slice(0, 80)}…` : k)).join(', ');
  const known = schema instanceof z.ZodObject ? Object.keys(schema.shape).join(', ') : '';
  return `has no parameter ${shown}${ignored.length > 10 ? ` and ${ignored.length - 10} more` : ''}. Its parameters: ${known || 'none'}.`;
}

/** How much of an exception's message the model sees. */
const ERROR_CHARS = 500;

/** Grants nothing and records requests in memory. The persisted gate replaces it at runtime. */
export class MemoryApprovalGate implements ApprovalGate {
  readonly requests: (ApprovalRequest & { approvalId: string })[] = [];
  private readonly granted = new Set<string>();

  grant(sessionId: string, tool: string): void {
    this.granted.add(`${sessionId}:${tool}`);
  }
  isGranted(sessionId: string, tool: string): boolean {
    return this.granted.has(`${sessionId}:${tool}`);
  }
  async request(request: ApprovalRequest): Promise<{ approvalId: string }> {
    const approvalId = `apr_${this.requests.length + 1}`;
    this.requests.push({ ...request, approvalId });
    return { approvalId };
  }
}
