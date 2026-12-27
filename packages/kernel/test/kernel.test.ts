import { describe, expect, it } from 'vitest';
import { FakeClock } from '@oneagento/testkit';
import { Diagnostics, Kernel, ServiceContainer, Supervisor, createLogger, memoryLogger, orderPlugins, registryKind, silentLogger, token } from '../src/index.ts';
import type { AgentoPlugin, ManagedService } from '../src/index.ts';

const PROVIDERS = registryKind<{ id: string }>('llm-provider');
const plugin = (name: string, over: Partial<AgentoPlugin> = {}): AgentoPlugin => ({ name, setup: () => undefined, ...over });

describe('plugin ordering', () => {
  it('orders by requires', () => {
    const { ordered } = orderPlugins([plugin('c', { requires: ['b'] }), plugin('b', { requires: ['a'] }), plugin('a')]);
    expect(ordered.map((p) => p.name)).toEqual(['a', 'b', 'c']);
  });

  it('rejects cycles and missing dependencies, keeps the rest', () => {
    const { ordered, rejected } = orderPlugins([
      plugin('a', { requires: ['b'] }), plugin('b', { requires: ['a'] }), plugin('c', { requires: ['nope'] }), plugin('ok'),
    ]);
    expect(ordered.map((p) => p.name)).toEqual(['ok']);
    expect(rejected.map((r) => r.name).sort()).toEqual(['a', 'b', 'c']);
    expect(rejected.find((r) => r.name === 'c')?.reason).toContain('not installed');
  });
});

describe('Kernel lifecycle', () => {
  it('runs setup, start and stop hooks in dependency order', async () => {
    const log: string[] = [];
    const mk = (name: string, requires?: string[]) =>
      plugin(name, {
        requires,
        setup: (ctx) => {
          log.push(`setup:${name}`);
          ctx.onStart(() => void log.push(`start:${name}`));
          ctx.onStop(() => void log.push(`stop:${name}`));
        },
      });
    const kernel = new Kernel();
    await kernel.load([mk('b', ['a']), mk('a')]);
    const result = await kernel.start();
    await kernel.stop();
    expect(result).toMatchObject({ started: ['a', 'b'], failed: [], fatal: false });
    expect(log).toEqual(['setup:a', 'setup:b', 'start:a', 'start:b', 'stop:b', 'stop:a']);
  });

  it('isolates a plugin that throws in setup and withdraws its registrations', async () => {
    const kernel = new Kernel();
    await kernel.load([
      plugin('bad', {
        setup: (ctx) => {
          ctx.register(PROVIDERS, 'broken', { id: 'broken' });
          throw new Error('boom\n  at stack line');
        },
      }),
      plugin('good', { setup: (ctx) => ctx.register(PROVIDERS, 'ollama', { id: 'ollama' }) }),
    ]);
    const result = await kernel.start();
    expect(kernel.pluginState('bad')).toBe('failed');
    expect(kernel.pluginState('good')).toBe('started');
    expect(kernel.registries.of(PROVIDERS).names()).toEqual(['ollama']);
    expect(result.failed).toEqual([{ name: 'bad', error: 'boom', critical: false }]);
    const report = kernel.diagnostics.snapshot().components.find((c) => c.component === 'plugin:bad');
    expect(report?.status).toBe('failed');
    expect(report?.summary).not.toContain('stack');
  });

  it('fails dependents of a failed plugin but nothing else', async () => {
    const kernel = new Kernel();
    await kernel.load([
      plugin('db', { setup: (ctx) => ctx.onStart(() => { throw new Error('disk full'); }) }),
      plugin('memory', { requires: ['db'] }),
      plugin('cli'),
    ]);
    const result = await kernel.start();
    expect(result.started).toEqual(['cli']);
    expect(result.failed.map((f) => f.name).sort()).toEqual(['db', 'memory']);
  });

  it('is fatal only when a critical plugin fails, and reports not ready', async () => {
    const kernel = new Kernel();
    await kernel.load([plugin('store', { critical: true, setup: () => { throw new Error('no db'); } })]);
    const result = await kernel.start();
    expect(result.fatal).toBe(true);
    expect(kernel.diagnostics.snapshot().ready).toBe(false);
  });

  it('a failing stop hook does not block other plugins from stopping', async () => {
    const stopped: string[] = [];
    const { logger, records } = memoryLogger();
    const kernel = new Kernel({ logger });
    await kernel.load([
      plugin('a', { setup: (ctx) => ctx.onStop(() => void stopped.push('a')) }),
      plugin('b', { setup: (ctx) => ctx.onStop(() => { throw new Error('stuck'); }) }),
    ]);
    await kernel.start();
    await kernel.stop();
    expect(stopped).toEqual(['a']);
    expect(records.some((r) => r.msg === 'plugin stop hook failed')).toBe(true);
  });

  it('drain hooks (child processes) run before services stop, and stop hooks after (ISS-117)', async () => {
    const log: string[] = [];
    const kernel = new Kernel();
    await kernel.load([
      plugin('server', { setup: (ctx) => ctx.supervise({ name: 'http', start: async () => undefined, stop: async () => void log.push('service:http') }) }),
      plugin('tools', { setup: (ctx) => {
        ctx.onStop(() => void log.push('stop:tools'));
        ctx.onDrain(() => void log.push('drain:tools'));
      } }),
      plugin('broken', { setup: (ctx) => ctx.onDrain(() => { throw new Error('stuck'); }) }),
    ]);
    await kernel.start();
    await kernel.stop();
    expect(log).toEqual(['drain:tools', 'service:http', 'stop:tools']);
  });

  it('refuses two plugins registering the same name', async () => {
    const kernel = new Kernel();
    await kernel.load([
      plugin('one', { setup: (ctx) => ctx.register(PROVIDERS, 'openai', { id: '1' }) }),
      plugin('two', { setup: (ctx) => ctx.register(PROVIDERS, 'openai', { id: '2' }) }),
    ]);
    expect(kernel.pluginState('two')).toBe('failed');
    expect(kernel.registries.of(PROVIDERS).get('openai')).toEqual({ id: '1' });
  });
});

describe('ServiceContainer', () => {
  // TST-0706
  it('creates singletons lazily and detects cycles', () => {
    const A = token<{ n: number }>('a');
    const B = token<number>('b');
    const c = new ServiceContainer();
    let built = 0;
    c.provide(A, () => ({ n: ++built }));
    expect(c.get(A)).toBe(c.get(A));
    expect(built).toBe(1);
    expect(c.tryGet(B)).toBeUndefined();
    expect(() => c.get(B)).toThrow("service 'b' is not provided");
    const X = token<number>('x');
    c.provide(X, (cc) => cc.get(X));
    expect(() => c.get(X)).toThrow('circular');
  });

  // TST-0708 TST-0714
  it('providing a service again replaces it, and no other', () => {
    const A = token<string>('a');
    const B = token<string>('b');
    const c = new ServiceContainer();
    c.provideValue(A, 'first');
    c.provideValue(B, 'other');
    expect([c.get(A), c.get(B)]).toEqual(['first', 'other']);
    c.provideValue(A, 'second');
    expect([c.get(A), c.get(B)]).toEqual(['second', 'other']);
  });
});

describe('Supervisor', () => {
  const setup = () => {
    const clock = new FakeClock(0);
    const diagnostics = new Diagnostics(() => clock.now());
    const supervisor = new Supervisor({ clock, diagnostics, logger: silentLogger }, { baseDelayMs: 1000, maxDelayMs: 4000, jitter: 0 });
    return { clock, diagnostics, supervisor };
  };
  const flaky = (failures: number, name = 'telegram', healthy?: () => boolean): ManagedService & { starts: number; stops: number } => {
    const s = {
      name, healthy, starts: 0, stops: 0,
      start: async () => {
        s.starts++;
        if (s.starts <= failures) throw new Error('token missing');
      },
      stop: async () => void s.stops++,
      fixHint: () => ({ kind: 'config' as const, path: 'channels.telegram.token', hint: 'set the bot token' }),
    };
    return s;
  };

  // TST-0011
  it('retries a failing service with exponential backoff and reports the fix hint', async () => {
    const { clock, diagnostics, supervisor } = setup();
    const svc = flaky(2);
    await supervisor.add(svc);
    expect(supervisor.state('telegram')).toBe('backoff');
    const report = diagnostics.snapshot().components[0];
    expect(report).toMatchObject({ component: 'service:telegram', status: 'failed', fix: { path: 'channels.telegram.token' } });

    await clock.advance(999);
    expect(svc.starts).toBe(1);
    await clock.advance(1);
    await Promise.resolve();
    expect(svc.starts).toBe(2);
    await clock.advance(2000);
    await Promise.resolve();
    expect(svc.starts).toBe(3);
    expect(supervisor.state('telegram')).toBe('running');
    expect(diagnostics.snapshot().status).toBe('ok');
  });

  it('restarts a running service that reports it stopped on its own', async () => {
    const { clock, diagnostics, supervisor } = setup();
    const svc = flaky(0);
    await supervisor.add(svc);
    supervisor.reportFailure('telegram', new Error('connection lost'));
    supervisor.reportFailure('telegram', new Error('reported twice')); // ignored: already restarting
    expect(supervisor.state('telegram')).toBe('backoff');
    expect(diagnostics.get('service:telegram')).toMatchObject({ status: 'failed', summary: 'stopped: connection lost' });
    await new Promise((r) => setImmediate(r)); // the stop finishes before the retry is scheduled
    expect(svc.stops).toBe(1);
    await clock.advance(1000);
    await new Promise((r) => setImmediate(r));
    expect(svc.starts).toBe(2);
    expect(supervisor.state('telegram')).toBe('running');
    supervisor.reportFailure('nobody', new Error('unknown services are ignored'));
  });

  it('removing a service cancels its pending retry', async () => {
    const { clock, supervisor } = setup();
    const svc = flaky(10);
    await supervisor.add(svc);
    await supervisor.remove('telegram');
    await clock.advance(60_000);
    expect(svc.starts).toBe(1);
  });

  // TST-0693
  it('removing a service that is not there does nothing', async () => {
    const { supervisor } = setup();
    await expect(supervisor.remove('telegram')).resolves.toBeUndefined();
    expect(supervisor.names()).toEqual([]);
  });

  // TST-0690 TST-0694
  it('reconcile restarts only services whose config changed', async () => {
    const { supervisor } = setup();
    const a = flaky(0);
    const b = flaky(0, 'discord');
    await supervisor.reconcile([{ service: a, configHash: 'h1' }, { service: b, configHash: 'h1' }]);
    await supervisor.reconcile([{ service: a, configHash: 'h1' }, { service: b, configHash: 'h2' }]);
    expect(a.starts).toBe(1);
    expect(b.starts).toBe(2);
    expect(b.stops).toBe(1); // the old one was stopped first
    await supervisor.reconcile([{ service: a, configHash: 'h1' }]);
    expect(supervisor.names()).toEqual(['telegram']);
    expect(b.stops).toBe(2);
  });

  it('restarts a service that reports unhealthy', async () => {
    const { supervisor } = setup();
    let healthy = true;
    const svc = flaky(0, 'telegram', () => healthy);
    await supervisor.add(svc);
    healthy = false;
    await supervisor.checkHealth();
    expect(svc.starts).toBe(2);
  });

  it('a probe that ends after the service was removed or everything stopped restarts nothing', async () => {
    for (const end of ['remove', 'stopAll'] as const) {
      const { supervisor } = setup();
      let answer: (v: boolean) => void = () => undefined;
      const svc = { ...flaky(0), starts: 0, async start() { this.starts++; }, healthy: () => new Promise<boolean>((r) => (answer = r)) };
      await supervisor.add(svc);
      const check = supervisor.checkHealth();
      await (end === 'remove' ? supervisor.remove(svc.name) : supervisor.stopAll());
      answer(false);
      await check;
      expect(svc.starts, end).toBe(1);
    }
  });

  it('stopAll gives up after the shutdown budget', async () => {
    const { clock, supervisor } = setup();
    const hung: ManagedService = { name: 'hung', start: async () => undefined, stop: () => new Promise(() => undefined) };
    await supervisor.add(hung);
    const done = supervisor.stopAll(8000);
    await clock.advance(8000);
    await expect(done).resolves.toBeUndefined();
  });
});

describe('plugin checks', () => {
  it('run without starting anything, and a warning from a check survives start', async () => {
    const started: string[] = [];
    const kernel = new Kernel();
    await kernel.load([
      plugin('llm', {
        setup: (ctx) => {
          ctx.onCheck(() => ctx.diagnostics.degraded('no model configured'));
          ctx.onStart(() => void started.push('llm'));
        },
      }),
      plugin('broken', { setup: (ctx) => ctx.onCheck(() => { throw new Error('bad check'); }) }),
    ]);
    kernel.check();
    expect(started).toEqual([]);
    expect(kernel.diagnostics.get('plugin:llm')?.summary).toBe('no model configured');
    expect(kernel.diagnostics.get('plugin:broken')?.summary).toBe('check failed: bad check');
    await kernel.start();
    expect(started).toEqual(['llm']);
    expect(kernel.diagnostics.get('plugin:llm')).toMatchObject({ status: 'degraded', summary: 'no model configured' });
    await kernel.stop();
  });
});

describe('logger levels (#33)', () => {
  it('asks the level function with the logger\'s bindings, so subsystems can differ', () => {
    const records: { msg: string }[] = [];
    const per: Record<string, 'debug' | 'info' | 'warn' | 'error'> = { mcp: 'debug' };
    const root = createLogger((r) => records.push(r), (b) => per[String(b.plugin ?? '')] ?? 'warn');
    root.info('root info');
    root.child({ plugin: 'mcp' }).debug('mcp debug');
    root.child({ plugin: 'server' }).info('server info');
    root.child({ plugin: 'mcp' }).child({ client: 'fs' }).debug('nested mcp debug');
    expect(records.map((r) => r.msg)).toEqual(['mcp debug', 'nested mcp debug']);
  });
});

describe('service tokens (ADR 0020)', () => {
  it('are keyed by name, so a plugin with its own copy of a package still finds the host services', () => {
    const host = token<{ hello: string }>('example.shared');
    const pluginCopy = token<{ hello: string }>('example.shared');
    const services = new ServiceContainer();
    services.provideValue(host, { hello: 'from the host' });
    expect(services.get(pluginCopy).hello).toBe('from the host');
  });

  it('every token name in the code base is unique', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const root = join(import.meta.dirname, '..', '..', '..');
    const names = new Map<string, string>();
    const dupes: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir)) {
        const p = join(dir, e);
        if (e === 'node_modules' || e === 'test') continue;
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts')) {
          for (const m of readFileSync(p, 'utf8').matchAll(/\btoken<[^>]*>\('([^']+)'\)/g)) {
            const name = m[1] as string;
            if (names.has(name)) dupes.push(`${name}: ${names.get(name)} and ${p}`);
            else names.set(name, p);
          }
        }
      }
    };
    for (const top of ['packages', 'plugins']) walk(join(root, top));
    expect(names.size).toBeGreaterThan(20);
    expect(dupes).toEqual([]);
  });
});

describe('MemoryRateLimiter key cap (spec 17 ISS-012)', () => {
  it('ISS-012: keeps at most maxKeys keys, dropping the least recently used, and still limits a busy key', async () => {
    const { MemoryRateLimiter } = await import('../src/index.ts');
    const limiter = new MemoryRateLimiter({ maxKeys: 50 });
    const now = 1_000_000;
    expect(await limiter.allow('busy', 2, now)).toBe(true);
    expect(await limiter.allow('busy', 2, now)).toBe(true);
    for (let i = 0; i < 200; i++) {
      await limiter.allow(`addr-${i}`, 1, now);
      // The busy key keeps knocking (and being refused), so it stays recently used.
      if (i % 10 === 0) expect(await limiter.allow('busy', 2, now)).toBe(false);
    }
    expect(limiter.size).toBeLessThanOrEqual(50);
    expect(await limiter.allow('busy', 2, now)).toBe(false);
    // The oldest quiet key was dropped: its count starts again.
    expect(await limiter.allow('addr-0', 1, now)).toBe(true);
    expect(await limiter.allow('addr-199', 1, now)).toBe(false);
  });
});
