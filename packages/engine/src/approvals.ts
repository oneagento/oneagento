import { hasScope, newId } from '@oneagento/contracts';
import type { Clock, Principal } from '@oneagento/contracts';
import type { ConversationStore, PendingCall, PendingCalls } from '@oneagento/store';
import type { ApprovalGate, ApprovalRequest } from './pipeline.ts';

export type ApprovalDecision = 'approve_once' | 'approve_session' | 'deny';

export class ApprovalError extends Error {
  readonly code: 'not_found' | 'forbidden' | 'already_resolved' | 'not_connected' | 'refused' | 'unavailable';
  constructor(code: ApprovalError['code'], message: string) {
    super(message);
    this.name = 'ApprovalError';
    this.code = code;
  }
}

const grantKey = (tool: string, source: string, userId?: string) => (userId === undefined ? `${source} ${tool}` : JSON.stringify([source, tool, userId]));
/** How long somebody has to connect an account. Signing in at the other service takes no longer than this either. */
const CONNECT_MS = 10 * 60_000;

export interface ApprovalDeps {
  pending: PendingCalls;
  store: ConversationStore;
  clock: Clock;
  /** Hands the decision to the session, which runs the approved call in order with everything else. */
  submit(sessionId: string, command: { t: 'approval_resolved'; approvalId: string; decision: ApprovalDecision | 'expired'; by?: string; note?: string }): Promise<void>;
  /** Tokens the page sent along with the answer, for the approved call (`PageSecrets.keep`). */
  keepSecrets?(approvalId: string, userId: string, values: Record<string, string>): void;
  /** What may be kept of the words somebody denied with: they go to the model like a message. Throws `ApprovalError` when none of it. */
  checkNote?(note: string, call: PendingCall, by: Principal): Promise<string>;
  /** Whether the person of this call has connected the account it needs by now. */
  connected?(call: PendingCall): Promise<boolean>;
  /** How long a request waits before it expires. Unset = never. */
  ttlMs?: number;
}

/**
 * Approval requests are stored, so a restart does not lose them. "Approve for this session"
 * grants live in memory only and reset on restart, by design.
 */
export class ApprovalService implements ApprovalGate {
  private readonly deps: ApprovalDeps;
  private readonly sessionGrants = new Map<string, Set<string>>();
  constructor(deps: ApprovalDeps) {
    this.deps = deps;
  }

  isGranted(sessionId: string, tool: string, _args: unknown, source: string, userId?: string): boolean {
    return this.sessionGrants.get(sessionId)?.has(grantKey(tool, source, userId)) ?? false;
  }

  /** For this provider's tool only: another MCP server with a tool of the same name asks again. */
  grantForSession(sessionId: string, tool: string, source: string, userId?: string): void {
    let set = this.sessionGrants.get(sessionId);
    if (!set) this.sessionGrants.set(sessionId, (set = new Set()));
    set.add(grantKey(tool, source, userId));
  }

  forgetSession(sessionId: string): void {
    this.sessionGrants.delete(sessionId);
  }

  /** Called by the tool pipeline when a call needs a human decision. */
  async request(request: ApprovalRequest): Promise<{ approvalId: string; expiresAt?: number }> {
    const now = this.deps.clock.now();
    const approvalId = newId('apr', now);
    const { account } = request;
    const ttlMs = account?.connect === undefined ? this.deps.ttlMs : Math.min(this.deps.ttlMs || CONNECT_MS, CONNECT_MS);
    const expiresAt = ttlMs ? now + ttlMs : undefined;
    await this.deps.pending.register({
      sessionId: request.sessionId, callId: request.callId, turnId: request.turnId, tool: request.tool, source: request.source, kind: 'approval', ref: approvalId, suspend: true,
      args: request.args, preview: request.preview, principal: request.principal, trust: request.trust, ...(expiresAt ? { expiresAt } : {}), ...(account ? { account } : {}),
    });
    return { approvalId, ...(expiresAt ? { expiresAt } : {}) };
  }

  /** Open requests the caller may answer. */
  async list(by: Principal, sessionId?: string): Promise<PendingCall[]> {
    const waiting = await this.deps.pending.waiting({ kind: 'approval', ...(sessionId ? { sessionId } : {}) });
    const out: PendingCall[] = [];
    for (const p of waiting) if (await this.mayResolve(by, p)) out.push(await this.asItIs(p));
    return out;
  }

  /**
   * Records a human decision. The caller needs the `approvals:resolve` scope and must own
   * the session (or hold `sessions:all`). A call that acts with somebody's own account is
   * answered by that person alone. The approved call itself runs inside the session.
   */
  async resolve(given: string, decision: ApprovalDecision, by: Principal, note?: string, secrets?: Record<string, string>): Promise<void> {
    const approvalId = await this.fullId(given, by);
    const call = await this.deps.pending.byRef(approvalId);
    if (!call || call.kind !== 'approval') throw new ApprovalError('not_found', 'no such approval request');
    if (!(await this.mayResolve(by, call))) throw new ApprovalError('forbidden', 'you may not answer this approval request');
    if (call.status !== 'waiting') throw new ApprovalError('already_resolved', 'this approval request was already answered');
    const connect = decision === 'deny' ? undefined : (await this.asItIs(call)).account?.connect;
    if (connect !== undefined) throw new ApprovalError('not_connected', `connect your ${connect} account first; that also allows this step`);
    const said = note && decision === 'deny' ? ((await this.deps.checkNote?.(note, call, by)) ?? note) : undefined;
    if (secrets && decision !== 'deny') this.deps.keepSecrets?.(approvalId, by.userId, secrets);
    await this.deps.submit(call.sessionId, { t: 'approval_resolved', approvalId, decision, by: by.id, ...(said ? { note: said } : {}) });
  }

  /**
   * The event's `shortId` (the id's last characters) is enough to answer with, when it
   * matches exactly one open request the caller may answer. Anything else is taken as a full id.
   */
  private async fullId(id: string, by: Principal): Promise<string> {
    if (id.length > 12 || id.includes('_')) return id;
    const matches = (await this.list(by)).filter((p) => p.ref.endsWith(id));
    return matches.length === 1 ? (matches[0] as PendingCall).ref : id;
  }

  /** Expires requests past their deadline. Returns how many. Called by housekeeping. */
  async expireDue(): Promise<number> {
    const due = (await this.deps.pending.due()).filter((p) => p.kind === 'approval');
    for (const p of due) await this.deps.submit(p.sessionId, { t: 'approval_resolved', approvalId: p.ref, decision: 'expired' });
    return due.length;
  }

  /**
   * A person connected an account. Runs what waited only for that, and the call they did it for (`approvalId`):
   * they were shown what it does next to the button.
   */
  async connected(service: string, by: Principal, approvalId?: string): Promise<number> {
    const waiting = (await this.deps.pending.waiting({ kind: 'approval' })).filter((p) => p.account?.connect !== undefined && p.account.service === service && p.principal.userId === by.userId);
    const run = waiting.filter((p) => p.ref === approvalId || !p.account?.asks);
    for (const p of run) await this.deps.submit(p.sessionId, { t: 'approval_resolved', approvalId: p.ref, decision: 'approve_once', by: by.id });
    return run.length;
  }

  /** Without "connect first" once that is done. */
  private async asItIs(call: PendingCall): Promise<PendingCall> {
    if (call.account?.connect === undefined || !(await this.deps.connected?.(call))) return call;
    const { connect: _done, ...account } = call.account;
    return { ...call, account };
  }

  private async mayResolve(by: Principal, call: PendingCall): Promise<boolean> {
    const { sessionId, account } = call;
    if (account) return by.userId === call.principal.userId && (hasScope(by, 'connections:own') || hasScope(by, 'approvals:resolve'));
    if (!hasScope(by, 'approvals:resolve')) return false;
    if (hasScope(by, 'sessions:all')) return true;
    return (await this.deps.store.getOwnedSession(sessionId, by.userId)) !== undefined;
  }
}
