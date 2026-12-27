import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { API_KEYS } from '@oneagento/auth';
import { MEMORY_COLLECTION, RAG } from '@oneagento/memory';
import { BLOBS, CONVERSATIONS, DB } from '@oneagento/store';
import { createApp } from '../src/app.ts';
import { acquireLock, main, pathsFor } from '../src/index.ts';
import type { Io } from '../src/main.ts';
import { makePythonInstance } from '../../migrate/test/python-fixture.ts';

function io(cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: (t) => void stdout.push(t), err: (t) => void stderr.push(t), env: {}, cwd };
}

async function instance() {
  const base = mkdtempSync(join(tmpdir(), 'agento-migrate-'));
  const py = makePythonInstance(join(base, 'python', '.agents'));
  const root = join(base, 'node');
  expect(await main(['init', '--home', root], io(base))).toBe(0);
  return { base, py, root };
}

async function withNode<T>(root: string, fn: (app: Awaited<ReturnType<typeof createApp>>) => Promise<T>): Promise<T> {
  const app = await createApp({ root, mode: 'desktop', env: {}, listen: false, logSink: () => undefined });
  try {
    await app.check();
    return await fn(app);
  } finally {
    await app.stop();
  }
}

describe('agento migrate import: a Python AgentO instance into this one (P8-01, ADR 0028)', () => {
  it('previews without writing, imports everything with --apply, and a second run adds nothing', async () => {
    const { base, py, root } = await instance();
    const preview = io(base);
    expect(await main(['migrate', 'import', '--from', py.root, '--home', root], preview)).toBe(0);
    const text = preview.stdout.join('\n');
    expect(text).toContain('Import preview');
    expect(text).toMatch(/conversations: 3 found; 3 to import/);
    expect(text).toMatch(/schedules: 4 found; 2 to import, 2 skipped/);
    expect(text).toMatch(/agent key: 1 found; 1 to import/);
    expect(text).toContain('separate A2A key');
    expect(text).toContain('agento memory reindex');
    // Python never deleted its heartbeat history; Node keeps archive_days (14) of it.
    expect(text).toContain('1 imported heartbeat message(s) are older than heartbeat.archive_days (14)');
    await withNode(root, async (app) => {
      expect(await app.kernel.services.get(CONVERSATIONS).countSessions()).toBe(0);
    });
    expect(existsSync(join(root, 'state', 'agent_key.pem'))).toBe(false);

    const applied = io(base);
    expect(await main(['migrate', 'import', '--from', py.root, '--apply', '--home', root], applied)).toBe(0);
    expect(applied.stdout.join('\n')).toContain('Imported from');

    await withNode(root, async (app) => {
      const s = app.kernel.services;
      const owner = String(app.config.get('identity.default_user_id'));
      const store = s.get(CONVERSATIONS);
      const db = s.get(DB);
      // The conversation, rebuilt from lc_json.
      expect(await store.getSession('sess-web')).toMatchObject({ ownerUserId: owner, kind: 'chat', title: 'Reading a.txt', modelOverride: 'gpt-oss', surface: 'web', state: 'idle' });
      const msgs = await store.loadMessages('sess-web');
      expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant', 'system_event', 'user']);
      expect(msgs[1]?.parts.map((p) => p.type)).toEqual(['text', 'tool_call']);
      // The generated image is the media row's file, stored once.
      expect(msgs[3]?.parts[0]).toMatchObject({ type: 'tool_result', content: [{ type: 'text' }, { type: 'media', mediaId: 'media-1', mime: 'image/png' }] });
      expect(Buffer.from((await s.get(BLOBS).get('media-1.png')) ?? []).equals(py.image)).toBe(true);
      expect((await db.selectFrom('media').select('id').execute()).map((r) => r.id)).toEqual(['media-1']);
      // Compaction: the summary and where the kept part starts.
      expect(await store.contextState('sess-web')).toMatchObject({ summaryMessageId: 'm-sum', keptFromSeq: 7, summary: 'The user asked about a.txt.', compactions: 1 });
      expect(msgs[5]?.parts).toEqual([{ type: 'text', text: '[Session summary] The user asked about a.txt.' }, { type: 'text', text: 'Open tasks: none.' }]);
      // Turns: a turn still running when Python stopped is crashed; the token totals are kept.
      expect(await store.getTurn('turn-2')).toMatchObject({ status: 'crashed' });
      expect((await store.usageTotals(['sess-web'])).get('sess-web')).toEqual({ inputTokens: 30, outputTokens: 12 });
      expect(await store.getSession('sess-sub')).toMatchObject({ kind: 'subagent', parentId: 'sess-web' });
      expect(await store.getSession('heartbeat-history')).toMatchObject({ kind: 'heartbeat', visibility: 'system', state: 'closed' });
      expect((await store.loadMessages('heartbeat-history')).map((m) => m.parts)).toEqual([[{ type: 'text', text: 'All quiet.' }]]);
      // Schedules: live ones only, rules as they were.
      const schedules = await db.selectFrom('schedules').selectAll().orderBy('id').execute();
      expect(schedules.map((r) => [r.id, r.status, r.rule, r.target, r.session_id, r.timezone])).toEqual([
        ['job-daily', 'pending', 'daily:07:00', 'origin_session', 'sess-web', 'UTC'],
        ['job-default', 'paused', 'weekly:0:09:00', 'new_session', null, 'UTC'],
      ]);
      expect(schedules[0]?.next_fire_at).toBe(Date.UTC(2026, 11, 20, 7));
      // The API key keeps working with its old token.
      expect(await s.get(API_KEYS).verify(py.apiToken)).toMatchObject({ role: 'operator', name: 'ci' });
      expect(await db.selectFrom('a2a_credentials').select(['target_url', 'client_secret']).execute()).toEqual([{ target_url: 'https://b.example', client_secret: 'csecret' }]);
      expect(await db.selectFrom('a2a_clients').select('client_id').execute()).toEqual([{ client_id: 'c0ffee0123456789' }]);
      expect(await db.selectFrom('devices').select(['device_id', 'is_admin']).execute()).toEqual([{ device_id: 'dev1', is_admin: 1 }]);
      expect(await db.selectFrom('identities').select(['surface', 'platform_ref', 'user_id']).execute()).toEqual([{ surface: 'telegram', platform_ref: '42', user_id: 'tg-42' }]);
      expect(await db.selectFrom('notifications').select(['id', 'user_id', 'status']).execute()).toEqual([{ id: 'n1', user_id: owner, status: 'unread' }]);
      expect((await db.selectFrom('heartbeat_notes').select('content').execute()).map((r) => r.content)).toEqual(['Check the build']);
      expect((await db.selectFrom('heartbeat_state').select('state_md').executeTakeFirst())?.state_md).toBe('# State\nAll good.');
      expect(await db.selectFrom('p2p_contacts').select(['peer_id', 'session_id', 'e2e']).execute()).toEqual([{ peer_id: 'peerabc', session_id: 'sess-web', e2e: 0 }]);
      expect(await db.selectFrom('model_limits').select(['key', 'max_input_tokens']).execute()).toEqual([{ key: 'openrouter:x', max_input_tokens: 32000 }]);
      // Memory: facts (shared or not) and a history record, for the Node default user.
      const memory = await s.get(RAG).store.get(MEMORY_COLLECTION);
      expect(memory.map((r) => [r.text, r.meta.kind, r.meta.shared ?? false, r.meta.user_id]).sort()).toEqual([
        ['Prefers tea.', 'fact', false, owner],
        ['Talked about a.txt.', 'history', false, owner],
        ['The office is in Colombo.', 'fact', true, owner],
      ]);
    });
    // The P2P key becomes the agent's identity; workspace files come across.
    expect(readFileSync(join(root, 'state', 'agent_key.pem'), 'utf8')).toBe(py.agentKeyPem);
    expect(readFileSync(join(root, 'workspace', 'notes', 'todo.md'), 'utf8')).toBe('- water plants\n');

    const again = io(base);
    expect(await main(['migrate', 'import', '--from', py.root, '--apply', '--json', '--home', root], again)).toBe(0);
    const report = JSON.parse(again.stdout.join('\n')) as { sections: Record<string, { imported: number; existing: number }> };
    for (const [name, sec] of Object.entries(report.sections)) expect([name, sec.imported]).toEqual([name, 0]);
    expect(report.sections.conversations?.existing).toBe(3);
    expect(report.sections.memory?.existing).toBe(3);
    await withNode(root, async (app) => {
      expect(await app.kernel.services.get(CONVERSATIONS).messageCount('sess-web')).toBe(7);
    });
  });

  it('keeps an existing Node key unless --replace-key; refuses while the agent runs; says what is wrong', async () => {
    const { base, py, root } = await instance();
    writeFileSync(join(root, 'state', 'agent_key.pem'), py.a2aKeyPem, { mode: 0o600 });
    // Node's heartbeat ran first: its archive has the same id as Python's.
    await withNode(root, async (app) => {
      const store = app.kernel.services.get(CONVERSATIONS);
      await store.createSession({ id: 'heartbeat-history', ownerUserId: String(app.config.get('identity.default_user_id')), agent: 'assistant', kind: 'heartbeat', visibility: 'system' });
      await store.appendMessage({ sessionId: 'heartbeat-history', role: 'assistant', parts: [{ type: 'text', text: 'Node check-in' }] });
    });
    const kept = io(base);
    expect(await main(['migrate', 'import', '--from', py.root, '--apply', '--no-workspace', '--home', root], kept)).toBe(0);
    expect(kept.stdout.join('\n')).toContain('already has its own key');
    // Beside Node's own archive, Python's is never pruned: no warning.
    expect(kept.stdout.join('\n')).not.toContain('heartbeat.archive_days');
    expect(readFileSync(join(root, 'state', 'agent_key.pem'), 'utf8')).toBe(py.a2aKeyPem);
    expect(existsSync(join(root, 'workspace', 'notes', 'todo.md'))).toBe(false);
    expect(await main(['migrate', 'import', '--from', py.root, '--apply', '--replace-key', '--home', root], io(base))).toBe(0);
    expect(readFileSync(join(root, 'state', 'agent_key.pem'), 'utf8')).toBe(py.agentKeyPem);
    expect(kept.stdout.join('\n')).toContain("Python's is imported beside it as 'heartbeat-history-python'");
    await withNode(root, async (app) => {
      const store = app.kernel.services.get(CONVERSATIONS);
      expect((await store.loadMessages('heartbeat-history')).map((m) => m.parts)).toEqual([[{ type: 'text', text: 'Node check-in' }]]);
      expect((await store.loadMessages('heartbeat-history-python')).map((m) => m.parts)).toEqual([[{ type: 'text', text: 'All quiet.' }]]);
      expect(await store.countSessions()).toBe(4);
    });

    // A live process holds the lock: the import waits for the agent to be stopped.
    const release = acquireLock(pathsFor(root), process.ppid);
    const locked = io(base);
    expect(await main(['migrate', 'import', '--from', py.root, '--home', root], locked)).toBe(1);
    expect(locked.stderr.join('\n')).toContain('stop it before importing');
    release();

    const notPython = io(base);
    expect(await main(['migrate', 'import', '--from', base, '--home', join(base, 'other')], notPython)).toBe(1);
    expect(notPython.stdout.join('\n')).toContain('does not look like a Python AgentO instance');
    const bad = io(base);
    expect(await main(['migrate', 'import', '--home', root], bad)).toBe(2);
    expect(await main(['migrate', 'import', '--from', py.root, '--user', 'nope', '--home', join(base, 'other')], bad)).toBe(2);
    expect(bad.stderr.join('\n')).toContain('PYTHON_ID=NODE_ID');
  });

  it('the legacy sessions.db: archived history imported, empty sessions skipped, a preview writes nothing, none is a no-op (TST-0750, TST-0751, TST-0752, TST-0753)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'agento-migrate-legacy-'));
    const py = join(base, 'python');
    mkdirSync(join(py, 'session_db'), { recursive: true });
    writeFileSync(join(py, 'config.yaml'), 'engine:\n  default_user_id: default_user\n');
    const root = join(base, 'node');
    expect(await main(['init', '--home', root], io(base))).toBe(0);
    // TST-0750: no sessions.db (and no engine.db) is a clean no-op.
    const none = io(base);
    expect(await main(['migrate', 'import', '--from', py, '--apply', '--json', '--home', root], none)).toBe(0);
    const noneReport = JSON.parse(none.stdout.join('\n')) as { sections: Record<string, unknown>; files: { name: string; found: boolean }[] };
    expect(noneReport.sections['legacy conversations']).toBeUndefined();
    expect(noneReport.files.find((f) => f.name.startsWith('sessions.db'))?.found).toBe(false);
    // Python's legacy schema (core/memory/history_sqlite.py, spec 09 §3.4).
    const db = new DatabaseSync(join(py, 'session_db', 'sessions.db'));
    db.exec(`CREATE TABLE sessions (session_id TEXT PRIMARY KEY, messages_json TEXT, updated_at TEXT);
      CREATE TABLE session_archive (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content_json TEXT NOT NULL, created_at TEXT NOT NULL);`);
    // An opened file with nothing in it says so (found on a real instance: its empty files showed no line at all).
    const empty = io(base);
    expect(await main(['migrate', 'import', '--from', py, '--home', root], empty)).toBe(0);
    expect(empty.stdout.join('\n')).toMatch(/✓ sessions\.db \(legacy\): .* \(opened; nothing to import\)/);
    const env = (type: string, content: string, extra: Record<string, unknown> = {}) => ({ type, data: { content, additional_kwargs: {}, response_metadata: {}, type, name: null, id: null, ...extra } });
    const archive = db.prepare('INSERT INTO session_archive (session_id, role, content_json, created_at) VALUES (?,?,?,?)');
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('sess-a', JSON.stringify([env('human', 'only the working copy')]), '2026-01-02T00:00:00');
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('sess-b', '[]', '2026-01-02T00:00:00');
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('sess-empty', '[]', '2026-01-02T00:00:00');
    archive.run('sess-b', 'SystemMessage', JSON.stringify([env('system', 'You are a bot.')]), '2026-01-01T10:00:00');
    archive.run('sess-b', 'HumanMessage', JSON.stringify([env('human', 'hi')]), '2026-01-01T10:00:01');
    archive.run('sess-b', 'AIMessage', JSON.stringify([env('ai', 'hello!', { tool_calls: [], invalid_tool_calls: [] })]), '2026-01-01T10:00:02');
    archive.run('sess-b', 'SystemMessage', JSON.stringify([env('system', 'Scheduled: stretch', { additional_kwargs: { agento_system_event: true } })]), '2026-01-01T10:00:03');
    db.close();
    // TST-0753: a preview lists what would come and writes nothing.
    const preview = io(base);
    expect(await main(['migrate', 'import', '--from', py, '--home', root], preview)).toBe(0);
    expect(preview.stdout.join('\n')).toMatch(/legacy conversations: 3 found; 2 to import, 1 skipped/);
    expect(preview.stdout.join('\n')).not.toContain('nothing to import');
    await withNode(root, async (app) => expect(await app.kernel.services.get(CONVERSATIONS).countSessions()).toBe(0));
    // TST-0751 + TST-0752: both sessions with their history (archive first); the empty one is skipped.
    const applied = io(base);
    expect(await main(['migrate', 'import', '--from', py, '--apply', '--home', root], applied)).toBe(0);
    expect(applied.stdout.join('\n')).toContain('system prompts stored in the old history are not imported');
    await withNode(root, async (app) => {
      const store = app.kernel.services.get(CONVERSATIONS);
      expect((await store.loadMessages('sess-a')).map((m) => [m.role, m.parts])).toEqual([['user', [{ type: 'text', text: 'only the working copy' }]]]);
      const b = await store.loadMessages('sess-b');
      expect(b.map((m) => m.role)).toEqual(['user', 'assistant', 'system_event']);
      expect(b[0]?.createdAt).toBe(Date.UTC(2026, 0, 1, 10, 0, 1));
      expect(await store.getSession('sess-empty')).toBeUndefined();
      expect(await store.getSession('sess-b')).toMatchObject({ ownerUserId: String(app.config.get('identity.default_user_id')), title: 'Imported sess-b' });
    });
  });
});
