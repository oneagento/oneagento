import { z } from 'zod';
import { Criticality, ToolMode } from '@oneagento/contracts';
import type { ToolMeta } from '@oneagento/contracts';

/**
 * One rule of a policy pack: tools whose name matches `match` (a glob, `*` = any run of
 * characters) get these fields. The first matching rule wins.
 */
export const PolicyRule = z.strictObject({
  match: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).describe('Tool names it is for; `*` stands for any characters. The first matching rule wins.'),
  permission: z.enum(['auto', 'approval_required', 'never']).optional().describe('auto runs, approval_required asks first, never is refused.'),
  criticality: Criticality.optional().describe('Risk: low, mid or high.'),
  modes: z.array(ToolMode).min(1).optional().describe('What it does: r (read), w (write), x (run programs), net (reach the network).'),
  idempotent: z.boolean().optional().describe('Safe to run again after a restart cut it off.'),
  address: z.string().min(1).optional().describe('The parameter that holds a web address. The tool then asks first, unless the site is in egress.auto_approve.'),
});
export type PolicyRule = z.infer<typeof PolicyRule>;

export const PolicyPack = z.strictObject({
  description: z.string().default('').describe('What the pack is for.'),
  rules: z.array(PolicyRule).min(1).describe('Rules, tried in order.'),
});
export type PolicyPack = z.infer<typeof PolicyPack>;

const read = (match: string | string[], net = false): PolicyRule => ({ match, modes: net ? ['r', 'net'] : ['r'], criticality: 'low', permission: 'auto', idempotent: true });
/** Reads what is on this machine: free for the owner, and above `low`, so that outside callers do not get it unless the agent allows it. */
const readHere = (match: string[]): PolicyRule => ({ ...read(match), criticality: 'mid' });
const write = (match: string | string[], criticality: 'mid' | 'high', net = false): PolicyRule => ({ match, modes: net ? ['w', 'net'] : ['w'], criticality, permission: 'approval_required' });

/**
 * Reviewed policies for well-known MCP servers, chosen per client with `policy_pack`. They
 * name tools as those servers do today; a tool a pack does not know keeps the policy its
 * annotations give (and an untrusted server's unknown tools still need approval).
 */
export const BUILTIN_POLICY_PACKS: Record<string, PolicyPack> = {
  filesystem: {
    description: '@modelcontextprotocol/server-filesystem: reads run freely, every change needs approval.',
    rules: [
      readHere(['read_*', 'list_*', 'directory_tree', 'search_files', 'get_file_info']),
      write(['write_file', 'move_file'], 'high'),
      write(['edit_file', 'create_directory'], 'mid'),
    ],
  },
  fetch: {
    description: 'mcp-server-fetch: fetching a URL reads the web (and anything the server can reach). Asks first, unless the site is in egress.auto_approve.',
    rules: [{ match: 'fetch', modes: ['r', 'net'], criticality: 'mid', permission: 'approval_required', idempotent: true, address: 'url' }],
  },
  git: {
    description: 'mcp-server-git: history and diffs run freely; commits, resets and checkouts need approval.',
    rules: [
      readHere(['git_status', 'git_diff*', 'git_log', 'git_show', 'git_branch']),
      write(['git_reset', 'git_checkout'], 'high'),
      write(['git_add', 'git_commit', 'git_create_branch', 'git_init'], 'mid'),
    ],
  },
  github: {
    description: 'github-mcp-server: lookups run freely; anything that changes GitHub needs approval.',
    rules: [
      read(['get_*', 'list_*', 'search_*'], true),
      write(['delete_*', 'merge_*', 'push_*'], 'high', true),
      write('*', 'mid', true),
    ],
  },
};

function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
}

function ruleFor(pack: PolicyPack | undefined, name: string): PolicyRule | undefined {
  return pack?.rules.find((rule) => (Array.isArray(rule.match) ? rule.match : [rule.match]).some((g) => globToRegExp(g).test(name)));
}

/** The fields the first matching rule sets, or nothing when no rule matches. */
export function applyPack(pack: PolicyPack | undefined, name: string): Partial<ToolMeta> {
  const { match: _match, address: _address, ...fields } = ruleFor(pack, name) ?? { match: '' };
  return fields;
}

/** The parameter with the web address, when the rule for this tool names one. */
export const addressParam = (pack: PolicyPack | undefined, name: string): string | undefined => ruleFor(pack, name)?.address;

/** A pack by name: the instance's own (`mcp.policy_packs`) first, then the built-in ones. */
export function findPack(name: string | undefined, own: Record<string, PolicyPack> = {}): PolicyPack | undefined {
  if (!name) return undefined;
  return own[name] ?? BUILTIN_POLICY_PACKS[name];
}
