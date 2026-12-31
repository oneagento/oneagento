import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PAIRING } from '@oneagento/auth';
import { EXIT, InstanceLockedError, acquireLock, createApp, ensureLayout, lockHolder, main, pathsFor, resolveInstanceRoot, tuiCommand } from '../src/index.ts';
import { formatReport } from '../src/report.ts';
import type { Io } from '../src/index.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'agento-cli-'));
/** Enough for `chat` and `task` to start; nothing is asked of it. */
const A_MODEL = 'providers: [{ id: local, type: ollama }]\nmodels: [{ id: main, provider: local, model: m }]\npositions: { agent: main }\n';

function io(cwd: string, env: Record<string, string> = {}): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: (t) => void stdout.push(t), err: (t) => void stderr.push(t), env, cwd };
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

describe('output', () => {
  it('/exit ends the chat although the keyboard is still there', async () => {
    const bin = fileURLToPath(new URL('../bin/agento.mjs', import.meta.url));
    const dir = tmp();
    await main(['init'], io(dir));
    appendFileSync(join(dir, '.agento', 'agento.yaml'), A_MODEL);
    const child = spawn(process.execPath, [bin, 'chat'], { cwd: dir, env: { PATH: process.env.PATH ?? '' } });
    child.stdout.once('data', () => child.stdin.write('/exit\n')); // and the pipe stays open, like a terminal
    const late = setTimeout(() => child.kill(), 15_000);
    const code = await new Promise((resolve) => child.once('close', resolve));
    clearTimeout(late);
    expect(code).toBe(0);
  }, 20_000);

  it('ends quietly when the reader of a pipe goes away', async () => {
    const bin = fileURLToPath(new URL('../bin/agento.mjs', import.meta.url));
    const dir = tmp();
    await main(['init'], io(dir));
    const child = spawn(process.execPath, [bin, 'config', 'show', '--source'], { cwd: dir, env: { PATH: process.env.PATH ?? '' } });
    child.stdout.once('data', () => child.stdout.destroy());
    let err = '';
    child.stderr.on('data', (d) => (err += String(d)));
    const code = await new Promise((resolve) => child.once('close', resolve));
    // Node 22 prints a warning about its own SQLite there.
    expect([code, err.split('\n').filter((l) => l && !/ExperimentalWarning|--trace-warnings/.test(l))]).toEqual([0, []]);
  }, 20_000);
});

describe('instance root', () => {
  it('prefers --home, then AGENTO_HOME, then the nearest .agento, then the mode default', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    const nested = join(dir, 'a');
    expect(resolveInstanceRoot({ home: 'x', env: { AGENTO_HOME: '/y' }, cwd: dir })).toEqual({ root: join(dir, 'x'), source: 'flag' });
    expect(resolveInstanceRoot({ env: { AGENTO_HOME: '/y' }, cwd: dir })).toEqual({ root: '/y', source: 'env' });
    expect(resolveInstanceRoot({ env: {}, cwd: nested })).toEqual({ root: join(dir, '.agento'), source: 'project' });
    expect(resolveInstanceRoot({ env: {}, cwd: '/', mode: 'server' })).toEqual({ root: '/data', source: 'server-default' });
  });

  it('allows one process per instance and takes over a stale lock', () => {
    const paths = pathsFor(tmp());
    const release = acquireLock(paths, process.pid);
    expect(() => acquireLock(paths, process.ppid)).toThrow(InstanceLockedError);
    release();
    writeFileSync(paths.lockFile, '999999999');
    expect(() => acquireLock(paths)()).not.toThrow();
  });

  it('refuses a second process whose id is the same, as between containers, and frees the lock when the first is killed', async () => {
    const paths = pathsFor(tmp());
    const url = JSON.stringify(new URL('../src/instance.ts', import.meta.url).href);
    // Both write the id 7: what a container's agent sees of itself.
    const first = spawn(process.execPath, ['--input-type=module', '-e', `const { acquireLock, pathsFor } = await import(${url}); acquireLock(pathsFor(${JSON.stringify(paths.root)}), 7); console.log('held'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await once(first.stdout, 'data');
      expect(lockHolder(paths)).toBe(7);
      expect(() => acquireLock(paths, 7)).toThrow(InstanceLockedError);
    } finally {
      const gone = once(first, 'exit');
      first.kill('SIGKILL');
      await gone;
    }
    expect(lockHolder(paths)).toBeUndefined();
    const release = acquireLock(paths, 7);
    release();
    expect(existsSync(paths.lockFile)).toBe(false);
  });

  // Root may write anywhere, so there is nothing to refuse it.
  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('says who must own a folder it cannot write to', async () => {
    const root = join(tmp(), 'locked');
    mkdirSync(root, { mode: 0o500 });
    const t = io(root);
    expect(await main(['run', '--home', root], t)).toBe(EXIT.fatal);
    expect(t.stderr.join('\n')).toMatch(/^agento: cannot write to \S+locked \(EACCES\)\. The user that runs agento \(uid \d+\) needs to own the instance folder/);
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('starts with its settings and texts mounted read-only', () => {
    const paths = pathsFor(tmp());
    ensureLayout(paths);
    for (const dir of [paths.agentsDir, paths.skillsDir, paths.profilesDir]) chmodSync(dir, 0o500);
    expect(() => ensureLayout(paths)).not.toThrow();
    chmodSync(paths.dataDir, 0o500);
    expect(() => ensureLayout(paths)).toThrow(`cannot write to ${paths.dataDir}`);
    for (const dir of [paths.agentsDir, paths.skillsDir, paths.profilesDir, paths.dataDir]) chmodSync(dir, 0o700);
  });
});

describe('agento init', () => {
  // TST-0824
  it('creates the instance folder and a starter config with the chosen profile', async () => {
    const dir = tmp();
    const t = io(dir);
    expect(await main(['init', '--profile', 'public_chatbot'], t)).toBe(EXIT.ok);
    const config = readFileSync(join(dir, '.agento', 'agento.yaml'), 'utf8');
    expect(config).toContain('profile: public_chatbot');
    for (const d of ['data', 'state', 'logs', 'agents', 'skills', 'profiles']) expect(existsSync(join(dir, '.agento', d))).toBe(true);
    // #24: every setting with its default, beside the short starter file.
    const reference = readFileSync(join(dir, '.agento', 'config.reference.yaml'), 'utf8');
    expect(reference).toContain('# config.reference.yaml');
    for (const section of ['server:', 'auth:', 'mcp:', 'tools:', 'llm:']) expect(reference).toContain(`\n${section}`);
  });

  // TST-0825
  it('rejects an unknown profile and writes nothing', async () => {
    const dir = tmp();
    const t = io(dir);
    expect(await main(['init', '--profile', 'nope'], t)).toBe(EXIT.usage);
    expect(t.stderr[0]).toContain("Unknown profile 'nope'");
    expect(existsSync(join(dir, '.agento'))).toBe(false);
  });

  it('never overwrites an existing config without --force', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    writeFileSync(join(dir, '.agento', 'agento.yaml'), 'server:\n  port: 15000\n');
    await main(['init', '--profile', 'personal'], io(dir));
    expect(readFileSync(join(dir, '.agento', 'agento.yaml'), 'utf8')).toContain('15000');
    await main(['init', '--profile', 'personal', '--force'], io(dir));
    expect(readFileSync(join(dir, '.agento', 'agento.yaml'), 'utf8')).toContain('profile: personal');
  });
});

describe('agento validate / doctor', () => {
  it('a fresh instance is valid and ready with no model configured', async () => {
    const dir = tmp();
    await main(['init', '--profile', 'personal'], io(dir));
    const t = io(dir);
    expect(await main(['validate'], t)).toBe(EXIT.ok);
    expect(t.stdout).toEqual(['Valid.', expect.stringContaining('`agento doctor` also checks keys')]);
    const d = io(dir);
    expect(await main(['doctor'], d)).toBe(EXIT.ok);
    expect(d.stdout.join('\n')).toContain('Ready. Something is left to set up (i).');
    expect(d.stdout.join('\n')).toMatch(/i plugin:llm\s+positions\.agent: no model configured/);
    expect(d.stdout.join('\n')).toMatch(/✓ store\s+SQLite; (migrated|ready)/);
  });

  it('reports problems with file and line; warnings fail only under --strict', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    writeFileSync(join(dir, '.agento', 'agento.yaml'), 'server:\n  prot: 9000\n');
    const t = io(dir);
    expect(await main(['validate'], t)).toBe(EXIT.ok);
    expect(t.stdout[0]).toMatch(/server\.prot: unknown setting — did you mean 'port'\? \(.*agento\.yaml:2:3\)/);
    expect(t.stdout[0]).toContain("fix: rename it to 'port', or remove it");
    expect(await main(['validate', '--strict'], io(dir))).toBe(EXIT.usage);
  });

  it('malformed YAML does not crash: doctor explains and exits non-zero', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    writeFileSync(join(dir, '.agento', 'agento.yaml'), 'server: [unclosed\n');
    const t = io(dir);
    expect(await main(['doctor'], t)).toBe(EXIT.usage);
    expect(t.stdout.join('\n')).toContain('config problem');
  });
});

describe('agento mcp import (#22)', () => {
  it('adds servers from an mcpServers file, moves credentials into the secret store and picks known policy packs', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    const file = join(dir, 'claude_desktop_config.json');
    writeFileSync(file, JSON.stringify({ mcpServers: {
      files: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'] },
      gh: { command: 'gh-tool', env: { GITHUB_TOKEN: 'ghp_plain_value', LOG_LEVEL: 'info' } },
      broken: { args: 42 },
    } }));
    const out = io(dir);
    expect(await main(['mcp', 'import', file], out)).toBe(EXIT.ok);
    const text = out.stdout.join('\n');
    expect(text).toContain('✓ files added (policy pack: filesystem)');
    expect(text).toContain('✓ gh added');
    expect(text).toContain('- broken skipped');
    expect(text).toContain('MCP_GH_GITHUB_TOKEN');
    expect(text).not.toContain('ghp_plain_value');

    const get = io(dir);
    await main(['config', 'get', 'mcp.clients'], get);
    const clients = JSON.parse(get.stdout.join('\n')) as { id: string; env: Record<string, string>; policy_pack?: string }[];
    expect(clients.find((c) => c.id === 'gh')?.env).toEqual({ GITHUB_TOKEN: '${secret:MCP_GH_GITHUB_TOKEN}', LOG_LEVEL: 'info' });
    expect(clients.find((c) => c.id === 'files')?.policy_pack).toBe('filesystem');
    const secrets = io(dir);
    await main(['secrets', 'list'], secrets);
    expect(secrets.stdout.join('\n')).toContain('MCP_GH_GITHUB_TOKEN');

    const again = io(dir);
    expect(await main(['mcp', 'import', file], again)).toBe(EXIT.usage);
    expect(again.stdout.join('\n')).toContain('files skipped: already exists');
  });
});

describe('agento memory (P4-02)', () => {
  // TST-0908
  it('lists collections with their model and problems, and re-indexes on request', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    const empty = io(dir);
    expect(await main(['memory', 'status'], empty)).toBe(EXIT.ok);
    expect(empty.stdout).toEqual(['No searchable collections yet.']);

    // Something stored while no embedding model is configured: searchable by words only.
    const app = await createApp({ root: join(dir, '.agento'), mode: 'desktop', env: {}, listen: false, logSink: () => undefined });
    await app.check();
    const { RAG } = await import('@oneagento/memory');
    await app.kernel.services.get(RAG).ingestText('notes', 'the database port is 5433');
    await app.stop();

    const status = io(dir);
    await main(['memory', 'status'], status);
    expect(status.stdout).toEqual(['notes  1 record(s)  no vectors (words only)  OK']);
    const json = io(dir);
    await main(['memory', 'status', '--json'], json);
    expect(JSON.parse(json.stdout.join('\n'))).toEqual([{ name: 'notes', count: 1 }]);

    const nothing = io(dir);
    await main(['memory', 'reindex'], nothing);
    expect(nothing.stdout[0]).toMatch(/^Nothing to re-index/);
    const all = io(dir);
    expect(await main(['memory', 'reindex', '--all'], all)).toBe(EXIT.ok);
    expect(all.stdout).toEqual(["Re-indexed 1 record(s) in 'notes'."]);
    const unknown = io(dir);
    expect(await main(['memory', 'reindex', '--collection', 'nope'], unknown)).toBe(EXIT.usage);
    expect(unknown.stderr[0]).toContain("no collection named nope (have: notes)");
  });
});

describe('agento config', () => {
  it('sets, explains, and resets runtime changes that persist across invocations', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    const set = io(dir);
    expect(await main(['config', 'set', 'logging.level', 'debug'], set)).toBe(EXIT.ok);
    expect(set.stdout[0]).toBe('✓ logging.level set (live)');

    const explain = io(dir);
    await main(['config', 'explain', 'logging.level'], explain);
    expect(JSON.parse(explain.stdout[0] ?? '{}')).toMatchObject({ value: 'debug', layer: 'runtime', impact: 'live' });

    await main(['config', 'reset'], io(dir));
    const get = io(dir);
    await main(['config', 'get', 'logging.level'], get);
    expect(get.stdout[0]).toBe('"info"');
  });

  it('refuses invalid values, unknown settings and locked settings', async () => {
    const dir = tmp();
    await main(['init', '--profile', 'public_chatbot'], io(dir));
    const bad = io(dir);
    expect(await main(['config', 'set', 'logging.level', 'loud'], bad)).toBe(EXIT.usage);
    const unknown = io(dir);
    expect(await main(['config', 'set', 'nope.x', '1'], unknown)).toBe(EXIT.usage);
    expect(unknown.stderr[0]).toContain('unknown setting');
    const locked = io(dir);
    expect(await main(['config', 'set', 'server.port', '9000'], locked)).toBe(EXIT.usage);
    expect(locked.stderr[0]).toContain('config_locked');
  });

  it('show --source lists where each value comes from', async () => {
    const dir = tmp();
    await main(['init', '--profile', 'public_chatbot'], io(dir));
    const t = io(dir, { AGENTO__SERVER__PORT: '15555' });
    await main(['config', 'show', '--source'], t);
    const lines = t.stdout.join('\n');
    expect(lines).toContain('server.host = "0.0.0.0"   [profile:public_chatbot, locked]');
    expect(lines).toContain('server.port = 15555   [env, locked]');
    expect(lines).toContain('storage.dsn = "sqlite:./data/agento.db"   [default, locked]');
  });
});

describe('agento secrets', () => {
  it('takes a secret from a pipe, so that it stays out of the shell history', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    const typed = (...lines: string[]) => Object.assign(io(dir), { lines: (async function* () { yield* lines; })() });
    const t = typed('piped-value-1');
    expect(await main(['secrets', 'set', 'PIPED_KEY'], t)).toBe(EXIT.ok);
    expect([...t.stdout, ...t.stderr].join('\n')).not.toContain('piped-value-1');
    const file = join(dir, '.agento', 'secrets.env');
    expect(readFileSync(file, 'utf8')).toContain('piped-value-1');
    expect(await main(['secrets', 'set', 'EMPTY_KEY'], typed(''))).toBe(EXIT.usage);
    expect(await main(['secrets', 'set', 'bad name'], typed('x'))).toBe(EXIT.usage);
    expect(readFileSync(file, 'utf8')).not.toContain('EMPTY_KEY');
  });

  it('stores secrets privately and never prints values', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    expect(await main(['secrets', 'set', 'OLLAMA_API_KEY', 'super-secret-value'], io(dir))).toBe(EXIT.ok);
    const list = io(dir);
    await main(['secrets', 'list'], list);
    expect(list.stdout).toEqual(['OLLAMA_API_KEY   [file]']);
    const file = join(dir, '.agento', 'secrets.env');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await main(['secrets', 'rm', 'OLLAMA_API_KEY'], io(dir));
    expect(readFileSync(file, 'utf8')).not.toContain('super-secret-value');
  });
});

describe('usage errors', () => {
  it('unknown commands and flags exit 1 with a hint', async () => {
    const t = io(tmp());
    expect(await main(['frobnicate'], t)).toBe(EXIT.usage);
    expect(await main(['--bogus'], t)).toBe(EXIT.usage);
    expect(await main(['--mode', 'turbo'], t)).toBe(EXIT.usage);
    expect(await main(['--help'], t)).toBe(EXIT.ok);
  });
});

describe('running instance (gate G1)', () => {
  it('boots to ready with no model configured and serves health endpoints', async () => {
    const dir = tmp();
    const port = await freePort();
    const app = await createApp({ root: join(dir, '.agento'), mode: 'desktop', env: { AGENTO__SERVER__PORT: String(port) }, logSink: () => undefined });
    const result = await app.start();
    try {
      expect(result.fatal).toBe(false);
      expect(app.kernel.diagnostics.snapshot()).toMatchObject({ status: 'ok', ready: true });
      const base = `http://127.0.0.1:${app.http?.boundPort}`;
      expect((await fetch(`${base}/health/live`)).status).toBe(200);
      expect(await (await fetch(`${base}/health/ready`)).json()).toEqual({ ready: true });
      expect(await (await fetch(`${base}/health`)).json()).toEqual({ status: 'ok', health: 'ok', ready: true, engine: 'active' });
      expect((await fetch(`${base}/nope`)).status).toBe(404);
      expect(app.adminToken.created).toBe(true);
      expect(statSync(app.paths.adminTokenFile).mode & 0o777).toBe(0o600);
    } finally {
      await app.stop();
    }
  });

  // TST-0001 TST-0013
  it('desktop moves to the next port when busy and says so; server refuses to start', async () => {
    const port = await freePort();
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(port, '127.0.0.1', r));
    try {
      const desktop = await createApp({ root: join(tmp(), '.agento'), mode: 'desktop', env: { AGENTO__SERVER__PORT: String(port) }, logSink: () => undefined });
      await desktop.start();
      expect(desktop.http?.boundPort).toBeGreaterThan(port);
      expect(desktop.kernel.diagnostics.snapshot().status).toBe('degraded');
      const report = formatReport(desktop.kernel.diagnostics.snapshot());
      expect(report).toContain(`port ${port} was busy; listening on ${desktop.http?.boundPort} instead`);
      expect(report).toContain(`fix: free port ${port} or set server.port to ${desktop.http?.boundPort}`);
      await desktop.stop();

      const server = await createApp({ root: join(tmp(), '.agento'), mode: 'server', env: { AGENTO__SERVER__PORT: String(port) }, logSink: () => undefined });
      const result = await server.start();
      expect(result.fatal).toBe(true);
      await server.stop();
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  // TST-0003
  it('the last port that exists, when busy, is reported and not counted past', async () => {
    const blocker = createServer();
    const mine = await new Promise<boolean>((r) => blocker.once('error', () => r(false)).listen(65535, '127.0.0.1', () => r(true)));
    try {
      const app = await createApp({ root: join(tmp(), '.agento'), mode: 'desktop', env: { AGENTO__SERVER__PORT: '65535' }, logSink: () => undefined });
      await app.start();
      expect(formatReport(app.kernel.diagnostics.snapshot())).toContain('port 65535 is in use; stop the other program or change server.port');
      await app.stop();
    } finally {
      if (mine) await new Promise((r) => blocker.close(r));
    }
  });

  it('a second process on the same instance is refused with exit code 2', async () => {
    const dir = tmp();
    const port = await freePort();
    const env = { AGENTO__SERVER__PORT: String(port), AGENTO_HOME: join(dir, '.agento') };
    const first = await createApp({ root: env.AGENTO_HOME, mode: 'desktop', env, logSink: () => undefined });
    await first.start();
    try {
      // The lock holder is this very process, so simulate another holder that is alive.
      writeFileSync(first.paths.lockFile, String(process.ppid));
      const t = io(dir, env);
      expect(await main(['run'], t)).toBe(EXIT.fatal);
      expect(t.stderr[0]).toContain('already running');
      writeFileSync(first.paths.lockFile, String(process.pid));
    } finally {
      await first.stop();
    }
  });

  // TST-0002
  it('`agento run` prints the report, stops on a signal and returns 130 for Ctrl+C', async () => {
    const dir = tmp();
    const port = await freePort();
    const t = { ...io(dir, { AGENTO__SERVER__PORT: String(port), AGENTO_HOME: join(dir, '.agento'), AGENTO__LOGGING__LEVEL: 'error' }), untilSignal: async () => 'SIGINT' as const };
    expect(await main(['run'], t)).toBe(EXIT.interrupted);
    const text = t.stdout.join('\n');
    expect(text).toContain('Ready. Something is left to set up (i).');
    expect(text).toContain(`Listening on http://127.0.0.1:${port}`);
    expect(text).toContain('Admin token created');
    expect(existsSync(join(dir, '.agento', 'state', 'instance.lock'))).toBe(false);
  });

  // CLI-150
  it('`agento run --no-telegram --no-discord` keeps both bots off for the run, even when enabled', async () => {
    const dir = tmp();
    mkdirSync(join(dir, '.agento'), { recursive: true });
    writeFileSync(join(dir, '.agento', 'agento.yaml'), 'channels:\n  telegram: {enabled: true, allowed_chat_ids: [1]}\n  discord: {enabled: true, owner_ids: ["1"]}\n');
    const t = { ...io(dir, { AGENTO__SERVER__PORT: String(await freePort()), AGENTO_HOME: join(dir, '.agento'), AGENTO__LOGGING__LEVEL: 'error', TELEGRAM_BOT_TOKEN: '1:x', DISCORD_BOT_TOKEN: 'x' }), untilSignal: async () => 'SIGTERM' as const };
    expect(await main(['run', '--no-telegram', '--no-discord'], t)).toBe(EXIT.ok);
    const text = t.stdout.join('\n');
    expect(text).toMatch(/plugin:channel-telegram\s+off for this run \(--no-telegram\)/);
    expect(text).toMatch(/plugin:channel-discord\s+off for this run \(--no-discord\)/);
  });
});

it('a wrong storage.prefix keeps the database closed instead of using the tables of another agent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agento-prefix-'));
  mkdirSync(join(dir, '.agento'));
  writeFileSync(join(dir, '.agento', 'agento.yaml'), 'storage:\n  dsn: postgres://u:pw@127.0.0.1:1/db\n  prefix: my-shop\n');
  const app = await createApp({ root: join(dir, '.agento'), mode: 'server', env: {}, listen: false, logSink: () => undefined });
  try {
    expect(app.kernel.diagnostics.snapshot().components.find((c) => c.component === 'store')).toMatchObject({
      status: 'failed', summary: expect.stringContaining('storage.prefix is not a valid name'), fix: { path: 'storage.prefix', hint: expect.stringContaining('lowercase letters') },
    });
  } finally {
    await app.stop();
  }
});

describe('settings of a running agent', () => {
  const yaml = (port: number, more = '') => `profile: server_bot\nserver: {host: 127.0.0.1, port: ${port}}\nidentity: {admin_token: "\${secret:MY_ADMIN}"}\n${more}`;
  const env = { MY_ADMIN: 'a-token-of-the-operator' };
  const run = async (dir: string, ...argv: string[]) => {
    const t = io(dir, env);
    const code = await main(argv, t);
    return { code, out: t.stdout.join('\n'), err: t.stderr.join('\n') };
  };

  it('`agento config` changes and shows what the running agent uses, and reload reads the file again', async () => {
    const dir = tmp();
    const root = join(dir, '.agento');
    const port = await freePort();
    ensureLayout(pathsFor(root));
    const file = join(root, 'agento.yaml');
    writeFileSync(file, yaml(port, 'logging: {level: info}\nlocks: ["auth.**"]\n'));
    expect(await run(dir, 'config', 'reload')).toMatchObject({ code: EXIT.usage, err: expect.stringContaining('is not running') });
    const problems: string[] = [];
    const app = await createApp({ root, mode: 'server', env, logSink: () => undefined });
    try {
      expect((await app.start()).failed).toEqual([]);
      expect(await run(dir, 'config', 'set', 'logging.level', 'warn')).toEqual({ code: EXIT.ok, out: '✓ logging.level set (live)', err: '' });
      expect(app.config.get('logging.level')).toBe('warn');
      expect((await run(dir, 'config', 'get', 'logging.level')).out).toBe('"warn"');
      expect((await run(dir, 'config', 'show', '--source')).out).toMatch(/^logging\.level = "warn" {3}\[runtime\]$/m);
      expect(await run(dir, 'config', 'set', 'auth.roles', '{}')).toMatchObject({ code: EXIT.usage, err: expect.stringContaining('config_locked') });
      expect(await run(dir, 'config', 'get', 'nope.x')).toMatchObject({ code: EXIT.usage, err: expect.stringContaining("unknown setting 'nope.x'") });
      expect((await run(dir, 'config', 'unset', 'logging.level')).out).toContain('restored');
      expect(app.config.get('logging.level')).toBe('info');

      // An edited file is used when the agent is told to; until then the command shows what is in effect.
      writeFileSync(file, yaml(port + 1, 'logging: {level: error}\n'));
      expect((await run(dir, 'config', 'get', 'logging.level')).out).toBe('"info"');
      expect(await run(dir, 'config', 'reload')).toEqual({ code: EXIT.ok, out: '✓ Read again. In effect: locks, logging.level\n! After a restart: server.port', err: '' });
      expect(app.config.get('logging.level')).toBe('error');

      writeFileSync(file, 'logging: { level: debug');
      expect(await run(dir, 'config', 'reload')).toMatchObject({ code: EXIT.usage, out: '', err: expect.stringMatching(/agento\.yaml:1:\d+\)\. Nothing was changed/) });
      expect(app.config.get('logging.level')).toBe('error');
      // Without a token of its own in the file, the agent itself answers.
      writeFileSync(file, `${yaml(port)}logging: { level: debug`);
      const generated = await main(['config', 'reload'], Object.assign(io(dir, { ...env, AGENTO__IDENTITY__ADMIN_TOKEN: '${secret:MY_ADMIN}' }), { err: (t: string) => void problems.push(t) }));
      expect([generated, problems.join()]).toEqual([EXIT.usage, expect.stringMatching(/agento\.yaml:\d+\)\. Nothing was changed; the settings from before stay in use/)]);
      expect(app.kernel.diagnostics.snapshot().components.find((c) => c.component === 'config')).toMatchObject({ status: 'degraded', detail: expect.stringContaining('the settings from before stay in use') });
      writeFileSync(file, yaml(port, 'logging: {level: error}\n'));
      expect((await run(dir, 'config', 'reload')).out).toContain('No setting that can change while it runs is different');
      expect(app.kernel.diagnostics.snapshot().components.find((c) => c.component === 'config')?.status).toBe('ok');
      expect((await run(dir, 'config', 'reset')).code).toBe(EXIT.ok);
    } finally {
      await app.stop();
    }
  });

  it.skipIf(process.platform === 'win32')('a service reads its settings again on SIGHUP and goes on', async () => {
    const dir = tmp();
    const root = join(dir, '.agento');
    const port = await freePort();
    ensureLayout(pathsFor(root));
    writeFileSync(join(root, 'agento.yaml'), yaml(port, 'logging: {level: info}\n'));
    const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/agento.mjs', import.meta.url)), 'run'], { cwd: dir, env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d: Buffer) => (said += d.toString()));
    const until = async (part: string) => {
      for (let i = 0; i < 300 && !said.includes(part); i++) await new Promise((r) => setTimeout(r, 50));
      expect(said).toContain(part);
    };
    try {
      await until('Instance: ');
      writeFileSync(join(root, 'agento.yaml'), yaml(port, 'logging: {level: debug}\n'));
      child.kill('SIGHUP');
      await until('read agento.yaml again');
      expect((await run(dir, 'config', 'get', 'logging.level')).out).toBe('"debug"');
      child.kill('SIGTERM');
      expect((await once(child, 'exit'))[0]).toBe(0);
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);
});

it('doctor says when the settings changed after the agent started', async () => {
  const dir = tmp();
  await main(['init'], io(dir));
  const paths = pathsFor(join(dir, '.agento'));
  const doctor = async () => { const t = io(dir); await main(['doctor'], t); return t.stdout.join('\n'); };
  const at = (seconds: number) => utimesSync(paths.configFile, new Date(), new Date(Date.now() + seconds * 1000));
  at(60);
  expect(await doctor()).not.toContain('changed after it started');
  const release = acquireLock(paths);
  try {
    expect(await doctor()).toContain(`The agent is running (pid ${process.pid}), and agento.yaml changed after it started.`);
    at(-60);
    expect(await doctor()).not.toContain('changed after it started');
  } finally {
    release();
  }
});

describe('models are optional (owner principle: never pick a backend)', () => {
  it('doctor reports the missing model with a fix, yet the instance is ready', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    const t = io(dir);
    expect(await main(['doctor'], t)).toBe(EXIT.ok);
    const text = t.stdout.join('\n');
    expect(text).toContain('Ready. Something is left to set up (i).');
    expect(text).toMatch(/plugin:llm\s+positions\.agent: no model configured/);
    expect(text).toContain('fix: run `agento setup`, or register a provider and a model');
  });

  it('a configured model with its secret set clears the warning; a missing secret is named', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    writeFileSync(join(dir, '.agento', 'agento.yaml'), [
      'providers:', '  - id: cloud', '    type: ollama-cloud', '    api_key: ${secret:OLLAMA_API_KEY}',
      'models:', '  - id: primary', '    provider: cloud', '    model: gpt-oss:20b',
      'positions:', '  agent: primary', '',
    ].join('\n'));
    const missing = io(dir);
    await main(['doctor'], missing);
    expect(missing.stdout.join('\n')).toContain('OLLAMA_API_KEY');
    expect(missing.stdout.join('\n')).toContain('agento secrets set');

    const ok = io(dir, { OLLAMA_API_KEY: 'key-from-env-123' });
    expect(await main(['doctor'], ok)).toBe(EXIT.ok);
    expect(ok.stdout.join('\n')).toContain("model for 'agent': primary");
    expect(ok.stdout.join('\n')).toContain('All systems ready.');
    expect(ok.stdout.join('\n')).not.toContain('key-from-env-123');
  });

  it('adding a model at runtime turns the running instance green without a restart', async () => {
    const dir = tmp();
    const port = await freePort();
    const app = await createApp({ root: join(dir, '.agento'), mode: 'desktop', env: { AGENTO__SERVER__PORT: String(port) }, logSink: () => undefined });
    await app.start();
    try {
      expect(app.kernel.diagnostics.get('plugin:llm')?.status).toBe('notice');
      const result = app.config.patch([
        { path: 'providers', value: [{ id: 'local', type: 'ollama' }] },
        { path: 'models', value: [{ id: 'primary', provider: 'local', model: 'qwen3:8b' }] },
      ], { kind: 'operator', id: 'test' });
      expect(result.rejected).toEqual([]);
      expect(app.kernel.diagnostics.snapshot()).toMatchObject({ status: 'ok', ready: true });
      expect(app.kernel.diagnostics.get('plugin:llm')?.status).toBe('ok');
    } finally {
      await app.stop();
    }
  });
});

// NET-219: static A2A tokens from the terminal (ADR 0018).
describe('agento auth', () => {
  it('shows the public key, changes it, and makes a shared secret', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    const run = async (...argv: string[]) => {
      const t = io(dir);
      return { code: await main(argv, t), out: t.stdout.join('\n'), err: t.stderr.join('\n') };
    };
    const first = await run('auth', 'public-key');
    expect(first).toMatchObject({ code: EXIT.ok });
    expect(first.out).toMatch(/^-----BEGIN PUBLIC KEY-----/);
    expect(first.out).not.toContain('PRIVATE');
    const kid = JSON.parse((await run('auth', 'public-key', '--json')).out).kid as string;
    expect(first.out).toContain(kid);
    expect((await run('auth', 'rotate-key')).out).toContain('stays listed there for a day');
    const after = JSON.parse((await run('auth', 'public-key', '--json')).out);
    expect(after.kid).not.toBe(kid);
    expect(after.d).toBeUndefined();
    expect((await run('auth', 'new-secret')).out).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect((await run('auth')).code).toBe(EXIT.usage);
    expect((await run('auth', 'public-key', 'x')).code).toBe(EXIT.usage);
  });
});

describe('agento pair and agento devices', () => {
  const run = async (dir: string, ...argv: string[]) => {
    const t = io(dir);
    const code = await main(argv, t);
    return { code, out: t.stdout.join('\n'), err: t.stderr.join('\n') };
  };
  const redeem = async (dir: string, code: string, name: string) => {
    const app = await createApp({ root: join(dir, '.agento'), mode: 'desktop', env: {}, listen: false, logSink: () => undefined });
    try {
      await app.check();
      return await app.kernel.services.get(PAIRING).exchange(code, name);
    } finally {
      await app.stop();
    }
  };

  it('makes a code, lists the device it signed in, and signs it out', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    const first = await run(dir, 'pair');
    expect(first.code).toBe(EXIT.ok);
    expect(first.out).toContain('Pairing was off and is now on');
    expect(first.out).toMatch(/Code: [2-9A-Z]{4}-[2-9A-Z]{4} .*chat only/);
    expect(first.out).toContain('not running in this folder');

    const second = JSON.parse((await run(dir, 'pair', '--admin', '--json')).out);
    expect(second).toMatchObject({ grantAdmin: true, link: null, pairingTurnedOn: false });
    const device = await redeem(dir, second.code, 'My browser');
    expect((await run(dir, 'devices', 'list')).out).toMatch(new RegExp(`^${device.deviceId}  My browser  full control  since .*, not used yet$`));

    // Off, with a device that would come back: its owner decides first.
    await main(['config', 'set', 'pairing.enabled', 'false'], io(dir));
    const careful = await run(dir, 'pair');
    expect(careful.code).toBe(EXIT.usage);
    expect(careful.err).toContain('My browser (full control)');
    expect((await run(dir, 'config', 'get', 'pairing.enabled')).out).toBe('false');
    expect((await run(dir, 'pair', '--force')).code).toBe(EXIT.ok);

    expect((await run(dir, 'devices', 'revoke', device.deviceId)).out).toBe(`Signed out ${device.deviceId}.`);
    expect((await run(dir, 'devices', 'revoke', device.deviceId)).code).toBe(EXIT.usage);
    expect((await run(dir, 'devices', 'list')).out).toBe('No devices are signed in.');
    expect((await run(dir, 'devices')).code).toBe(EXIT.usage);
    expect((await run(dir, 'pair', 'phone')).code).toBe(EXIT.usage);
  });

  it('says why when paired devices would not be let in, or --admin would do nothing', async () => {
    const dir = tmp();
    await main(['init', '--profile', 'public_chatbot'], io(dir));
    expect((await run(dir, 'pair')).err).toContain('does not accept paired devices');
    const box = tmp();
    await main(['init', '--profile', 'sandbox'], io(box));
    expect((await run(box, 'pair', '--admin')).err).toContain("the role 'sandboxed'");
  });

  it('works with a running agent: turns pairing on there and closes what a device had open', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    const port = await freePort();
    writeFileSync(join(dir, '.agento', 'agento.yaml'), `apiVersion: agento/v1\nkind: Instance\nprofile: personal\nserver: {port: ${port}}\n`);
    const app = await createApp({ root: join(dir, '.agento'), mode: 'desktop', env: {}, logSink: () => undefined });
    try {
      await app.start();
      const { code } = JSON.parse((await run(dir, 'pair', '--json')).out);
      const post = await fetch(`http://127.0.0.1:${port}/api/v2/pairing/exchange`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, deviceName: 'Phone' }) });
      const device = (await post.json()) as { deviceId: string; token: string };
      expect(post.status).toBe(200);
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v2/ws`, ['agento.v2', `agento.device.${device.token}`]);
      const closed = new Promise<number>((resolve) => ws.addEventListener('close', (e) => resolve(e.code)));
      await new Promise((resolve) => ws.addEventListener('open', resolve));
      expect((await run(dir, 'devices', 'revoke', device.deviceId)).code).toBe(EXIT.ok);
      expect(await closed).toBe(4401);
    } finally {
      await app.stop();
    }
  }, 20_000);
});

describe('agento a2a token', () => {
  it('issues a token once, lists it, revokes it, and refuses bad names and other keys', async () => {
    const dir = tmp();
    const env = { AGENTO_HOME: join(dir, '.agento') };
    const issued = io(dir, env);
    expect(await main(['a2a', 'token', 'issue', 'agent-y'], issued)).toBe(EXIT.ok);
    const text = issued.stdout.join('\n');
    expect(text).toMatch(/A2A token for 'agent-y' \(key [a-z0-9]+, role a2a_agent\)/);
    expect(text).toMatch(/\n {2}ak_\S+\n/);
    // A2A is off by default: the command says so.
    expect(text).toContain('A2A is off; set a2a.server.enabled: true');
    const listed = io(dir, env);
    expect(await main(['a2a', 'token', 'list', '--json'], listed)).toBe(EXIT.ok);
    const tokens = JSON.parse(listed.stdout.join('\n')) as { keyId: string; name: string }[];
    expect(tokens.map((t) => t.name)).toEqual(['agent-y']);
    expect(JSON.stringify(tokens)).not.toContain('ak_');
    const bad = io(dir, env);
    expect(await main(['a2a', 'token', 'issue', 'no spaces'], bad)).toBe(EXIT.usage);
    expect(bad.stderr.join('\n')).toContain("'no spaces' is not a usable name");
    const revoked = io(dir, env);
    expect(await main(['a2a', 'token', 'revoke', tokens[0]?.keyId ?? ''], revoked)).toBe(EXIT.ok);
    const again = io(dir, env);
    expect(await main(['a2a', 'token', 'revoke', tokens[0]?.keyId ?? ''], again)).toBe(EXIT.usage);
    const empty = io(dir, env);
    await main(['a2a', 'token', 'list'], empty);
    expect(empty.stdout.join('\n')).toBe('No A2A tokens.');
    const usageIo = io(dir, env);
    expect(await main(['a2a', 'token'], usageIo)).toBe(EXIT.usage);
  });
});

// TST-1061 (spec 14 NET-412..414)
describe('agent identity and team commands', () => {
  it('`agento identity` prints the agent id, key and a roster entry, making the key once', async () => {
    const dir = tmp();
    const t = io(dir, { AGENTO_HOME: join(dir, '.agento') });
    expect(await main(['identity'], t)).toBe(EXIT.ok);
    const text = t.stdout.join('\n');
    const [, id] = /^agent_id: ([a-z2-7]{26})$/m.exec(text) ?? [];
    const [, pubkey] = /^pubkey: {3}([A-Za-z0-9_-]{43})$/m.exec(text) ?? [];
    expect(id && pubkey).toBeTruthy();
    expect(text).toContain(`Roster entry to send your team admin (public, not secret):\n- agent_id: ${id}\n  pubkey: ${pubkey}\n  name: <your name>\n  role: teammate`);
    expect(statSync(join(dir, '.agento', 'state', 'agent_key.pem')).mode & 0o777).toBe(0o600);
    const again = io(dir, { AGENTO_HOME: join(dir, '.agento') });
    await main(['identity'], again);
    expect(again.stdout.join('\n')).toContain(`agent_id: ${id}`);
  });

  it('team keygen refuses to overwrite; team sign signs a roster that verifies, keeping the file\'s order', async () => {
    const { parse } = await import('yaml');
    const { verifyRoster } = await import('@oneagento/network');
    const dir = tmp();
    const keygen = io(dir);
    expect(await main(['team', 'keygen', 'admin.pem'], keygen)).toBe(EXIT.ok);
    const adminPub = /admin_pubkeys:\n {2}(\S+)/.exec(keygen.stdout.join('\n'))?.[1] ?? '';
    expect(adminPub).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const twice = io(dir);
    expect(await main(['team', 'keygen', 'admin.pem'], twice)).toBe(EXIT.fatal);
    expect(twice.stderr.join('\n')).toContain('already exists — refusing to overwrite a team admin key.');

    const member = io(dir, { AGENTO_HOME: join(dir, 'member') });
    await main(['identity'], member);
    const entry = member.stdout.join('\n').split('(public, not secret):\n')[1] ?? '';
    writeFileSync(join(dir, 'roster.yaml'), `# ops team\nteam: ops\nmembers:\n${entry.replace('<your name>', 'Bee')}`);
    const sign = io(dir);
    expect(await main(['team', 'sign', 'roster.yaml', '--key', 'admin.pem'], sign)).toBe(EXIT.ok);
    expect(sign.stdout.join('\n')).toMatch(/^Signed .*roster\.yaml for team 'ops' \(1 members, version 1\)\.$/);
    const text = readFileSync(join(dir, 'roster.yaml'), 'utf8');
    expect(text.startsWith('# ops team\nteam: ops\nmembers:')).toBe(true);
    // Quoted, so YAML 1.1 readers (Python) see the string that was signed, not a date.
    expect(text).toMatch(/issued_at: '\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00'/);
    const roster = parse(text);
    expect(Object.keys(roster)).toEqual(['team', 'members', 'version', 'issued_at', 'signatures']);
    expect(verifyRoster(roster, 'ops', [adminPub]).size).toBe(1);

    writeFileSync(join(dir, 'empty.yaml'), 'team: ops\n');
    const bad = io(dir);
    expect(await main(['team', 'sign', 'empty.yaml', '--key', 'admin.pem'], bad)).toBe(EXIT.fatal);
    expect(bad.stderr.join('\n')).toContain('A roster needs `team:` and a `members:` list.');
  });
});

// P8-04 (fixer g5): exit codes, startup output, instance layout and config sources.
describe('startup failures, output and layout', () => {
  const instance = (yaml: string) => {
    const dir = tmp();
    mkdirSync(join(dir, '.agento'), { recursive: true });
    writeFileSync(join(dir, '.agento', 'agento.yaml'), yaml);
    return dir;
  };

  // spec 01 #4
  it('a server whose critical component fails exits 2 and says so', async () => {
    const dir = instance('plugins:\n  - {name: "@acme/not-installed", critical: true}\n');
    const t = { ...io(dir, { AGENTO__SERVER__PORT: String(await freePort()), AGENTO__LOGGING__LEVEL: 'error' }), untilSignal: async () => 'SIGTERM' as const };
    expect(await main(['run', '--mode', 'server'], t)).toBe(EXIT.fatal);
    expect(t.stdout.join('\n')).toContain('Not ready: a required component failed.');
    expect(t.stderr).toEqual(['agento: a required component failed to start; exiting (server mode).']);
    expect(existsSync(join(dir, '.agento', 'state', 'instance.lock'))).toBe(false);
  });

  // spec 01 #5, #31
  it('a broken database: task exits 2 with one line, and doctor points at storage.dsn', async () => {
    const dir = instance(`storage:\n  dsn: "sqlite:/nonexistent-agento-dir/x/y.db"\n${A_MODEL}`);
    const t = io(dir);
    expect(await main(['task', 'hello'], t)).toBe(EXIT.fatal);
    expect(t.stderr).toHaveLength(1);
    expect(t.stderr[0]).toMatch(/^agento: the agent could not start: .+ \(`agento doctor` says why\)$/);
    expect(t.stderr[0]).not.toMatch(/\n\s+at /);

    const app = await createApp({ root: join(dir, '.agento'), mode: 'desktop', listen: false, logSink: () => undefined });
    try {
      expect(app.kernel.diagnostics.snapshot().components.find((c) => c.component === 'store')).toMatchObject({ status: 'failed', fix: { kind: 'config', path: 'storage.dsn' } });
    } finally {
      await app.stop();
    }
    const d = io(dir);
    expect(await main(['doctor'], d)).toBe(EXIT.usage);
    expect(d.stdout.join('\n')).toMatch(/✗ store\s+database unavailable/);
    expect(d.stdout.join('\n')).toContain('(storage.dsn)');
  });

  // spec 01 #10
  it('the terminal app started here logs to <instance>/logs/tui.log, not the working directory', async () => {
    const dir = tmp();
    const cwd = tmp();
    const root = join(dir, '.agento');
    const seen: string[] = [];
    const code = await tuiCommand(root, 'desktop', { out: () => undefined, err: (t) => void seen.push(t), env: { AGENTO_TUI_FORCE: '1', AGENTO__SERVER__PORT: String(await freePort()) } }, {}, async () => ({
      runTui: async () => undefined,
    }));
    expect(seen).toEqual([]);
    expect(code).toBe(0);
    expect(readFileSync(join(root, 'logs', 'tui.log'), 'utf8')).toContain('agento tui started the agent in this process');
    expect(existsSync(join(cwd, 'tui.log'))).toBe(false);
    expect(existsSync(join(process.cwd(), 'tui.log'))).toBe(false);
  });

  // spec 01 #30
  it('`agento run --json` prints the startup report as one JSON object', async () => {
    const dir = tmp();
    const port = await freePort();
    const t = { ...io(dir, { AGENTO__SERVER__PORT: String(port), AGENTO_HOME: join(dir, '.agento'), AGENTO__LOGGING__LEVEL: 'error' }), untilSignal: async () => 'SIGTERM' as const };
    expect(await main(['run', '--json'], t)).toBe(EXIT.ok);
    expect(t.stdout).toHaveLength(1);
    const report = JSON.parse(t.stdout[0] as string) as Record<string, unknown>;
    expect(report).toMatchObject({ status: 'ok', ready: true, mode: 'desktop', listening: `http://127.0.0.1:${port}`, exiting: false, instance: join(dir, '.agento') });
    expect(report.components).toEqual(expect.arrayContaining([expect.objectContaining({ component: 'store', status: 'ok' })]));
  });

  // spec 02 D-05: choosing an instance has no side effects anywhere else.
  it('a --home run creates nothing in the per-user data folder', async () => {
    const home = tmp();
    const saved = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
    process.env.HOME = home;
    delete process.env.XDG_DATA_HOME;
    try {
      const cwd = tmp();
      expect(await main(['doctor', '--home', join(cwd, 'inst')], io(cwd, { HOME: home }))).toBe(EXIT.ok);
      expect(existsSync(join(cwd, 'inst', 'agento.yaml')) || existsSync(join(cwd, 'inst', 'state'))).toBe(true);
      const global = resolveInstanceRoot({ env: { HOME: home }, cwd: '/' }).root;
      expect(global.startsWith(home)).toBe(true);
      expect(existsSync(global)).toBe(false);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) Reflect.deleteProperty(process.env, k); else process.env[k] = v;
    }
  });

  // spec 03 D24
  it('with default CORS settings the instance\'s own web origin is accepted and others refused', async () => {
    const port = await freePort();
    const app = await createApp({ root: join(tmp(), '.agento'), mode: 'desktop', env: { AGENTO__SERVER__PORT: String(port) }, logSink: () => undefined });
    await app.start();
    try {
      const auth = { authorization: `Bearer ${app.adminToken.token}` };
      const own = await fetch(`http://127.0.0.1:${port}/api/v2/me`, { headers: { ...auth, origin: `http://127.0.0.1:${port}` } });
      expect(own.status).toBe(200);
      const python = await fetch(`http://127.0.0.1:${port}/api/v2/me`, { headers: { ...auth, origin: 'http://127.0.0.1:8000' } });
      expect(python.status).toBe(403);
    } finally {
      await app.stop();
    }
  });

  // ISS-073 (relative paths resolve against the instance root, by design) and spec 03 D12 (no blanket ./ rewrite).
  it('a profile\'s ./ path resolves under the instance root; ./ inside an instruction is left as written', async () => {
    const dir = tmp();
    const root = join(dir, '.agento');
    mkdirSync(join(root, 'profiles'), { recursive: true });
    writeFileSync(join(root, 'profiles', 'mine.yaml'), 'workspace:\n  roots: ["./ws"]\n');
    writeFileSync(join(root, 'agento.yaml'), 'profile: mine\nagents:\n  catalog:\n    - id: helper\n      instruction: "Read ./notes.md first."\n');
    const app = await createApp({ root, mode: 'desktop', env: { AGENTO__SERVER__PORT: String(await freePort()) }, logSink: () => undefined, listen: false });
    await app.start();
    try {
      const { WORKSPACE } = await import('@oneagento/tools-core');
      const { AGENTS } = await import('@oneagento/engine');
      expect(app.kernel.services.get(WORKSPACE).jail()?.roots).toEqual([realpathSync(join(root, 'ws'))]);
      expect(existsSync(join(root, 'profiles', 'ws'))).toBe(false);
      expect(app.config.get('agents.catalog[helper].instruction')).toBe('Read ./notes.md first.');
      expect(app.kernel.services.get(AGENTS).get('helper').instruction).toBe('Read ./notes.md first.');
    } finally {
      await app.stop();
    }
  });

  // ISS-081, ISS-072
  it('doctor names the config sources; validate gives each problem a line, column and fix, also as JSON', async () => {
    const dir = tmp();
    await main(['init', '--profile', 'personal'], io(dir));
    const d = io(dir, { AGENTO__LOGGING__LEVEL: 'warn' });
    await main(['doctor'], d);
    expect(d.stdout.join('\n')).toMatch(/✓ config\s+.*agento\.yaml \(\+ profile personal, \+ 1 from environment\)/);

    writeFileSync(join(dir, '.agento', 'agento.yaml'), 'profile: personal\ncommand_tools:\n  enabeld: false\n');
    const v = io(dir);
    expect(await main(['validate'], v)).toBe(EXIT.usage);
    expect(v.stdout[0]).toMatch(/^✗ command_tools\.enabeld: unknown setting — did you mean 'enabled'\? command_tools is turned off until this is fixed \(.*agento\.yaml:3:3\)\n {4}fix: rename it to 'enabled', or remove it$/);
    const j = io(dir);
    expect(await main(['validate', '--json'], j)).toBe(EXIT.usage);
    const report = JSON.parse(j.stdout.join('\n')) as { valid: boolean; sources: string; issues: Record<string, unknown>[] };
    expect(report.valid).toBe(false);
    expect(report.sources).toMatch(/agento\.yaml \(\+ profile personal\)$/);
    expect(report.issues[0]).toMatchObject({ severity: 'error', path: 'command_tools.enabeld', line: 3, column: 3, fix: "rename it to 'enabled', or remove it" });
  });

  // ISS-076
  it('init writes config.schema.json (JSON Schema 2020-12) and points the starter file at it', async () => {
    const dir = tmp();
    await main(['init', '--profile', 'personal'], io(dir));
    const yaml = readFileSync(join(dir, '.agento', 'agento.yaml'), 'utf8');
    expect(yaml.split('\n')[0]).toBe('# yaml-language-server: $schema=./config.schema.json');
    const schema = JSON.parse(readFileSync(join(dir, '.agento', 'config.schema.json'), 'utf8')) as Record<string, unknown>;
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    const { Ajv2020 } = await import('ajv/dist/2020.js');
    const validate = new Ajv2020({ strict: false }).compile(schema);
    const { parse: parseYaml } = await import('yaml');
    expect(validate(parseYaml(yaml))).toBe(true);
    expect(validate({ server: { prot: 1 } })).toBe(false);
    expect(validate({ agents: { catalog: [{ id: 'x', tools: { modes: ['r'] }, escalate_to: 'y' }] } })).toBe(true);
  });
});

// ISS-113
describe('agento backup', () => {
  it('copies the instance, its secrets and a consistent SQLite database into a folder that runs as an instance', async () => {
    const dir = tmp();
    await main(['init', '--profile', 'personal'], io(dir));
    expect(await main(['secrets', 'set', 'MY_TOKEN', 'tok-123456'], io(dir))).toBe(EXIT.ok);
    expect(await main(['config', 'set', 'logging.level', '"debug"'], io(dir))).toBe(EXIT.ok);
    const root = join(dir, '.agento');
    mkdirSync(join(root, 'logs'), { recursive: true });
    writeFileSync(join(root, 'logs', 'agento.jsonl'), '{}\n');
    writeFileSync(join(root, 'state', 'instance.lock'), '1');

    const out = join(tmp(), 'snap');
    const t = io(dir);
    expect(await main(['backup', out], t)).toBe(EXIT.ok);
    expect(t.stdout[0]).toMatch(/^✓ Backed up .* \(\d+ files and the database\)\.$/);
    expect(readFileSync(join(out, 'secrets.env'), 'utf8')).toContain('MY_TOKEN');
    expect(statSync(join(out, 'secrets.env')).mode & 0o777).toBe(0o600);
    expect(statSync(join(out, 'data', 'agento.db')).mode & 0o777).toBe(0o600);
    expect(statSync(out).mode & 0o777).toBe(0o700);
    expect(existsSync(join(out, 'state', 'admin-token'))).toBe(true);
    for (const left of [join('logs', 'agento.jsonl'), join('state', 'instance.lock'), join('data', 'agento.db-wal')]) expect(existsSync(join(out, left))).toBe(false);

    // The copy is an instance: the runtime change in the database came along.
    const check = io(dir);
    expect(await main(['config', 'get', 'logging.level', '--home', out], check)).toBe(EXIT.ok);
    expect(check.stdout[0]).toBe('"debug"');

    const again = io(dir);
    expect(await main(['backup', out], again)).toBe(EXIT.usage);
    expect(again.stderr[0]).toContain('is not empty');
    expect(await main(['backup', join(root, 'inside')], io(dir))).toBe(EXIT.usage);
  });
});

// ISS-072: every section of a full build, given the wrong shape, loads with issues and never throws.
describe('config shapes', () => {
  it('every registered section given null, a list, a string, a number or an empty map still loads', async () => {
    const { SchemaRegistry, buildConfig, registerCoreSchema } = await import('@oneagento/config');
    const { defaultFeatures } = await import('../src/index.ts');
    const registry = new SchemaRegistry();
    registerCoreSchema(registry);
    for (const f of defaultFeatures(tmp())) f.schema?.(registry);
    expect(registry.keys().length).toBeGreaterThan(30);
    for (const key of registry.keys()) {
      for (const bad of [null, [], 'x', 42, {}]) {
        const r = buildConfig(registry, { instance: { text: `${key}: ${JSON.stringify(bad)}\n`, source: 'agento.yaml' }, env: {} });
        expect(r.issues.some((i) => i.message === 'config could not be validated; running on defaults'), `${key}: ${JSON.stringify(bad)}`).toBe(false);
        for (const i of r.issues.filter((x) => x.path === key && x.severity !== 'info')) expect(i.line, `${key}: ${JSON.stringify(bad)}`).toBe(1);
      }
    }
  });
});

describe('P8-04 safe starting point (SEC-V06, ISS-001, ISS-106)', () => {
  it('SEC-V06: init without --profile picks the personal profile, which starts with pairing off', async () => {
    const dir = tmp();
    const t = io(dir);
    expect(await main(['init'], t)).toBe(EXIT.ok);
    expect(readFileSync(join(dir, '.agento', 'agento.yaml'), 'utf8')).toMatch(/^profile: personal\b/m);
    expect(t.stdout.join('\n')).toContain('(profile: personal; choose another with --profile)');
    const app = await createApp({ root: join(dir, '.agento'), mode: 'desktop', env: {}, listen: false, logSink: () => undefined });
    try {
      await app.check();
      expect(app.config.get('pairing.enabled')).toBe(false);
      expect(app.config.get('server.host')).toBe('127.0.0.1');
    } finally {
      await app.stop();
    }
  });

  it('ISS-001: server.public.port equal to server.port is refused at load; the public listener stays off', async () => {
    const dir = tmp();
    await main(['init'], io(dir));
    writeFileSync(join(dir, '.agento', 'agento.yaml'), 'server:\n  port: 15123\n  public:\n    enabled: true\n    port: 15123\n');
    const t = io(dir);
    await main(['validate'], t);
    expect(t.stdout.join('\n')).toContain('server.public.port is the same as server.port (15123)');
    const app = await createApp({ root: join(dir, '.agento'), mode: 'desktop', env: {}, listen: false, logSink: () => undefined });
    try {
      await app.check();
      expect(app.config.get('server.public.enabled')).toBe(false);
    } finally {
      await app.stop();
    }
  });

  it('ISS-106: `agento version` prints the version in package.json', async () => {
    const t = io(tmp());
    expect(await main(['version'], t)).toBe(EXIT.ok);
    expect(t.stdout).toEqual([(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version]);
  });
});
