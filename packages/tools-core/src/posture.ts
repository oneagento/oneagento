import type { PostureFinding, PostureRule } from '@oneagento/auth';
import { openRoles, rolesOf } from '@oneagento/auth';
import type { ConfigService } from '@oneagento/config';
import { ToolRegistry, computeToolView } from '@oneagento/engine';
import type { AgentCatalog, ToolDefinition } from '@oneagento/engine';
import { fileTools } from './files.ts';
import { Jail } from './jail.ts';
import { sendFileTool } from './send-file.ts';
import { ShellSessions, shellTools } from './shell.ts';

/**
 * The host-access tools this config switches on, built for their descriptions and policy only
 * (nothing runs and no folder is created), so the check works before the instance starts.
 */
function hostTools(config: ConfigService): ToolDefinition[] {
  const jail = new Jail([], { create: false });
  const sessions = new ShellSessions(jail);
  const out: ToolDefinition[] = [];
  if (config.get<boolean>('file_ops_tools.enabled')) {
    const f = (key: string) => config.get<boolean>(`file_ops_tools.enable_${key}`);
    out.push(...fileTools({ jail, maxFileSizeBytes: 1, enable: { search: f('search'), write: f('write'), append: f('append'), edit: f('edit'), copy: f('copy'), move: f('move'), delete: f('delete') } }, sessions));
  }
  if (config.get<boolean>('send_file_tool.enabled')) out.push(sendFileTool({ media: () => undefined, maxBytes: 1 }, sessions));
  if (config.get<boolean>('command_tools.enabled')) {
    out.push(...shellTools({ jail, defaultTimeoutMs: 1, maxTimeoutMs: 1, maxOutputChars: 1, autoApprove: [], deny: [], blockForegroundSleep: true, envMode: 'scoped' }, sessions));
  }
  return out;
}

/**
 * A role anyone can get (visitors, a channel open to all) must not reach this machine's shell,
 * nor its files unless they are confined to `workspace.roots`. The pinned agent's tool
 * selector is applied exactly as a conversation would apply it.
 */
export function hostAccessRule(agents: () => AgentCatalog | undefined): PostureRule {
  return ({ config }) => {
    const open = openRoles(config);
    const catalog = agents();
    if (!open.length || !catalog) return [];
    const registry = new ToolRegistry();
    for (const t of hostTools(config)) registry.add(t, { source: 'builtin:host', priority: 0 });
    if (!registry.list().length) return [];
    const confined = config.get<string[]>('workspace.roots').length > 0;
    const roles = rolesOf(config);
    const findings: PostureFinding[] = [];
    for (const name of open) {
      const role = roles[name];
      if (!role?.agent || !catalog.has(role.agent)) continue; // unpinned or missing agents are reported by the core rules
      const view = computeToolView(registry, { spec: catalog.get(role.agent), trust: role.trust ?? 'untrusted', principal: { scopes: role.scopes, kind: 'visitor', userId: 'anyone' }, sessionKind: 'chat' });
      const reach = [...view.permitted.values()];
      const shell = reach.filter((t) => t.source === 'builtin:host' && t.meta.group === 'shell').map((t) => t.name);
      const files = reach.filter((t) => t.meta.group !== 'shell').map((t) => t.name);
      if (shell.length) {
        findings.push({
          code: `open_role_shell:${name}`, level: 'error',
          message: `anyone can get role '${name}', and its agent '${role.agent}' can run commands on this machine (${shell.join(', ')})`,
          fix: `switch command_tools off, or give agent '${role.agent}' only named tools (tools: {names: [...]})`,
        });
      }
      if (files.length) {
        findings.push({
          code: `open_role_files:${name}`, level: confined ? 'warning' : 'error',
          message: `anyone can get role '${name}', and its agent '${role.agent}' can read or send files from this machine (${files.join(', ')})${confined ? `, inside ${config.get<string[]>('workspace.roots').join(', ')}` : ', anywhere this process can read — including its own secrets'}`,
          fix: confined ? 'make sure the workspace holds only what visitors may see' : `switch file_ops_tools and send_file_tool off, or confine them with workspace.roots`,
        });
      }
    }
    return findings;
  };
}
