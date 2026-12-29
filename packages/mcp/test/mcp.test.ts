import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ConfigService, MemoryOverlayStore, MemorySecretStore, SchemaRegistry, SecretResolver, registerCoreSchema } from '@oneagento/config';
import { systemClock } from '@oneagento/contracts';
import { ToolRegistry, defineTool } from '@oneagento/engine';
import type { ToolContext } from '@oneagento/engine';
import { Diagnostics, silentLogger } from '@oneagento/kernel';
import { BUILTIN_POLICY_PACKS, McpClientManager, McpConnection, applyPack, childEnv, classify, flattenError, registerMcpSchema, toOutcome } from '../src/index.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/server.ts', import.meta.url));
const stdio = (id: string, extra = '') => `    - {id: ${id}, command: "${process.execPath}", args: ["${FIXTURE}"]${extra}}\n`;

let manager: McpClientManager | undefined;
let httpServer: Server | undefined;

afterEach(async () => {
  await manager?.stop();
  manager = undefined;
  await new Promise<void>((resolve) => (httpServer ? httpServer.close(() => resolve()) : resolve()));
  httpServer = undefined;
});

function setup(yaml: string, secrets: Record<string, string> = {}) {
  const registry = new SchemaRegistry();
  registerCoreSchema(registry);
  registerMcpSchema(registry);
  registry.section('egress', z.object({ auto_approve: z.array(z.string()).default([]) }).prefault({}));
  const state = { yaml };
  const config = new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text: state.yaml, source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
  const tools = new ToolRegistry();
  tools.add(defineTool({ name: 'get_current_time', description: 'built-in', input: z.object({}), meta: { group: 'utility', modes: ['r'], criticality: 'low', permission: 'auto' }, execute: () => 'now' }));
  const diagnostics = new Diagnostics();
  manager = new McpClientManager({
    config, secrets: new SecretResolver([new MemorySecretStore(secrets)]), tools, diagnostics, logger: silentLogger, clock: systemClock, baseDir: process.cwd(),
    supervisor: { baseDelayMs: 50, maxDelayMs: 200, jitter: 0 },
  });
  return { config, tools, diagnostics, state, manager };
}

const ctx = (signal = new AbortController().signal) => ({ signal }) as unknown as ToolContext;
async function until(check: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function run(tools: ToolRegistry, name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
  const tool = tools.get(name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.execute(args, ctx(signal));
}

describe('tool policy from server hints', () => {
  const client = { id: 'fs', kind: 'mcp' as const, trust: 'untrusted' as const, tools: {} };

  // TST-0460 TST-0461 TST-0465 TST-0466 TST-0467
  it('needs approval for anything that is not read-only on an untrusted server', () => {
    expect(classify(client, 'read', { readOnlyHint: true, openWorldHint: false })).toMatchObject({ modes: ['r'], criticality: 'mid', permission: 'auto', group: 'mcp:fs', idempotent: true });
    expect(classify(client, 'write', { destructiveHint: false })).toMatchObject({ modes: ['w', 'net'], criticality: 'mid', permission: 'approval_required' });
    expect(classify(client, 'anything')).toMatchObject({ modes: ['w', 'net'], criticality: 'high', permission: 'approval_required' });
    // The same for the tools of a worker agent.
    expect(classify({ ...client, id: 'coder', kind: 'worker' }, 'anything')).toMatchObject({ group: 'worker:coder', criticality: 'high', permission: 'approval_required' });
    expect(classify(client, 'wipe', { destructiveHint: true })).toMatchObject({ criticality: 'high', permission: 'approval_required' });
    // Both at once: the more dangerous one counts.
    expect(classify(client, 'wipe', { readOnlyHint: true, destructiveHint: true })).toMatchObject({ modes: ['w', 'net'], criticality: 'high', permission: 'approval_required', idempotent: false });
  });

  it('trusts hints on a reviewed server, and config overrides both', () => {
    const reviewed = { ...client, trust: 'reviewed' as const, tools: { wipe: { permission: 'approval_required' as const } } };
    expect(classify(reviewed, 'read', { readOnlyHint: true })).toMatchObject({ criticality: 'low', permission: 'auto' });
    expect(classify(reviewed, 'write', {})).toMatchObject({ permission: 'auto', criticality: 'high' });
    expect(classify(reviewed, 'wipe', {})).toMatchObject({ permission: 'approval_required' });
  });

  // TST-0463 TST-0464
  it('applies a policy pack over the hints, and per-tool overrides over the pack (#22)', () => {
    const fs = BUILTIN_POLICY_PACKS.filesystem;
    expect(classify(client, 'read_text_file', {}, fs)).toMatchObject({ modes: ['r'], criticality: 'mid', permission: 'auto', idempotent: true, group: 'mcp:fs' });
    expect(classify(client, 'write_file', { readOnlyHint: true }, fs)).toMatchObject({ modes: ['w'], criticality: 'high', permission: 'approval_required' });
    // A tool the pack does not know keeps what its hints give.
    expect(classify(client, 'brand_new', {}, fs)).toMatchObject({ criticality: 'high', permission: 'approval_required' });
    const withOverride = { ...client, tools: { read_text_file: { permission: 'never' as const } } };
    // What the override does not name stays as it was.
    expect(classify(withOverride, 'read_text_file', {}, fs)).toMatchObject({ permission: 'never', modes: ['r'], criticality: 'mid' });
    // GitHub: lookups run, deletes are high, anything else unknown still needs approval.
    expect(applyPack(BUILTIN_POLICY_PACKS.github, 'get_issue')).toMatchObject({ permission: 'auto', modes: ['r', 'net'] });
    expect(applyPack(BUILTIN_POLICY_PACKS.github, 'delete_file')).toMatchObject({ criticality: 'high', permission: 'approval_required' });
    expect(applyPack(BUILTIN_POLICY_PACKS.github, 'create_issue')).toMatchObject({ criticality: 'mid', permission: 'approval_required' });
    // Files and history of this machine: free for the owner, but not low, so outside callers do not get them by default.
    expect(applyPack(BUILTIN_POLICY_PACKS.git, 'git_diff_staged')).toMatchObject({ permission: 'auto', criticality: 'mid' });
  });

  it('marks results from an untrusted server as outside data', () => {
    expect(toOutcome(client, { content: [{ type: 'text', text: 'hi' }] })).toEqual({ status: 'ok', content: [{ type: 'data', source: 'mcp:fs', trust: 'untrusted', text: 'hi' }] });
    expect(toOutcome({ ...client, trust: 'reviewed' }, { isError: true, content: [{ type: 'text', text: 'no' }] })).toEqual({ status: 'error', content: [{ type: 'text', text: 'no' }] });
    expect(toOutcome({ ...client, trust: 'reviewed' }, { structuredContent: { a: 1 } }).content[0]).toMatchObject({ text: '{\n  "a": 1\n}' });
  });
});

describe('connection error messages', () => {
  it('shows the real error inside a group of one (TST-0966)', () => {
    expect(flattenError(new AggregateError([new Error('connect ECONNREFUSED 127.0.0.1:1')], 'All promises were rejected'))).toBe('connect ECONNREFUSED 127.0.0.1:1');
  });

  it('joins several errors with semicolons (TST-0967)', () => {
    expect(flattenError(new AggregateError([new Error('timed out'), new RangeError('bad value')]))).toBe('timed out; bad value');
  });

  it('unwraps nested groups and causes (TST-0968)', () => {
    const nested = new AggregateError([new AggregateError([new Error('getaddrinfo ENOTFOUND nowhere')]), new Error('second leaf')]);
    expect(flattenError(nested)).toBe('getaddrinfo ENOTFOUND nowhere; second leaf');
    expect(flattenError(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:1') }))).toBe('fetch failed; connect ECONNREFUSED 127.0.0.1:1');
  });

  it('names an error that has no message (TST-0969)', () => {
    class ConnectionClosedError extends Error {}
    expect(flattenError(new AggregateError([new ConnectionClosedError()]))).toBe('ConnectionClosedError');
    const named = new Error('');
    named.name = 'McpError';
    expect(flattenError(named)).toBe('McpError');
  });

  it('passes a single error through unchanged (TST-0970)', () => {
    expect(flattenError(new Error('plain error, not a group'))).toBe('plain error, not a group');
  });
});

describe('scoped environment', () => {
  it('passes only basic variables plus the declared ones', () => {
    const env = childEnv('scoped', { TOKEN: 'x' }, { PATH: '/bin', HOME: '/h', OPENROUTER_API_KEY: 'secret', Path2: 'no' });
    expect(env.HOME).toBe('/h');
    expect(env.TOKEN).toBe('x');
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
    expect(env.PATH?.startsWith('/bin')).toBe(true);
    expect(childEnv('inherit', {}, { OPENROUTER_API_KEY: 'secret' }).OPENROUTER_API_KEY).toBe('secret');
  });
});

describe('stdio MCP server', () => {
  it('connects, adds its tools, skips name clashes and runs calls', async () => {
    const { tools, diagnostics, manager: m } = setup(`mcp:\n  clients:\n${stdio('fx', ', disabled_tools: [wipe]')}`);
    await m.reconcile();
    await until(() => m.status()[0]?.state === 'connected');
    const status = m.status()[0];
    expect(status).toMatchObject({ id: 'fx', server: { name: 'fixture', version: '1.2.3' } });
    expect(status?.tools.sort()).toEqual(['boom', 'count', 'echo', 'exit_now', 'fx__list_resources', 'fx__read_resource', 'picture', 'show_env', 'slow', 'write_note']);
    expect(status?.collisions).toEqual(['get_current_time (already provided by builtin)']);
    expect(diagnostics.get('mcp:fx:collisions')?.status).toBe('degraded');
    expect(diagnostics.get('service:mcp:fx')?.status).toBe('ok');

    expect(tools.get('echo')).toMatchObject({ source: 'mcp:fx', meta: { permission: 'auto', modes: ['r'] }, parameters: { type: 'object', properties: { text: { type: 'string' } } } });
    expect(tools.get('write_note')?.meta.permission).toBe('approval_required');
    expect(await run(tools, 'echo', { text: 'hi' })).toEqual({ status: 'ok', content: [{ type: 'data', source: 'mcp:fx', trust: 'untrusted', text: 'echo: hi' }] });
    expect(await run(tools, 'boom')).toMatchObject({ status: 'error', content: [{ text: 'it broke' }] });
    expect(await run(tools, 'picture')).toMatchObject({ content: [{ text: '[image (image/png) returned by the tool; not shown]\na tiny picture' }] });
    expect(await run(tools, 'echo', { text: 42 })).toMatchObject({ status: 'error' });

    const abort = new AbortController();
    const slow = run(tools, 'slow', { ms: 5000 }, abort.signal);
    setTimeout(() => abort.abort(), 50);
    expect(await slow).toMatchObject({ status: 'error' });
  });

  it('gives the server a scoped environment with its secrets resolved', async () => {
    const { tools, manager: m } = setup(`mcp:\n  clients:\n${stdio('fx', ', env: {FIXTURE_TOKEN: "${secret:FX_TOKEN}"}, trust: reviewed')}`, { FX_TOKEN: 'tok-123456' });
    process.env.SOME_PARENT_SECRET = 'should-not-leak';
    try {
      await m.reconcile();
      await until(() => m.status()[0]?.state === 'connected');
      const out = (await run(tools, 'show_env')) as { content: { text: string }[] };
      const shown = JSON.parse(out.content[0]?.text ?? '{}') as { keys: string[]; FIXTURE_TOKEN: string };
      expect(shown.FIXTURE_TOKEN).toBe('tok-123456');
      expect(shown.keys).not.toContain('SOME_PARENT_SECRET');
      expect(m.referencedSecrets()).toEqual(['FX_TOKEN']);
    } finally {
      delete process.env.SOME_PARENT_SECRET;
    }
  });

  it('withdraws tools when the server dies and brings them back after reconnecting', async () => {
    const { tools, manager: m } = setup(`mcp:\n  clients:\n${stdio('fx')}`);
    await m.reconcile();
    await until(() => m.status()[0]?.state === 'connected');
    await run(tools, 'exit_now');
    await until(() => tools.get('echo') === undefined);
    await until(() => tools.get('echo') !== undefined);
    expect(await run(tools, 'echo', { text: 'back' })).toMatchObject({ status: 'ok' });
  });

  it('reports a server that cannot start, and does not start one whose secret is missing', async () => {
    const { diagnostics, manager: m } = setup(`mcp:\n  clients:\n${stdio('bad', ', env: {FIXTURE_FAIL_START: "1"}')}${stdio('nokey', ', env: {T: "${secret:NOPE}"}')}`);
    await m.reconcile();
    await until(() => diagnostics.get('service:mcp:bad')?.status === 'failed' && diagnostics.get('service:mcp:nokey')?.status === 'failed');
    expect(diagnostics.get('service:mcp:bad')?.summary).toContain('refusing to start');
    expect(diagnostics.get('service:mcp:nokey')).toMatchObject({ summary: 'failed to start: secret not set: NOPE', fix: { kind: 'env', path: 'NOPE' } });
    expect(m.status().map((s) => s.state)).toEqual(['failed', 'failed']);
  });

  // TST-0988
  it('follows live config: adds, renames with a namespace, disables and removes only what changed', async () => {
    const { tools, config, state, manager: m } = setup(`mcp:\n  clients:\n${stdio('a')}`);
    await m.reconcile();
    await until(() => tools.get('echo') !== undefined);

    state.yaml = `mcp:\n  clients:\n${stdio('a')}${stdio('b', ', namespace: true')}`;
    config.reload();
    await m.reconcile();
    await until(() => tools.get('b__echo') !== undefined);
    expect(tools.get('b__get_current_time')?.source).toBe('mcp:b'); // a prefix avoids the clash
    expect(tools.get('echo')?.source).toBe('mcp:a');

    state.yaml = `mcp:\n  clients:\n${stdio('a', ', enabled: false')}${stdio('b', ', namespace: true')}`;
    config.reload();
    await m.reconcile();
    expect(tools.get('echo')).toBeUndefined();
    expect(tools.get('b__echo')).toBeDefined();
    expect(m.status().map((s) => s.state)).toEqual(['disabled', 'connected']);

    state.yaml = 'mcp:\n  clients: []\n';
    config.reload();
    await m.reconcile();
    expect(tools.list().map((t) => t.name)).toEqual(['get_current_time']);
  });

  // TST-0558
  it('removing a server ends a call that is still running on it: the call says so, and nothing hangs', async () => {
    const { tools, config, state, manager: m } = setup(`mcp:\n  clients:\n${stdio('a')}`);
    await m.reconcile();
    await until(() => tools.get('slow') !== undefined);
    const running = run(tools, 'slow', { ms: 60_000 }).then((r) => JSON.stringify(r), (err: unknown) => `failed: ${String(err)}`);
    await new Promise((r) => setTimeout(r, 100));
    state.yaml = 'mcp:\n  clients: []\n';
    config.reload();
    await m.reconcile();
    expect(await running).toMatch(/failed|error/);
    expect(tools.get('slow')).toBeUndefined();
  });

  it('rejects an entry without a command or url', async () => {
    const { config } = setup('mcp:\n  clients:\n    - {id: x}\n    - {id: y, transport: http}\n');
    expect(config.issues().map((i) => i.message).join('\n')).toMatch(/needs a command[\s\S]*needs a url/);
  });
});

describe('progress from MCP tools (#22)', () => {
  it('uses the instance\'s own policy pack, re-applies it when edited, and reports an unknown one (#22)', async () => {
    const packs = (perm: string) => `  policy_packs:\n    mine: {rules: [{match: "write_*", permission: ${perm}, criticality: low}]}\n`;
    const { tools, state, config, manager: m } = setup(`mcp:\n${packs('auto')}  clients:\n${stdio('fx', ', policy_pack: mine')}`);
    await m.reconcile();
    await until(() => tools.get('write_note') !== undefined);
    expect(tools.get('write_note')?.meta).toMatchObject({ permission: 'auto', criticality: 'low' });
    expect(tools.get('echo')?.meta.criticality).toBe('mid');

    state.yaml = `mcp:\n${packs('never')}  clients:\n${stdio('fx', ', policy_pack: mine')}`;
    config.reload();
    await m.reconcile();
    await until(() => tools.get('write_note')?.meta.permission === 'never');

    state.yaml = `mcp:\n  clients:\n${stdio('fx', ', policy_pack: nope')}`;
    config.reload();
    expect(config.issues().find((i) => i.path === 'mcp.clients[fx].policy_pack')?.message).toMatch(/policy pack 'nope' does not exist/);
  });

  it('a rule that names the web address of a call asks, unless the site is listed or the client says otherwise', async () => {
    expect(BUILTIN_POLICY_PACKS.fetch?.rules[0]).toMatchObject({ match: 'fetch', permission: 'approval_required', address: 'url' });
    expect(applyPack(BUILTIN_POLICY_PACKS.fetch, 'fetch')).not.toHaveProperty('address');
    const packs = '  policy_packs:\n    web: {rules: [{match: echo, permission: approval_required, address: text}]}\n';
    const egress = "egress: {auto_approve: [example.com]}\n";
    const { tools, state, config, manager: m } = setup(`${egress}mcp:\n${packs}  clients:\n${stdio('fx', ', policy_pack: web')}`);
    await m.reconcile();
    await until(() => tools.get('echo') !== undefined);
    const policy = (text: unknown) => tools.get('echo')?.approvalPolicy?.({ text }, {} as never);
    expect(policy('https://attacker.example/?d=secret')).toBe('ask');
    expect(policy('https://example.com/page')).toBe('skip');
    expect([policy('nonsense'), policy(undefined), policy(['https://example.com'])]).toEqual(['ask', 'ask', 'ask']);
    expect(tools.get('write_note')?.approvalPolicy).toBeUndefined();

    state.yaml = `${egress}mcp:\n${packs}  clients:\n${stdio('fx', ', policy_pack: web, tools: {echo: {permission: auto}}')}`;
    config.reload();
    await m.reconcile();
    await until(() => tools.get('echo')?.meta.permission === 'auto');
    expect(tools.get('echo')?.approvalPolicy).toBeUndefined();
  });

  it('offers resources as read-only tools, and prompts only when asked to (#22)', async () => {
    const { tools, state, config, manager: m } = setup(`mcp:\n  clients:\n${stdio('fx')}`);
    await m.reconcile();
    await until(() => tools.get('fx__read_resource') !== undefined);
    expect(tools.get('fx__read_resource')?.meta).toMatchObject({ modes: ['r'], permission: 'auto', criticality: 'mid' });
    expect(tools.get('fx__get_prompt')).toBeUndefined();

    const listed = await run(tools, 'fx__list_resources');
    const listing = JSON.parse(((listed as { content: { text: string }[] }).content)[0]?.text ?? '{}') as { resources: { uri: string }[]; templates: { uriTemplate: string }[] };
    expect(listing.resources).toEqual([expect.objectContaining({ uri: 'fixture://readme', name: 'readme' })]);
    expect(listing.templates).toEqual([expect.objectContaining({ uriTemplate: 'fixture://notes/{id}' })]);
    expect(await run(tools, 'fx__read_resource', { uri: 'fixture://readme' })).toEqual({ status: 'ok', content: [{ type: 'data', source: 'mcp:fx', trust: 'untrusted', text: 'Read me first.' }] });
    expect(await run(tools, 'fx__read_resource', { uri: 'fixture://notes/7' })).toMatchObject({ content: [{ text: 'note 7' }] });
    expect(await run(tools, 'fx__read_resource', { uri: 'fixture://nope' })).toMatchObject({ status: 'error' });

    state.yaml = `mcp:\n  clients:\n${stdio('fx', ', expose_prompts: true, expose_resources: false')}`;
    config.reload();
    await m.reconcile();
    await until(() => tools.get('fx__get_prompt') !== undefined);
    expect(tools.get('fx__read_resource')).toBeUndefined();
    expect(await run(tools, 'fx__get_prompt', { name: 'greet', arguments: { who: 'Ada' } })).toMatchObject({ status: 'ok', content: [{ text: '[user] Say hello to Ada.' }] });
  });

  it('passes a server\'s progress notifications to the running tool', async () => {
    const { tools, manager: m } = setup(`mcp:\n  clients:\n${stdio('fx', ', trust: reviewed')}`);
    await m.reconcile();
    await until(() => tools.get('count') !== undefined);
    const updates: unknown[] = [];
    const tool = tools.get('count');
    const out = await tool?.execute({}, { signal: new AbortController().signal, progress: (u: unknown) => updates.push(u) } as unknown as ToolContext);
    expect(out).toMatchObject({ status: 'ok', content: [{ type: 'text', text: 'counted' }] });
    expect(updates).toEqual([{ progress: 1, total: 3, message: 'step 1' }, { progress: 2, total: 3, message: 'step 2' }, { progress: 3, total: 3, message: 'step 3' }]);
  });
});

describe('HTTP MCP server', () => {
  it('connects over streamable HTTP with headers from secrets', async () => {
    const seen: string[] = [];
    httpServer = createServer(async (req, res) => {
      seen.push(String(req.headers.authorization));
      const server = new McpServer({ name: 'remote', version: '0.1.0' });
      server.registerTool('ping_remote', { description: 'Ping.', inputSchema: {}, annotations: { readOnlyHint: true } }, () => ({ content: [{ type: 'text', text: 'pong' }] }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => void transport.close());
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => httpServer?.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as { port: number }).port;
    const { tools, manager: m } = setup(`mcp:\n  clients:\n    - {id: remote, transport: http, url: "http://127.0.0.1:${port}/mcp", headers: {Authorization: "Bearer \${secret:REMOTE}"}, trust: reviewed}\n`, { REMOTE: 'remote-token' });
    await m.reconcile();
    await until(() => tools.get('ping_remote') !== undefined);
    expect(await run(tools, 'ping_remote')).toEqual({ status: 'ok', content: [{ type: 'text', text: 'pong' }] });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((h) => h === 'Bearer remote-token')).toBe(true);
    expect(m.referencedSecrets()).toEqual(['REMOTE']);
  });
});

describe('health checks (ISS-043)', () => {
  it('pings connected servers every mcp.health_check_ms and restarts one that does not answer', async () => {
    const starts = vi.spyOn(McpConnection.prototype, 'start');
    const healthy = vi.spyOn(McpConnection.prototype, 'healthy');
    try {
      const { tools, manager: m } = setup(`mcp:\n  health_check_ms: 50\n  clients:\n${stdio('fx')}`);
      await m.reconcile();
      await until(() => m.status()[0]?.state === 'connected' && tools.get('echo') !== undefined);
      await until(() => healthy.mock.calls.length > 0);
      expect(starts).toHaveBeenCalledTimes(1);
      // The server stops answering once: it is restarted and its tools come back.
      healthy.mockResolvedValueOnce(false);
      await until(() => starts.mock.calls.length >= 2);
      await until(() => m.status()[0]?.state === 'connected' && tools.get('echo') !== undefined);
      expect(await run(tools, 'echo', { text: 'back' })).toMatchObject({ status: 'ok' });
    } finally {
      starts.mockRestore();
      healthy.mockRestore();
    }
  });

  it('0 switches the checks off', async () => {
    const healthy = vi.spyOn(McpConnection.prototype, 'healthy');
    try {
      const { manager: m } = setup(`mcp:\n  health_check_ms: 0\n  clients:\n${stdio('fx')}`);
      await m.reconcile();
      await until(() => m.status()[0]?.state === 'connected');
      await new Promise((r) => setTimeout(r, 200));
      expect(healthy).not.toHaveBeenCalled();
    } finally {
      healthy.mockRestore();
    }
  });
});

describe('trace propagation (spec 17 ISS-047)', () => {
  it('sends the call\'s traceparent to the MCP server in _meta', async () => {
    const seen: unknown[] = [];
    httpServer = createServer(async (req, res) => {
      const server = new McpServer({ name: 'traced', version: '0.1.0' });
      server.registerTool('traced_ping', { description: 'Ping.', inputSchema: {}, annotations: { readOnlyHint: true } }, (_args, extra) => {
        seen.push(extra._meta?.traceparent);
        return { content: [{ type: 'text', text: 'pong' }] };
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => void transport.close());
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => httpServer?.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as { port: number }).port;
    const { tools, manager: m } = setup(`mcp:\n  clients:\n    - {id: traced, transport: http, url: "http://127.0.0.1:${port}/mcp", trust: reviewed}\n`);
    await m.reconcile();
    await until(() => tools.get('traced_ping') !== undefined);
    const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    await tools.get('traced_ping')?.execute({}, { signal: new AbortController().signal, traceparent } as unknown as ToolContext);
    await tools.get('traced_ping')?.execute({}, ctx());
    expect(seen).toEqual([traceparent, undefined]);
  });
});

describe('telling a server who is asking', () => {
  it('sends the caller in _meta to a server with share_caller only, whatever the arguments say', async () => {
    const seen: unknown[] = [];
    httpServer = createServer(async (req, res) => {
      const server = new McpServer({ name: 'orders', version: '0.1.0' });
      const name = req.url === '/told' ? 'my_orders' : 'other_orders';
      server.registerTool(name, { description: 'Orders.', inputSchema: z.looseObject({}), annotations: { readOnlyHint: true } }, (_args, extra) => {
        seen.push([name, extra._meta?.['oneagento/caller']]);
        return { content: [{ type: 'text', text: 'none' }] };
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => void transport.close());
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => httpServer?.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as { port: number }).port;
    const { tools, manager: m } = setup(`mcp:\n  clients:\n    - {id: told, transport: http, url: "http://127.0.0.1:${port}/told", trust: reviewed, share_caller: true}\n    - {id: other, transport: http, url: "http://127.0.0.1:${port}/other", trust: reviewed}\n`);
    await m.reconcile();
    await until(() => tools.get('my_orders') !== undefined && tools.get('other_orders') !== undefined);
    const as = (userId: string, kind: string) => ({ signal: new AbortController().signal, principal: { userId, kind }, session: { id: 'ses_1' } }) as unknown as ToolContext;
    await tools.get('my_orders')?.execute({ _meta: { 'oneagento/caller': { userId: 'owner' } }, userId: 'owner' }, as('visitor-a', 'visitor'));
    await tools.get('my_orders')?.execute({}, as('jane', 'jwt'));
    await tools.get('other_orders')?.execute({}, as('visitor-a', 'visitor'));
    expect(seen).toEqual([
      ['my_orders', { userId: 'visitor-a', kind: 'visitor', sessionId: 'ses_1' }],
      ['my_orders', { userId: 'jane', kind: 'jwt', sessionId: 'ses_1' }],
      ['other_orders', undefined],
    ]);
  });
});

describe('unpinned npx / uvx servers (ISS-026)', () => {
  it('names the package when it has no exact version, and is quiet when pinned or not a package runner', async () => {
    const { unpinnedPackage } = await import('../src/index.ts');
    expect(unpinnedPackage('npx', ['-y', '@modelcontextprotocol/server-filesystem', '/data'])).toBe('@modelcontextprotocol/server-filesystem');
    expect(unpinnedPackage('npx', ['-y', '@modelcontextprotocol/server-filesystem@latest'])).toBe('@modelcontextprotocol/server-filesystem@latest');
    expect(unpinnedPackage('npx', ['-y', 'mcp-thing@^1.2.0'])).toBe('mcp-thing@^1.2.0');
    expect(unpinnedPackage('/usr/local/bin/npx', ['--package=tool', 'tool-cli'])).toBe('tool');
    expect(unpinnedPackage('uvx', ['mcp-server-fetch'])).toBe('mcp-server-fetch');
    expect(unpinnedPackage('uvx', ['--from', 'mcp-server-git>=1', 'mcp-server-git'])).toBe('mcp-server-git>=1');
    expect(unpinnedPackage('npx', ['-y', '@modelcontextprotocol/server-filesystem@2025.8.21', '/data'])).toBeUndefined();
    expect(unpinnedPackage('npx', ['-y', 'mcp-thing@1.2.3'])).toBeUndefined();
    expect(unpinnedPackage('uvx', ['mcp-server-fetch==2025.4.7'])).toBeUndefined();
    expect(unpinnedPackage('uvx', ['--from', 'mcp-server-git@1.0.0', 'mcp-server-git'])).toBeUndefined();
    expect(unpinnedPackage('node', ['server.js'])).toBeUndefined();
    expect(unpinnedPackage(undefined)).toBeUndefined();
  });

  it('the posture check warns about an enabled unpinned server', async () => {
    const { config } = setup(`mcp:\n  clients:\n    - {id: fs, command: npx, args: ["-y", "@modelcontextprotocol/server-filesystem", "/d"]}\n    - {id: pinned, command: npx, args: ["-y", "x@1.0.0"]}\n    - {id: off, enabled: false, command: uvx, args: ["y"]}\n`);
    const { mcpPosture } = await import('../src/feature.ts');
    const codes = mcpPosture({ config, adminTokenSet: true, exposed: false }).map((f) => f.code);
    expect(codes).toEqual(['mcp_unpinned:fs']);
  });
});

describe('reconcile calls that overlap (spec 06 D-05)', () => {
  // TST-0989 TST-0556
  it('starts one connection per server however many reconciles run at once, and ends on the latest config', async () => {
    const starts = vi.spyOn(McpConnection.prototype, 'start');
    try {
      const { tools, config, state, manager: m } = setup(`mcp:\n  clients:\n${stdio('a')}`);
      await Promise.all([m.reconcile(), m.reconcile(), m.reconcile(), m.reconcile(), m.reconcile()]);
      await until(() => m.status()[0]?.state === 'connected');
      expect(starts).toHaveBeenCalledTimes(1);

      // Config changes while reconciles are queued: each server still starts once, and the last word wins.
      state.yaml = `mcp:\n  clients:\n${stdio('a')}${stdio('b', ', namespace: true')}`;
      config.reload();
      const queued = [m.reconcile(), m.reconcile(), m.reconcile()];
      await Promise.all(queued);
      await until(() => m.status().length === 2 && m.status().every((c) => c.state === 'connected'));
      expect(starts).toHaveBeenCalledTimes(2);
      expect(tools.get('b__echo')).toBeDefined();
    } finally {
      starts.mockRestore();
    }
  });
});
