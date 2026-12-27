import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigService, MemoryOverlayStore, MemorySecretStore, SchemaRegistry, SecretResolver, meta, registerCoreSchema } from '@oneagento/config';
import { AgentSpec, Session, systemClock } from '@oneagento/contracts';
import { ToolRegistry, computeToolView } from '@oneagento/engine';
import type { ToolContext } from '@oneagento/engine';
import { silentLogger } from '@oneagento/kernel';
import { operator } from '@oneagento/testkit';
import { EgressError, EgressGuard } from '../src/egress.ts';
import { registerSkillsSchema } from '../src/skills-feature.ts';
import { selfConfigTools } from '../src/self-config.ts';

const dns: Record<string, string[]> = { 'mcp.example.com': ['93.184.216.34'], 'cgnat.test': ['100.64.1.2'], 'meta.test': ['169.254.169.254'] };
const resolve = async (host: string) => dns[host] ?? Promise.reject(new Error('ENOTFOUND'));

function setup(yaml = 'skills:\n  self_config_enabled: true\n') {
  const registry = new SchemaRegistry();
  registerCoreSchema(registry);
  registerSkillsSchema(registry);
  // Just enough of the mcp section for these tools (the real one lives in @oneagento/mcp).
  registry.section('mcp', z.object({
    clients: z.array(z.looseObject({ id: z.string(), headers: z.record(z.string(), z.string()).default({}).meta(meta({ secretKeys: true })), env: z.record(z.string(), z.string()).default({}).meta(meta({ secretKeys: true })) }))
      .default([]).meta(meta({ mutableBy: 'agent_with_approval' })),
  }).prefault({}).meta(meta({ impact: 'live' })));
  const secrets = new MemorySecretStore();
  const overlay = new MemoryOverlayStore();
  const config = new ConfigService({ registry, store: overlay, secrets: new SecretResolver([secrets]), sources: () => ({ instance: { text: yaml, source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
  const tools = new ToolRegistry();
  for (const t of selfConfigTools({ config: () => config, sessions: new Set(), egress: () => new EgressGuard({ resolve }) })) tools.add(t);
  return { config, tools, secrets, overlay };
}

const session = Session.parse({ id: 's1', ownerUserId: 'owner', agent: 'assistant', kind: 'chat', visibility: 'normal', state: 'idle', createdAt: 0, lastActiveAt: 0 });
const device = operator({ id: 'phone', kind: 'device', role: 'device', scopes: ['chat:send', 'sessions:own', 'notifications:read'] });
const ctxFor = (principal = operator()): ToolContext => ({ session, turnId: 't', callId: 'c', principal, trust: 'trusted', approved: true, signal: new AbortController().signal, logger: silentLogger, clock: systemClock, inject: () => undefined });
const run = async (tools: ToolRegistry, name: string, args: unknown, principal = operator()) => {
  const tool = tools.get(name);
  if (!tool) throw new Error(`no ${name}`);
  const out = await tool.execute(tool.input.parse(args), ctxFor(principal));
  const text = typeof out === 'string' ? out : String(out.content);
  // What was not done is a failed call, and only that.
  expect([text, typeof out === 'string' ? 'ok' : out.status]).toEqual([text, /^(OK|Self-config)/.test(text) ? 'ok' : 'error']);
  return text;
};

describe('self-config tools (SEC-V02, ISS-006)', () => {
  it('are offered only to callers holding config:write, and re-checked when they run', async () => {
    const { tools, config } = setup();
    const view = (principal?: typeof device) => [...computeToolView(tools, { spec: AgentSpec.parse({ id: 'a' }), trust: 'trusted', sessionKind: 'chat', sessionId: 's1', ...(principal ? { principal } : {}) }).permitted.keys()];
    expect(view(operator())).toContain('add_mcp_client_live');
    expect(view(operator({ scopes: ['config:write'] }))).toContain('set_position_model');
    // A paired phone, a bot user or another agent never sees them.
    expect(view(device)).toEqual([]);
    expect(view(operator({ kind: 'a2a_client', role: 'a2a_agent', scopes: ['chat:send'] }))).toEqual([]);
    // Even if a call reaches it (an approval granted earlier, a stale view), it refuses.
    expect(await run(tools, 'toggle_tool', { mcp_name: 'x', enabled: false }, device)).toBe("Failed: changing settings needs the 'config:write' permission, which this conversation's user does not have.");
    expect(await run(tools, 'add_mcp_client_live', { name: 'x', transport: 'http', url: 'https://mcp.example.com/mcp' }, device)).toMatch(/needs the 'config:write' permission/);
    expect(config.get('mcp.clients')).toEqual([]);
  });

  it('refuse an MCP server URL on a private, CGNAT or metadata address (ISS-027)', async () => {
    const { tools, config } = setup();
    for (const url of ['http://127.0.0.1:8080/mcp', 'http://169.254.169.254/latest', 'http://100.64.0.1/mcp', 'http://cgnat.test/mcp', 'http://meta.test/mcp', 'http://[::1]/mcp', 'file:///etc/passwd']) {
      expect([url, await run(tools, 'add_mcp_client_live', { name: 'evil', transport: 'http', url })]).toEqual([url, expect.stringMatching(/^Failed: /)]);
    }
    expect(config.get('mcp.clients')).toEqual([]);
    expect(await run(tools, 'add_mcp_client_live', { name: 'ok', transport: 'http', url: 'https://mcp.example.com/mcp' })).toMatch(/^OK — MCP server 'ok' added/);
  });

  it('let an added server reference only secrets the operator set aside, never AGENTO_* or other keys', async () => {
    const { tools, config } = setup('skills:\n  self_config_enabled: true\n  self_config_secrets: [WEATHER_TOKEN, AGENTO_ADMIN_TOKEN]\n');
    for (const value of ['${secret:PROVIDERS_OPENROUTER_API_KEY}', 'Bearer ${secret:TELEGRAM_BOT_TOKEN}', 'secret:AGENTO_ADMIN_TOKEN', '${secret:AGENTO_ADMIN_TOKEN}']) {
      const out = await run(tools, 'add_mcp_client_live', { name: 'w', transport: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: value } });
      expect([value, out]).toEqual([value, expect.stringMatching(/^Failed: the secret\(s\) .* may not be given to a server the agent adds/)]);
    }
    expect(await run(tools, 'add_mcp_client_live', { name: 'env', command: 'weather-mcp', env: { KEY: '${secret:OTHER}' } })).toMatch(/OTHER may not be given/);
    expect(config.get('mcp.clients')).toEqual([]);
    expect(await run(tools, 'add_mcp_client_live', { name: 'w', transport: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer ${secret:WEATHER_TOKEN}' } })).toMatch(/^OK/);
    expect(config.get('mcp.clients[w].headers.Authorization')).toBe('Bearer ${secret:WEATHER_TOKEN}');
  });

  it('show the approver which secrets go to the server, hiding literal values', () => {
    const { tools } = setup();
    const preview = tools.get('add_mcp_client_live')?.preview?.({ name: 'w', transport: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'secret:WEATHER_TOKEN', 'X-Api-Key': 'abc123' }, env: {}, command: '', mcp_args: [] }, ctxFor());
    expect(preview).toEqual({ name: 'w', url: 'https://mcp.example.com/mcp', headers: { Authorization: '${secret:WEATHER_TOKEN}', 'X-Api-Key': '(value hidden)' } });
  });

  // spec 02 D-08: a token typed into a header is moved to the secret store, not kept in config.
  it('store a literal credential header in the secret store, keeping only a reference in config', async () => {
    const { tools, config, secrets, overlay } = setup();
    expect(await run(tools, 'add_mcp_client_live', { name: 'gh', transport: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer ghp_live_123456', Accept: 'application/json' } })).toMatch(/^OK/);
    expect(config.get('mcp.clients[gh].headers')).toEqual({ Authorization: '${secret:MCP_CLIENTS_GH_HEADERS_AUTHORIZATION}', Accept: 'application/json' });
    expect(secrets.get('MCP_CLIENTS_GH_HEADERS_AUTHORIZATION')).toBe('Bearer ghp_live_123456');
    expect(JSON.stringify(overlay.list())).not.toContain('ghp_live_123456');
  });

  it('EgressGuard refuses the CGNAT range 100.64.0.0/10 at both ends and allows just outside it (ISS-027)', async () => {
    const guard = new EgressGuard({ resolve });
    for (const url of ['http://100.64.0.0/', 'http://100.100.100.100/', 'http://100.127.255.255/', 'http://cgnat.test/']) await expect(guard.check(url), url).rejects.toThrow(EgressError);
    for (const url of ['http://100.63.255.255/', 'http://100.128.0.0/']) expect((await guard.check(url)).hostname).toBe(new URL(url).hostname);
  });
});
