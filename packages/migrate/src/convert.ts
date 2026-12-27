import type { ContentPart, Message, Part, Role, ToolCallPart } from '@oneagento/contracts';

/**
 * Python AgentO message rows → Node messages (ADR 0028 decision 3). Pure: media found in tool
 * results is handed to the caller's `storeFile`, which answers with the Node media part.
 */

/** A row of Python's `engine.db` `messages`, as read. */
export interface PyMessageRow {
  id: number;
  msg_id: string;
  session_id: string;
  role: string;
  content: string;
  metadata_json: string | null;
  created_at: string;
  turn_id: string | null;
  lc_json: string | null;
}

/** LangChain's `messages_to_dict` envelope. */
export interface Envelope {
  type: string;
  data: Record<string, unknown>;
}

/** A file inside a ToolMessage `artifact` (Python's media tools). */
export interface PyArtifact {
  data: Buffer;
  mime: string;
  filename: string;
  kind: string;
}

export type StoreFile = (file: PyArtifact) => Promise<Extract<ContentPart, { type: 'media' }>>;

export type ImportedMessage = Pick<Message, 'role' | 'parts' | 'meta' | 'createdAt'> & { id: string; turnId?: string; author?: Message['author'] };

/** Python's `isoformat()` (aware or naive = UTC) or the scheduler's `…Z`, as epoch ms. */
export function isoToMs(value: string | null | undefined, fallback = 0): number {
  if (!value) return fallback;
  const v = value.trim();
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(v) ? v : `${v}Z`;
  const ms = Date.parse(zoned.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : fallback;
}

export function parseEnvelope(raw: string | null | undefined): Envelope | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === 'object' && typeof (v as Envelope).type === 'string' && (v as Envelope).data && typeof (v as Envelope).data === 'object') return v as Envelope;
  } catch {
    // a broken envelope falls back to the content column
  }
  return undefined;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** The text of LangChain content: a string, or the `text` of its text blocks (tool_use, images and thinking are not text). */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (typeof b === 'string' ? b : obj(b).type === 'text' ? (str(obj(b).text) ?? '') : ''))
    .filter((t) => t !== '')
    .join('\n');
}

const TURN_CONTEXT = /^\s*(<turn_context>[\s\S]*?<\/turn_context>)\s*/;

/** Splits Python's `<turn_context>…</turn_context>\n\n<text>` into the block and the text. */
export function splitTurnContext(text: string): { turnContext?: string; text: string } {
  const m = TURN_CONTEXT.exec(text);
  return m ? { turnContext: m[1] as string, text: text.slice(m[0].length) } : { text };
}

const SUMMARY_PREFIX = '[Session summary] ';

/** True for a compaction summary: role `summary`, the event kind, or the legacy AIMessage form. */
export function isSummary(row: Pick<PyMessageRow, 'role' | 'content'>, env: Envelope | undefined): boolean {
  if (row.role === 'summary') return true;
  if (str(obj(env?.data.additional_kwargs).agento_event_kind) === 'summary') return true;
  return env?.type === 'ai' && contentText(env.data.content).startsWith(SUMMARY_PREFIX);
}

/** Python event kinds → Node's (`context_overflow` is Node's `error_note`). */
const EVENT_KIND: Record<string, string> = { context_overflow: 'error_note' };

function modelMeta(data: Record<string, unknown>): Message['meta'] {
  const rm = obj(data.response_metadata);
  const usage = obj(data.usage_metadata);
  const id = str(rm.model_name) ?? str(rm.model) ?? str(rm.model_id);
  const meta: Message['meta'] = {};
  if (id) {
    const providerMessageId = str(rm.provider_message_id) ?? str(rm.id);
    meta.model = { id, provider: str(rm.model_provider) ?? str(rm.provider) ?? 'unknown', ...(providerMessageId ? { providerMessageId } : {}) };
  }
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  if (input !== undefined || output !== undefined) {
    const cached = num(obj(usage.input_token_details).cache_read);
    meta.usage = { inputTokens: Math.max(0, Math.round(input ?? 0)), outputTokens: Math.max(0, Math.round(output ?? 0)), ...(cached ? { cachedInputTokens: Math.round(cached) } : {}) };
  }
  return meta;
}

function toolCalls(data: Record<string, unknown>): ToolCallPart[] {
  const calls = Array.isArray(data.tool_calls) ? data.tool_calls : [];
  const out: ToolCallPart[] = [];
  calls.forEach((c, i) => {
    const call = obj(c);
    const name = str(call.name);
    if (!name) return;
    out.push({ type: 'tool_call', callId: str(call.id) || `call_${i}`, name, args: call.args ?? {} });
  });
  return out;
}

const MIME_KIND = (mime: string): string => (mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : 'file');

/** The files of a ToolMessage `artifact` (`[{base64_data, mime_type, file_name, kind}]`). */
export function artifactFiles(artifact: unknown): PyArtifact[] {
  if (!Array.isArray(artifact)) return [];
  const out: PyArtifact[] = [];
  artifact.forEach((a, i) => {
    const x = obj(a);
    const b64 = str(x.base64_data);
    if (!b64) return;
    const mime = str(x.mime_type) || 'application/octet-stream';
    out.push({ data: Buffer.from(b64, 'base64'), mime, filename: str(x.file_name) || `file-${i + 1}`, kind: str(x.kind) || MIME_KIND(mime) });
  });
  return out;
}

const textParts = (text: string): ContentPart[] => (text.trim() ? [{ type: 'text', text }] : []);

function meta(row: PyMessageRow): Record<string, unknown> {
  try {
    return obj(JSON.parse(row.metadata_json ?? '{}'));
  } catch {
    return {};
  }
}

/** A conversation's rows (Python order) → Node messages, in the same order. */
export async function convertMessages(rows: readonly PyMessageRow[], storeFile: StoreFile): Promise<{ messages: ImportedMessage[]; skipped: number }> {
  const messages: ImportedMessage[] = [];
  let skipped = 0;
  // Python wrote a reply that calls tools twice: a `tool_call` row (the whole AIMessage), then at
  // once an `ai` row with its text only (no lc_json, `content` may hold Python repr). The second is
  // folded into the first.
  let previous: { row: PyMessageRow; message: ImportedMessage } | undefined;
  // Calls still waiting for a result. Older Python data stored a tool result without its call id
  // (only `tool_name` in metadata), straight after the call: such a result answers the newest
  // open call, preferring one of the same tool.
  const open: { callId: string; name: string }[] = [];
  for (const row of rows) {
    const env = parseEnvelope(row.lc_json);
    const createdAt = isoToMs(row.created_at);
    const base = { id: row.msg_id, createdAt, ...(row.turn_id ? { turnId: row.turn_id } : {}) };
    const data = env?.data ?? {};
    const prev = previous;
    previous = undefined;
    const push = (m: ImportedMessage) => {
      messages.push(m);
      previous = { row, message: m };
      for (const p of m.parts) if (p.type === 'tool_call') open.push({ callId: p.callId, name: p.name });
    };
    if (isSummary(row, env)) {
      const text = env ? contentText(data.content) : row.content;
      const parts: Part[] = [{ type: 'text', text: text || row.content }];
      const extra = meta(row).extra_lc_json;
      if (Array.isArray(extra)) {
        for (const e of extra) {
          const snap = contentText(parseEnvelope(str(e))?.data.content);
          if (snap.trim()) parts.push({ type: 'text', text: snap });
        }
      }
      push({ ...base, role: 'system_event', parts, author: { kind: 'engine' }, meta: { eventKind: 'summary' } });
      continue;
    }
    if (row.role === 'human' || env?.type === 'human') {
      const raw = env ? contentText(data.content) : row.content;
      const { turnContext, text } = splitTurnContext(raw);
      push({ ...base, role: 'user', parts: [{ type: 'text', text: text || row.content }], author: { kind: 'human' }, meta: turnContext ? { turnContext } : {} });
      continue;
    }
    if (!env && row.role === 'ai' && prev?.row.role === 'tool_call' && prev.row.turn_id === row.turn_id) {
      // The text of the reply just stored. With lc_json that message has it already; an archive copy
      // (no lc_json on either row) gets it here.
      if (!prev.message.parts.some((p) => p.type === 'text') && row.content.trim()) prev.message.parts.unshift({ type: 'text', text: row.content });
      skipped++;
      continue;
    }
    if (env?.type === 'ai' || (!env && (row.role === 'ai' || row.role === 'tool_call'))) {
      if (!env && row.role === 'tool_call') {
        let calls: ToolCallPart[] = [];
        try {
          calls = toolCalls({ tool_calls: JSON.parse(row.content) as unknown });
        } catch {
          // not JSON: kept as text below
        }
        if (calls.length) {
          push({ ...base, role: 'assistant', parts: calls, author: { kind: 'agent' }, meta: {} });
          continue;
        }
      }
      if (!env) {
        if (!row.content.trim()) {
          skipped++;
          continue;
        }
        push({ ...base, role: 'assistant', parts: [{ type: 'text', text: row.content }], author: { kind: 'agent' }, meta: {} });
        continue;
      }
      const text = contentText(data.content);
      const calls = toolCalls(data);
      if (!text.trim() && calls.length === 0) {
        skipped++;
        continue;
      }
      push({ ...base, role: 'assistant', parts: [...(text.trim() ? [{ type: 'text' as const, text }] : []), ...calls], author: { kind: 'agent' }, meta: modelMeta(data) });
      continue;
    }
    if (env?.type === 'tool' || row.role === 'tool_result') {
      const content: ContentPart[] = [...textParts(env ? contentText(data.content) : row.content)];
      for (const f of env ? artifactFiles(data.artifact) : []) content.push(await storeFile(f));
      const named = str(data.name) || str(meta(row).tool_name);
      let callId = str(data.tool_call_id) || str(meta(row).tool_call_id);
      if (!callId) {
        const sameTool = open.findLastIndex((c) => c.name === named);
        const at = sameTool >= 0 ? sameTool : open.length - 1;
        callId = open[at]?.callId ?? `${row.msg_id}:call`;
      }
      const openAt = open.findIndex((c) => c.callId === callId);
      if (openAt >= 0) open.splice(openAt, 1);
      const name = named || 'tool';
      push({ ...base, role: 'tool', parts: [{ type: 'tool_result', callId, name, status: str(data.status) === 'error' ? 'error' : 'ok', content }], author: { kind: 'engine' }, meta: {} });
      continue;
    }
    // System rows: trigger texts, engine events, error notes.
    const kind = str(obj(data.additional_kwargs).agento_event_kind);
    const text = env ? contentText(data.content) : row.content;
    if (!text.trim()) {
      skipped++;
      continue;
    }
    push({ ...base, role: 'system_event', parts: [{ type: 'text', text }], author: { kind: 'engine' }, meta: { eventKind: kind ? (EVENT_KIND[kind] ?? kind) : 'trigger' } });
  }
  return { messages, skipped };
}

/**
 * Where the kept part of a compacted Python conversation starts, when its summary state has no
 * `kept_from_msg_id` (written by older Python versions). Python then keeps the last N content
 * rows before the summary (N = the summary row's `kept_count`, else `keep_recent_messages`),
 * only rows after the previous summary, walking back so the part never starts with a tool
 * result. Returns the msg_id of the first kept row, or undefined when nothing is kept.
 */
export function pythonKeptStart(rows: readonly PyMessageRow[], summaryMsgId: string, keepFallback: number): string | undefined {
  const summaryAt = rows.findIndex((r) => r.msg_id === summaryMsgId);
  const summary = rows[summaryAt];
  if (!summary) return undefined;
  const kept = meta(summary).kept_count;
  const keep = typeof kept === 'number' && Number.isInteger(kept) ? kept : keepFallback;
  const head = rows.slice(0, summaryAt);
  const previousSummary = head.findLastIndex((r) => r.role === 'summary');
  // Content rows (with lc_json) after the previous summary, oldest first.
  const before = head.slice(previousSummary + 1).filter((r) => r.role !== 'summary' && r.lc_json);
  let from = keep > 0 ? Math.max(0, before.length - keep) : before.length;
  while (from > 0 && from < before.length && parseEnvelope(before[from]?.lc_json ?? null)?.type === 'tool') from--;
  return before[from]?.msg_id;
}

/** The roles a converted message may have (for reports). */
export const IMPORTED_ROLES: readonly Role[] = ['user', 'assistant', 'tool', 'system_event'];
