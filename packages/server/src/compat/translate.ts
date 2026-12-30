import type { ContentPart, EngineEvent, Message } from '@oneagento/contracts';

/**
 * The event and history shapes the existing web and mobile apps (built against the Python
 * server) understand. Everything here is a view over v2 data; nothing is stored in v1 form.
 */
export interface V1Frame {
  type: string;
  session_id: string;
  user_id: string;
  channel_id: string;
  payload: Record<string, unknown>;
  timestamp: string;
  event_id: string;
  seq: number;
  attachments: unknown[];
  /** Flat copies some frames carry for the client's convenience. */
  content?: string;
  name?: string;
  args?: unknown;
}

const RESULT_LIMIT = 2000;

export function plainText(parts: readonly ContentPart[]): string {
  return parts.map((p) => (p.type === 'text' ? p.text : p.type === 'data' ? (p.text ?? JSON.stringify(p.json ?? null)) : `[${p.kind}: ${p.mime}]`)).join('\n');
}

export const STATE: Record<string, string> = { idle: 'idle', running: 'running', suspended: 'awaiting_approval', closed: 'closed' };

/** Maps one v2 event to the v1 frame for it, or nothing when v1 had no such event. `args` supplies an approval's arguments. */
/** v1 attachments for the media parts of a tool result. Links are signed when the frame is built, never stored. */
export function v1Attachments(parts: readonly ContentPart[], mediaUrl?: (id: string) => string): unknown[] {
  return parts.flatMap((p) => (p.type === 'media' ? [{ media_id: p.mediaId, kind: p.kind === 'video' ? 'file' : p.kind, mime_type: p.mime, filename: p.filename ?? p.mediaId, size_bytes: p.size ?? 0, url: mediaUrl?.(p.mediaId) ?? '' }] : []));
}

export function toV1(e: EngineEvent, ctx: { userId: string; channelId: string; approvalArgs?: unknown; mediaUrl?: (id: string) => string }): V1Frame | undefined {
  const frame = (type: string, payload: Record<string, unknown>, flat: Partial<V1Frame> = {}): V1Frame => ({
    type, session_id: e.sessionId, user_id: ctx.userId, channel_id: ctx.channelId, payload,
    timestamp: new Date(e.ts).toISOString(), event_id: e.id, seq: e.seq, attachments: [], ...flat,
  });
  switch (e.type) {
    case 'message.saved': {
      const m = e.payload.message;
      return m.role === 'user' ? frame('message_saved', { msg_id: m.id, content: plainText(m.parts.filter((p): p is ContentPart => p.type !== 'tool_call' && p.type !== 'tool_result')), role: 'human' }) : undefined;
    }
    case 'session.state':
      return frame('session_state', { state: STATE[e.payload.state] ?? e.payload.state });
    case 'text.delta':
      return frame('token', { content: e.payload.text }, { content: e.payload.text });
    case 'tool.call':
      return frame('tool_call', { name: e.payload.name, args: e.payload.args, call_id: e.payload.callId }, { name: e.payload.name, args: e.payload.args });
    case 'tool.result': {
      if (e.payload.status === 'pending') return undefined;
      const text = plainText(e.payload.content.filter((p) => p.type !== 'media')).slice(0, RESULT_LIMIT);
      return frame('tool_result', { name: e.payload.name, content: text, call_id: e.payload.callId, success: e.payload.status === 'ok' }, { name: e.payload.name, content: text, attachments: v1Attachments(e.payload.content, ctx.mediaUrl) });
    }
    case 'tool.resumed': {
      const text = plainText(e.payload.content.filter((p) => p.type !== 'media')).slice(0, RESULT_LIMIT) || (e.payload.status === 'ok' ? 'Approved and run.' : 'Not run.');
      return frame('tool_result', { name: e.payload.name, content: text, call_id: e.payload.callId, success: e.payload.status === 'ok' }, { name: e.payload.name, content: text, attachments: v1Attachments(e.payload.content, ctx.mediaUrl) });
    }
    case 'turn.completed': {
      // A turn that paused for approval is still going as far as v1 clients know: the old server
      // kept it open while waiting, so the app keeps the reply open and finishes it when the turn resumes.
      if (e.payload.suspended) return undefined;
      const { usage } = e.payload;
      return frame('done', {
        content: e.payload.text, msg_id: e.payload.messageId, tokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
        token_usage: { input_tokens: usage.inputTokens ?? 0, output_tokens: usage.outputTokens ?? 0 }, turns: e.payload.steps,
      });
    }
    case 'turn.failed':
      return frame('error', { content: e.payload.message, error_kind: e.payload.kind, transient: e.payload.transient, attempts: e.payload.attempts }, { content: e.payload.message });
    case 'turn.cancelled':
      return frame('done', { content: e.payload.text ?? '', cancelled: true });
    case 'turn.retry':
      return frame('retry', { error_kind: e.payload.kind, attempt: e.payload.attempt, delay: e.payload.delayMs / 1000, content: e.payload.detail ?? '' });
    case 'approval.requested':
      return frame('approval_requested', { approval_id: e.payload.approvalId, tool_name: e.payload.tool, args: ctx.approvalArgs ?? e.payload.preview ?? {}, call_id: e.payload.callId, ...(e.payload.own ? { own: true } : {}), ...(e.payload.connect ? { connect: e.payload.connect } : {}) });
    case 'session.model_changed':
      return frame('model_switched', { model_id: e.payload.modelId });
    case 'presence.changed':
      return frame('presence', { endpoints: e.payload.endpoints.map((p) => ({ channel_id: p.id, type: p.surface, since: new Date(p.since).toISOString() })) });
    case 'mcp.sign_in':
      return frame('tool_oauth_authorize_url', { mcp_name: e.payload.client, flow_id: e.payload.flowId, authorize_url: e.payload.url });
    case 'mcp.sign_in_failed':
      return frame('tool_oauth_error', { mcp_name: e.payload.client, flow_id: e.payload.flowId, error: e.payload.error });
    case 'mcp.connected':
      return frame('tools_added', { tool_names: e.payload.tools, group: e.payload.client, mcp_name: e.payload.client });
    default:
      return undefined;
  }
}

export interface V1HistoryRow {
  msg_id: string;
  role: 'human' | 'ai' | 'tool_call' | 'tool_result' | 'system' | 'summary';
  content: string;
  created_at: string;
  processed: boolean;
  channel_id: string;
  turn_id: string | null;
  metadata: Record<string, unknown>;
}

/** Stored messages as v1 history rows, oldest first. A turn's tool calls come before its answer. */
/**
 * `turnMap`, when given, receives original turn id → the turn id v1 shows (for media lists).
 */
export function toV1History(messages: readonly Message[], channelId: string, turnMap?: Map<string, string>): V1HistoryRow[] {
  const rows: V1HistoryRow[] = [];
  for (const m of messages) {
    const base = { created_at: new Date(m.createdAt).toISOString(), processed: true, channel_id: channelId, turn_id: m.turnId ?? null };
    if (m.role === 'user') rows.push({ ...base, msg_id: m.id, role: 'human', content: plainText(m.parts.filter((p): p is ContentPart => p.type !== 'tool_call' && p.type !== 'tool_result')), metadata: {} });
    else if (m.role === 'assistant') {
      const calls = m.parts.flatMap((p) => (p.type === 'tool_call' ? [{ name: p.name, args: p.args }] : []));
      if (calls.length) rows.push({ ...base, msg_id: `${m.id}:calls`, role: 'tool_call', content: JSON.stringify(calls), metadata: {} });
      const text = m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('');
      if (text) rows.push({ ...base, msg_id: m.id, role: 'ai', content: text, metadata: m.meta.stopped ? { stopped: true } : {} });
    } else if (m.role === 'tool') {
      m.parts.forEach((p, i) => {
        if (p.type !== 'tool_result') return;
        const content = p.status === 'pending' ? `[waiting for ${p.pending?.kind ?? 'a result'}]` : plainText(p.content);
        rows.push({ ...base, msg_id: `${m.id}:${i}`, role: 'tool_result', content, metadata: { tool_name: p.name, call_id: p.callId, status: p.status } });
      });
    } else if (m.role === 'system_event' && m.meta.eventKind === 'stopped') {
      // Stopped before a word of the answer: something has to stand where the answer would be.
      const last = rows.at(-1);
      if (!(last?.role === 'ai' && last.metadata.stopped)) rows.push({ ...base, msg_id: m.id, role: 'ai', content: 'Stopped.', metadata: { stopped: true, empty: true } });
    } else if (m.role === 'system_event') {
      rows.push({ ...base, msg_id: m.id, role: m.meta.eventKind === 'summary' ? 'summary' : 'system', content: plainText(m.parts.filter((p): p is ContentPart => p.type !== 'tool_call' && p.type !== 'tool_result')), metadata: { kind: m.meta.eventKind ?? null } });
    }
  }
  // v1 shows one reply per answer, with every tool call made since the person's message. A reply
  // that paused for approval spans two v2 turns, so tool rows take the turn id of the answer after them.
  let answerTurn: string | null = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i] as V1HistoryRow;
    if (r.role === 'ai') answerTurn = r.turn_id;
    else if (r.role === 'human') answerTurn = null;
    else if ((r.role === 'tool_call' || r.role === 'tool_result') && answerTurn) {
      if (r.turn_id && r.turn_id !== answerTurn) turnMap?.set(r.turn_id, answerTurn);
      r.turn_id = answerTurn;
    }
  }
  return rows;
}

/** v1 paging: page 1 is the newest rows; rows within a page are oldest first. */
export function pageNewestFirst<T>(rows: readonly T[], page: number, size: number): { items: T[]; total: number; page: number; pages: number } {
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const end = Math.max(0, total - (page - 1) * size);
  return { items: rows.slice(Math.max(0, end - size), end), total, page, pages };
}
