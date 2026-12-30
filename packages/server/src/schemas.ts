import { z } from 'zod';
import { ConfigImpact, EVENT_TYPES, MediaPart, PatchResult, MemoryMode, Message, PrincipalKind, Session, TrustLevel } from '@oneagento/contracts';

// Answer shapes shared by several routes, for the API document (see openapi.ts). They list
// the fields a client may rely on; an answer may carry more.

export const ComponentReport = z.object({
  component: z.string(),
  status: z.enum(['ok', 'notice', 'degraded', 'failed', 'disabled']),
  summary: z.string(),
  detail: z.string().optional(),
  fix: z.object({ kind: z.string(), path: z.string().optional(), hint: z.string() }).optional(),
  critical: z.boolean().optional(),
  updatedAt: z.number().int(),
}).meta({ id: 'ComponentReport' });

export const Health = z.object({
  status: z.literal('ok').describe('The process answers. How well it is doing is `health`.'),
  health: z.enum(['ok', 'degraded', 'failed']),
  ready: z.boolean(),
  engine: z.enum(['active', 'standalone']),
  version: z.string().optional().describe('The server release (as `agento version`). Only for callers with `diagnostics:read`.'),
  warnings: z.array(z.object({ component: z.string(), level: z.enum(['warning', 'error']), message: z.string(), since: z.string() })).optional().describe('Only for callers with `diagnostics:read`.'),
  components: z.array(ComponentReport).optional().describe('Only for callers with `diagnostics:read`.'),
});

export const Me = z.object({
  id: z.string(), kind: PrincipalKind, userId: z.string(), role: z.string(), scopes: z.array(z.string()),
  trust: TrustLevel, agentPin: z.string().nullable(), memoryMode: MemoryMode,
});

export const Receipt = z.object({
  sessionId: z.string(), messageId: z.string(), duplicate: z.boolean().describe('This delivery repeated an earlier one and was ignored.'), created: z.boolean().describe('A new conversation was started.'),
}).describe('Without `wait`: the message is stored and will be answered (HTTP 202).');

export const Reply = z.object({
  sessionId: z.string(), status: z.enum(['ok', 'error', 'cancelled', 'suspended']), text: z.string().describe("The agent's final text, or the failure message."),
  files: z.array(z.object({ mediaId: z.string(), filename: z.string(), mime: z.string(), size: z.number().int().optional() })).optional()
    .describe('Files the reply carries for the person (e.g. generated images), as also sent in its tool.result events.'),
}).describe('With `wait: true`: the answer (HTTP 200). `suspended` means a tool is waiting for approval.');

export const SessionView = Session.extend({ busy: z.boolean().optional().describe('A turn is running.') });

export const Messages = z.object({ messages: z.array(Message) });

/** Every event has this envelope; `payload` depends on `type` (see `@oneagento/contracts` event.ts). */
export const EventEnvelope = z.object({
  v: z.number().int(), id: z.string(), seq: z.number().int(), sessionId: z.string(), ts: z.number().int(), type: z.enum(EVENT_TYPES as [string, ...string[]]),
  turnId: z.string().optional(), payload: z.unknown(),
});

export const Approval = z.object({
  approvalId: z.string(), sessionId: z.string(), tool: z.string(), preview: z.unknown(), createdAt: z.number().int(), expiresAt: z.number().int().nullable(),
  own: z.boolean().optional().describe('The tool acts with an account of yours; nobody else can answer.'),
  connect: z.object({ service: z.string(), title: z.string() }).optional().describe('You have to connect this account first (POST /api/v2/connections/{service}); that also allows the call.'),
});

export const ConfigIssue = z.object({ severity: z.enum(['error', 'warning', 'info']), path: z.string().optional(), message: z.string(), source: z.string().optional(), line: z.number().int().optional(), column: z.number().int().optional(), fix: z.string().optional().describe('What to do about it, in one line.'), rule: z.string().optional().describe('Set on cross-reference findings.') });

export const ConfigView = z.object({
  version: z.number().int(), values: z.record(z.string(), z.unknown()).describe('Literal secrets show as ***; ${secret:NAME} references are shown as they are.'),
  profiles: z.array(z.string()), locks: z.array(z.string()), issues: z.array(ConfigIssue),
});

export const Explanation = z.object({
  path: z.string(), value: z.unknown(), layer: z.string().describe('Which layer set the effective value.'), locked: z.boolean(),
  impact: ConfigImpact, mutableBy: z.string(), secret: z.boolean().optional(), security: z.boolean().optional(), description: z.string().optional(),
  pendingRestart: z.unknown().optional().describe('Value that applies after a restart.'),
});

export { PatchResult };

export const ApiKey = z.object({
  keyId: z.string(), name: z.string(), role: z.string(), origins: z.array(z.string()), trustedUser: z.boolean(),
  createdAt: z.number().int(), lastUsedAt: z.number().int().nullable(), revokedAt: z.number().int().nullable(),
});

/** Optional paging of a newest-first list: pass the previous answer's `nextCursor`. */
export const Cursor = z.string().max(200).optional().describe('`nextCursor` of the previous page; leave out for the first.');
export const NextCursor = z.string().nullable().describe('Pass as `cursor` for the next page; null on the last one.');

export const SecurityEvent = z.object({ id: z.number().int(), ts: z.number().int(), kind: z.string(), principalId: z.string().nullable(), detail: z.record(z.string(), z.unknown()) });

export const VisitorToken = z.object({ token: z.string(), visitorId: z.string(), expiresAt: z.number().int() });

export const ToolInfo = z.object({
  name: z.string(), description: z.string(), group: z.string(), source: z.string(), modes: z.array(z.string()), criticality: z.string(), permission: z.string(),
}).loose();

export const SessionTool = ToolInfo.extend({ enabled: z.boolean() });

export const LogRecord = z.object({ level: z.enum(['debug', 'info', 'warn', 'error']), msg: z.string(), time: z.number() }).loose();

export const LogFile = z.object({ name: z.string(), size_bytes: z.number().int(), modified_ts: z.number() });

export const Device = z.object({
  deviceId: z.string(), deviceName: z.string(), createdAt: z.number().int(), lastSeenAt: z.number().int().nullable(), revokedAt: z.number().int().nullable(), isAdmin: z.boolean(), userId: z.string().nullable(),
});

export const MediaView = MediaPart.extend({
  sessionId: z.string().nullable(), turnId: z.string().nullable(), direction: z.string(), createdAt: z.number().int(),
  url: z.string().describe('Signed link that works without signing in until it expires (media.link_ttl_seconds).'),
});

/** Shapes that appear once under `components/schemas` in the API document. */
export const SHARED_SCHEMAS: Record<string, z.ZodType> = {
  Message, Session, SessionView, Receipt, Reply, EventEnvelope, Approval, ComponentReport, ConfigIssue, PatchResult, ApiKey, SecurityEvent,
  ToolInfo, SessionTool, LogRecord, LogFile, Device, MediaView,
};
