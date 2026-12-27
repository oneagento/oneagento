/** MCP servers that crash, hang or change while in use (P8-05 chaos). */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigService, MemoryOverlayStore, MemorySecretStore, SchemaRegistry, SecretResolver, registerCoreSchema } from '@oneagento/config';
import { systemClock } from '@oneagento/contracts';
import { ToolRegistry } from '@oneagento/engine';
import type { ToolContext } from '@oneagento/engine';
import { Diagnostics, silentLogger } from '@oneagento/kernel';
import { McpClientManager, registerMcpSchema } from '../src/index.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/chaos-server.ts', import.meta.url));
let manager: McpClientManager | undefined;
let log: string;
afterEach(async () => {
  await manager?.stop();
  manager = undefined;
  for (const pid of alive()) process.kill(pid, 'SIGKILL');
});

const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
const pids = () => lines().filter((l) => l.startsWith('pid ')).map((l) => Number(l.slice(4)));
const alive = () => pids().filter((pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
});

function setup(env: Record<string, string> = {}, more = '', ids = ['chaos']) {
  const dir = mkdtempSync(join(tmpdir(), 'agento-mcp-chaos-'));
  log = join(dir, 'log');
  const vars = { CHAOS_LOG: log, ...env };
  const state = { yaml: `mcp:\n${more}  clients:\n${ids.map((id) => `    - id: ${id}\n      command: "${process.execPath}"\n      args: ["${FIXTURE}"]\n      trust: reviewed\n      call_timeout_ms: 400\n      env: {${Object.entries(vars).map(([k, v]) => `${k}: "${v}"`).join(', ')}}\n`).join('')}` };
  const registry = new SchemaRegistry();
  registerCoreSchema(registry);
  registerMcpSchema(registry);
  const config = new ConfigService({ registry, store: new MemoryOverlayStore(), sources: () => ({ instance: { text: state.yaml, source: 'agento.yaml' }, profile: () => undefined, env: {} }) });
  const tools = new ToolRegistry();
  const m = new McpClientManager({
    config, secrets: new SecretResolver([new MemorySecretStore({})]), tools, diagnostics: new Diagnostics(), logger: silentLogger, clock: systemClock, baseDir: dir,
    supervisor: { baseDelayMs: 20, maxDelayMs: 50, jitter: 0 },
  });
  manager = m;
  const run = (name: string, args: Record<string, unknown>) => tools.get(name)?.execute(args, { signal: new AbortController().signal } as unknown as ToolContext) as Promise<{ status: string; content: unknown }>;
  return { m, tools, run, dir, state, config };
}
const back = (tools: ToolRegistry) => expect.poll(() => tools.get('lookup') !== undefined, { timeout: 8000 }).toBe(true);

describe('an MCP server that fails during a call', () => {
  it('crash: the call fails, the server comes back, and nothing is run twice', async () => {
    const { m, tools, run } = setup();
    await m.reconcile();
    expect(await run('lookup', { how: 'crash', id: 'a' })).toMatchObject({ status: 'error', content: expect.stringContaining("MCP server 'chaos' failed") });
    await back(tools);
    expect(JSON.stringify(await run('lookup', { how: 'ok', id: 'b' }))).toContain('found b');
    expect(lines().filter((l) => l === 'lookup a')).toHaveLength(1);
    expect(alive()).toHaveLength(1);
  });

  it('hang, thrown error and lines that are not JSON-RPC: only that call is affected', async () => {
    const { m, run } = setup();
    await m.reconcile();
    const [hung, fine, broke, noisy] = await Promise.all([run('lookup', { how: 'hang', id: '1' }), run('lookup', { how: 'ok', id: '2' }), run('lookup', { how: 'throw', id: '3' }), run('lookup', { how: 'garbage', id: '4' })]);
    expect(hung.status).toBe('error');
    expect(JSON.stringify(fine)).toContain('found 2');
    expect(JSON.stringify(broke)).toContain('lookup exploded');
    expect(JSON.stringify(noisy)).toContain('found 4');
    expect(alive()).toHaveLength(1);
  });
});

describe('MCP processes are not left behind', () => {
  it('stopping while servers are still connecting ends their processes and starts none again, without waiting for the connect timeout', async () => {
    const { m } = setup({ CHAOS_MODE: 'hang-start' }, '  connect_timeout_ms: 20000\n', ['one', 'two', 'three']);
    void m.reconcile();
    await expect.poll(() => alive().length, { timeout: 8000 }).toBe(3);
    const started = Date.now();
    await m.stop();
    expect(Date.now() - started).toBeLessThan(4500);
    await expect.poll(alive, { timeout: 3000 }).toEqual([]);
    expect(pids()).toHaveLength(3);
  });

  it('removing a server from the config while it is still connecting ends its process too', async () => {
    const { m, state, config } = setup({ CHAOS_MODE: 'hang-start' }, '  connect_timeout_ms: 600\n');
    void m.reconcile();
    await expect.poll(() => alive().length, { timeout: 8000 }).toBe(1);
    state.yaml = 'mcp:\n  clients: []\n';
    config.reload();
    await m.reconcile();
    await expect.poll(alive, { timeout: 4000 }).toEqual([]);
  });

  // TST-0565
  it('a health check that ends after the shutdown starts nothing', async () => {
    const { m, tools } = setup({}, '  health_check_ms: 15\n');
    await m.reconcile();
    await back(tools);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 7));
    await m.stop();
    await new Promise((r) => setTimeout(r, 300));
    expect(alive()).toEqual([]);
    expect(pids()).toHaveLength(1);
  });
});

describe('a server that changes its tools while running', () => {
  it('has its new tools offered without a restart', async () => {
    const { m, tools, run } = setup();
    await m.reconcile();
    expect(tools.get('late_tool')).toBeUndefined();
    await run('grow', {});
    await expect.poll(() => tools.get('late_tool') !== undefined, { timeout: 3000 }).toBe(true);
    expect(JSON.stringify(await run('late_tool', {}))).toContain('late');
    expect(pids()).toHaveLength(1);
  });
});

describe('servers that connect at different speeds', () => {
  const entry = (id: string, mode: string) => `    - id: ${id}\n      command: "${process.execPath}"\n      args: ["${FIXTURE}"]\n      env: {CHAOS_LOG: "${log}", CHAOS_MODE: "${mode}"}\n`;

  it('one that hangs does not keep the tools of the others away', async () => {
    const { m, tools, state, config } = setup();
    state.yaml = `mcp:\n  connect_timeout_ms: 20000\n  clients:\n${entry('stuck', 'hang-start')}${entry('fine', '')}`;
    config.reload();
    void m.reconcile();
    await back(tools);
    expect(tools.get('lookup')?.source).toBe('mcp:fine');
    expect(m.status().map((s) => s.state)).toEqual(['connecting', 'connected']);
  });

  it('with the same tool name, the first in the config provides it, also when it connects last', async () => {
    const { m, tools, state, config } = setup();
    state.yaml = `mcp:\n  clients:\n${entry('first', 'slow-start')}${entry('second', '')}`;
    config.reload();
    const done = m.reconcile();
    await back(tools);
    expect(tools.get('lookup')?.source).toBe('mcp:second');
    writeFileSync(`${log}.go`, '');
    await done;
    expect(tools.get('lookup')?.source).toBe('mcp:first');
    const [first, second] = m.status();
    expect(first).toMatchObject({ state: 'connected', collisions: [] });
    expect(first?.tools).toContain('lookup');
    expect(second?.tools).not.toContain('lookup');
    expect(second?.collisions).toContain('lookup (already provided by mcp:first)');
  });
});
