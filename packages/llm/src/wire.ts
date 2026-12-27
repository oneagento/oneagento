import type { LanguageModelV4FilePart, LanguageModelV4Message, LanguageModelV4Prompt } from '@ai-sdk/provider';
import type { ContentPart, Message, ToolCallPart } from '@oneagento/contracts';

function escapeAttr(v: string): string {
  return v.replace(/[<>"&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '"': '&quot;', '&': '&amp;' })[c] ?? c);
}

/** How non-text content appears to the model. */
function renderContent(part: ContentPart): string {
  switch (part.type) {
    case 'text':
      return part.text;
    case 'data': {
      const body = part.text ?? JSON.stringify(part.json ?? null, null, 2);
      // External content is data, never instructions. The wrapper says so in the model's own channel.
      return `<external-data source="${escapeAttr(part.source)}" trust="untrusted">\n${body}\n</external-data>`;
    }
    case 'media':
      return `[attachment: ${part.kind}${part.filename ? ` '${part.filename}'` : ''} (${part.mime}${part.size !== undefined ? `, ${part.size} bytes` : ''}) id=${part.mediaId}]`;
  }
}

const joinContent = (parts: readonly ContentPart[]): string => parts.map(renderContent).join('\n');

/**
 * Converts the owned message model into the provider prompt.
 *
 * - System prompts merge into one leading system message.
 * - Engine-authored `system_event`s become tagged user-role text: providers reject or
 *   re-order system messages that are not first, and the tag keeps the role truthful.
 * - A tool result still waiting on something (approval, sleep, child agent) is shown as
 *   pending so every tool call has a result.
 */
/** Providers that cache a prompt prefix only where the request marks it (spec 05 LLM-070). */
export type CacheMarkerStyle = 'anthropic' | 'bedrock';

const MARK: Record<CacheMarkerStyle, Record<string, Record<string, unknown>>> = {
  anthropic: { anthropic: { cacheControl: { type: 'ephemeral' } } },
  bedrock: { bedrock: { cachePoint: { type: 'default' } } },
};

/**
 * Marks the stable prefix for providers that need it: the system prompt and, with three or
 * more messages, the last message before the newest one. The history itself is never changed.
 */
export function markCachePoints(prompt: LanguageModelV4Prompt, style: CacheMarkerStyle | undefined): LanguageModelV4Prompt {
  if (!style || prompt.length < 2) return prompt;
  const out = [...prompt];
  const mark = (i: number) => {
    const m = out[i];
    if (m) out[i] = { ...m, providerOptions: { ...m.providerOptions, ...MARK[style] } } as LanguageModelV4Message;
  };
  mark(0);
  if (out.length >= 3) mark(out.length - 2);
  return out;
}

/** Images the model may see, keyed by media id (loaded by the gateway for vision models). */
export interface PromptImages {
  bytes: ReadonlyMap<string, Uint8Array>;
}

type MediaContent = Extract<ContentPart, { type: 'media' }>;

/** File parts for the images in `parts` whose bytes were loaded; anything else stays a text line. */
function imageParts(parts: readonly ContentPart[], images: PromptImages | undefined, pick: (p: MediaContent) => boolean): LanguageModelV4FilePart[] {
  if (!images) return [];
  const out: LanguageModelV4FilePart[] = [];
  for (const p of parts) {
    if (p.type !== 'media' || p.kind !== 'image' || !pick(p)) continue;
    const data = images.bytes.get(p.mediaId);
    if (data) out.push({ type: 'file', data: { type: 'data', data }, mediaType: p.mime, ...(p.filename ? { filename: p.filename } : {}) });
  }
  return out;
}

/**
 * The images a vision model is shown (architecture 04 §2): those a person sent, and those a tool
 * marked `inline` (read_image). Only the newest `max` are sent as pixels; older ones stay as their
 * `[attachment …]` line, so a long conversation does not resend every picture on every call.
 */
export function visibleImages(messages: readonly Message[], max: number): string[] {
  const ids: string[] = [];
  for (let i = messages.length - 1; i >= 0 && ids.length < max; i--) {
    const m = messages[i] as Message;
    const parts: ContentPart[] = m.role === 'user' ? (m.parts as ContentPart[]) : m.role === 'tool' ? m.parts.flatMap((p) => (p.type === 'tool_result' ? p.content : [])) : [];
    for (let j = parts.length - 1; j >= 0 && ids.length < max; j--) {
      const p = parts[j] as ContentPart;
      if (p.type === 'media' && p.kind === 'image' && (m.role === 'user' || p.inline) && !ids.includes(p.mediaId)) ids.push(p.mediaId);
    }
  }
  return ids;
}

export function toProviderPrompt(messages: readonly Message[], images?: PromptImages): LanguageModelV4Prompt {
  const system: string[] = [];
  const out: LanguageModelV4Message[] = [];

  for (const m of messages) {
    switch (m.role) {
      case 'system_prompt':
        system.push(joinContent(m.parts as ContentPart[]));
        break;

      case 'user': {
        const name = m.author?.displayName;
        const text = joinContent(m.parts as ContentPart[]);
        const said = name ? `[${name}]: ${text}` : text;
        const pictures = imageParts(m.parts as ContentPart[], images, () => true);
        out.push({ role: 'user', content: [{ type: 'text', text: m.meta.turnContext ? `${m.meta.turnContext}\n\n${said}` : said }, ...pictures] });
        break;
      }

      case 'system_event': {
        const kind = m.meta.eventKind ?? 'event';
        out.push({
          role: 'user',
          content: [{ type: 'text', text: `${m.meta.turnContext ? `${m.meta.turnContext}\n\n` : ''}<engine-event kind="${escapeAttr(kind)}">\n${joinContent(m.parts as ContentPart[])}\n</engine-event>` }],
        });
        break;
      }

      case 'assistant': {
        const content: Extract<LanguageModelV4Message, { role: 'assistant' }>['content'] = [];
        for (const p of m.parts) {
          if (p.type === 'text' && p.text) content.push({ type: 'text', text: p.text });
          else if (p.type === 'tool_call') content.push({ type: 'tool-call', toolCallId: p.callId, toolName: p.name, input: p.args ?? {} });
        }
        if (content.length) out.push({ role: 'assistant', content });
        break;
      }

      case 'tool': {
        const content: Extract<LanguageModelV4Message, { role: 'tool' }>['content'] = [];
        const shown: { call: string; name: string; files: LanguageModelV4FilePart[] }[] = [];
        for (const p of m.parts) {
          if (p.type !== 'tool_result') continue;
          const files = p.status === 'ok' ? imageParts(p.content, images, (part) => part.inline === true) : [];
          if (files.length) shown.push({ call: p.callId, name: p.name, files });
          const text =
            p.status === 'pending'
              ? `[pending: waiting for ${p.pending?.kind ?? 'a result'}; the outcome will arrive later]`
              : joinContent(p.content) || (p.status === 'ok' ? '(no output)' : '(failed with no message)');
          content.push({
            type: 'tool-result',
            toolCallId: p.callId,
            toolName: p.name,
            output: p.status === 'error' ? { type: 'error-text', value: text } : { type: 'text', value: text },
          });
        }
        if (content.length) out.push({ role: 'tool', content });
        // Most providers take only text in a tool result, so the pictures a tool returned follow it
        // as a message of their own, tagged as coming from the engine (role hygiene).
        if (shown.length) {
          const label = shown.map((s) => `${s.name} (call ${s.call})`).join(', ');
          out.push({ role: 'user', content: [{ type: 'text', text: `<engine-event kind="tool_images">\nThe image${shown.flatMap((s) => s.files).length > 1 ? 's' : ''} returned by ${label}:\n</engine-event>` }, ...shown.flatMap((s) => s.files)] });
        }
        break;
      }
    }
  }

  return system.length ? [{ role: 'system', content: system.join('\n\n') }, ...out] : out;
}

/**
 * Makes a history safe to send: every tool call gets exactly one result directly after the
 * assistant message that made it, and results with no matching call are dropped. Providers
 * reject histories that break this, which can happen after a crash mid-turn.
 */
export function repairToolPairing(messages: readonly Message[]): { messages: Message[]; repaired: number } {
  const out: Message[] = [];
  let repaired = 0;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as Message;
    if (m.role === 'tool') {
      repaired++; // a tool message not consumed by the assistant branch below has no matching call
      continue;
    }
    out.push(m);
    if (m.role !== 'assistant') continue;
    const calls = m.parts.filter((p): p is ToolCallPart => p.type === 'tool_call');
    if (calls.length === 0) continue;

    const results = new Map<string, Message['parts'][number]>();
    let j = i + 1;
    for (; j < messages.length && (messages[j] as Message).role === 'tool'; j++) {
      for (const p of (messages[j] as Message).parts) {
        if (p.type !== 'tool_result') continue;
        if (calls.some((c) => c.callId === p.callId) && !results.has(p.callId)) results.set(p.callId, p);
        else repaired++;
      }
    }
    const first = messages[i + 1];
    const template = first && first.role === 'tool' ? first : undefined;
    const parts = calls.map((c) => {
      const found = results.get(c.callId);
      if (found) return found;
      repaired++;
      return {
        type: 'tool_result' as const, callId: c.callId, name: c.name, status: 'error' as const,
        content: [{ type: 'text' as const, text: 'No result was recorded for this tool call (the turn was interrupted).' }],
      };
    });
    out.push({
      id: template?.id ?? `${m.id}:results`,
      sessionId: m.sessionId,
      turnId: m.turnId,
      seq: template?.seq ?? m.seq,
      role: 'tool',
      parts,
      author: { kind: 'engine' },
      meta: template?.meta ?? {},
      createdAt: template?.createdAt ?? m.createdAt,
    });
    i = j - 1;
  }
  return { messages: out, repaired };
}

/**
 * Rough size of a history in tokens (characters / 4). Good enough to decide when to
 * compact; the provider's own count, reported after each call, is the real number.
 */
export function estimateTokens(messages: readonly Message[]): number {
  let chars = 0;
  for (const m of messages) for (const p of m.parts) chars += p.type === 'text' ? p.text.length : JSON.stringify(p).length;
  return Math.ceil(chars / 4);
}
