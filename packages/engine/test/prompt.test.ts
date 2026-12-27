import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentSpec } from '@oneagento/contracts';
import type { AgentSpecInput, ToolSelector } from '@oneagento/contracts';
import { AgentCatalog, ToolRegistry, capabilitiesBlock, computeToolView, defineTool, instructionProblem, mentionedTools, renderTurnContext } from '../src/index.ts';

const NOW = Date.UTC(2026, 8, 26, 14, 5, 59);

function registryOf(...tools: { name: string; group?: string; mode?: 'r' | 'w'; risk?: 'low' | 'high'; source?: string; core?: boolean }[]): ToolRegistry {
  const registry = new ToolRegistry();
  for (const t of tools) {
    registry.add(defineTool({
      name: t.name, description: t.name, input: z.object({}), execute: () => 'ok',
      meta: { group: t.group ?? 'util', modes: [t.mode ?? 'r'], criticality: t.risk ?? 'low', permission: 'auto', ...(t.core ? { core: true } : {}) },
    }), { source: t.source ?? 'builtin' });
  }
  return registry;
}
const all = (registry: ToolRegistry) => new Map(registry.list().map((t) => [t.name, t]));

describe('the turn context block', () => {
  // TST-0136
  it('with only the time, it holds nothing else', () => {
    expect(renderTurnContext({ now: NOW })).toBe('<turn_context>\ntime: 2026-09-26 14:05 UTC\n</turn_context>');
  });

  it('tells the time where the person is, with the offset, then UTC', () => {
    expect(renderTurnContext({ now: NOW, timezone: 'Asia/Colombo' })).toContain('\ntime: Sat 2026-09-26 19:35 (Asia/Colombo, UTC+05:30); 2026-09-26 14:05 UTC\n');
    expect(renderTurnContext({ now: NOW, timezone: 'America/New_York' })).toContain('\ntime: Sat 2026-09-26 10:05 (America/New_York, UTC-04:00); 2026-09-26 14:05 UTC\n');
    expect(renderTurnContext({ now: NOW, timezone: 'UTC' })).toContain('\ntime: 2026-09-26 14:05 UTC\n');
  });

  // TST-0137 TST-0127
  it('the order is time, channel, memory; memory may have several lines and stays fenced', () => {
    expect(renderTurnContext({ now: NOW, surface: 'telegram', memory: '- [fact] likes tea\n- [fact] lives in Kandy' })).toBe([
      '<turn_context>', 'time: 2026-09-26 14:05 UTC', 'channel: telegram',
      '<external-data source="memory" trust="untrusted">', 'memory:', '- [fact] likes tea', '- [fact] lives in Kandy', '</external-data>',
      '</turn_context>',
    ].join('\n'));
  });

  // TST-0138
  it('without a channel, the memory is still there', () => {
    const text = renderTurnContext({ now: NOW, memory: '- [fact] likes tea' });
    expect(text).not.toContain('channel:');
    expect(text).toContain('memory:\n- [fact] likes tea');
  });
});

describe('what an instruction says about tools', () => {
  const PROMPT = [
    'Read files with read_file. Your address: `get_my_p2p_url`.', '- connect_p2p_peer: joins a peer', 'Call list_connected_p2p_peers() to see them.',
    'Hand long work to a worker agent. Never write in snake_case prose.',
  ].join('\n');
  const registry = registryOf({ name: 'read_file', group: 'file_ops' }, { name: 'run_command', group: 'shell' });

  // TST-0145
  it('finds known tools as words, and tool-shaped names only where they are written as names', () => {
    expect(mentionedTools(PROMPT, registry).sort()).toEqual(['connect_p2p_peer', 'get_my_p2p_url', 'list_connected_p2p_peers', 'read_file']);
  });

  // TST-0146
  it('the block states the real tools and what is missing', () => {
    const block = capabilitiesBlock({ instruction: PROMPT, permitted: all(registry), registry });
    expect(block).toContain('Tools you can call (2): read_file, run_command.');
    expect(block).toContain('Worker agents connected: none.');
    expect(block).toContain('not available in this conversation: connect_p2p_peer, get_my_p2p_url, list_connected_p2p_peers.');
    expect(instructionProblem('main', PROMPT, registry)).toBe(
      "The instruction of agent 'main' names tools that are not installed: connect_p2p_peer, get_my_p2p_url, list_connected_p2p_peers; it mentions worker agents, but none is connected. The agent is told the real list in every turn.",
    );
  });

  // TST-0147
  it('no tools at all is said plainly, and is no problem of the instruction', () => {
    const block = capabilitiesBlock({ instruction: 'Be kind.', permitted: new Map(), registry: new ToolRegistry() });
    expect(block).toContain('You have no tools in this conversation');
    expect(block).not.toMatch(/worker/i);
    expect(instructionProblem('main', 'Be kind.', new ToolRegistry())).toBeUndefined();
  });

  // TST-0148
  it('names the connected workers and the ones that are not', () => {
    const withWorker = registryOf({ name: 'ask_researcher', source: 'worker:researcher' });
    const block = capabilitiesBlock({ instruction: 'Be kind.', permitted: all(withWorker), registry: withWorker, workersConfigured: ['researcher', 'coder'] });
    expect(block).toContain('Worker agents connected: researcher.');
    expect(block).toContain('Configured but not connected: coder.');
    expect(instructionProblem('main', 'Ask your worker agents.', withWorker)).toBeUndefined();
  });

  // TST-0149
  it('a tool this conversation may not use is unavailable to the agent, but not a problem for the operator', () => {
    const permitted = all(registry);
    permitted.delete('read_file');
    expect(capabilitiesBlock({ instruction: 'Use read_file.', permitted, registry })).toContain('not available in this conversation: read_file.');
    expect(instructionProblem('main', 'Use read_file.', registry)).toBeUndefined();
  });

  // TST-0152
  it('with deferred loading, tools that are not loaded are counted, not listed as callable', () => {
    const registry = registryOf({ name: 'load_tools', core: true }, { name: 'note_read' }, { name: 'note_list' });
    const block = capabilitiesBlock({ instruction: '', permitted: all(registry), registry, exposure: new Set(['load_tools']) });
    expect(block).toContain('Tools loaded now (1): load_tools.');
    expect(block).toContain('Plus 2 permitted tool(s) listed above');
    expect(block).not.toContain('note_read');
  });

  // TST-0153
  it('says where file tools can reach, only when there are any', () => {
    const fileRoots = ['/srv/agent/workspace'];
    expect(capabilitiesBlock({ instruction: '', permitted: all(registry), registry, fileRoots })).toContain('File tools can only reach: /srv/agent/workspace. Use paths inside it.');
    const none = registryOf({ name: 'get_time' });
    expect(capabilitiesBlock({ instruction: '', permitted: all(none), registry: none, fileRoots })).not.toContain('File tools');
  });
});

describe('which tools a turn may use', () => {
  const registry = registryOf(
    { name: 'read_note', group: 'notes' }, { name: 'write_note', group: 'notes', mode: 'w' }, { name: 'wipe', group: 'ops', mode: 'w', risk: 'high' },
    { name: 'gh_issue', group: 'mcp:github', source: 'mcp:github' }, { name: 'notify_user', group: 'notify', mode: 'w' },
  );
  const names = (spec: AgentSpecInput, over: { trust?: 'trusted' | 'untrusted'; session?: ToolSelector } = {}) =>
    [...computeToolView(registry, { spec: AgentSpec.parse(spec), trust: over.trust ?? 'trusted', sessionKind: 'chat', ...(over.session ? { sessionSelector: over.session } : {}) }).permitted.keys()].sort();

  // TST-0173
  it('an agent that sets nothing gets every tool, whoever provides it', () => {
    expect(names({ id: 'assistant' })).toEqual(['gh_issue', 'notify_user', 'read_note', 'wipe', 'write_note']);
  });

  // TST-0174
  it('the agent and the conversation must both allow a tool', () => {
    expect(names({ id: 'a', tools: { groups: ['notes'] } }, { session: { names: ['write_note', 'wipe'] } })).toEqual(['write_note']);
  });

  // TST-0171
  it('a tool switched off for the conversation stays off, whatever the agent says', () => {
    expect(names({ id: 'a', tools: { names: ['wipe', 'read_note'], always: ['wipe'] } }, { session: { exclude: ['wipe'] } })).toEqual(['read_note']);
  });

  // TST-0183
  it('what a conversation switched off does not come back for untrusted input', () => {
    expect(names({ id: 'a' }, { trust: 'untrusted' })).toEqual(['gh_issue', 'read_note']);
    expect(names({ id: 'a' }, { trust: 'untrusted', session: { exclude: ['gh_issue', 'read_note'] } })).toEqual([]);
  });
});

describe('the agent catalog', () => {
  const catalog = (entries: unknown[]) => new AgentCatalog({ get: <T,>(path: string) => ({ 'agents.default': 'assistant', 'agents.catalog': entries })[path] as T });

  // TST-0168
  it('lists its agents', () => {
    expect(catalog([{ id: 'reader' }, { id: 'writer', extends: 'reader' }]).ids().sort()).toEqual(['assistant', 'reader', 'writer']);
  });

  // TST-0167 TST-0169
  it('an unknown name is reported as unknown; an empty catalog has the built-in assistant only', () => {
    const empty = catalog([]);
    expect(empty.ids()).toEqual(['assistant']);
    expect(empty.problems()).toEqual([]);
    expect(empty.has('ghost')).toBe(false);
    // A conversation whose agent was removed runs as the default one.
    expect(empty.get('ghost').id).toBe('assistant');
  });
});
