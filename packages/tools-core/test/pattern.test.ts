import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session, systemClock } from '@oneagento/contracts';
import type { ToolContext } from '@oneagento/engine';
import { silentLogger } from '@oneagento/kernel';
import { operator } from '@oneagento/testkit';
import { describe, expect, it } from 'vitest';
import { Jail, PatternMatcher, ShellSessions, fileTools } from '../src/index.ts';

// A pattern the model wrote must not be able to hold up the whole process.

/** Patterns that need far longer than anyone would wait. */
const EVIL = { regex: '(a+)+$', glob: '*a*a*a*a*a*a*a*a*a*a*b' };
const LONG = `x${'a'.repeat(60)}!`;

/** Runs `work` and says how long the event loop was away at most. */
async function longestPause(work: Promise<unknown>): Promise<number> {
  let last = performance.now();
  let worst = 0;
  const tick = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 10);
  await work.catch(() => undefined);
  clearInterval(tick);
  return Math.max(worst, performance.now() - last);
}

describe('PatternMatcher', () => {
  it('finds the matching lines, up to a limit, one batch after the other', async () => {
    const m = new PatternMatcher('regex', '^b.r$');
    expect(await m.match(['bar', 'foo', 'bur', 'bier'])).toEqual([0, 2]);
    expect(await m.match(['ber', 'bar', 'bir'], 2)).toEqual([0, 1]);
    await m.close();
    expect(await PatternMatcher.once('glob', '**/*.ts', ['a/b.ts', 'c.js', 'd.ts'])).toEqual([0, 2]);
  });

  it.each(['regex', 'glob'] as const)('gives up on a runaway %s while everything else goes on', async (kind) => {
    const run = PatternMatcher.once(kind, EVIL[kind], [LONG], { budgetMs: 400 });
    const pause = longestPause(run);
    await expect(run).rejects.toThrow('takes too long to match');
    expect(await pause).toBeLessThan(300);
  });

  it('stops when the call is cancelled, and stays failed', async () => {
    const abort = new AbortController();
    const m = new PatternMatcher('regex', EVIL.regex, { signal: abort.signal });
    const run = m.match([LONG]);
    setTimeout(() => abort.abort(), 50);
    await expect(run).rejects.toThrow('cancelled');
    await expect(m.match(['a'])).rejects.toThrow('cancelled');
    await m.close();
  });
});

describe('file tools with a pattern', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agento-pattern-')));
  mkdirSync(join(root, 'sub'));
  writeFileSync(join(root, 'big.txt'), `one\n${LONG}\ntwo ones`);
  writeFileSync(join(root, 'sub', `${'a'.repeat(100)}.md`), 'one');
  writeFileSync(join(root, '.env'), 'one hidden');
  const jail = new Jail([root]);
  const tools = fileTools({ jail, maxFileSizeBytes: 1_000_000, enable: { search: true, write: true, append: true, edit: true, copy: true, move: true, delete: true } }, new ShellSessions(jail));
  const session = Session.parse({ id: 's1', ownerUserId: 'owner', agent: 'assistant', kind: 'chat', visibility: 'normal', state: 'idle', createdAt: 0, lastActiveAt: 0 });
  const ctx = (signal: AbortSignal) => ({ session, turnId: 't', callId: 'c', principal: operator(), trust: 'trusted', signal, logger: silentLogger, clock: systemClock, inject: () => undefined }) as unknown as ToolContext;
  const run = async (name: string, args: Record<string, unknown>, signal = new AbortController().signal) => {
    const tool = tools.find((t) => t.name === name);
    return String(await tool?.execute(tool.input.parse({ directory_path: '.', ...args }) as never, ctx(signal)));
  };

  it('search_files with a regular expression finds lines across files, within max_results, and leaves hidden files out', async () => {
    const found = await run('search_files', { query: '^(one|two)', is_regex: true });
    expect(found).toContain('  1: one');
    expect(found).toContain('  3: two ones');
    expect(found).not.toContain('hidden');
    expect((await run('search_files', { query: 'one', max_results: 1 })).match(/^ {2}\d+: /gm)).toHaveLength(1);
    await expect(run('search_files', { query: '(', is_regex: true })).rejects.toThrow('invalid regular expression');
  });

  it('a runaway pattern can be cancelled, and holds nothing up meanwhile', async () => {
    for (const [name, args] of [['search_files', { query: EVIL.regex, is_regex: true }], ['search_files', { query: 'x', file_glob: `**/${EVIL.glob}` }], ['glob_files', { pattern: `**/${EVIL.glob}` }]] as const) {
      const work = run(name, args, AbortSignal.timeout(400));
      const pause = longestPause(work);
      await expect(work, name).rejects.toThrow('cancelled');
      expect(await pause, name).toBeLessThan(300);
    }
  });
});
