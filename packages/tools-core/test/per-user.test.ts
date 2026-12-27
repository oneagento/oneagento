import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { AgentSpec, Session, systemClock } from '@oneagento/contracts';
import type { Principal, ToolCallPart } from '@oneagento/contracts';
import { MemoryApprovalGate, ToolPipeline, ToolRegistry, computeToolView } from '@oneagento/engine';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, LocalBlobStore, MediaStore, migrate, openDb } from '@oneagento/store';
import { operator, testDsn, visitor } from '@oneagento/testkit';
import { DEFAULT_AUTO_APPROVE, DEFAULT_DENY, Jail, ShellSessions, WorkspaceJails, fileTools, sendFileTool, shellTools, userFolder } from '../src/index.ts';

// Spec 12 V04 / ISS-011: with workspace.per_user, each user other than the owner gets their own folder.
let root: string;
let registry: ToolRegistry;
let pipeline: ToolPipeline;
let perUser = true;
let n = 0;
const session = Session.parse({ id: 's1', ownerUserId: 'owner', agent: 'assistant', kind: 'chat', visibility: 'normal', state: 'idle', createdAt: 0, lastActiveAt: 0 });
const alice = visitor({ id: 'a', userId: 'alice', trust: 'trusted' });
const bob = visitor({ id: 'b', userId: 'bob', trust: 'trusted' });

beforeEach(async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'agento-peruser-')));
  root = join(base, 'workspace');
  const jail = new Jail([root]);
  writeFileSync(join(root, 'shared.txt'), 'the owner\'s notes');
  perUser = true;
  const sessions = new ShellSessions(new WorkspaceJails(jail, { perUser: () => perUser, owner: () => 'owner' }));
  const db = openDb({ dsn: testDsn() });
  await migrate(db);
  await new ConversationStore(db).createSession({ id: 's1', ownerUserId: 'owner', agent: 'assistant' });
  const media = new MediaStore(db, new LocalBlobStore(join(base, 'media')));
  registry = new ToolRegistry();
  const on = { search: true, write: true, append: true, edit: true, copy: true, move: true, delete: true };
  for (const t of fileTools({ jail, maxFileSizeBytes: 1024 * 1024, enable: on }, sessions)) registry.add(t);
  for (const t of shellTools({ jail, defaultTimeoutMs: 10_000, maxTimeoutMs: 20_000, maxOutputChars: 2000, autoApprove: DEFAULT_AUTO_APPROVE, deny: DEFAULT_DENY, blockForegroundSleep: true, envMode: 'scoped' }, sessions)) registry.add(t);
  registry.add(sendFileTool({ media: () => media, maxBytes: 1024 * 1024 }, sessions));
  pipeline = new ToolPipeline({ registry, approvals: new MemoryApprovalGate(), clock: systemClock });
});

async function call(who: Principal, name: string, args: unknown) {
  const view = computeToolView(registry, { spec: AgentSpec.parse({ id: 'a' }), trust: 'trusted', sessionKind: 'chat' });
  const part: ToolCallPart = { type: 'tool_call', callId: `c${++n}`, name, args };
  const out = await pipeline.run(part, view, { session, turnId: 't1', principal: who, trust: 'trusted', signal: new AbortController().signal, logger: silentLogger, clock: systemClock, inject: () => undefined }, { approved: true });
  const first = out.result.content[0];
  return { status: out.result.status, text: first?.type === 'text' ? first.text : '' };
}

describe('per-user workspaces (spec 12 V04, ISS-011)', () => {
  it('user A cannot read, list or search a file user B wrote; each works in their own folder', async () => {
    expect((await call(bob, 'write_file', { file_path: 'diary.txt', content: 'bob only' })).text).toContain(join(root, 'users', 'bob', 'diary.txt'));
    expect(existsSync(join(root, 'users', 'bob', 'diary.txt'))).toBe(true);

    expect((await call(alice, 'read_file', { file_path: 'diary.txt' })).text).toMatch(/File not found/);
    const escape = await call(alice, 'read_file', { file_path: '../bob/diary.txt' });
    expect(escape).toMatchObject({ status: 'error' });
    expect(escape.text).toMatch(/outside all allowed directories/);
    expect((await call(alice, 'read_file', { file_path: join(root, 'users', 'bob', 'diary.txt') })).text).toMatch(/outside all allowed directories/);
    expect((await call(alice, 'read_file', { file_path: '../../shared.txt' })).text).toMatch(/outside all allowed directories/);
    expect((await call(alice, 'search_files', { directory_path: '.', query: 'bob only' })).text).toMatch(/No matches/);
    expect((await call(bob, 'read_file', { file_path: 'diary.txt' })).text).toContain('bob only');
  });

  it('the shell starts a non-owner in their own folder and will not stay outside it', async () => {
    const pwd = await call(alice, 'run_command', { command: 'pwd' });
    expect(pwd.text).toContain(join(root, 'users', 'alice'));
    await call(alice, 'run_command', { command: `cd ${root}` });
    expect((await call(alice, 'run_command', { command: 'pwd' })).text).toContain(join(root, 'users', 'alice'));
  });

  it('send_file refuses another user\'s file', async () => {
    await call(bob, 'write_file', { file_path: 'report.txt', content: 'bob\'s report' });
    const r = await call(alice, 'send_file', { file_path: join(root, 'users', 'bob', 'report.txt') });
    expect(r.status).toBe('error');
    expect(r.text).toMatch(/outside all allowed directories/);
    expect((await call(bob, 'send_file', { file_path: 'report.txt' })).text).toMatch(/^\[Sent file: report\.txt/);
  });

  it('the owner (and an engine turn acting for them) keeps the whole workspace; switched off, everyone shares it', async () => {
    expect((await call(operator(), 'read_file', { file_path: 'shared.txt' })).text).toContain('the owner\'s notes');
    await call(bob, 'write_file', { file_path: 'diary.txt', content: 'bob only' });
    expect((await call(operator(), 'read_file', { file_path: 'users/bob/diary.txt' })).text).toContain('bob only');
    const system = visitor({ id: 'system:owner', kind: 'system', userId: 'owner', trust: 'trusted' });
    expect((await call(system, 'read_file', { file_path: 'shared.txt' })).text).toContain('the owner\'s notes');
    perUser = false;
    expect((await call(alice, 'read_file', { file_path: 'shared.txt' })).text).toContain('the owner\'s notes');
  });

  it('an outside caller does not get the files of the shared workspace, unless the agent allows it or they have their own folder', () => {
    const files = (who: Principal, trust: 'trusted' | 'untrusted', untrustedTools?: Record<string, unknown>) =>
      [...computeToolView(registry, { spec: AgentSpec.parse({ id: 'a', ...(untrustedTools ? { trust: { untrustedTools } } : {}) }), trust, principal: who, sessionKind: 'chat' }).permitted.values()]
        .filter((t) => ['file_ops', 'delivery'].includes(t.meta.group)).map((t) => t.name).sort();
    const reading = ['glob_files', 'list_directory', 'read_file', 'search_files'];
    const partner = visitor({ id: 'p', kind: 'a2a_client', userId: 'partner' });
    // An API key without a user of its own is filed under the owner, and is still somebody else's program.
    const key = visitor({ id: 'k', kind: 'api_key', userId: 'owner' });
    perUser = false;
    for (const who of [partner, key, visitor({ id: 't', kind: 'channel_user', userId: 'stranger' })]) {
      expect(files(who, 'untrusted'), who.kind).toEqual([]);
      // Modes and risk say nothing about files: only naming them does.
      expect(files(who, 'untrusted', { modes: ['r', 'w'], maxCriticality: 'high' }), who.kind).toEqual([]);
      expect(files(who, 'untrusted', { groups: ['file_ops'], modes: ['r'] }), who.kind).toEqual(reading);
      expect(files(who, 'untrusted', { names: ['read_file'] }), who.kind).toEqual(['read_file']);
      expect(files(who, 'trusted'), who.kind).toContain('read_file');
    }
    // Outside content in the owner's own conversation: the owner gets the answer.
    expect(files(operator(), 'untrusted')).toEqual(reading);
    expect(files(visitor({ id: 'system', kind: 'system', userId: 'owner' }), 'untrusted')).toEqual(reading);
    perUser = true;
    expect(files(partner, 'untrusted')).toEqual(reading);
    expect(files(key, 'untrusted')).toEqual([]);
    expect(existsSync(join(root, 'users'))).toBe(false);
  });

  it('user ids that are not plain names get a hashed folder', () => {
    expect(userFolder('alice')).toBe('alice');
    expect(userFolder('../etc')).toMatch(/^u_[0-9a-f]{24}$/);
    expect(userFolder('tg:12345')).toMatch(/^u_[0-9a-f]{24}$/);
    expect(userFolder('.hidden')).toMatch(/^u_/);
  });
});

describe('who works in the shared folder (P8-05 mutation tests)', () => {
  it('the owner and the operator of this machine do; everyone else gets their own, and always the same one', () => {
    const jails = new WorkspaceJails(new Jail([root]), { perUser: () => true, owner: () => 'owner' });
    const roots = (p?: { userId: string; kind?: string }) => jails.for(p).roots;
    expect(roots()).toEqual([root]);
    expect(roots({ userId: 'owner', kind: 'device' })).toEqual([root]);
    expect(roots({ userId: 'someone', kind: 'operator' })).toEqual([root]);
    expect(roots({ userId: 'someone', kind: 'local' })).toEqual([root]);
    for (const kind of ['device', 'api_key', 'visitor', undefined]) expect(roots({ userId: 'alice', ...(kind ? { kind } : {}) })).toEqual([join(root, 'users', 'alice')]);
    expect(jails.for({ userId: 'alice' })).toBe(jails.for({ userId: 'alice' }));
    expect(jails.for({ userId: '../owner' }).roots[0]).toMatch(/users\/u_[0-9a-f]{24}$/);
    const shared = new WorkspaceJails(new Jail([root]));
    expect(shared.for({ userId: 'alice' }).roots).toEqual([root]);
  });
});
