import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { Session } from '@oneagento/contracts';
import type { ToolCallPart } from '@oneagento/contracts';
import { MemoryApprovalGate, ToolPipeline, ToolRegistry, computeToolView } from '@oneagento/engine';
import { AgentSpec, systemClock } from '@oneagento/contracts';
import { silentLogger } from '@oneagento/kernel';
import { operator } from '@oneagento/testkit';
import {
  DEFAULT_AUTO_APPROVE, DEFAULT_DENY, Jail, JailError, ShellSessions, deniedBy, fileTools, isAutoApproved, isBlockingSleep, matchesRule, shellTools,
  ShellTasks, splitSegments, tokens, truncateMiddle,
} from '../src/index.ts';

let root: string;
let outside: string;
let jail: Jail;
let gate: MemoryApprovalGate;
let registry: ToolRegistry;
let pipeline: ToolPipeline;
let n = 0;
/** file_ops_tools.ask_all_writes; most tests below exercise the "off" mode (only replacing asks). */
let askAll = false;
const injected: string[] = [];
let tasks: ShellTasks | undefined;
const session = Session.parse({ id: 's1', ownerUserId: 'owner', agent: 'assistant', kind: 'chat', visibility: 'normal', state: 'idle', createdAt: 0, lastActiveAt: 0 });

beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'agento-tools-')));
  root = join(base, 'workspace');
  outside = join(base, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'top secret');
  jail = new Jail([root]);
  const sessions = new ShellSessions(jail);
  tasks?.killAll();
  tasks = new ShellTasks({ maxPerSession: 2, maxOutputChars: 2000 });
  injected.length = 0;
  gate = new MemoryApprovalGate();
  registry = new ToolRegistry();
  const on = { search: true, write: true, append: true, edit: true, copy: true, move: true, delete: true };
  askAll = false;
  for (const t of fileTools({ jail, maxFileSizeBytes: 1024 * 1024, enable: on, askAllWrites: () => askAll }, sessions)) registry.add(t);
  for (const t of shellTools({ jail, defaultTimeoutMs: 10_000, maxTimeoutMs: 20_000, maxOutputChars: 2000, autoApprove: DEFAULT_AUTO_APPROVE, deny: DEFAULT_DENY, blockForegroundSleep: true, envMode: 'scoped' }, sessions, tasks)) registry.add(t);
  pipeline = new ToolPipeline({ registry, approvals: gate, clock: systemClock });
});

async function call(name: string, args: unknown, opts: { approved?: boolean; signal?: AbortSignal } = {}) {
  const view = computeToolView(registry, { spec: AgentSpec.parse({ id: 'a' }), trust: 'trusted', sessionKind: 'chat' });
  const part: ToolCallPart = { type: 'tool_call', callId: `c${++n}`, name, args };
  const out = await pipeline.run(part, view, { session, turnId: 't1', principal: operator(), trust: 'trusted', signal: opts.signal ?? new AbortController().signal, logger: silentLogger, clock: systemClock, inject: (kind, text) => void injected.push(`${kind}: ${text}`) }, { approved: opts.approved });
  const first = out.result.content[0];
  return { status: out.result.status, text: first?.type === 'text' ? first.text : '', approval: out.approval, ledger: out.result.ledger };
}

describe('Jail', () => {
  // TST-0606 TST-0607
  it('allows paths inside a root and refuses everything else, including .. and absolute paths', () => {
    expect(jail.resolve('notes/a.txt')).toBe(join(root, 'notes/a.txt'));
    expect(jail.resolve(join(root, 'x'))).toBe(join(root, 'x'));
    expect(() => jail.resolve('../outside/secret.txt')).toThrow(JailError);
    expect(() => jail.resolve('/etc/passwd')).toThrow(JailError);
    expect(() => jail.resolve('~/.ssh/id_rsa')).toThrow(JailError);
    expect(() => jail.resolve(`${root}-evil/x`)).toThrow(JailError);
  });

  it('a symlink inside the workspace cannot lead out of it', () => {
    symlinkSync(outside, join(root, 'link'));
    expect(() => jail.resolve('link/secret.txt')).toThrow(JailError);
    expect(() => jail.resolve('link/new-file.txt')).toThrow(JailError);
  });

  it('relative paths follow the shell directory when it is inside the jail', () => {
    mkdirSync(join(root, 'proj'));
    expect(jail.resolve('a.txt', { cwd: join(root, 'proj') })).toBe(join(root, 'proj/a.txt'));
    expect(jail.resolve('a.txt', { cwd: outside })).toBe(join(root, 'a.txt'));
  });

  // TST-0608 TST-0609
  it('with several roots, each is allowed and nothing beside them', () => {
    const second = join(outside, 'shared');
    const both = new Jail([root, second]);
    expect(both.resolve(join(root, 'a.txt'))).toBe(join(root, 'a.txt'));
    expect(both.resolve(join(second, 'b.txt'))).toBe(join(second, 'b.txt'));
    expect(() => both.resolve(join(outside, 'secret.txt'))).toThrow(`outside all allowed directories [${root}, ${second}]`);
  });

  // TST-0605
  it('with no roots nothing is restricted', () => {
    expect(new Jail([]).resolve('/etc/hosts')).toBe('/etc/hosts');
  });
});

describe('shell command parsing', () => {
  // TST-0566 TST-0567
  it('splits on operators outside quotes, keeping redirections whole', () => {
    expect(splitSegments('ls -la && echo "a && b" | wc -l; pwd')).toEqual(['ls -la', 'echo "a && b"', 'wc -l', 'pwd']);
    expect(splitSegments('ls -la && git status; echo hi | wc -l')).toEqual(['ls -la', 'git status', 'echo hi', 'wc -l']);
    expect(splitSegments('make 2>&1 | tail')).toEqual(['make 2>&1', 'tail']);
    expect(tokens(`git commit -m "two words" 'x y'`)).toEqual(['git', 'commit', '-m', 'two words', 'x y']);
  });

  // TST-0570
  it('matches rules by token prefix, command basename and trailing star', () => {
    expect(matchesRule(tokens('git status -s'), 'git status')).toBe(true);
    expect(matchesRule(tokens('git statusx'), 'git status')).toBe(false);
    expect(matchesRule(tokens('/usr/bin/sudo ls'), 'sudo')).toBe(true);
    expect(matchesRule(tokens('mkfs.ext4 /dev/sda'), 'mkfs*')).toBe(true);
    expect(matchesRule(tokens('git status'), 'git status:*')).toBe(true);
    expect(matchesRule(tokens('npm run test -- --watch=false'), 'npm run test:*')).toBe(true);
    expect(matchesRule(tokens('npm run build'), 'npm run test:*')).toBe(false);
  });

  // TST-0571 TST-0572
  it('deny rules catch dangerous commands anywhere in the line', () => {
    expect(deniedBy('ls && sudo rm x', DEFAULT_DENY)).toBe('sudo');
    expect(deniedBy('sudo ls', DEFAULT_DENY)).toBe('sudo');
    expect(deniedBy('/usr/bin/sudo ls', DEFAULT_DENY)).toBe('sudo');
    expect(deniedBy('ls && rm -rf /', DEFAULT_DENY)).toBe('rm -rf /');
    expect(deniedBy('mkfs.ext4 /dev/sda', DEFAULT_DENY)).toBe('mkfs*');
    expect(deniedBy('rm -rf / --no-preserve-root', DEFAULT_DENY)).toBe('rm -rf /');
    expect(deniedBy(':(){ :|:& };:', DEFAULT_DENY)).toBe(':(){');
    expect(deniedBy('rm -rf ./build', DEFAULT_DENY)).toBeUndefined();
    expect(deniedBy('echo sudo', DEFAULT_DENY)).toBeUndefined();
  });

  // TST-0568 TST-0569
  it('auto-approves only plainly read-only commands that stay inside the workspace', () => {
    const ok = (cmd: string) => isAutoApproved(cmd, DEFAULT_AUTO_APPROVE, root, jail);
    expect(ok('ls -la')).toBe(true);
    expect(ok('ls && wc -l a.txt 2>&1 | head -20')).toBe(true);
    // Git is not in the defaults (07 D18: repo config can run programs); listed explicitly, it matches like any rule.
    expect(ok('git status')).toBe(false);
    expect(isAutoApproved('git status && git diff 2>&1 | head -20', ['git status', 'git diff', 'head'], root, jail)).toBe(true);
    expect(isAutoApproved('git diff --output=/tmp/x', ['git diff'], root, jail)).toBe(false);
    expect(ok('ls')).toBe(true);
    expect(ok('cat a.txt | grep x')).toBe(true);
    expect(ok('grep -r foo .')).toBe(true);
    expect(ok('cat notes/a.txt')).toBe(true);
    for (const cmd of ['cat $(whoami)', 'echo `id`', 'cat ~/.ssh/id_rsa', 'rg --pre cat foo', '']) expect([cmd, ok(cmd)]).toEqual([cmd, false]);
    expect(isAutoApproved('git push', ['git status'], root, jail)).toBe(false);
    expect(ok('cat /etc/passwd')).toBe(false);
    expect(ok('cat ../outside/secret.txt')).toBe(false);
    expect(ok('ls; rm -rf x')).toBe(false);
    expect(ok('echo $(rm -rf x)')).toBe(false);
    expect(ok('echo hi > file')).toBe(false);
    expect(ok('cat `which sh`')).toBe(false);
    expect(ok('git diff --output=/tmp/x')).toBe(false);
    expect(ok('grep -r --include=../x foo')).toBe(false);
    expect(ok('npm test')).toBe(false);
    // ISS-005: a value stuck to a short flag is a path like any other, and the program must be named plainly.
    expect(ok('grep -f/etc/passwd x')).toBe(false);
    expect(ok('grep -fpatterns.txt x')).toBe(true);
    expect(ok('grep -rf/etc/passwd x')).toBe(false);
    expect(ok('grep -f/etc/a=b x')).toBe(false);
    expect(ok('/tmp/x/cat notes')).toBe(false);
    expect(ok('./cat notes')).toBe(false);
    expect(isAutoApproved('ls', [], root, jail)).toBe(false);
  });

  it('flags that follow links ask, and so does a wildcard that picks up a file named like a flag', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agento-flags-'));
    writeFileSync(join(dir, 'a.txt'), 'hello');
    const ok = (cmd: string) => isAutoApproved(cmd, DEFAULT_AUTO_APPROVE, dir, new Jail([dir]));
    for (const cmd of ['ls -RL', 'ls -R -L', 'ls -1L', 'ls --dereference -R', 'grep -R hello .', 'grep --deref hello .', 'rg -L hello', 'rg hello -*']) expect([cmd, ok(cmd)]).toEqual([cmd, false]);
    for (const cmd of ['ls -lR', 'grep -r hello .', 'grep -r --include=*.txt hello .', 'rg hello *']) expect([cmd, ok(cmd)]).toEqual([cmd, true]);
    writeFileSync(join(dir, '--pre=x'), '');
    expect(ok('rg hello *')).toBe(false);
    expect(ok('rg hello ./*')).toBe(true);
  });

  // ISS-005 property check: every allowed program, every way of passing an outside path, alone or chained — never auto-approved.
  it('auto-approve property: no spelling of an outside path in any argument position is auto-approved', () => {
    const ok = (cmd: string) => isAutoApproved(cmd, DEFAULT_AUTO_APPROVE, root, jail);
    const outsidePaths = ['/etc/passwd', '../outside/secret.txt', '~/.ssh/id_rsa', '..', `${outside}/secret.txt`, 'notes/../../outside/secret.txt'];
    const insidePaths = ['notes/a.txt', './a.txt', `${root}/a.txt`];
    const shapes = (p: string) => [p, `-f${p}`, `--file=${p}`, `-n ${p}`, `"${p}"`, `'${p}'`, `-n "${p}"`, `-e x ${p}`];
    let checked = 0;
    for (const program of DEFAULT_AUTO_APPROVE) {
      for (const p of outsidePaths) {
        for (const arg of shapes(p)) {
          for (const cmd of [`${program} ${arg}`, `${program} notes/a.txt ${arg}`, `ls && ${program} ${arg}`, `${program} ${arg} 2>&1 | head -5`]) {
            expect([cmd, ok(cmd)]).toEqual([cmd, false]);
            checked++;
          }
        }
        expect(ok(`/usr/bin/${program} notes/a.txt`)).toBe(false);
      }
      for (const p of insidePaths) for (const arg of [p, `--file=${p}`, `"${p}"`]) expect([program, arg, ok(`${program} ${arg}`)]).toEqual([program, arg, true]);
    }
    expect(checked).toBeGreaterThan(1500);
  });

  // TST-0573 TST-0574
  it('spots foreground sleeps and truncates long output in the middle', () => {
    expect(isBlockingSleep('sleep 5')).toBe(true);
    expect(isBlockingSleep('sleep 30 && echo done')).toBe(true);
    expect(isBlockingSleep('sleep 1')).toBe(false);
    expect(isBlockingSleep('echo sleep 30')).toBe(false);
    const cut = truncateMiddle('a'.repeat(50) + 'b'.repeat(50), 20);
    expect(cut).toBe(`${'a'.repeat(10)}\n\n... [80 chars truncated] ...\n\n${'b'.repeat(10)}`);
  });
});

describe('file tools', () => {
  // TST-0611 TST-0612 TST-0617 TST-0628 TST-0629 TST-0630 TST-0631 TST-0632 TST-0633 TST-0637
  it('creates, reads with line ranges, lists and searches', async () => {
    expect(await call('write_file', { file_path: 'notes/todo.md', content: 'one\ntwo\nthree\nfour' })).toMatchObject({ status: 'ok', text: `Created ${join(root, 'notes/todo.md')} (18 bytes).`, ledger: [{ kind: 'file_written' }] });
    expect((await call('read_file', { file_path: 'notes/todo.md', offset: 2, limit: 2 })).text).toBe(`[${join(root, 'notes/todo.md')} — 4 lines, 18 bytes]\ntwo\nthree`);
    expect((await call('list_directory', { directory_path: '.', recursive: true })).text).toBe(`DIR           0  ${join(root, 'notes')}\nFILE         18  ${join(root, 'notes/todo.md')}`);
    expect((await call('glob_files', { directory_path: '.', pattern: '**/*.md' })).text).toBe(join(root, 'notes/todo.md'));
    expect((await call('search_files', { directory_path: '.', query: 't(wo|hree)', is_regex: true })).text).toBe(`${join(root, 'notes/todo.md')}:\n  2: two\n  3: three`);
    expect((await call('search_files', { directory_path: '.', query: 'zzz' })).text).toContain("No matches for 'zzz'");
    // Several files: each named once, its lines under it.
    await call('write_file', { file_path: 'notes/zoo.md', content: 'x\none more' });
    const found = (await call('search_files', { directory_path: 'notes', query: 'one' })).text.split('\n');
    expect(found).toHaveLength(4);
    for (const [file, line] of [['todo.md', '  1: one'], ['zoo.md', '  2: one more']]) expect(found[found.indexOf(`${join(root, 'notes', file as string)}:`) + 1]).toBe(line);
  });

  // TST-0602 TST-0603 TST-0604 TST-0643 TST-0644
  it('writes structured content as pretty JSON', async () => {
    await call('write_file', { file_path: 'data.json', content: { name: 'x', items: [1, 2] } });
    expect(readFileSync(join(root, 'data.json'), 'utf8')).toBe('{\n  "name": "x",\n  "items": [\n    1,\n    2\n  ]\n}');
    await call('write_file', { file_path: 'log.json', content: [1] });
    expect(readFileSync(join(root, 'log.json'), 'utf8')).toBe('[\n  1\n]');
    expect((await call('append_file', { file_path: 'log.json', content: { b: 2 } })).status).toBe('ok');
    expect(readFileSync(join(root, 'log.json'), 'utf8')).toBe('[\n  1\n]{\n  "b": 2\n}');
    // Text stays exactly as given.
    await call('write_file', { file_path: 'plain.txt', content: '{"a":1}' });
    expect(readFileSync(join(root, 'plain.txt'), 'utf8')).toBe('{"a":1}');
  });

  // TST-0616 TST-0646
  it('asks before overwriting, showing the new content, and runs exactly what was approved', async () => {
    writeFileSync(join(root, 'a.txt'), 'old');
    const asked = await call('write_file', { file_path: 'a.txt', content: 'new content' });
    expect(asked.status).toBe('pending');
    expect(asked.approval?.preview).toEqual({ file_path: 'a.txt', overwrite: true, bytes: 11, content: 'new content' });
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('old');
    expect(gate.requests[0]?.args).toEqual({ file_path: 'a.txt', content: 'new content' });
    expect((await call('write_file', gate.requests[0]?.args, { approved: true })).text).toBe(`Overwrote ${join(root, 'a.txt')} (11 bytes).`);
  });

  // P8-04 (spec 07 D5): "no file there, so no need to ask" holds at the moment of writing, not only when checked.
  it('a write or copy that skipped approval never replaces a file that appeared in the meantime', async () => {
    writeFileSync(join(root, 'src.txt'), 'source');
    const ctx = { session, turnId: 't1', callId: 'c', principal: operator(), trust: 'trusted' as const, signal: new AbortController().signal, logger: silentLogger, clock: systemClock, inject: () => undefined };
    const write = registry.get('write_file');
    const copy = registry.get('copy_file');
    expect(write?.approvalPolicy?.({ file_path: 'late.txt', content: 'mine' }, ctx)).toBe('skip');
    writeFileSync(join(root, 'late.txt'), 'theirs'); // appears after the check
    await expect(Promise.resolve(write?.execute({ file_path: 'late.txt', content: 'mine' }, ctx))).rejects.toThrow(/exists now; call write_file again/);
    await expect(Promise.resolve(copy?.execute({ source: 'src.txt', destination: 'late.txt' }, ctx))).rejects.toThrow(/exists now; call copy_file again/);
    expect(readFileSync(join(root, 'late.txt'), 'utf8')).toBe('theirs');
    // Through the pipeline it now asks, and once approved it replaces.
    expect((await call('write_file', { file_path: 'late.txt', content: 'mine' })).status).toBe('pending');
    expect((await call('write_file', { file_path: 'late.txt', content: 'mine' }, { approved: true })).status).toBe('ok');
    expect((await call('copy_file', { source: 'src.txt', destination: 'new.txt' })).status).toBe('ok');
  });

  // P8-04 (ISS-004, spec 07 D7): searching reads only what read_file may read, and skips tool and dependency folders.
  it('search and glob never follow a link out of the workspace, and skip .git and node_modules', async () => {
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'a.txt'), 'top secret? no, a note');
    symlinkSync(join(outside, 'secret.txt'), join(root, 'docs', 'leak.txt'));
    symlinkSync(outside, join(root, 'outdir'));
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'pkg', 'x.txt'), 'top secret in deps');
    mkdirSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, '.git', 'config'), 'top secret in git');
    const found = (await call('search_files', { directory_path: '.', query: 'top secret' })).text;
    expect(found).toContain('a.txt');
    expect(found).not.toMatch(/leak\.txt|outdir|node_modules|\.git\//);
    const globbed = (await call('glob_files', { directory_path: '.', pattern: '**/*.txt' })).text;
    expect(globbed).not.toMatch(/node_modules|outdir\/secret/);
  });

  // TST-0620 TST-0621 TST-0622 TST-0623 TST-0624 TST-0625 TST-0626 TST-0641 TST-0642
  it('edit, move and delete always ask; edit explains ambiguous or missing text', async () => {
    writeFileSync(join(root, 'code.ts'), 'let a = 1;\nlet b = 1;\n');
    expect((await call('edit_file', { file_path: 'code.ts', old_string: '= 1', new_string: '= 2' })).status).toBe('pending');
    expect((await call('edit_file', { file_path: 'code.ts', old_string: '= 1', new_string: '= 2' }, { approved: true })).text).toContain('appears 2 times');
    expect((await call('edit_file', { file_path: 'code.ts', old_string: 'nope', new_string: 'x' }, { approved: true })).text).toContain('old_string not found');
    expect((await call('edit_file', { file_path: 'code.ts', old_string: 'a = 1', new_string: 'a = $&' }, { approved: true })).status).toBe('ok');
    expect(readFileSync(join(root, 'code.ts'), 'utf8')).toBe('let a = $&;\nlet b = 1;\n');
    expect((await call('edit_file', { file_path: 'code.ts', old_string: 'let', new_string: 'const', replace_all: true }, { approved: true })).text).toContain('(2 replacement(s))');

    expect((await call('move_file', { source: 'code.ts', destination: 'src/code.ts' })).status).toBe('pending');
    expect((await call('move_file', { source: 'code.ts', destination: 'src/code.ts' }, { approved: true })).text).toBe(`Moved ${join(root, 'code.ts')} -> ${join(root, 'src/code.ts')}.`);
    expect(existsSync(join(root, 'code.ts'))).toBe(false);
    expect((await call('delete_file', { file_path: 'src/code.ts' })).status).toBe('pending');
    expect(existsSync(join(root, 'src/code.ts'))).toBe(true);
    expect((await call('delete_file', { file_path: 'src/gone.ts' }, { approved: true }))).toMatchObject({ status: 'error', text: expect.stringContaining('File not found') });
    expect((await call('delete_file', { file_path: 'src' }, { approved: true })).text).toContain('only deletes files');
    expect((await call('delete_file', { file_path: 'src/code.ts' }, { approved: true })).ledger).toEqual([{ kind: 'file_deleted', detail: join(root, 'src/code.ts'), ok: true }]);
  });

  // TST-0626 TST-0627
  it('a move or copy onto an existing file says so, to the approver and in the result', async () => {
    writeFileSync(join(root, 'new.txt'), 'new');
    writeFileSync(join(root, 'old.txt'), 'old');
    expect((await call('move_file', { source: 'new.txt', destination: 'fresh.txt' })).approval?.preview).toEqual({ source: 'new.txt', destination: 'fresh.txt', overwrite: false });
    expect((await call('copy_file', { source: 'new.txt', destination: 'old.txt' }, { approved: true })).text).toBe(`Copied ${join(root, 'new.txt')} -> ${join(root, 'old.txt')} (overwrote existing file).`);
    expect((await call('move_file', { source: 'new.txt', destination: 'old.txt' })).approval?.preview).toEqual({ source: 'new.txt', destination: 'old.txt', overwrite: true });
    expect((await call('move_file', { source: 'new.txt', destination: 'old.txt' }, { approved: true })).text).toBe(`Moved ${join(root, 'new.txt')} -> ${join(root, 'old.txt')} (overwrote existing file).`);
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
  });

  // TST-0638 TST-0639
  it('with several allowed folders the file tools work in each, and their descriptions name them all', async () => {
    const second = join(outside, 'shared');
    const both = new Jail([root, second]);
    writeFileSync(join(second, 'b.txt'), 'from the second');
    const reg = new ToolRegistry();
    for (const t of fileTools({ jail: both, maxFileSizeBytes: 1024, enable: { search: false, write: false, append: false, edit: false, copy: false, move: false, delete: false } }, new ShellSessions(both))) reg.add(t);
    registry = reg;
    pipeline = new ToolPipeline({ registry: reg, approvals: gate, clock: systemClock });
    expect((await call('read_file', { file_path: join(second, 'b.txt') })).text).toContain('from the second');
    expect((await call('read_file', { file_path: join(outside, 'secret.txt') })).status).toBe('error');
    for (const name of ['read_file', 'list_directory']) expect(reg.get(name)?.description).toContain(`Allowed directories: ${root}, ${second}.`);
  });

  // ISS-005: creating a file is a write like any other, so it asks first unless the operator turns that off.
  it('creating, copying to a new name and appending ask first by default (ask_all_writes)', async () => {
    askAll = true;
    const asked = await call('write_file', { file_path: 'new.txt', content: 'hello' });
    expect(asked.status).toBe('pending');
    expect(asked.approval?.preview).toEqual({ file_path: 'new.txt', overwrite: false, bytes: 5, content: 'hello' });
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
    expect((await call('write_file', { file_path: 'new.txt', content: 'hello' }, { approved: true })).status).toBe('ok');
    expect((await call('append_file', { file_path: 'new.txt', content: '!' })).status).toBe('pending');
    expect(readFileSync(join(root, 'new.txt'), 'utf8')).toBe('hello');
    expect((await call('copy_file', { source: 'new.txt', destination: 'other.txt' })).approval?.preview).toEqual({ source: 'new.txt', destination: 'other.txt', overwrite: false });
    expect(existsSync(join(root, 'other.txt'))).toBe(false);
    // A path the jail refuses is not worth a question: it fails at once.
    expect((await call('write_file', { file_path: '/etc/agento-x', content: 'x' })).status).toBe('error');
    // Not configured at all = ask (the safe default).
    const bare = new ToolRegistry();
    for (const t of fileTools({ jail, maxFileSizeBytes: 1024, enable: { search: false, write: true, append: true, edit: false, copy: false, move: false, delete: false } }, new ShellSessions(jail))) bare.add(t);
    const ctx = { session, turnId: 't1', callId: 'c', principal: operator(), trust: 'trusted' as const, signal: new AbortController().signal, logger: silentLogger, clock: systemClock, inject: () => undefined };
    expect(bare.get('write_file')?.approvalPolicy?.({ file_path: 'fresh.txt', content: 'x' }, ctx)).toBe('ask');
    expect(bare.get('append_file')?.approvalPolicy?.({ file_path: 'new.txt', content: 'x' }, ctx)).toBe('ask');
  });

  // TST-0618 TST-0619
  it('append and copy behave as described', async () => {
    expect((await call('append_file', { file_path: 'log.txt', content: 'x' })).text).toContain('use write_file to create it');
    await call('write_file', { file_path: 'log.txt', content: 'a' });
    expect((await call('append_file', { file_path: 'log.txt', content: 'b' })).text).toBe(`Appended 1 bytes to ${join(root, 'log.txt')}.`);
    expect((await call('copy_file', { source: 'log.txt', destination: 'copy.txt' })).text).toBe(`Copied ${join(root, 'log.txt')} -> ${join(root, 'copy.txt')}.`);
    expect((await call('copy_file', { source: 'log.txt', destination: 'copy.txt' })).status).toBe('pending');
    expect((await call('make_directory', { directory_path: 'deep/er' })).text).toBe(`Directory ready: ${join(root, 'deep/er')}`);
  });

  // TST-0610
  it('every file tool refuses paths outside the workspace, even after approval', async () => {
    symlinkSync(outside, join(root, 'link'));
    for (const [name, args] of [
      ['read_file', { file_path: '../outside/secret.txt' }],
      ['read_file', { file_path: 'link/secret.txt' }],
      ['list_directory', { directory_path: '/etc' }],
      ['write_file', { file_path: '/tmp/agento-escape.txt', content: 'x' }],
      ['write_file', { file_path: 'link/planted.txt', content: 'x' }],
      ['append_file', { file_path: join(outside, 'secret.txt'), content: 'x' }],
      ['make_directory', { directory_path: '../outside/dir' }],
      ['edit_file', { file_path: join(outside, 'secret.txt'), old_string: 'top', new_string: 'x' }],
      ['copy_file', { source: join(outside, 'secret.txt'), destination: 'stolen.txt' }],
      ['move_file', { source: 'a', destination: '../outside/b' }],
      ['delete_file', { file_path: join(outside, 'secret.txt') }],
    ] as const) {
      const r = await call(name, args, { approved: true });
      expect([name, r.status]).toEqual([name, 'error']);
      expect(r.text).toContain('outside all allowed directories');
    }
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('top secret');
    expect(existsSync(join(outside, 'planted.txt'))).toBe(false);
  });

  // TST-0613 TST-0614 TST-0615
  it('reports missing and oversized files clearly', async () => {
    expect((await call('read_file', { file_path: 'nope.txt' })).text).toContain('File not found');
    mkdirSync(join(root, 'folder'));
    expect((await call('read_file', { file_path: 'folder' })).text).toContain('is a directory');
    writeFileSync(join(root, 'big.bin'), Buffer.alloc(2 * 1024 * 1024));
    expect((await call('read_file', { file_path: 'big.bin' })).text).toContain('File too large: 2.0 MB (max 1.0 MB)');
  });
});

describe('run_command', () => {
  // TST-0591
  it('runs read-only commands at once and reports exit code and output', async () => {
    writeFileSync(join(root, 'hello.txt'), 'hi there\n');
    const r = await call('run_command', { command: 'cat hello.txt' });
    expect(r).toMatchObject({ status: 'ok', text: 'Exit code: 0\nhi there', ledger: [{ kind: 'command_run', detail: 'cat hello.txt', ok: true, exitCode: 0 }] });
  });

  // TST-0590
  it('asks before anything else, showing the command and where it will run', async () => {
    const r = await call('run_command', { command: 'npm test', description: 'run the tests' });
    expect(r.status).toBe('pending');
    expect(r.approval?.preview).toEqual({ command: 'npm test', description: 'run the tests', cwd: root, timeout_ms: 10_000 });
    // Nothing runs before the answer; then exactly what was asked about runs.
    expect((await call('run_command', { command: 'touch made.txt' })).status).toBe('pending');
    expect(existsSync(join(root, 'made.txt'))).toBe(false);
    expect(gate.requests.at(-1)).toMatchObject({ sessionId: 's1', tool: 'run_command', args: { command: 'touch made.txt' } });
    expect((await call('run_command', gate.requests.at(-1)?.args, { approved: true })).text).toContain('Exit code: 0');
    expect(existsSync(join(root, 'made.txt'))).toBe(true);
  });

  // TST-0536 TST-0575
  it('a failing command is an error result with its exit code, whatever its output says', async () => {
    expect((await call('run_command', { command: 'echo out; echo err >&2; exit 3' }, { approved: true })).text).toBe('Exit code: 3\nout\nerr');
    const r = await call('run_command', { command: 'echo oops >&2; exit 3' }, { approved: true });
    expect(r).toMatchObject({ status: 'error', text: 'Exit code: 3\noops', ledger: [{ ok: false, exitCode: 3 }] });
    expect(await call('run_command', { command: 'no-such-program-here' }, { approved: true })).toMatchObject({ status: 'error', ledger: [{ exitCode: 127 }] });
    expect(await call('run_command', { command: 'echo "Error: only text"' }, { approved: true })).toMatchObject({ status: 'ok', text: 'Exit code: 0\nError: only text' });
    expect(await call('run_command', { command: 'sudo ls' }, { approved: true })).toMatchObject({ status: 'error' });
  });

  // TST-0577 TST-0578
  it('keeps the working directory between calls, but not outside the workspace', async () => {
    mkdirSync(join(root, 'proj'));
    await call('run_command', { command: 'cd proj' }, { approved: true });
    expect((await call('run_command', { command: 'pwd' })).text).toBe(`Exit code: 0\n${join(root, 'proj')}`);
    writeFileSync(join(root, 'proj/in-proj.txt'), 'x');
    expect((await call('read_file', { file_path: 'in-proj.txt' })).status).toBe('ok');
    const escaped = await call('run_command', { command: `cd ${outside}` }, { approved: true });
    expect(escaped.text).toContain(`Shell cwd was reset to ${root}`);
    expect((await call('run_command', { command: 'pwd' })).text).toBe(`Exit code: 0\n${root}`);
  });

  // TST-0579
  it('each conversation has its own working directory', async () => {
    const sessions = new ShellSessions(jail);
    mkdirSync(join(root, 'proj'));
    sessions.set('s1', join(root, 'proj'));
    expect(sessions.current('s1').cwd).toBe(join(root, 'proj'));
    expect(sessions.current('s2').cwd).toBe(root);
  });

  // TST-0582 TST-0583 TST-0592
  it('refuses denied commands, empty commands and foreground sleeps without asking', async () => {
    expect((await call('run_command', { command: 'sudo rm -rf x' })).text).toBe("Error: refused — command matches command_tools.deny rule 'sudo'.");
    expect((await call('run_command', { command: '   ' })).text).toBe('Error: command must not be empty.');
    expect((await call('run_command', { command: 'sleep 60' })).text).toContain("don't sleep in the foreground");
    expect(gate.requests).toEqual([]);
  });

  // TST-0580
  it('does not pass secrets from the environment to commands', async () => {
    process.env.AGENTO_TEST_SECRET = 'do-not-leak';
    try {
      const r = await call('run_command', { command: 'echo "[$AGENTO_TEST_SECRET]"' }, { approved: true });
      expect(r.text).toBe('Exit code: 0\n[]');
    } finally {
      delete process.env.AGENTO_TEST_SECRET;
    }
  });

  // TST-0576
  it('kills a command that runs past its timeout, children included', async () => {
    const r = await call('run_command', { command: 'echo so far; (sleep 30 &) ; sleep 30', timeout_ms: 300 }, { approved: true });
    expect(r.status).toBe('error');
    // On a busy machine bash still reports its child's end ("… Terminated: 15 …") before it is killed itself.
    expect(r.text).toMatch(/^Command timed out after 300 ms \(process group killed\)\. Partial output:\nso far(?:\n.*Terminated.*)?$/);
  }, 10_000);

  it('stops when the turn is cancelled', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const r = await call('run_command', { command: 'tail -f /dev/null', timeout_ms: 20_000 }, { approved: true, signal: controller.signal });
    expect(r).toMatchObject({ status: 'error', text: "'run_command' was cancelled." });
  }, 10_000);

  // TST-0581
  it('truncates very long output in the middle', async () => {
    const r = await call('run_command', { command: 'for i in $(seq 1 2000); do echo line-$i; done' }, { approved: true });
    expect(r.text).toContain('chars truncated');
    expect(r.text).toContain('line-1\n');
    expect(r.text.trimEnd().endsWith('line-2000')).toBe(true);
    expect(r.text.length).toBeLessThan(2200);
  });
});

describe('background commands', () => {
  const wait = async (check: () => boolean) => { for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 10)); expect(check()).toBe(true); };
  const taskId = (text: string) => /\b(?:bg|mon)_[a-z0-9]{4}\b/.exec(text)?.[0] ?? 'no task id';

  // TST-0584 TST-0586 TST-0595
  it('starts at once, reports output on request, and tells the session when it exits', async () => {
    const started = await call('run_command', { command: 'echo building; sleep 0.2; echo done; exit 2', description: 'build', run_in_background: true }, { approved: true });
    expect(started.status).toBe('ok');
    expect(started.text).toMatch(/^Started background task bg_[a-z0-9]{4} \(pid \d+\) in /);
    const id = taskId(started.text);
    expect((await call('list_commands', {})).text).toContain(`Task ${id} [background] status=running — build\n    $ echo building`);
    await wait(() => injected.length === 1);
    expect(injected[0]).toMatch(/^background_command: \[Background command bg_[a-z0-9]{4} \(build\) finished: exit 2 in [\d.]+s\]\nbuilding\ndone\nUse get_command_output\('bg_[a-z0-9]{4}'\) for the full output\.$/);
    const out = await call('get_command_output', { task_id: id });
    expect(out.text).toMatch(/^Task bg_[a-z0-9]{4} \[background\] status=failed exit_code=2 runtime=[\d.]+s\nbuilding\ndone$/);
    expect((await call('get_command_output', { task_id: id })).text).toContain('(no new output)');
  });

  // TST-0584 TST-0585
  it('waits for a task when asked, filters lines, and skips the notice once the output was read', async () => {
    const id = taskId((await call('run_command', { command: 'echo keep-1; echo drop; sleep 0.1; echo keep-2', run_in_background: true }, { approved: true })).text);
    const out = await call('get_command_output', { task_id: id, block: true, timeout_ms: 5000, filter: '^keep' });
    expect(out.text).toMatch(/status=completed exit_code=0 .*\nkeep-1\nkeep-2$/);
    await new Promise((r) => setTimeout(r, 450));
    expect(injected).toEqual([]);
    expect((await call('get_command_output', { task_id: id, filter: '(' })).text).toContain('invalid filter regex');
  });

  // TST-0586 TST-0587 TST-0588 TST-0589
  it('can be killed, is private to its session, and is capped per session', async () => {
    const id = taskId((await call('run_command', { command: 'tail -f /dev/null', run_in_background: true }, { approved: true })).text);
    await call('run_command', { command: 'tail -f /dev/null', run_in_background: true }, { approved: true });
    expect((await call('run_command', { command: 'tail -f /dev/null', run_in_background: true }, { approved: true })).text).toContain('2 background tasks already running');
    expect(() => tasks?.kill('other-session', id)).toThrow(`no task '${id}' in this session`);
    expect((await call('kill_command', { task_id: id })).text).toBe(`Killed task ${id} (tail -f /dev/null).`);
    await wait(() => (tasks?.list('s1') ?? '').includes(`${id} [background] status=killed`));
    expect((await call('kill_command', { task_id: id })).text).toBe(`Task ${id} already finished (killed).`);
    await new Promise((r) => setTimeout(r, 400));
    expect(injected).toEqual([]);
    tasks?.killAll('s1');
    expect(tasks?.list('s1')).toBe('No background tasks in this session.');
  });

  it('gives back what was to be done at the end, once, with the end of the task', async () => {
    const id = taskId((await call('run_command', { command: 'sleep 0.2; echo built', run_in_background: true, when_done: 'tell the user hello' }, { approved: true })).text);
    expect((await call('list_commands', {})).text).toContain('when it ends: tell the user hello');
    expect((await call('when_command_done', { task_id: id, do: 'send the user "hello joy"' })).text).toBe(`Noted. When ${id} ends, you are told, together with this: send the user "hello joy"`);
    await wait(() => injected.length === 1);
    expect(injected[0]).toMatch(/built\n.*\nWhat you set out to do when it ends: send the user "hello joy"$/);
    expect((await call('get_command_output', { task_id: id })).text).not.toContain('set out to do');
    expect((await call('when_command_done', { task_id: id, do: 'wave' })).text).toBe(`Task ${id} has already ended (completed, exit 0), so nothing will remind you. Do it now: wave`);
  });

  it('gives it back with the output if that is read first, and drops it with a killed task', async () => {
    const read = taskId((await call('run_command', { command: 'echo built', run_in_background: true, when_done: 'wave' }, { approved: true })).text);
    expect((await call('get_command_output', { task_id: read, block: true })).text).toMatch(/built\nWhat you set out to do when it ends: wave$/);
    const killed = taskId((await call('run_command', { command: 'tail -f /dev/null', run_in_background: true, when_done: 'wave' }, { approved: true })).text);
    expect((await call('kill_command', { task_id: killed })).text).toContain('What you set out to do at its end is dropped: wave');
    await new Promise((r) => setTimeout(r, 400));
    expect(injected).toEqual([]);
  });

  it('knows the task a text names, in its own conversation only', async () => {
    const id = taskId((await call('run_command', { command: 'tail -f /dev/null', run_in_background: true }, { approved: true })).text);
    expect(tasks?.mentioned('s1', `When ${id.toUpperCase()} finishes, say hello.`)).toEqual({ id, running: true });
    expect(tasks?.mentioned('s2', `When ${id} finishes`)).toBeUndefined();
    expect(tasks?.mentioned('s1', 'The logo is bg_image.png')).toBeUndefined();
  });

  it('still asks for approval, and a background sleep is allowed', async () => {
    expect((await call('run_command', { command: 'npm run dev', run_in_background: true })).approval?.preview).toMatchObject({ command: 'npm run dev', run_in_background: true });
    expect((await call('run_command', { command: 'sleep 5', run_in_background: true }, { approved: true })).status).toBe('ok');
  });
});

describe('which shell tools there are', () => {
  const options = { defaultTimeoutMs: 1000, maxTimeoutMs: 1000, maxOutputChars: 2000, autoApprove: DEFAULT_AUTO_APPROVE, deny: DEFAULT_DENY, blockForegroundSleep: true, envMode: 'scoped' as const };
  const shell = (background: boolean, monitor: boolean) =>
    shellTools({ jail, ...options, ...(monitor ? { monitor: { batchSeconds: 1, maxEvents: 5 } } : {}) }, new ShellSessions(jail), background ? tasks : undefined);

  // TST-0599
  it('background commands and monitors can each be left out', () => {
    const names = (background: boolean, monitor: boolean) => shell(background, monitor).map((t) => t.name).sort();
    expect(names(true, true)).toEqual(['get_command_output', 'kill_command', 'list_commands', 'monitor_command', 'run_command', 'when_command_done']);
    expect(names(true, false)).toEqual(['get_command_output', 'kill_command', 'list_commands', 'run_command', 'when_command_done']);
    expect(names(false, false)).toEqual(['run_command']);
  });

  // TST-0597
  it('monitor_command asks like run_command: nothing starts before the answer', async () => {
    registry = new ToolRegistry();
    for (const t of shell(true, true)) registry.add(t);
    pipeline = new ToolPipeline({ registry, approvals: gate, clock: systemClock });
    expect((await call('monitor_command', { command: 'touch started.txt', description: 'watch' })).status).toBe('pending');
    expect(gate.requests).toMatchObject([{ tool: 'monitor_command', args: { command: 'touch started.txt' } }]);
    expect(tasks?.list('s1')).toBe('No background tasks in this session.');
    expect(existsSync(join(root, 'started.txt'))).toBe(false);
  });
});

describe('monitor_command (#17)', () => {
  const env = { PATH: process.env.PATH ?? '' };
  const wait = async (check: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 20)); };

  // TST-0596
  it('sends output lines in batches, then says how the command ended', async () => {
    const { ShellTasks } = await import('../src/shell-tasks.ts');
    const tasks = new ShellTasks({ maxPerSession: 4, maxOutputChars: 10_000 });
    const got: string[] = [];
    const started = tasks.startMonitor({ sessionId: 's', command: 'for i in 1 2 3; do echo line$i; sleep 0.05; done', description: 'count', cwd: process.cwd(), env, shell: '/bin/sh', notify: (t) => got.push(t), batchSeconds: 0.1, maxEvents: 50 });
    expect(started).toMatch(/^Started monitor mon_[a-z0-9]{4} .* running until it exits/);
    await wait(() => got.some((t) => t.includes('exited with code')));
    const all = got.join('\n');
    expect(all).toMatch(/\[Monitor mon_[a-z0-9]{4} \(count\)\]/);
    for (const l of ['line1', 'line2', 'line3']) expect(all).toContain(l);
    expect(got.at(-1)).toMatch(/\[Monitor mon_[a-z0-9]{4} \(count\)\] exited with code 0 after/);
    expect(tasks.list('s')).toContain('[monitor] status=completed');
    tasks.killAll();
  });

  it('stops sending after the event limit, and times out', async () => {
    const { ShellTasks } = await import('../src/shell-tasks.ts');
    const tasks = new ShellTasks({ maxPerSession: 4, maxOutputChars: 10_000 });
    const capped: string[] = [];
    tasks.startMonitor({ sessionId: 's', command: 'for i in 1 2 3 4 5 6; do echo n$i; sleep 0.12; done', description: '', cwd: process.cwd(), env, shell: '/bin/sh', notify: (t) => capped.push(t), batchSeconds: 0.1, maxEvents: 2 });
    await wait(() => capped.some((t) => t.includes('exited with code')));
    expect(capped.filter((t) => /^\[Monitor mon_[a-z0-9]{4}\]\nn\d/.test(t))).toHaveLength(2);
    expect(capped.some((t) => t.includes('reached monitor_max_events=2'))).toBe(true);

    const slow: string[] = [];
    tasks.startMonitor({ sessionId: 's', command: 'sleep 5', description: 'nap', cwd: process.cwd(), env, shell: '/bin/sh', notify: (t) => slow.push(t), batchSeconds: 0.1, maxEvents: 5, timeoutMs: 200 });
    await wait(() => slow.length > 0);
    expect(slow).toEqual([expect.stringMatching(/^\[Monitor mon_[a-z0-9]{4} \(nap\)\] timed out after 200 ms\.$/)]);
    tasks.killAll();
  });
});

describe('output caps and long-running output (spec 07 D6, D8, D19, D24)', () => {
  const small = () => {
    const reg = new ToolRegistry();
    const sessions = new ShellSessions(jail);
    for (const t of fileTools({ jail, maxFileSizeBytes: 1024 * 1024, maxReadChars: 1000, maxListEntries: 10, enable: { search: false, write: false, append: false, edit: false, copy: false, move: false, delete: false } }, sessions)) reg.add(t);
    const pipe = new ToolPipeline({ registry: reg, approvals: gate, clock: systemClock });
    return async (name: string, args: unknown) => {
      const view = computeToolView(reg, { spec: AgentSpec.parse({ id: 'a' }), trust: 'trusted', sessionKind: 'chat' });
      const out = await pipe.run({ type: 'tool_call', callId: `c${++n}`, name, args }, view, { session, turnId: 't1', principal: operator(), trust: 'trusted', signal: new AbortController().signal, logger: silentLogger, clock: systemClock, inject: () => undefined });
      const first = out.result.content[0];
      return first?.type === 'text' ? first.text : '';
    };
  };

  it('read_file caps one call and says which offset to continue from', async () => {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'big.txt'), Array.from({ length: 500 }, (_, i) => `line ${i + 1} ${'x'.repeat(20)}`).join('\n'));
    const run = small();
    const first = await run('read_file', { file_path: 'big.txt' });
    expect(first.length).toBeLessThan(1300);
    const next = Number(/Continue with read_file offset=(\d+)/.exec(first)?.[1]);
    expect(first).toContain(`shown: lines 1–${next - 1} of 500`);
    expect(first).toContain(`line ${next - 1} `);
    const second = await run('read_file', { file_path: 'big.txt', offset: next });
    expect(second.split('\n')[1]).toBe(`line ${next} ${'x'.repeat(20)}`);
    // A small range is returned whole, with no paging note.
    expect(await run('read_file', { file_path: 'big.txt', offset: 3, limit: 2 })).not.toContain('Continue with');
  });

  it('list_directory pages a large listing instead of returning it all', async () => {
    mkdirSync(join(root, 'many'), { recursive: true });
    for (let i = 0; i < 25; i++) writeFileSync(join(root, 'many', `f${String(i).padStart(2, '0')}.txt`), '');
    const run = small();
    const page1 = await run('list_directory', { directory_path: 'many' });
    expect(page1.split('\n').filter((l) => l.startsWith('FILE'))).toHaveLength(10);
    expect(page1).toContain('[… entries 1–10 of 25. Continue with list_directory offset=10');
    const page3 = await run('list_directory', { directory_path: 'many', offset: 20 });
    expect(page3.split('\n').filter((l) => l.startsWith('FILE'))).toHaveLength(5);
    expect(page3).toContain('[entries 21–25 of 25]');
  });

  it('the glob tool is named glob_files (the old name is only a migration alias)', async () => {
    const { TOOL_RENAMES } = await import('../src/index.ts');
    expect(registry.get('glob_files')).toBeDefined();
    expect(registry.get('glob_files_tool')).toBeUndefined();
    expect(TOOL_RENAMES.glob_files_tool).toBe('glob_files');
  });

  it('a foreground command printing more than 5 MB is captured only up to a bound', async () => {
    const r = await call('run_command', { command: 'head -c 7000000 /dev/zero | tr "\\0" a; echo; echo END' }, { approved: true });
    expect(r.status).toBe('ok');
    expect(r.text).toContain('chars truncated');
    // The 5M-character capture limit cut it: the tail of the 7 MB output never reached the result.
    expect(r.text).not.toContain('END');
    expect(r.text.length).toBeLessThan(2200);
  }, 30_000);

  it('background task logs are removed at shutdown, and tasks do not survive a restart', async () => {
    const env = { PATH: process.env.PATH ?? '' };
    const first = new ShellTasks({ maxPerSession: 2, maxOutputChars: 2000 });
    const id = /bg_[a-z0-9]{4}/.exec(first.start({ sessionId: 's', command: 'echo hi; sleep 5', description: '', cwd: process.cwd(), env, shell: '/bin/sh', notify: () => undefined }))?.[0] ?? '';
    expect(existsSync(first.logDir)).toBe(true);
    expect(first.list('s')).toContain(`Task ${id} `);
    first.killAll();
    expect(existsSync(first.logDir)).toBe(false);
    // A new process starts with no tasks: nothing was persisted.
    const second = new ShellTasks({ maxPerSession: 2, maxOutputChars: 2000 });
    expect(second.list('s')).toBe('No background tasks in this session.');
    await expect(second.output('s', id, { block: false, timeoutMs: 0, filter: '' })).rejects.toThrow(`no task '${id}' in this session`);
    second.killAll();
  });
});
