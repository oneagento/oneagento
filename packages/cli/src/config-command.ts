import { AUTH_SERVICES } from '@oneagento/auth';
import { secretName } from '@oneagento/config';
import type { Actor, ConfigIssue, Explanation, PatchOp } from '@oneagento/config';
import type { PatchResult } from '@oneagento/contracts';
import { formatIssue } from './app.ts';
import type { App } from './app.ts';
import { EXIT, usage, withApp } from './cli-io.ts';
import type { Io } from './cli-io.ts';
import { lockHolder } from './instance.ts';
import type { RunMode } from './instance.ts';
import { RemoteError, api, baseUrl, readServerInfo } from './remote.ts';

const FORM = 'config show|get|explain|set|unset|reset|reload';
const ACTOR: Actor = { kind: 'operator', id: 'cli', via: 'cli' };

/** Settings of an instance: of its files and database while it is stopped, of the running agent otherwise. */
interface Settings {
  values(): Promise<unknown>;
  explain(path: string): Promise<Explanation | undefined>;
  patch(op: PatchOp): Promise<Pick<PatchResult, 'applied' | 'rejected'>>;
  reset(): Promise<void>;
}

function stopped(app: App): Settings {
  return {
    values: async () => redactSecrets(app.config.snapshot().values),
    explain: async (path) => {
      const e = app.config.explain(path);
      return e.known ? e : undefined;
    },
    patch: async (op) => app.config.patch([op], ACTOR),
    reset: async () => app.config.reset(),
  };
}

type Call = <T>(method: string, path: string, body?: unknown) => Promise<T>;

function running(call: Call): Settings {
  return {
    values: async () => (await call<{ values: unknown }>('GET', '/api/v2/config')).values,
    explain: async (path) => {
      try {
        return await call<Explanation>('GET', `/api/v2/config/explain?path=${encodeURIComponent(path)}`);
      } catch (err) {
        if (err instanceof RemoteError && err.status === 404) return undefined;
        throw err;
      }
    },
    patch: (op) => call('PATCH', '/api/v2/config', { ops: [op.value === undefined ? { path: op.path, unset: true } : op] }),
    reset: () => call('POST', '/api/v2/config/reset', {}),
  };
}

/**
 * `agento config`: asks the running agent, so that a change is in effect at once and what is shown is what
 * it uses; without one it works on the instance folder. `docker exec <container> agento config set …` is
 * how settings are changed in a container.
 */
export async function configCommand(root: string, mode: RunMode, io: Io, sub: string | undefined, rest: readonly string[], source: boolean): Promise<number> {
  return withApp(root, mode, io, async (app) => {
    const pid = lockHolder(app.paths);
    const server = pid ? readServerInfo(app.paths) : undefined;
    const call: Call | undefined = server && ((method, path, body) => api(baseUrl(server), app.kernel.services.tryGet(AUTH_SERVICES)?.adminToken() ?? '', method, path, body));
    if (pid && !call && ['set', 'unset', 'reset', 'reload'].includes(sub ?? '')) {
      io.err(`agento: this instance is running (pid ${pid}), but does not answer yet or has no HTTP server. Try again in a moment, or stop it first.`);
      return EXIT.usage;
    }
    try {
      return sub === 'reload' ? await reload(io, call) : await act(io, call ? running(call) : stopped(app), sub, rest, source);
    } catch (err) {
      if (!call) throw err;
      const broken = app.config.unreadable();
      if (err instanceof RemoteError && err.status === 401 && broken.length) {
        // The admin token may be named in the file, and this process cannot read it now either.
        io.err(`agento: ${broken.map((i) => formatIssue(i)).join('; ')}. Nothing was changed; the running agent goes on with the settings from before. Correct the file first: its admin token is needed to talk to the agent.`);
        return EXIT.usage;
      }
      io.err(`agento: ${err instanceof RemoteError ? err.message : `the running agent (pid ${pid}) did not answer: ${err instanceof Error ? err.message : String(err)}`}`);
      return EXIT.usage;
    }
  });
}

async function act(io: Io, settings: Settings, sub: string | undefined, rest: readonly string[], source: boolean): Promise<number> {
  switch (sub) {
    case 'show': {
      const values = await settings.values();
      if (!source) {
        io.out(JSON.stringify(values, null, 2));
        return EXIT.ok;
      }
      const paths = leafPaths(values);
      for (let i = 0; i < paths.length; i += 25) {
        for (const e of await Promise.all(paths.slice(i, i + 25).map((p) => settings.explain(p)))) {
          if (e) io.out(`${e.path} = ${JSON.stringify(e.value)}   [${e.layer}${e.locked ? ', locked' : ''}]`);
        }
      }
      return EXIT.ok;
    }
    case 'get':
    case 'explain': {
      const path = rest[0];
      if (!path) return usage(io, `config ${sub} <path>`);
      const e = await settings.explain(path);
      if (!e) {
        io.err(`agento: unknown setting '${path}'`);
        return EXIT.usage;
      }
      io.out(sub === 'get' ? JSON.stringify(e.value, null, 2) : JSON.stringify(e, null, 2));
      return EXIT.ok;
    }
    case 'set':
    case 'unset': {
      const [path, raw] = rest;
      if (!path || (sub === 'set' && raw === undefined)) return usage(io, sub === 'set' ? 'config set <path> <value>' : 'config unset <path>');
      const result = await settings.patch({ path, value: sub === 'set' ? parseValue(raw as string) : undefined });
      for (const r of result.rejected) io.err(`✗ ${r.path}: ${r.reason}`);
      for (const a of result.applied) {
        io.out(a.impact === 'restart' ? `✓ ${a.path} saved; takes effect after a restart` : `✓ ${a.path} ${sub === 'set' ? 'set' : 'restored'} (${a.impact.replace('_', ' ')})`);
      }
      return result.rejected.length ? EXIT.usage : EXIT.ok;
    }
    case 'reset':
      await settings.reset();
      io.out('✓ All runtime changes removed; configuration is back to agento.yaml.');
      return EXIT.ok;
    default:
      return usage(io, FORM);
  }
}

async function reload(io: Io, call: Call | undefined): Promise<number> {
  if (!call) {
    io.err('agento: the agent is not running; it reads agento.yaml when it starts. Check the file with `agento validate`.');
    return EXIT.usage;
  }
  const done = await call<{ changed: string[]; pendingRestart: string[]; issues: ConfigIssue[] }>('POST', '/api/v2/config/reload');
  io.out(done.changed.length ? `✓ Read again. In effect: ${done.changed.join(', ')}` : '✓ Read again. No setting that can change while it runs is different.');
  if (done.pendingRestart.length) io.out(`! After a restart: ${done.pendingRestart.join(', ')}`);
  const problems = done.issues.filter((i) => i.severity !== 'info');
  for (const i of problems) io.err(`✗ ${formatIssue(i, { fix: true })}`);
  return problems.some((i) => i.severity === 'error') ? EXIT.usage : EXIT.ok;
}

function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function leafPaths(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) {
    const identified = value.length > 0 && value.every((v) => typeof v === 'object' && v !== null && typeof (v as { id?: unknown }).id === 'string');
    return identified ? value.flatMap((v) => leafPaths(v, `${prefix}[${(v as { id: string }).id}]`)) : [prefix];
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value);
    return entries.length ? entries.flatMap(([k, v]) => leafPaths(v, prefix ? `${prefix}.${k}` : k)) : [prefix];
  }
  return [prefix];
}

function redactSecrets(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v));
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactSecrets(v, k)]));
  if (typeof value === 'string' && /(api_?key|token|secret|password)$/i.test(key) && value !== '' && !secretName(value)) return '***';
  return value;
}
