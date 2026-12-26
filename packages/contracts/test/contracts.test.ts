import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AgentSpec, EngineEvent, EVENT_TYPES, InboundEnvelope, LlmError, Message, Principal, SessionCommand, ToolMeta, ToolResult, ToolSelector, andSelectors, hasScope, resolveCatalog, selectorAllows, textOf, toolCallsOf, minMemoryMode } from '../src/index.ts';

const base = { id: 'm1', sessionId: 's1', seq: 0, createdAt: 1 };

describe('Message role hygiene', () => {
  it('accepts a user message with text and data parts', () => {
    const m = Message.parse({ ...base, role: 'user', parts: [{ type: 'text', text: 'hi' }] });
    expect(textOf(m.parts)).toBe('hi');
  });

  it('rejects a tool call inside a user message', () => {
    const r = Message.safeParse({ ...base, role: 'user', parts: [{ type: 'tool_call', callId: 'c', name: 't', args: {} }] });
    expect(r.success).toBe(false);
  });

  it('rejects engine-authored content posing as a user message', () => {
    const r = Message.safeParse({ ...base, role: 'user', author: { kind: 'engine' }, parts: [{ type: 'text', text: 'wake' }] });
    expect(r.success).toBe(false);
  });

  it('requires an eventKind on system events', () => {
    const parts = [{ type: 'text', text: 'approved' }];
    expect(Message.safeParse({ ...base, role: 'system_event', parts }).success).toBe(false);
    expect(Message.safeParse({ ...base, role: 'system_event', parts, meta: { eventKind: 'approval' } }).success).toBe(true);
  });

  it('extracts tool calls from an assistant message', () => {
    const m = Message.parse({
      ...base, role: 'assistant',
      parts: [{ type: 'text', text: 'running' }, { type: 'tool_call', callId: 'c1', name: 'run_command', args: { command: 'ls' } }],
    });
    expect(toolCallsOf(m).map((c) => c.name)).toEqual(['run_command']);
  });

  it('only allows untrusted data parts', () => {
    const r = Message.safeParse({ ...base, role: 'user', parts: [{ type: 'data', source: 'webhook', trust: 'trusted', text: 'x' }] });
    expect(r.success).toBe(false);
  });
});

describe('ToolResult', () => {
  it('requires pending details exactly when pending', () => {
    expect(ToolResult.safeParse({ status: 'pending', content: [] }).success).toBe(false);
    expect(ToolResult.safeParse({ status: 'ok', content: [], pending: { kind: 'sleep', ref: 'j1', suspend: true } }).success).toBe(false);
    expect(ToolResult.safeParse({ status: 'pending', content: [], pending: { kind: 'approval', ref: 'a1', suspend: true } }).success).toBe(true);
  });
});

describe('ToolSelector', () => {
  const read = ToolMeta.parse({ group: 'file_ops', modes: ['r'], criticality: 'low', permission: 'auto' });
  const shell = ToolMeta.parse({ group: 'shell', modes: ['x'], criticality: 'high', permission: 'approval_required' });

  // TST-0477 TST-0478 TST-0497
  it('empty selector allows everything', () => {
    expect(selectorAllows({}, 'read_file', read)).toBe(true);
    expect(selectorAllows({}, 'run_command', shell)).toBe(true);
    expect(ToolSelector.parse({})).toEqual({});
    // No selector at all is the same as an empty one.
    expect(andSelectors()('run_command', shell)).toBe(true);
  });

  it('filters by mode and criticality', () => {
    const readonly = { modes: ['r' as const], maxCriticality: 'mid' as const };
    expect(selectorAllows(readonly, 'read_file', read)).toBe(true);
    expect(selectorAllows(readonly, 'run_command', shell)).toBe(false);
  });

  it('exclude beats include', () => {
    expect(selectorAllows({ groups: ['file_ops'], exclude: ['read_file'] }, 'read_file', read)).toBe(false);
  });

  const web = ToolMeta.parse({ group: 'mcp:github', modes: ['r', 'net'], criticality: 'mid', permission: 'auto' });
  const write = ToolMeta.parse({ group: 'file_ops', modes: ['w'], criticality: 'mid', permission: 'auto' });
  const every = { read_file: read, write_file: write, gh_issue: web, run_command: shell };
  const picks = (selector: ToolSelector) => Object.entries(every).flatMap(([n, m]) => (selectorAllows(selector, n, m) ? [n] : []));

  // TST-0479
  it('modes: only tools that do nothing beyond those listed', () => {
    expect(picks({ modes: ['r'] })).toEqual(['read_file']);
    expect(picks({ modes: ['r', 'net'] })).toEqual(['read_file', 'gh_issue']);
    expect(picks({ modes: ['r', 'w'] })).toEqual(['read_file', 'write_file']);
  });

  // TST-0480 TST-0481 TST-0485
  it('groups: any of those listed, by exact name; an MCP server is a group of its own', () => {
    expect(picks({ groups: ['file_ops'] })).toEqual(['read_file', 'write_file']);
    expect(picks({ groups: ['mcp:github'] })).toEqual(['gh_issue']);
    expect(picks({ groups: ['mcp:git', 'mcp'] })).toEqual([]);
    expect(picks({ groups: ['mcp:github', 'shell'] })).toEqual(['gh_issue', 'run_command']);
  });

  // TST-0482
  it('maxCriticality: low, then mid, then high', () => {
    expect(picks({ maxCriticality: 'low' })).toEqual(['read_file']);
    expect(picks({ maxCriticality: 'mid' })).toEqual(['read_file', 'write_file', 'gh_issue']);
    expect(picks({ maxCriticality: 'high' })).toHaveLength(4);
  });

  // TST-0484
  it('every kind of rule has to agree', () => {
    expect(picks({ groups: ['file_ops', 'shell'], modes: ['r', 'w'], maxCriticality: 'low' })).toEqual(['read_file']);
  });

  // TST-0486 TST-0487 TST-0488 TST-0489
  it('names alone are the whole list; always adds to the other rules; exclude beats both', () => {
    expect(picks({ names: ['run_command'] })).toEqual(['run_command']);
    expect(picks({ modes: ['r'], always: ['run_command'] })).toEqual(['read_file', 'run_command']);
    expect(picks({ modes: ['r'], always: ['run_command'], exclude: ['run_command'] })).toEqual(['read_file']);
    expect(picks({ exclude: ['run_command'] })).toEqual(['read_file', 'write_file', 'gh_issue']);
  });

  // TST-0496
  it('reads a selector as written in the settings, and refuses a rule it does not know', () => {
    const s = ToolSelector.parse({ modes: ['r'], groups: ['file_ops'], maxCriticality: 'low', always: ['load_skill'], exclude: ['screenshot'] });
    expect(picks(s)).toEqual(['read_file']);
    expect(selectorAllows(s, 'load_skill', shell)).toBe(true);
    expect(selectorAllows(s, 'screenshot', read)).toBe(false);
    expect(ToolSelector.safeParse({ modes: ['r'], max_crit: 'low' }).success).toBe(false);
  });

  // TST-0502
  it('and() intersects: a child never gets more than its parent', () => {
    const allowed = andSelectors({ groups: ['file_ops', 'shell'] }, { modes: ['r'] });
    expect(allowed('read_file', read)).toBe(true);
    expect(allowed('run_command', shell)).toBe(false);
  });
});

describe('Principal scopes', () => {
  it('matches exact and wildcard scopes', () => {
    const p = { scopes: ['chat:send', 'sessions:*'] };
    expect(hasScope(p, 'chat:send')).toBe(true);
    expect(hasScope(p, 'sessions:own')).toBe(true);
    expect(hasScope(p, 'config:write')).toBe(false);
  });

  it('applies defaults', () => {
    const p = Principal.parse({ id: 'p', kind: 'visitor', userId: 'u', role: 'visitor', scopes: [], trust: 'untrusted', memoryMode: 'none' });
    expect(p.limits).toEqual({});
  });
});

describe('Agent catalog', () => {
  it('resolves extends with child overriding parent', () => {
    const { specs, issues } = resolveCatalog([
      { id: 'base', tools: { modes: ['r'] }, budget: { maxSteps: 10 } },
      { id: 'support', extends: 'base', budget: { maxSteps: 5 }, memory: { mode: 'none' } },
    ]);
    expect(issues).toEqual([]);
    const s = specs.get('support');
    expect(s?.tools.modes).toEqual(['r']);
    expect(s?.budget.maxSteps).toBe(5);
    expect(s?.memory.mode).toBe('none');
  });

  // TST-0165 TST-0166
  it('reports cycles and unknown parents without throwing, and keeps good entries', () => {
    const { specs, issues } = resolveCatalog([
      { id: 'a', extends: 'b' }, { id: 'b', extends: 'a' }, { id: 'c', extends: 'missing' }, { id: 'ok' },
    ]);
    expect([...specs.keys()]).toEqual(['ok']);
    expect(issues.map((i) => i.id).sort()).toEqual(['a', 'b', 'c']);
    expect(issues.find((i) => i.id === 'a')?.message).toBe('extends cycle: a → b → a');
    expect(issues.find((i) => i.id === 'c')?.message).toBe("extends unknown agent 'missing'");
  });

  // TST-0154 TST-0155
  it('an entry becomes a full definition; an empty one gets the defaults', () => {
    const { specs } = resolveCatalog([
      { id: 'reader', model: { id: 'small' }, tools: { groups: ['notes'], max_criticality: 'low' }, memory: { mode: 'read_only' }, escalate_to: 'empty' },
      { id: 'empty' },
    ]);
    expect(specs.get('reader')).toMatchObject({ model: { id: 'small' }, tools: { groups: ['notes'], maxCriticality: 'low' }, memory: { mode: 'read_only' }, escalateTo: 'empty' });
    const empty = specs.get('empty');
    expect(empty).toMatchObject({ model: { fallback: [] }, tools: {}, memory: { mode: 'private' }, trust: { default: 'trusted' }, budget: { maxSteps: 50 } });
    expect([empty?.model.id, empty?.escalateTo]).toEqual([undefined, undefined]);
  });

  // TST-0158 TST-0159 TST-0160 TST-0162 TST-0163 TST-0164
  it('extends inherits what the child leaves out, over two levels; objects merge key by key, a list is replaced', () => {
    const { specs, issues } = resolveCatalog([
      { id: 'base', description: 'Base.', instruction: 'Be brief.', tools: { groups: ['notes'], max_criticality: 'mid' }, budget: { max_steps: 10, max_tool_calls: 4 }, memory: { mode: 'none' } },
      { id: 'child', extends: 'base', description: 'Child.', tools: { max_criticality: 'low' }, budget: { max_steps: 5 } },
      { id: 'grandchild', extends: 'child', tools: { groups: ['web'] } },
    ]);
    expect(issues).toEqual([]);
    expect(specs.get('base')).toMatchObject({ description: 'Base.', tools: { groups: ['notes'], maxCriticality: 'mid' }, budget: { maxSteps: 10 } });
    expect(specs.get('child')).toMatchObject({ description: 'Child.', instruction: 'Be brief.', tools: { groups: ['notes'], maxCriticality: 'low' }, budget: { maxSteps: 5, maxToolCalls: 4 }, memory: { mode: 'none' } });
    expect(specs.get('grandchild')).toMatchObject({ description: 'Child.', instruction: 'Be brief.', tools: { groups: ['web'], maxCriticality: 'low' }, budget: { maxSteps: 5, maxToolCalls: 4 } });
  });

  it('defaults are safe: no sub-agents, trusted only by explicit default', () => {
    const s = AgentSpec.parse({ id: 'assistant' });
    expect(s.subAgents.allowed).toBe(false);
    expect(s.budget.maxSteps).toBe(50);
  });
});

describe('Events and commands', () => {
  it('validates each event type against its payload', () => {
    const ok = EngineEvent.safeParse({ v: 2, id: 'e1', seq: 1, sessionId: 's1', ts: 1, type: 'session.state', payload: { state: 'running' } });
    const bad = EngineEvent.safeParse({ v: 2, id: 'e1', seq: 1, sessionId: 's1', ts: 1, type: 'session.state', payload: { state: 'flying' } });
    expect(ok.success).toBe(true);
    expect(bad.success).toBe(false);
  });

  it('keeps the event type list stable', () => {
    expect(EVENT_TYPES).toMatchSnapshot();
  });

  // Spec 08 D-6: no type is declared that nothing sends (Python declared `thinking`/`status`
  // and never emitted them; Node had `session.created`, now removed).
  it('declares no event type that no package ever sends', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const sources: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts') && !p.endsWith(join('contracts', 'src', 'event.ts'))) sources.push(readFileSync(p, 'utf8'));
      }
    };
    for (const pkg of readdirSync(root)) if (existsSync(join(root, pkg, 'src'))) walk(join(root, pkg, 'src'));
    const all = sources.join('\n');
    expect(EVENT_TYPES.filter((t) => !all.includes(`'${t}'`))).toEqual([]);
    expect(EVENT_TYPES).not.toContain('session.created');
  });

  it('requires a principal on every inbound envelope', () => {
    const r = InboundEnvelope.safeParse({ surface: 'web', content: [{ type: 'text', text: 'hi' }] });
    expect(r.success).toBe(false);
  });

  it('parses a tool_resume command', () => {
    const c = SessionCommand.parse({ t: 'tool_resume', callId: 'c1', outcome: { status: 'ok', content: [{ type: 'text', text: 'done' }] } });
    expect(c.t).toBe('tool_resume');
  });
});

describe('LlmError', () => {
  it('marks only rate limit, server and network errors as transient', () => {
    expect(new LlmError('rate_limit', 'slow down', { retryAfterMs: 500 }).transient).toBe(true);
    expect(new LlmError('auth', 'bad key').transient).toBe(false);
    expect(new LlmError('context_overflow', 'too long', { limitTokens: 8000 }).limitTokens).toBe(8000);
  });
});

describe('agent spec keys (#7)', () => {
  it('accepts snake_case and camelCase, and refuses to load an agent with an unknown key', () => {
    const { specs, issues } = resolveCatalog([
      { id: 'snake', tools: { modes: ['r'], max_criticality: 'low' }, budget: { max_steps: 3 }, trust: { untrusted_tools: { names: ['x'] } }, escalate_to: 'camel' },
      { id: 'camel', tools: { maxCriticality: 'mid' }, budget: { maxSteps: 4 } },
      { id: 'typo', budget: { max_stepz: 3 } },
      { id: 'child', extends: 'snake', descripton: 'oops' },
    ]);
    expect(specs.get('snake')).toMatchObject({ tools: { maxCriticality: 'low' }, budget: { maxSteps: 3 }, trust: { untrustedTools: { names: ['x'] } }, escalateTo: 'camel' });
    expect(specs.get('camel')).toMatchObject({ tools: { maxCriticality: 'mid' }, budget: { maxSteps: 4 } });
    expect(specs.has('typo')).toBe(false);
    expect(specs.has('child')).toBe(false);
    expect(issues.map((i) => i.message)).toEqual(['unknown setting: budget.max_stepz (the agent is not loaded until fixed)', 'unknown setting: descripton (the agent is not loaded until fixed)']);
  });
});

describe('scopes and memory modes at the edges (P8-05 mutation tests)', () => {
  const has = (scopes: string[], needed: string) => hasScope({ scopes }, needed);

  it('a scope grants itself and what is under it, never a neighbour or its parent', () => {
    expect(has(['*'], 'anything:at:all')).toBe(true);
    expect(has(['config:write'], 'config:write')).toBe(true);
    expect(has(['config:write'], 'config:write:models')).toBe(true);
    expect(has(['config:write:*'], 'config:write:models')).toBe(true);
    expect(has(['config:write:models'], 'config:write')).toBe(false);
    expect(has(['config:write'], 'config:writer')).toBe(false);
    expect(has(['config:write:*'], 'config:writer')).toBe(false);
    expect(has(['config:*'], 'configuration')).toBe(false);
    expect(has(['sessions:own'], 'sessions:all')).toBe(false);
    expect(has([], 'chat:send')).toBe(false);
  });

  it('of several memory modes the most restrictive wins', () => {
    expect(minMemoryMode('private', 'read_only')).toBe('read_only');
    expect(minMemoryMode('read_only', 'none', 'private')).toBe('none');
    expect(minMemoryMode('private', 'private')).toBe('private');
  });
});
