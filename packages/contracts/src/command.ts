import { z } from 'zod';
import { ContentPart, TrustLevel, Usage } from './message.ts';
import { Principal } from './principal.ts';
import { ToolSelector } from './tool.ts';

/** What every surface hands to Ingress. A Principal is mandatory. */
export const InboundEnvelope = z.object({
  surface: z.string().min(1),
  connectionId: z.string().optional(),
  principal: Principal,
  target: z
    .object({
      sessionId: z.string().optional(),
      agent: z.string().optional(),
      newSession: z.boolean().optional(),
      platformRef: z.string().optional(),
    })
    .default({}),
  content: z.array(ContentPart).min(1),
  /** Who is speaking, when the caller is not a person (another agent over MCP or A2A). Shown to the model as `[name]: …`. */
  author: z.object({ kind: z.enum(['human', 'agent']).default('human'), displayName: z.string().min(1).max(100).optional() }).optional(),
  idempotencyKey: z.string().optional(),
  trust: TrustLevel.optional(),
});
export type InboundEnvelope = z.infer<typeof InboundEnvelope>;

const ToolOutcome = z.object({ status: z.enum(['ok', 'error']), content: z.array(ContentPart) });

/** Every input to a session is one of these, processed in order by the session actor. */
export const SessionCommand = z.discriminatedUnion('t', [
  z.object({ t: z.literal('user_message'), messageId: z.string(), envelope: InboundEnvelope }),
  z.object({ t: z.literal('system_event'), kind: z.string(), content: z.array(ContentPart), trust: TrustLevel }),
  /** `principal`: who the run acts as (the schedule's creator, with their role's rules); absent = the engine for the session's owner. */
  z.object({ t: z.literal('trigger_fire'), jobId: z.string(), source: z.string(), content: z.array(ContentPart), trust: TrustLevel, principal: Principal.optional() }),
  /** `usage`: tokens spent producing the result (a sub-agent's job), charged to the parent's next turn (spec 04 D-08). */
  z.object({ t: z.literal('tool_resume'), callId: z.string(), outcome: ToolOutcome, usage: Usage.optional() }),
  z.object({ t: z.literal('approval_resolved'), approvalId: z.string(), decision: z.enum(['approve_once', 'approve_session', 'deny', 'expired']), by: z.string().optional(), note: z.string().max(4000).optional() }),
  z.object({ t: z.literal('cancel'), reason: z.string().optional() }),
  z.object({ t: z.literal('set_model'), modelId: z.string().nullable() }),
  z.object({ t: z.literal('set_tools'), selector: ToolSelector }),
  /** Switches the session to another agent from its next turn (escalation, operator change). */
  z.object({ t: z.literal('set_agent'), agent: z.string().min(1), reason: z.enum(['escalation', 'de_escalation', 'operator']) }),
  /** `principal`: who asked; their memory rules apply to what the summary leaves in memory. */
  z.object({ t: z.literal('compact'), instructions: z.string().optional(), principal: Principal.optional() }),
  z.object({ t: z.literal('close'), reason: z.string().optional() }),
]);
export type SessionCommand = z.infer<typeof SessionCommand>;

/** RFC 9457 problem details, the one error shape for HTTP and WebSocket. */
export const Problem = z.object({
  type: z.string().default('about:blank'),
  title: z.string(),
  status: z.number().int(),
  detail: z.string().optional(),
  code: z.string().optional(),
  errors: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});
export type Problem = z.infer<typeof Problem>;

export const ConfigImpact = z.enum(['live', 'next_turn', 'new_session', 'restart']);
export type ConfigImpact = z.infer<typeof ConfigImpact>;

export const PatchResult = z.object({
  applied: z.array(z.object({ path: z.string(), impact: ConfigImpact })),
  rejected: z.array(z.object({ path: z.string(), reason: z.string() })),
  impact: ConfigImpact,
  pendingRestart: z.array(z.string()),
});
export type PatchResult = z.infer<typeof PatchResult>;
