import type { ContentPart, EngineEvent, Part } from '@oneagento/contracts';
import type { RenderIntent } from './types.ts';

export interface RenderOptions {
  /** A line for each tool the agent calls (Python's `🔧 name...`). */
  showToolCalls: boolean;
  /** Bytes of a stored file, for uploads. */
  load: (mediaId: string) => Promise<Uint8Array | undefined>;
}

/** Tools that only manage the conversation itself; a progress line for them is noise. */
const QUIET_TOOLS = new Set(['load_tools', 'summarize_session']);

function preview(value: unknown, max = 800): string {
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function files(parts: readonly (ContentPart | Part)[], load: RenderOptions['load']): RenderIntent[] {
  return parts.flatMap((p): RenderIntent[] =>
    p.type === 'media' && p.deliver !== false ? [{ kind: 'file', mediaId: p.mediaId, media: p.kind, filename: p.filename ?? p.mediaId, mime: p.mime, load: () => load(p.mediaId) }] : [],
  );
}

/**
 * What a chat shows for one engine event (architecture 08 §4: one renderer for every chat
 * channel). Text deltas, state changes and bookkeeping show nothing: a chat gets the answer.
 */
export function render(event: EngineEvent, options: RenderOptions): RenderIntent[] {
  switch (event.type) {
    case 'turn.started':
      return [{ kind: 'typing' }];
    case 'tool.call':
      if (!options.showToolCalls || QUIET_TOOLS.has(event.payload.name)) return [{ kind: 'typing' }];
      return [{ kind: 'progress', text: `🔧 ${event.payload.name}…` }, { kind: 'typing' }];
    case 'tool.result':
    case 'tool.resumed':
      return files(event.payload.content, options.load);
    case 'message.saved': {
      const m = event.payload.message;
      return m.role === 'assistant' ? files(m.parts, options.load) : [];
    }
    case 'turn.completed':
      return event.payload.text.trim() ? [{ kind: 'text', text: event.payload.text }] : [];
    case 'turn.failed':
      return [{ kind: 'error', text: event.payload.message }];
    case 'approval.requested':
      return [{ kind: 'approval', approvalId: event.payload.approvalId, tool: event.payload.tool, preview: preview(event.payload.preview), ...(event.payload.expiresAt !== undefined ? { expiresAt: event.payload.expiresAt } : {}) }];
    default:
      return [];
  }
}

/** Ends a turn's typing indicator. */
export function endsTurn(event: EngineEvent): boolean {
  return event.type === 'turn.completed' || event.type === 'turn.failed' || event.type === 'turn.cancelled';
}

export const DECISION_TEXT: Record<string, string> = {
  approve_once: '✅ Approved once',
  approve_session: '✅ Approved for this conversation',
  deny: '⛔ Denied',
  expired: '⌛ Expired',
};
