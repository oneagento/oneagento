import type { ContentPart, EngineEvent, Message } from '@oneagento/contracts';

/** One entry of the chat log (spec 01 CLI-206). */
export type ChatItem =
  | { k: 'banner'; lines: string[] }
  | { k: 'user'; text: string }
  | { k: 'assistant'; text: string; streaming?: boolean }
  | { k: 'tool_call'; name: string; preview: string }
  | { k: 'tool_result'; name: string; ok: boolean; text: string; files: string[] }
  | { k: 'approval'; id: string; tool: string; preview: string; risk?: 'low' | 'mid' | 'high'; /** The account the person has to connect first. */ connect?: string }
  | { k: 'error'; text: string; lines?: string[] }
  | { k: 'system'; text: string }
  | { k: 'info'; text: string; tone: 'ok' | 'warn' | 'error' | 'plain' };

export interface ModelUsage {
  in: number;
  out: number;
}

/** What the sidebar shows (CLI-207). */
export interface Status {
  running: boolean;
  sessionId?: string;
  /** The conversation's own model, when switched with /model. */
  modelOverride?: string | null;
  turns: number;
  tokens: number;
  usage: Record<string, ModelUsage>;
}

export interface ChatState {
  items: ChatItem[];
  status: Status;
}

export const MAX_ITEMS = 500;
const PREVIEW_CHARS = 300;
const RESULT_CHARS = 1200;
const RESULT_LINES = 30;

export const emptyStatus = (): Status => ({ running: false, turns: 0, tokens: 0, usage: {} });

/** `args.instruction` when there is one (Python's preview), else the arguments as JSON (CH-070). */
export function preview(args: unknown, limit = PREVIEW_CHARS): string {
  const instruction = args && typeof args === 'object' && typeof (args as { instruction?: unknown }).instruction === 'string' ? (args as { instruction: string }).instruction : undefined;
  let text: string;
  try {
    text = instruction ?? (typeof args === 'string' ? args : JSON.stringify(args) ?? '');
  } catch {
    text = String(args);
  }
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** A tool's text: at most 1,200 characters and 30 lines (CLI-206). */
export function clip(text: string): string {
  let t = text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS)}…` : text;
  const lines = t.split('\n');
  if (lines.length > RESULT_LINES) t = `${lines.slice(0, RESULT_LINES).join('\n')}\n… (${lines.length - RESULT_LINES} more lines)`;
  return t;
}

const ICON = { image: '🖼 Image', audio: '🔊 Audio', video: '🎬 Video', file: '📎 File' } as const;

/** Text and attachments of tool content. */
export function contentOf(parts: readonly ContentPart[]): { text: string; files: string[] } {
  const text = parts.flatMap((p) => (p.type === 'text' ? [p.text] : p.type === 'data' ? [p.text] : [])).join('\n').trim();
  const files = parts.flatMap((p) => (p.type === 'media' ? [`${ICON[p.kind]}: ${p.filename ?? p.mediaId} (${p.mime}${p.size !== undefined ? `, ${p.size} bytes` : ''})`] : []));
  return { text, files };
}

const push = (items: ChatItem[], item: ChatItem): ChatItem[] => {
  const next = [...items, item];
  return next.length > MAX_ITEMS ? next.slice(next.length - MAX_ITEMS) : next;
};

/** Ends the streamed answer, if one is being written. */
const settle = (items: ChatItem[]): ChatItem[] => {
  const last = items.at(-1);
  return last?.k === 'assistant' && last.streaming ? [...items.slice(0, -1), { k: 'assistant', text: last.text }] : items;
};

/** Whether this turn already streamed its answer, so the final text is not shown twice (CH-070). */
const streamedThisTurn = (items: ChatItem[]): boolean => {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it?.k === 'user') return false;
    if (it?.k === 'assistant' && it.streaming) return true;
  }
  return false;
};

/** Applies one engine event of the active conversation (CLI-206 / CH-070). */
export function applyEvent(state: ChatState, e: EngineEvent): ChatState {
  const { items, status } = state;
  switch (e.type) {
    case 'text.delta': {
      if (!e.payload.text) return state;
      const last = items.at(-1);
      if (last?.k === 'assistant' && last.streaming) return { ...state, items: [...items.slice(0, -1), { ...last, text: last.text + e.payload.text }] };
      return { items: push(items, { k: 'assistant', text: e.payload.text, streaming: true }), status: { ...status, running: true } };
    }
    case 'tool.call':
      return { items: push(settle(items), { k: 'tool_call', name: e.payload.name, preview: preview(e.payload.args) }), status: { ...status, running: true } };
    case 'tool.result': {
      if (e.payload.status === 'pending') return state;
      const c = contentOf(e.payload.content);
      return { ...state, items: push(settle(items), { k: 'tool_result', name: e.payload.name, ok: e.payload.status === 'ok', text: clip(c.text), files: c.files }) };
    }
    case 'tool.resumed': {
      const c = contentOf(e.payload.content);
      return { ...state, items: push(settle(items), { k: 'tool_result', name: e.payload.name, ok: e.payload.status === 'ok', text: clip(c.text || (e.payload.status === 'ok' ? `${e.payload.name} finished` : `${e.payload.name} did not run`)), files: c.files }) };
    }
    case 'tool.pending':
      return e.payload.kind === 'approval' ? state : { ...state, items: push(settle(items), { k: 'system', text: `[${e.payload.name} is working in the background (${e.payload.kind}); its result arrives later]` }) };
    case 'approval.requested':
      // The short id is enough to answer with; the summary says in one line what will run.
      return {
        items: push(settle(items), { k: 'approval', id: e.payload.shortId ?? e.payload.approvalId, tool: e.payload.tool, preview: preview(e.payload.preview, 600), ...(e.payload.risk ? { risk: e.payload.risk } : {}), ...(e.payload.connect ? { connect: e.payload.connect.title } : {}) }),
        status: { ...status, running: false },
      };
    case 'approval.resolved':
      return { ...state, items: push(items, { k: 'system', text: `[approval ${e.payload.approvalId}: ${e.payload.decision.replace('_', ' ')}${e.payload.by ? ` by ${e.payload.by}` : ''}]` }) };
    case 'turn.started':
      return { ...state, status: { ...status, running: true } };
    case 'model.call': {
      const u = e.payload.usage;
      if (!u) return state;
      const prev = status.usage[e.payload.model] ?? { in: 0, out: 0 };
      return { ...state, status: { ...status, tokens: status.tokens + u.inputTokens + u.outputTokens, usage: { ...status.usage, [e.payload.model]: { in: prev.in + u.inputTokens, out: prev.out + u.outputTokens } } } };
    }
    case 'turn.completed': {
      const streamed = streamedThisTurn(items);
      let next = settle(items);
      if (!streamed && e.payload.text.trim()) next = push(next, { k: 'assistant', text: e.payload.text });
      return { items: next, status: { ...status, running: e.payload.suspended, turns: status.turns + 1 } };
    }
    case 'turn.failed':
      return { items: push(settle(items), { k: 'error', text: e.payload.message }), status: { ...status, running: false } };
    case 'turn.cancelled':
      return { items: push(settle(items), { k: 'system', text: '[stopped]' }), status: { ...status, running: false } };
    case 'turn.retry':
      return { ...state, items: push(items, { k: 'system', text: e.payload.kind === 'fallback' ? `[switching model: ${e.payload.detail ?? ''}]` : `[retrying after ${e.payload.kind}…]` }) };
    case 'compaction.completed':
      return { ...state, items: push(items, { k: 'system', text: `[context compacted ~${Math.round(e.payload.tokensBefore)} → ~${Math.round(e.payload.tokensAfter)} tokens${e.payload.trigger ? ` (${e.payload.trigger})` : ''}]` }) };
    case 'compaction.failed':
      return { ...state, items: push(items, { k: 'system', text: `[context compaction failed: ${e.payload.error}]` }) };
    case 'compaction.skipped':
      return e.payload.trigger === 'auto' ? state : { ...state, items: push(items, { k: 'system', text: `[context compaction skipped: ${e.payload.reason}]` }) };
    case 'session.model_changed':
      return { items: push(items, { k: 'info', tone: 'ok', text: e.payload.modelId ? `✓ This conversation now uses model ${e.payload.modelId}.` : '✓ This conversation uses the agent\'s own model again.' }), status: { ...status, modelOverride: e.payload.modelId } };
    case 'session.state':
      return { ...state, status: { ...status, running: e.payload.state === 'running' } };
    case 'subagent.started':
      return { ...state, items: push(items, { k: 'system', text: `[sub-agent ${e.payload.name} started: ${preview(e.payload.task, 120)}]` }) };
    case 'subagent.finished':
      return { ...state, items: push(items, { k: 'system', text: `[sub-agent ${e.payload.name} ${e.payload.ok ? 'finished' : 'failed'} after ${e.payload.steps} step(s)]` }) };
    case 'mcp.sign_in':
      return { ...state, items: push(items, { k: 'info', tone: 'warn', text: `MCP server ${e.payload.client} needs you to sign in: ${e.payload.url}` }) };
    default:
      return state;
  }
}

/** A stored conversation as chat items, for switching to it (CLI-210: people and the agent). */
export function replay(messages: readonly Message[], limit = 100): ChatItem[] {
  const out: ChatItem[] = [];
  for (const m of messages) {
    const text = m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n').trim();
    if (!text) continue;
    if (m.role === 'user') out.push({ k: 'user', text });
    else if (m.role === 'assistant') out.push({ k: 'assistant', text });
  }
  return out.slice(-limit);
}

export const addItem = (state: ChatState, item: ChatItem): ChatState => ({ ...state, items: push(settle(state.items), item) });
