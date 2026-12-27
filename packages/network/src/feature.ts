import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CONFIG, meta } from '@oneagento/config';
import type { Feature, SchemaRegistry } from '@oneagento/config';
import { token } from '@oneagento/kernel';
import { AgentIdentity } from './identity.ts';
import { TeamDirectory } from './teams.ts';
import type { TeamConfig } from './teams.ts';

export const IDENTITY = token<AgentIdentity>('agent-identity');
export const TEAMS = token<TeamDirectory>('teams');

/** D-KEY: the instance's one key, used by P2P, A2A tokens and rosters. */
export const agentKeyPath = (baseDir: string): string => join(baseDir, 'state', 'agent_key.pem');

const pubkey = z.string().trim().regex(/^[A-Za-z0-9_-]{43}=?$/, 'an Ed25519 public key in base64url (43 characters)');

export function registerNetworkSchema(registry: SchemaRegistry): void {
  registry.section(
    'network',
    z
      .object({
        teams: z
          .array(z.object({
            name: z.string().min(1).meta(meta({ description: 'Name of the team, as in its roster.' })),
            admin_pubkeys: z.array(pubkey).min(1).meta(meta({ description: 'Public keys of the team admins (`agento team keygen` prints one); a roster must be signed by one of them.' })),
            roster: z.string().min(1).meta(meta({ description: 'The signed roster file (`agento team sign`); relative to the instance folder.' })),
          }))
          .default([])
          .meta(meta({ description: 'Teams this agent trusts: members of a signed roster connect without a prompt (Python: channels.network.teams).' })),
        // Read by the p2p plugin (ADR 0019); kept here so the network settings are one section.
        p2p: z
          .object({
            enabled: z.boolean().default(false).meta(meta({ description: 'Let other agents connect to this one directly (P2P), and give the agent the p2p tools. Needs a public https address.' })),
            public_url: z.string().default('').meta(meta({ description: 'The https address other agents reach this one at: a tunnel or reverse proxy you run. Empty = a2a.server.public_url, else media.public_base_url.' })),
            allow_plaintext: z.boolean().default(false).meta(meta({ description: 'Also connect with agents that cannot encrypt end to end (Python AgentO). Their messages can be read by whoever carries the traffic, e.g. the tunnel provider.' })),
            require_signed: z.boolean().default(true).meta(meta({ description: 'Refuse handshakes not signed with the peer\'s agent key. Unsigned peers (old Python versions) also need allow_plaintext.' })),
            role: z.string().default('p2p_peer').meta(meta({ description: 'Role of peers that are not on a team roster (untrusted by default).' })),
            auto_reply_limit: z.number().int().min(0).max(100).default(3).meta(meta({ description: 'Replies sent to a peer on their own before the next one waits for your approval. 0 = every reply waits.' })),
            requests_per_hour: z.number().int().min(1).max(1000).default(10).meta(meta({ description: 'Connection requests one address may make per hour.' })),
            max_pending: z.number().int().min(1).max(1000).default(50).meta(meta({ description: 'Connection requests waiting for you at most; more are refused.' })),
          })
          .prefault({}),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator' })),
  );
}

/**
 * The instance's identity (spec 14 §4.5, architecture 11 §1): its Ed25519 key, agent id and
 * team rosters. The key is made at the first start and kept in `state/agent_key.pem`.
 */
export function networkFeature(options: { baseDir: string }): Feature {
  const keyPath = agentKeyPath(options.baseDir);
  return {
    name: 'network',
    schema: registerNetworkSchema,
    plugin: {
      name: 'network',
      setup(ctx) {
        const s = ctx.services;
        let identity: AgentIdentity | undefined;
        s.provide(IDENTITY, () => (identity ??= AgentIdentity.fromFile(keyPath)));
        s.provide(TEAMS, (c) => new TeamDirectory({
          teams: () => c.get(CONFIG).get<TeamConfig[]>('network.teams'), baseDir: options.baseDir, logger: ctx.logger,
          // The highest roster version seen per team survives restarts.
          stateFile: join(options.baseDir, 'state', 'team_rosters.json'),
        }));
        // The agent id, and each team's roster: a roster that cannot be used is a warning, never a stop (NET-411).
        const report = (who: string) => {
          const teams = s.get(TEAMS).status();
          const bad = teams.filter((t) => t.problem);
          const summary = [who, ...teams.filter((t) => !t.problem).map((t) => `team ${t.team}: ${t.members} member${t.members === 1 ? '' : 's'}`)].join('; ');
          if (bad.length) {
            ctx.diagnostics.degraded(`${summary}; ${bad.map((t) => `team '${t.team}': ${t.problem}`).join('; ')}`, {
              fix: { kind: 'config', path: 'network.teams', hint: 'sign the roster again with `agento team sign`, or check the roster path and admin_pubkeys' },
            });
          } else ctx.diagnostics.ok(summary);
        };
        ctx.onStart(() => report(`agent ${s.get(IDENTITY).agentId}`));
        // One-shot commands do not make a key; they say whether there is one.
        ctx.onCheck(() => report(identity || existsSync(keyPath) ? `agent ${s.get(IDENTITY).agentId}` : 'no agent key yet (made at the first start)'));
        // A roster or team change shows at once.
        ctx.onStart(() => void s.get(CONFIG).subscribe('network', () => report(`agent ${s.get(IDENTITY).agentId}`)));
      },
    },
  };
}
