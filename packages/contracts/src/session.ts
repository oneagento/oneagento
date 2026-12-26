import { z } from 'zod';
import { SessionState } from './event.ts';
import { SessionKind, ToolSelector } from './tool.ts';

/** A conversation. Persisted data only; runtime objects (actor, tool view) are separate. */
export const Session = z.object({
  id: z.string().min(1),
  ownerUserId: z.string().min(1),
  tenantId: z.string().optional(),
  /** Id of the AgentSpec this session runs. */
  agent: z.string().min(1),
  kind: SessionKind,
  parentId: z.string().optional(),
  visibility: z.enum(['normal', 'private', 'system']),
  state: SessionState,
  /** Model pinned for this session; unset = the agent's position default. */
  modelOverride: z.string().optional(),
  /** Extra tool restriction for this conversation only (operator switches, sub-agent containment). */
  toolSelector: ToolSelector.optional(),
  title: z.string().optional(),
  /** Where the conversation was started (web, api, cli, mcp, telegram, discord, …); per-channel settings key on it. */
  surface: z.string().optional(),
  /** Agents taking part (MCP `agent_name`), in joining order; the prompt lists them (RT-402). */
  participants: z.array(z.string()).optional(),
  createdAt: z.number().int(),
  lastActiveAt: z.number().int(),
});
export type Session = z.infer<typeof Session>;

export const TurnStatus = z.enum(['running', 'ok', 'error', 'cancelled', 'suspended', 'crashed']);
export type TurnStatus = z.infer<typeof TurnStatus>;
