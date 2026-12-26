import { describe, expect, it } from 'vitest';
import { MemoryLocks, Singleton, silentLogger } from '../src/index.ts';
import type { HeldLock, Locks, SingletonState } from '../src/index.ts';

const until = async (check: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
};

function worker(locks: () => Locks | undefined, name = 'job', retryMs = 20) {
  const log: string[] = [];
  const states: SingletonState[] = [];
  const problems: (string | undefined)[] = [];
  const s = new Singleton({
    name, locks, logger: silentLogger, retryMs,
    start: () => void log.push('start'), stop: () => void log.push('stop'),
    onState: (state, problem) => {
      states.push(state);
      problems.push(problem);
    },
  });
  return { s, log, states, problems };
}

describe('Singleton', () => {
  it('runs on one replica; another takes over within its retry once the first ends', async () => {
    const shared = new MemoryLocks();
    const a = worker(() => shared);
    const b = worker(() => shared);
    await a.s.begin();
    await b.s.begin();
    expect([a.s.state, b.s.state]).toEqual(['active', 'standby']);
    expect(b.log).toEqual([]);
    await a.s.end();
    expect(a.log).toEqual(['start', 'stop']);
    expect(a.s.state).toBe('stopped');
    await until(() => b.s.state === 'active');
    expect(b.log).toEqual(['start']);
    await b.s.end();
  });

  it('stops when the lock is lost, and takes it again when it can', async () => {
    let ctl = new AbortController();
    let free = true;
    const locks: Locks = {
      kind: 'test',
      tryAcquire: () => {
        if (!free) return Promise.resolve(undefined);
        free = false;
        ctl = new AbortController();
        const held: HeldLock = { name: 'job', lost: ctl.signal, release: () => ((free = true), Promise.resolve()) };
        return Promise.resolve(held);
      },
      close: () => Promise.resolve(),
    };
    const w = worker(() => locks);
    await w.s.begin();
    expect(w.s.state).toBe('active');
    free = true; // the backend forgot it (connection lost): someone else could take it
    ctl.abort();
    await until(() => w.log.length === 3);
    expect(w.log).toEqual(['start', 'stop', 'start']);
    expect(w.states).toContain('standby');
    expect(w.s.state).toBe('active');
    await w.s.end();
  });

  it('waits on standby, with the reason, while the locks cannot be reached', async () => {
    let down = true;
    const shared = new MemoryLocks();
    const locks: Locks = { kind: 'redis', tryAcquire: (n) => (down ? Promise.reject(new Error('ECONNREFUSED')) : shared.tryAcquire(n)), close: () => Promise.resolve() };
    const w = worker(() => locks);
    await w.s.begin();
    expect(w.s.state).toBe('standby');
    expect(w.problems.at(-1)).toMatch(/the redis locks cannot be reached \(ECONNREFUSED\)/);
    expect(w.log).toEqual([]);
    down = false;
    await until(() => w.s.state === 'active');
    await w.s.end();
  });

  it('a start that fails gives the lock back and tries again', async () => {
    const shared = new MemoryLocks();
    let fail = true;
    const s = new Singleton({
      name: 'job', locks: () => shared, logger: silentLogger, retryMs: 20,
      start: () => {
        if (fail) throw new Error('boom');
      },
      stop: () => undefined,
    });
    await s.begin();
    expect(s.state).toBe('standby');
    expect(await shared.tryAcquire('job')).toBeDefined(); // it was given back
    await shared.close();
    fail = false;
    await until(() => s.state === 'active');
    await s.end();
  });

  it('without locks it simply runs', async () => {
    const w = worker(() => undefined);
    await w.s.begin();
    expect(w.s.state).toBe('active');
    await w.s.end();
    expect(w.log).toEqual(['start', 'stop']);
  });
});
