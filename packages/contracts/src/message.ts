import { z } from 'zod';

export const TrustLevel = z.enum(['trusted', 'untrusted']);
export type TrustLevel = z.infer<typeof TrustLevel>;

export const MediaKind = z.enum(['image', 'audio', 'video', 'file']);
export type MediaKind = z.infer<typeof MediaKind>;

export const PendingKind = z.enum(['approval', 'sleep', 'child', 'bg_command', 'provider_job', 'question']);
export type PendingKind = z.infer<typeof PendingKind>;

export const TextPart = z.object({ type: z.literal('text'), text: z.string() });
export const MediaPart = z.object({
  type: z.literal('media'),
  mediaId: z.string().min(1),
  mime: z.string().min(1),
  kind: MediaKind,
  filename: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  /** true = the model must see the bytes (vision); false = reference only. */
  inline: z.boolean().optional(),
  /** false = for the model only (read_image): chats do not send it to the person. Default: sent. */
  deliver: z.boolean().optional(),
});
/** External content that is data, never instructions (webhook body, peer message, fetched page). */
export const DataPart = z.object({
  type: z.literal('data'),
  source: z.string().min(1),
  trust: z.literal('untrusted'),
  text: z.string().optional(),
  json: z.unknown().optional(),
});
export const ToolCallPart = z.object({
  type: z.literal('tool_call'),
  callId: z.string().min(1),
  name: z.string().min(1),
  args: z.unknown(),
});
export const ContentPart = z.discriminatedUnion('type', [TextPart, MediaPart, DataPart]);

/** Length caps for request bodies: names and ids 200, addresses 2048. */
export const MAX_NAME_CHARS = 200;
export const MAX_ID_CHARS = 200;
export const MAX_URL_CHARS = 2048;
/**
 * ContentPart as a caller sends it (HTTP and WebSocket bodies): every short field is bounded.
 * Text is bounded by `server.body_limit_kb` alone, since it may legitimately be most of a request.
 * Stored and produced parts keep {@link ContentPart}: a fetched page's source address may be longer.
 */
export const ContentPartInput = z.discriminatedUnion('type', [
  TextPart,
  MediaPart.extend({ mediaId: z.string().min(1).max(MAX_ID_CHARS), mime: z.string().min(1).max(MAX_NAME_CHARS), filename: z.string().max(255).optional() }),
  DataPart.extend({ source: z.string().min(1).max(MAX_URL_CHARS) }),
]);
export const ToolResultPart = z.object({
  type: z.literal('tool_result'),
  callId: z.string().min(1),
  name: z.string().min(1),
  status: z.enum(['ok', 'error', 'pending']),
  content: z.array(ContentPart),
  pending: z.object({ kind: PendingKind, ref: z.string() }).optional(),
});

export const Part = z.discriminatedUnion('type', [TextPart, MediaPart, DataPart, ToolCallPart, ToolResultPart]);
export type Part = z.infer<typeof Part>;
export type ContentPart = z.infer<typeof ContentPart>;
export type ToolCallPart = z.infer<typeof ToolCallPart>;
export type ToolResultPart = z.infer<typeof ToolResultPart>;

export const Usage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
});
export type Usage = z.infer<typeof Usage>;

export const Role = z.enum(['system_prompt', 'user', 'assistant', 'tool', 'system_event']);
export type Role = z.infer<typeof Role>;

const PARTS_ALLOWED: Record<Role, ReadonlySet<Part['type']>> = {
  system_prompt: new Set(['text']),
  user: new Set(['text', 'media', 'data']),
  assistant: new Set(['text', 'tool_call']),
  tool: new Set(['tool_result']),
  system_event: new Set(['text', 'data', 'media']),
};

export const Message = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    turnId: z.string().optional(),
    seq: z.number().int().nonnegative(),
    role: Role,
    parts: z.array(Part),
    author: z
      .object({
        kind: z.enum(['human', 'agent', 'engine']),
        principalId: z.string().optional(),
        displayName: z.string().optional(),
      })
      .optional(),
    meta: z
      .object({
        /** Set on system_event messages: summary, recovery, trigger, approval, error_note, … */
        eventKind: z.string().optional(),
        model: z.object({ id: z.string(), provider: z.string(), providerMessageId: z.string().optional() }).optional(),
        usage: Usage.optional(),
        /** On an assistant message: someone stopped the answer here, so it is only the part that had been written. */
        stopped: z.boolean().optional(),
        /** A message hook wrote these words (`replaced`), or refused the answer and the person sees this instead. */
        hook: z.enum(['replaced', 'refused']).optional(),
        trust: TrustLevel.optional(),
        channelId: z.string().optional(),
        /** The `<turn_context>` block (time, surface, recalled memory) sent with this input to the model, not shown to people. */
        turnContext: z.string().optional(),
        /** On a summary (`eventKind: summary`): what it replaced. */
        compaction: z
          .object({
            trigger: z.string(),
            /** How many messages the summary covers in this compaction. */
            compressedCount: z.number().int(),
            /** The last message (seq) it covers. */
            coversThroughSeq: z.number().int(),
            /** Some covered messages held outside (untrusted) content. */
            containsUntrusted: z.boolean().optional(),
          })
          .optional(),
      })
      .default({}),
    createdAt: z.number().int(),
  })
  .superRefine((m, ctx) => {
    const allowed = PARTS_ALLOWED[m.role];
    m.parts.forEach((p, i) => {
      if (!allowed.has(p.type)) {
        ctx.addIssue({ code: 'custom', path: ['parts', i], message: `part '${p.type}' is not allowed in a '${m.role}' message` });
      }
    });
    // Role hygiene: only real people author user messages, only models author assistant messages.
    if (m.role === 'user' && m.author && m.author.kind === 'engine') {
      ctx.addIssue({ code: 'custom', path: ['author'], message: 'engine-authored input must be a system_event, not a user message' });
    }
    if (m.role === 'system_event' && !m.meta.eventKind) {
      ctx.addIssue({ code: 'custom', path: ['meta', 'eventKind'], message: 'system_event requires meta.eventKind' });
    }
  });
export type Message = z.infer<typeof Message>;

export function textOf(parts: readonly Part[]): string {
  return parts
    .filter((p): p is z.infer<typeof TextPart> => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

export function toolCallsOf(message: Pick<Message, 'parts'>): ToolCallPart[] {
  return message.parts.filter((p): p is ToolCallPart => p.type === 'tool_call');
}
