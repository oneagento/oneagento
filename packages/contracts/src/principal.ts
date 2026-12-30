import { z } from 'zod';
import { TrustLevel } from './message.ts';

export const PrincipalKind = z.enum([
  'operator', 'device', 'api_key', 'jwt', 'login', 'visitor', 'channel_user', 'peer_agent', 'a2a_client', 'system', 'local',
]);
export type PrincipalKind = z.infer<typeof PrincipalKind>;

export const MemoryMode = z.enum(['private', 'read_only', 'none']);
export type MemoryMode = z.infer<typeof MemoryMode>;
/** The most restrictive of several memory modes: none < read_only < private. */
export const minMemoryMode = (...modes: MemoryMode[]): MemoryMode => (modes.includes('none') ? 'none' : modes.includes('read_only') ? 'read_only' : 'private');

/** Kinds that are untrusted unless their role explicitly says otherwise. */
export const UNTRUSTED_BY_DEFAULT: ReadonlySet<PrincipalKind> = new Set(['visitor', 'api_key', 'jwt', 'login', 'peer_agent', 'a2a_client']);

export const Principal = z.object({
  id: z.string().min(1),
  kind: PrincipalKind,
  userId: z.string().min(1),
  tenantId: z.string().optional(),
  role: z.string(),
  scopes: z.array(z.string()),
  trust: TrustLevel,
  agentPin: z.string().optional(),
  memoryMode: MemoryMode,
  limits: z
    .object({
      messagesPerMin: z.number().positive().optional(),
      tokensPerDay: z.number().positive().optional(),
    })
    .default({}),
  attributes: z.record(z.string(), z.string()).default({}),
});
export type Principal = z.infer<typeof Principal>;

/** A held scope grants itself and anything under it: `config:write` grants `config:write:models`; `*` grants everything. */
export function hasScope(principal: Pick<Principal, 'scopes'>, needed: string): boolean {
  return principal.scopes.some((s) => s === '*' || s === needed || needed.startsWith(s.endsWith(':*') ? s.slice(0, -1) : `${s}:`));
}
