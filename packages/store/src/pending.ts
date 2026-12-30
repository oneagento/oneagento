import type { PendingKind, Principal, TrustLevel, Usage } from '@oneagento/contracts';
import type { Selectable } from 'kysely';
import type { Db } from './driver.ts';
import type { PendingToolCallsTable } from './schema.ts';

/** The call acts with an account of the person who asked: only they may answer. */
export interface PendingAccount {
  service: string;
  /** Name of the service for people. Set while the account still had to be connected when the call was made. */
  connect?: string;
  /** It needs a yes besides the connection, so connecting because of another call does not run it. */
  asks: boolean;
}

export interface PendingCall {
  sessionId: string;
  callId: string;
  turnId: string;
  tool: string;
  /** Who provided the tool when the call was made. Approvals run only that provider's tool. */
  source?: string;
  kind: PendingKind;
  /** Handle the resolver uses: an approval id, a job id, a child session id. */
  ref: string;
  /** True when the turn stopped to wait for this result. */
  suspend: boolean;
  /** For approvals: exactly what runs if approved. */
  args?: unknown;
  preview?: unknown;
  /** Who the call was made for; the continuation runs as them. */
  principal: Principal;
  trust: TrustLevel;
  status: 'waiting' | 'resolved' | 'expired' | 'cancelled';
  createdAt: number;
  expiresAt?: number;
  /** A `child` call: tokens the sub-agent has spent on this job so far, kept with the call so a restart does not lose them. */
  usage?: Usage;
  account?: PendingAccount;
}

const toCall = (r: Selectable<PendingToolCallsTable>): PendingCall => ({
  sessionId: r.session_id, callId: r.call_id, turnId: r.turn_id, tool: r.tool, kind: r.kind as PendingKind, ref: r.ref, suspend: r.suspend === 1,
  ...(r.source !== null ? { source: r.source } : {}),
  ...(r.args !== null ? { args: JSON.parse(r.args) as unknown } : {}),
  ...(r.preview !== null ? { preview: JSON.parse(r.preview) as unknown } : {}),
  principal: JSON.parse(r.principal) as Principal, trust: r.trust as TrustLevel, status: r.status as PendingCall['status'], createdAt: r.created_at,
  ...(r.expires_at !== null ? { expiresAt: r.expires_at } : {}),
  ...(r.account !== null ? { account: JSON.parse(r.account) as PendingAccount } : {}),
  ...(r.used_input_tokens || r.used_output_tokens ? { usage: { inputTokens: Number(r.used_input_tokens), outputTokens: Number(r.used_output_tokens) } } : {}),
});

/** Tool calls waiting on something outside the turn. Stored, so they survive a restart. */
export class PendingCalls {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  /** Records a waiting call. If the call is already recorded, the first record is kept. */
  async register(call: Omit<PendingCall, 'status' | 'createdAt'>): Promise<void> {
    await this.db
      .insertInto('pending_tool_calls')
      .values({
        session_id: call.sessionId, call_id: call.callId, turn_id: call.turnId, tool: call.tool, source: call.source ?? null, kind: call.kind, ref: call.ref, suspend: call.suspend ? 1 : 0,
        args: call.args === undefined ? null : JSON.stringify(call.args), preview: call.preview === undefined ? null : JSON.stringify(call.preview),
        principal: JSON.stringify(call.principal), trust: call.trust, status: 'waiting', created_at: this.now(), expires_at: call.expiresAt ?? null, resolved_at: null,
        ...(call.account ? { account: JSON.stringify(call.account) } : {}),
      })
      .onConflict((oc) => oc.columns(['session_id', 'call_id']).doNothing())
      .execute();
  }

  async byRef(ref: string): Promise<PendingCall | undefined> {
    const r = await this.db.selectFrom('pending_tool_calls').selectAll().where('ref', '=', ref).executeTakeFirst();
    return r ? toCall(r) : undefined;
  }

  async byCall(sessionId: string, callId: string): Promise<PendingCall | undefined> {
    const r = await this.db.selectFrom('pending_tool_calls').selectAll().where('session_id', '=', sessionId).where('call_id', '=', callId).executeTakeFirst();
    return r ? toCall(r) : undefined;
  }

  async waiting(filter: { sessionId?: string; kind?: PendingKind } = {}): Promise<PendingCall[]> {
    let q = this.db.selectFrom('pending_tool_calls').selectAll().where('status', '=', 'waiting');
    if (filter.sessionId) q = q.where('session_id', '=', filter.sessionId);
    if (filter.kind) q = q.where('kind', '=', filter.kind);
    return (await q.orderBy('created_at').orderBy('call_id').execute()).map(toCall);
  }

  /** Marks a waiting call finished. Returns false if it was not waiting (already handled). */
  async finish(sessionId: string, callId: string, status: 'resolved' | 'expired' | 'cancelled'): Promise<boolean> {
    const r = await this.db
      .updateTable('pending_tool_calls').set({ status, resolved_at: this.now() })
      .where('session_id', '=', sessionId).where('call_id', '=', callId).where('status', '=', 'waiting').executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }

  /** Adds tokens to a waiting call's tally (a sub-agent's turn on the job it was given). Returns false if the call is not waiting. */
  async addUsage(sessionId: string, callId: string, usage: { inputTokens: number; outputTokens: number }): Promise<boolean> {
    const r = await this.db
      .updateTable('pending_tool_calls')
      .set((eb) => ({ used_input_tokens: eb('used_input_tokens', '+', usage.inputTokens), used_output_tokens: eb('used_output_tokens', '+', usage.outputTokens) }))
      .where('session_id', '=', sessionId).where('call_id', '=', callId).where('status', '=', 'waiting').executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }

  /** Waiting calls whose deadline has passed. */
  async due(): Promise<PendingCall[]> {
    const rows = await this.db.selectFrom('pending_tool_calls').selectAll().where('status', '=', 'waiting').where('expires_at', '<=', this.now()).orderBy('expires_at').execute();
    return rows.map(toCall);
  }
}
