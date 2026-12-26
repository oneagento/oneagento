import { AgentCard } from '@a2a-js/sdk';
import type { A2aServerSettings } from './config.ts';

export const CARD_PATH = '/.well-known/agent-card.json';
export const RPC_PATH = '/a2a';
/** The only scope an A2A token carries (NET-212). */
export const A2A_SCOPE = 'chat';

const TEXT = ['text/plain'];

/**
 * The agent card (NET-203), built fresh for each request from live settings and the default
 * agent. `toJson` gives the standard (camelCase) JSON form that Python and JS clients read.
 */
export function buildCard(settings: A2aServerSettings, base: string, agent: { description: string; version: string }): AgentCard {
  const description = settings.description || agent.description || settings.name;
  const skills = settings.skills.length
    ? settings.skills.map((s) => ({ id: s.id, name: s.name, description: s.description || description, tags: s.tags, examples: s.examples, inputModes: TEXT, outputModes: TEXT }))
    : [{ id: 'general', name: 'General Assistant', description, tags: [], examples: [], inputModes: TEXT, outputModes: TEXT }];
  return AgentCard.fromJSON({
    name: settings.name,
    version: agent.version,
    description,
    supportedInterfaces: [{ protocolBinding: 'JSONRPC', url: `${base}${RPC_PATH}`, protocolVersion: '1.0' }],
    capabilities: { streaming: true, pushNotifications: false },
    skills,
    defaultInputModes: TEXT,
    defaultOutputModes: TEXT,
    securitySchemes: {
      bearer: { httpAuthSecurityScheme: { scheme: 'bearer', description: 'A token from `agento a2a token issue <name>`, or a short-lived token from /oauth/token (after /oauth/register)' } },
      oauth2: {
        oauth2SecurityScheme: {
          flows: { clientCredentials: { tokenUrl: `${base}/oauth/token`, scopes: { [A2A_SCOPE]: 'Send messages to this agent' } } },
          oauth2MetadataUrl: `${base}/oauth/.well-known/openid-configuration`,
        },
      },
    },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    ...(settings.provider.organization || settings.provider.url ? { provider: { organization: settings.provider.organization, url: settings.provider.url } } : {}),
    ...(settings.documentation_url ? { documentationUrl: settings.documentation_url } : {}),
    ...(settings.icon_url ? { iconUrl: settings.icon_url } : {}),
  });
}

export const cardJson = (card: AgentCard): unknown => AgentCard.toJSON(card);
