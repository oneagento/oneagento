import { z } from 'zod';
import { meta, secretRef } from '@oneagento/config';
import type { ConfigService, SchemaRegistry } from '@oneagento/config';

const Skill = z.object({
  id: z.string().min(1).default('general').meta(meta({ description: 'Id of the skill.' })),
  name: z.string().min(1).default('General Assistant').meta(meta({ description: 'What it is called.' })),
  description: z.string().default('').meta(meta({ description: 'Empty = the agent\'s description.' })),
  tags: z.array(z.string()).default([]).meta(meta({ description: 'Words to find it by.' })),
  examples: z.array(z.string()).default([]).meta(meta({ description: 'Example requests.' })),
});

const ClientAuth = z.object({
  base_url: z.string().min(1).meta(meta({ description: 'Address prefix of the agents this token is for (the longest matching prefix wins).' })),
  token: secretRef('Bearer token for those agents, as a ${secret:NAME} reference; read at call time.'),
});

/** `a2a.server` = Python `channels.a2a`; `a2a.client` = Python `a2a_tool` (ADR 0018 §3). */
export function registerA2aSchema(registry: SchemaRegistry): void {
  registry.section(
    'a2a',
    z
      .object({
        server: z
          .object({
            enabled: z.boolean().default(false).meta(meta({ description: 'Let other agents call this one over A2A (agent card, /a2a, OAuth routes). Off = they all answer 404.' })),
            name: z.string().default('OneAgento').meta(meta({ description: 'Name on the agent card.' })),
            description: z.string().default('').meta(meta({ description: 'Description on the agent card. Empty = the default agent\'s description.' })),
            public_url: z.string().default('').meta(meta({ description: 'Address other agents reach this one at (card, OAuth issuer). Empty = media.public_base_url, else http://127.0.0.1:<server.port>.' })),
            progress: z.enum(['none', 'summary']).catch('summary').default('summary').meta(meta({ description: '`summary`: each tool the agent calls is sent as a working update; `none`: nothing until the end.' })),
            role: z.string().default('a2a_agent').meta(meta({ description: 'Role of callers that sign in with A2A credentials (OAuth tokens, `agento a2a token issue`).' })),
            auto_approve: z.boolean().default(false).meta(meta({ description: 'Approve every agent that registers, without asking the operator. Not recommended.' })),
            auto_connect_back: z.boolean().default(true).meta(meta({ description: 'When approving an agent, register with it in turn so this agent can call it too.' })),
            require_bound_signatures: z.boolean().default(false).meta(meta({ security: true, description: "Refuse signed registrations and credential callbacks without the bound signature (which names this agent, the client id and the secret). OneAgento always sends it; Python AgentO does not, so leave this off while you talk to Python agents." })),
            skills: z.array(Skill).default([]).meta(meta({ description: 'Skills shown on the card. Empty = one "General Assistant" skill.' })),
            provider: z.object({
              organization: z.string().default('').meta(meta({ description: 'Who runs this agent, on the card.' })),
              url: z.string().default('').meta(meta({ description: 'Their website, on the card.' })),
            }).prefault({}),
            documentation_url: z.string().default('').meta(meta({ description: 'Address of documentation, on the card.' })),
            icon_url: z.string().default('').meta(meta({ description: 'Address of an icon, on the card.' })),
          })
          .prefault({}),
        client: z
          .object({
            enabled: z.boolean().default(false).meta(meta({ description: 'Give the agent the a2a_discover_agent and a2a_call_agent tools.' })),
            timeout_seconds: z.number().positive().max(3600).default(60).meta(meta({ description: 'How long a call to another agent may take.' })),
            auth: z.array(ClientAuth).default([]).meta(meta({ description: 'Static bearer tokens for agents whose card offers no OAuth flow.' })),
          })
          .prefault({}),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator', security: true })),
    'a2a',
  );
}

export type A2aSkill = z.infer<typeof Skill>;

export interface A2aServerSettings {
  enabled: boolean;
  name: string;
  description: string;
  public_url: string;
  progress: 'none' | 'summary';
  role: string;
  auto_approve: boolean;
  auto_connect_back: boolean;
  require_bound_signatures: boolean;
  skills: A2aSkill[];
  provider: { organization: string; url: string };
  documentation_url: string;
  icon_url: string;
}

export interface A2aClientSettings {
  enabled: boolean;
  timeout_seconds: number;
  auth: { base_url: string; token: string }[];
}

export const serverSettings = (config: ConfigService): A2aServerSettings => config.get<A2aServerSettings>('a2a.server');
export const clientSettings = (config: ConfigService): A2aClientSettings => config.get<A2aClientSettings>('a2a.client');

/** Where other agents reach this one (NET-202, ADR 0018 §4); no trailing slash. */
export function baseUrl(config: ConfigService): string {
  const configured = serverSettings(config).public_url || String(config.get('media.public_base_url') ?? '');
  if (configured) return configured.replace(/\/+$/, '');
  return `http://127.0.0.1:${config.get<number>('server.port')}`;
}
