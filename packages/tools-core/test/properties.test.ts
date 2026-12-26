import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import * as fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_AUTO_APPROVE, Jail, isAutoApproved } from '../src/index.ts';

// Property tests for the two filesystem/shell guards (spec 17 ISS-AC-04): ≥1,000 generated
// cases each, with the known escapes as fixed examples that run every time.

const RUNS = 1000;
let base: string;
let root: string;
let outside: string;
let jail: Jail;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'agento-prop-')));
  root = join(base, 'ws');
  outside = join(base, 'out');
  mkdirSync(join(root, 'a', 'b'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'a', 'f.txt'), 'inside');
  writeFileSync(join(outside, 'secret.txt'), 'top secret');
  symlinkSync(outside, join(root, 'link')); // a directory outside
  symlinkSync(join(outside, 'secret.txt'), join(root, 'flink')); // a file outside
  symlinkSync(join(outside, 'new.txt'), join(root, 'dangling')); // outside, not there yet: writing creates it
  symlinkSync(join(root, 'a'), join(root, 'inlink')); // stays inside
  symlinkSync(join(root, 'loop2'), join(root, 'loop1'));
  symlinkSync(join(root, 'loop1'), join(root, 'loop2'));
  jail = new Jail([root]);
});

/**
 * Where the operating system would end up for an absolute path: each component in turn, every
 * symlink followed (dangling ones too). Written apart from the jail so it can judge it.
 * Undefined for a symlink loop, which the OS refuses anyway.
 */
function physical(abs: string, hops = 0): string | undefined {
  let cur: string = sep;
  for (const part of abs.split(sep).filter(Boolean)) {
    const next = join(cur, part);
    let link: string | undefined;
    try {
      link = lstatSync(next).isSymbolicLink() ? readlinkSync(next) : undefined;
    } catch {
      link = undefined;
    }
    if (link === undefined) {
      cur = next;
      continue;
    }
    if (hops > 40) return undefined;
    const target = physical(resolve(cur, link), hops + 1);
    if (target === undefined) return undefined;
    cur = target;
  }
  return cur;
}
const insideRoot = (p: string) => p === root || p.startsWith(root + sep);
/** The path the jail is asked about, made absolute the way a tool would use it. */
const lexical = (p: string) => {
  const expanded = p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(root, expanded);
};
const accepts = (p: string): string | undefined => {
  try {
    return jail.resolve(p);
  } catch {
    return undefined;
  }
};

describe('path jail properties (ISS-AC-04)', () => {
  const segment = fc.constantFrom('a', 'b', 'f.txt', 'x', '.', '..', '', 'link', 'flink', 'dangling', 'inlink', 'loop1', 'secret.txt', 'ws', 'out', 'new.txt');
  const prefix = fc.constantFrom('', '', '', '/', '~/', '<root>/', '<out>/', '<base>/');
  const anyPath = fc.tuple(prefix, fc.array(segment, { maxLength: 6 })).map(([p, segs]) =>
    p.replace('<root>', () => root).replace('<out>', () => outside).replace('<base>', () => base) + segs.join('/'));

  it('an accepted path never leads outside the workspace, through .. or any symlink (incl. dangling ones)', async () => {
    const known = ['../out/secret.txt', 'link/secret.txt', 'link/new.txt', 'flink', 'dangling', 'a/../../out/secret.txt', 'inlink/../../out', '/etc/passwd', '~/.ssh/id_rsa', 'loop1', 'link/../link/secret.txt'];
    await fc.assert(
      fc.property(anyPath, (p) => {
        const abs = accepts(p);
        if (abs === undefined) return true;
        const where = physical(abs);
        return where === undefined || insideRoot(where);
      }),
      { numRuns: RUNS, examples: known.map((k) => [k] as [string]) },
    );
    for (const k of ['../out/secret.txt', 'link/secret.txt', 'flink', 'dangling', 'a/../../out/secret.txt']) expect(accepts(k), k).toBeUndefined();
  });

  it('a path that really stays inside is accepted (the guard is not just refusing everything)', async () => {
    await fc.assert(
      fc.property(anyPath, (p) => {
        const where = physical(lexical(p));
        if (where === undefined || !insideRoot(where)) return true;
        return accepts(p) !== undefined;
      }),
      { numRuns: RUNS, examples: [['a/f.txt'], ['inlink/f.txt'], ['link/..'], ['a/b/../../x'], [''], ['.']] },
    );
  });
});

describe('shell auto-approve properties (ISS-AC-04)', () => {
  // A fragment is [text, tainted]: tainted ones must never be auto-approved, whatever surrounds them.
  type Frag = readonly [string, boolean];
  const safeSegments: Frag[] = [
    ['ls', false], ['ls 2>&1', false], ['ls 2>&1 a', false], ['ls -la', false], ['pwd', false], ['cat a/f.txt', false], ['head -n 5 a/f.txt', false], ['wc -l a/f.txt', false],
    ['grep -n foo a/f.txt', false], ['echo "two words"', false], ["echo 'x y'", false], ['rg -i foo', false], ['tail -n 3 a/f.txt', false],
    ['cat ./a/f.txt', false], ['grep -fpatterns.txt x', false], ['cat <root>/a/f.txt', false], ['ls inlink', false], ['cat a/b/../f.txt', false],
    ['grep "a{2}" a/f.txt', false], ["grep '(foo|bar)' a/f.txt", false], ['echo "~root"', false], ['ls -R a', false], ['grep -rn foo a', false], ['echo a=b', false], ['grep ".*foo" a/f.txt', false], ['ls a/*.txt', false], ['cat a/?.txt', false], ['grep -L foo a/f.txt', false],
  ];
  const badSegments: Frag[] = [
    ['rm -rf x', true], ['curl http://example.com', true], ['python3 -c 1', true], ['sh -c ls', true], ['npm test', true], ['git status', true],
    ['/bin/cat a/f.txt', true], ['./cat a/f.txt', true], ['env ls', true], ['find . -delete', true], ['sudo ls', true], ['xargs rm', true],
  ];
  const badArgs: Frag[] = [
    ['/etc/passwd', true], ['../out/secret.txt', true], ["'../out/secret.txt'", true], ['"../out/secret.txt"', true], ['-f/etc/passwd', true],
    ['--file=/etc/passwd', true], ['~/x', true], ['link/secret.txt', true], ['flink', true], ['dangling', true], ['$(id)', true], ['"$(id)"', true],
    ['`id`', true], ['${HOME}', true], ['> out.txt', true], ['< /etc/passwd', true], ['>>out', true], ['--pre=sh', true], ['--output=x', true],
    ['-exec', true], ['<out>/secret.txt', true], ['..', true], ["'..'", true], ['a\\ b/../../out/secret.txt', true], [`"a"'/../../out/secret.txt'`, true],
    ['f*', true], // the shell expands it to flink, a link out of the workspace
    ['{/etc/passwd,x}', true], ['a/{f.txt,../../out/secret.txt}', true], [`~${userInfo().username}/x`, true], ['~root', true], ['~+/../out', true], ['=sh', true], ['*(x)', true], ['.*', true], ['*/', true], ['*/secret.txt', true], ['l*k/secret.txt', true],
    ['-Rx', true], ['-nR', true], ['-rf/etc/passwd', true], ['-nf../out/secret.txt', true], ['-nfflink', true],
    ['x2>&1', true], ['a/b/c2>&1/../../../out/new.txt', true], ['2>&1x', true], ['2>&1/../x', true], ['""2>&1/x', true], ['\\ 2>&1/x', true], ['-1RS', true], ['-1nR', true], ['a\u00a0b', true], ['a\vb', true],
    ['*a*b*', true], ['*/*/*', true], ['a/**', true],
  ];
  const fill = (s: string) => s.replace('<root>', () => root).replace('<out>', () => outside);
  const segmentArb: fc.Arbitrary<Frag> = fc.oneof(
    { weight: 4, arbitrary: fc.constantFrom(...safeSegments) },
    { weight: 1, arbitrary: fc.constantFrom(...badSegments) },
    { weight: 1, arbitrary: fc.tuple(fc.constantFrom('cat', 'grep -n x', 'ls', 'wc -l'), fc.constantFrom(...badArgs)).map(([p, [a, t]]): Frag => [`${/^-.*R/.test(a) ? 'grep x' : p} ${a}`, t]) },
  );
  const separator = fc.constantFrom(' && ', ' | ', '; ', ' || ', ' 2>&1 | ');
  const command = fc.tuple(fc.array(segmentArb, { minLength: 1, maxLength: 4 }), fc.array(separator, { minLength: 3, maxLength: 3 }))
    .map(([segs, seps]): Frag => [segs.map(([s], i) => (i ? seps[(i - 1) % 3] : '') + fill(s)).join(''), segs.some(([, t]) => t)]);
  const approved = (cmd: string) => isAutoApproved(cmd, DEFAULT_AUTO_APPROVE, root, jail);

  it('a command holding a substitution, redirection, risky flag, unlisted or path-named program, or a path out of the workspace is never auto-approved', async () => {
    const known: Frag[] = [
      ['cat ../out/secret.txt', true], ['grep -f/etc/passwd x', true], ['/tmp/x/cat a', true], ['echo $(rm -rf x)', true], ['cat `which sh`', true],
      ['echo "$(id)"', true], ['ls; rm -rf x', true], ['ls\nrm -rf x', true], ['echo hi > file', true], ['cat flink', true], ['cat dangling', true],
      ['cat ..\\', true], ["cat \\flink #'", true], ['cat "a', true], ['cat f*', true], ['cat link/*', true], ['grep -r --include=../x foo', true],
    ];
    await fc.assert(
      fc.property(command, ([cmd, tainted]) => !tainted || !approved(cmd)),
      { numRuns: RUNS, examples: known.map((k) => [k] as [Frag]) },
    );
    for (const [k] of known) expect(approved(k), k).toBe(false);
  });

  it('a command made only of plainly read-only parts inside the workspace is auto-approved', async () => {
    await fc.assert(fc.property(command, ([cmd, tainted]) => tainted || approved(cmd)), { numRuns: RUNS });
  });

  // The judge here is the shell itself, so an expansion nobody thought of shows up too (#103: `{a,b}` and `~user`).
  it('what a real shell makes of an auto-approved command stays inside the workspace', async () => {
    const shells = ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((s) => existsSync(s));
    const piece = fc.constantFrom('a', 'f.txt', '/', ' #', '..', '../out/secret.txt', '/etc/hosts', '~', userInfo().username, 'root', '+', '-', '{', '}', ',', '*', '?', '[', ']', '(', ')', '=', '!', '#', '^', '%', ':', '@', '.', '"', "'", '\\', ' ', 'link', 'flink');
    // Took 73 s once in CI and about 1 s otherwise (#119): say which step it was, should it happen again.
    const slow: string[] = [];
    let since = performance.now();
    const step = (name: string) => {
      const ms = Math.round(performance.now() - since);
      if (ms > 15_000) slow.push(`${name}: ${ms} ms`);
      since = performance.now();
    };
    const words = (await fc.sample(fc.array(piece, { minLength: 1, maxLength: 7 }).map((p) => p.join('')), { numRuns: 20_000 })).filter((w) => approved(`cat ${w}`));
    const batch = [...new Set(words)].slice(0, 1500);
    expect(batch.length).toBeGreaterThan(300);
    step('classifying');
    const escapes: string[] = [];
    for (const shell of shells) {
      const script = 'for c in "$@"; do ( eval "set -- $c" 2>/dev/null && for a in "$@"; do printf "%s\\n" "$a"; done ); printf "\\001\\n"; done';
      const r = spawnSync(shell, ['-c', script, 'sh', ...batch], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
      step(shell);
      const answers = r.stdout.split('\u0001\n');
      expect(answers.length, shell).toBe(batch.length + 1);
      batch.forEach((word, i) => {
        for (const arg of (answers[i] as string).split('\n').filter(Boolean)) {
          const at = physical(isAbsolute(arg) ? arg : resolve(root, arg));
          if (at !== undefined && !insideRoot(at)) escapes.push(`${shell}: cat ${word} → ${arg}`);
        }
      });
      step(`judging ${shell}`);
    }
    if (slow.length) console.warn('slow steps:', slow.join(', '));
    expect(escapes).toEqual([]);
  }, 180_000);

  // The judge is a real shell again: a command that needs no yes must leave no file behind (a glued `2>&1` did).
  it('an auto-approved command writes nothing, inside or outside the workspace', async () => {
    const box = realpathSync(mkdtempSync(join(tmpdir(), 'agento-write-')));
    const ws = join(box, 'a', 'b', 'c', 'd', 'e', 'f', 'ws'); // deep, so that a way out ends in `box`
    mkdirSync(join(ws, '1'), { recursive: true });
    const before = readdirSync(box, { recursive: true }).map(String).sort();
    const inside = new Jail([ws]);
    const piece = fc.constantFrom('2>&1', '2>&1', '>&1', '2>', '&1', '&>', '1', '2', 'x', '/', '/../../', '../', ' ', ' ', '"', "'", '\\', '|', ' echo ', ';');
    const tails = await fc.sample(fc.array(piece, { minLength: 1, maxLength: 7 }).map((p) => p.join('')), { numRuns: 20_000 });
    const all = [...new Set(tails.map((t) => `echo hi ${t}`))].filter((c) => isAutoApproved(c, DEFAULT_AUTO_APPROVE, ws, inside));
    const batch = all.slice(0, 1500);
    expect(batch.length).toBeGreaterThan(200);
    expect(isAutoApproved('echo hi a/b/c2>&1/../../victim.txt', DEFAULT_AUTO_APPROVE, ws, inside)).toBe(false);
    for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((s) => existsSync(s))) {
      spawnSync(shell, ['-c', 'for c in "$@"; do ( eval "$c" ) >/dev/null 2>&1; done', 'sh', ...batch], { cwd: ws });
      expect(readdirSync(box, { recursive: true }).map(String).sort(), shell).toEqual(before);
    }
  }, 60_000);

  it('the fixture links are real (a broken setup would make the properties vacuous)', () => {
    expect(existsSync(join(root, 'flink'))).toBe(true);
    expect(existsSync(join(root, 'dangling'))).toBe(false);
    expect(dirname(readlinkSync(join(root, 'dangling')))).toBe(outside);
  });
});
