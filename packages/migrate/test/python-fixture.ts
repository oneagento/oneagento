import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * A Python AgentO instance on disk, built with Python's own DDL (engine/persistence.py,
 * task_scheduler.py, api_keys.py, a2a_connect.py, pairing_store.py, memory_sqlite.py, as in
 * spec 09 §3.3, checked against the code on 2026-12-18) and real LangChain envelopes.
 */

const ENV = JSON.parse(readFileSync(new URL('./fixtures/envelopes.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const lc = (k: string) => JSON.stringify(ENV[k]);

const ENGINE_DDL = `
CREATE TABLE users (user_id TEXT PRIMARY KEY, display_name TEXT NOT NULL DEFAULT '', auth_token TEXT, created_at TEXT NOT NULL);
CREATE TABLE sessions (session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, channel_id TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL DEFAULT 'normal',
  created_at TEXT NOT NULL, last_active TEXT NOT NULL, model_id TEXT, parent_session_id TEXT, role TEXT NOT NULL DEFAULT '');
CREATE TABLE channels (channel_id TEXT PRIMARY KEY, channel_type TEXT NOT NULL, user_id TEXT NOT NULL, session_id TEXT, platform_ref TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE turns (turn_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, channel_id TEXT NOT NULL, trigger_kind TEXT NOT NULL DEFAULT 'human', trust_level TEXT NOT NULL DEFAULT 'trusted',
  human_msg_id TEXT, started_at TEXT NOT NULL, completed_at TEXT DEFAULT NULL, status TEXT NOT NULL DEFAULT 'running');
CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, msg_id TEXT UNIQUE NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL, channel_id TEXT NOT NULL, role TEXT NOT NULL,
  content TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, processed_at TEXT DEFAULT NULL, turn_id TEXT, seq INTEGER NOT NULL DEFAULT 0, lc_json TEXT DEFAULT NULL);
CREATE TABLE session_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_id TEXT NOT NULL, type TEXT NOT NULL, user_id TEXT NOT NULL, channel_id TEXT NOT NULL, payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY (session_id, seq));
CREATE TABLE identities (channel_type TEXT NOT NULL, platform_ref TEXT NOT NULL, user_id TEXT NOT NULL, linked_at TEXT NOT NULL, PRIMARY KEY (channel_type, platform_ref));
CREATE TABLE media (media_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_id TEXT NOT NULL DEFAULT '', turn_id TEXT, direction TEXT NOT NULL, kind TEXT NOT NULL, mime_type TEXT NOT NULL,
  filename TEXT NOT NULL, storage_path TEXT NOT NULL, size_bytes INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE session_token_usage (session_id TEXT NOT NULL, model_id TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL, PRIMARY KEY (session_id, model_id));
CREATE TABLE notifications (notification_id TEXT PRIMARY KEY, source TEXT NOT NULL, level TEXT NOT NULL DEFAULT 'info', user_notify_text TEXT NOT NULL, agent_handover_prompt TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unread', delivered INTEGER NOT NULL DEFAULT 0, delivery_error TEXT, origin_session_id TEXT, session_id TEXT, created_at TEXT NOT NULL, actioned_at TEXT);
CREATE TABLE session_summary_state (session_id TEXT PRIMARY KEY, current_summary TEXT NOT NULL DEFAULT '', global_facts_json TEXT NOT NULL DEFAULT '[]', private_facts_json TEXT NOT NULL DEFAULT '[]',
  last_summary_msg_id TEXT, updated_at TEXT NOT NULL, kept_from_msg_id TEXT);
CREATE TABLE heartbeat_unread (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, source_channel_id TEXT NOT NULL, source_user_id TEXT NOT NULL, created_at TEXT NOT NULL, read_at TEXT DEFAULT NULL);
CREATE TABLE heartbeat_state (id INTEGER PRIMARY KEY CHECK (id = 1), state_md TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
CREATE TABLE network_pending_requests (request_id TEXT PRIMARY KEY, role TEXT NOT NULL, peer_id TEXT NOT NULL, peer_url TEXT NOT NULL, client_secret TEXT NOT NULL, is_self_assigned INTEGER NOT NULL DEFAULT 1,
  server_secret TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE network_contacts (peer_id TEXT PRIMARY KEY, peer_url TEXT NOT NULL, last_connected_at TEXT NOT NULL, session_id TEXT);
CREATE TABLE model_limits (key TEXT NOT NULL, kind TEXT NOT NULL, entry_id TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT '', model_name TEXT NOT NULL DEFAULT '', max_input_tokens INTEGER NOT NULL,
  max_output_tokens INTEGER, limit_includes_output INTEGER, detail TEXT NOT NULL DEFAULT '', observed_at TEXT NOT NULL, PRIMARY KEY (key, kind));
`;

export interface PythonFixture {
  root: string;
  apiToken: string;
  agentKeyPem: string;
  a2aKeyPem: string;
  /** Bytes of the generated image (a media row and a tool artifact). */
  image: Buffer;
}

const T = (min: number) => `2026-11-17T10:${String(min).padStart(2, '0')}:00.123456+00:00`;

export function makePythonInstance(root: string): PythonFixture {
  for (const d of ['memory/session_db', 'session_db', 'state', 'workspace/media', 'workspace/notes']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'config.yaml'), [
    'engine:', '  db_path: ./memory/session_db/engine.db', '  default_user_id: default_user', 'scheduler:', '  db_path: ./session_db/scheduler.db',
    'memory:', '  memory_dir: ./memory', '  backend: sqlite', 'media:', '  storage_dir: ./workspace/media', '',
  ].join('\n'));
  const image = Buffer.from('iVBORw0KGgo=', 'base64');
  const e = new DatabaseSync(join(root, 'memory/session_db/engine.db'));
  e.exec(ENGINE_DDL);
  const ins = (table: string, row: Record<string, string | number | null>) => {
    const keys = Object.keys(row);
    e.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(row));
  };
  ins('users', { user_id: 'default_user', display_name: 'Default User', created_at: T(0) });
  ins('users', { user_id: 'tg-42', display_name: '', created_at: T(1) });
  ins('identities', { channel_type: 'telegram', platform_ref: '42', user_id: 'tg-42', linked_at: T(1) });
  ins('channels', { channel_id: 'web-1', channel_type: 'web', user_id: 'default_user', session_id: 'sess-web', created_at: T(0) });
  // A web conversation: a turn with a tool call, an image result, a compaction.
  ins('sessions', { session_id: 'sess-web', user_id: 'default_user', channel_id: 'web-1', purpose: 'Reading a.txt', visibility: 'normal', created_at: T(2), last_active: T(9), model_id: 'gpt-oss', role: 'owner' });
  ins('turns', { turn_id: 'turn-1', session_id: 'sess-web', channel_id: 'web-1', started_at: T(3), completed_at: T(4), status: 'ok' });
  ins('turns', { turn_id: 'turn-2', session_id: 'sess-web', channel_id: 'web-1', started_at: T(6), status: 'running' });
  let seq = 0;
  const msg = (role: string, content: string, lcKey: string | null, turn: string | null, min: number, meta: Record<string, unknown> = {}, id = `m${++seq}`) =>
    ins('messages', { msg_id: id, session_id: 'sess-web', user_id: 'default_user', channel_id: 'web-1', role, content, metadata_json: JSON.stringify(meta), created_at: T(min), turn_id: turn, seq, lc_json: lcKey ? lc(lcKey) : null });
  msg('human', 'hello', 'human', 'turn-1', 3);
  msg('tool_call', JSON.stringify(ENV.tool_call_content), 'tool_call', 'turn-1', 3, { in_reply_to: 'm1' });
  msg('ai', "Let me check.\n{'type': 'tool_use'}", null, 'turn-1', 3, { in_reply_to: 'm1' });
  msg('tool_result', 'file contents', 'tool', 'turn-1', 3, { tool_name: 'read_file' });
  msg('tool_result', '[Generated image: a.png (image/png)]', 'tool_artifact', 'turn-1', 4, { tool_name: 'generate_image' });
  msg('ai', 'Hi there', 'ai', 'turn-1', 4);
  msg('summary', '[Session summary] The user asked about a.txt.', 'summary', null, 5, { kept_count: 1, extra_lc_json: [lc('state_snapshot')] }, 'm-sum');
  msg('human', 'and now?', 'human', 'turn-2', 6, {}, 'm-kept');
  ins('session_summary_state', { session_id: 'sess-web', current_summary: 'The user asked about a.txt.', last_summary_msg_id: 'm-sum', kept_from_msg_id: 'm-kept', updated_at: T(5) });
  ins('session_token_usage', { session_id: 'sess-web', model_id: 'gpt-oss', input_tokens: 30, output_tokens: 12, total_tokens: 42, updated_at: T(9) });
  writeFileSync(join(root, 'workspace/media/media-1.png'), image);
  ins('media', { media_id: 'media-1', session_id: 'sess-web', user_id: 'default_user', turn_id: 'turn-1', direction: 'outbound', kind: 'image', mime_type: 'image/png', filename: 'a.png', storage_path: join(root, 'workspace/media/media-1.png'), size_bytes: image.length, created_at: T(4) });
  // A sub-agent of it (listed first, so parents must be placed before children), and a heartbeat archive.
  ins('sessions', { session_id: 'sess-sub', user_id: 'default_user', channel_id: 'subagent', visibility: 'subagent', created_at: T(1), last_active: T(1), parent_session_id: 'sess-web' });
  ins('messages', { msg_id: 'sub-1', session_id: 'sess-sub', user_id: 'default_user', channel_id: 'subagent', role: 'system', content: 'Task: summarise', created_at: T(1), lc_json: lc('system_event') });
  // Python uses the id as the channel id too (engine/heartbeat.py HEARTBEAT_HISTORY_CHANNEL_ID).
  ins('sessions', { session_id: 'heartbeat-history', user_id: 'default_user', channel_id: 'heartbeat-history', visibility: 'heartbeat', created_at: T(7), last_active: T(8) });
  ins('messages', { msg_id: 'archive-aaa', session_id: 'heartbeat-history', user_id: 'default_user', channel_id: 'heartbeat-history', role: 'ai', content: 'All quiet.', created_at: T(8) });
  ins('notifications', { notification_id: 'n1', source: 'scheduler', user_notify_text: 'Plants watered', status: 'unread', origin_session_id: 'sess-web', created_at: T(9) });
  ins('heartbeat_unread', { content: 'Check the build', source_channel_id: 'web-1', source_user_id: 'default_user', created_at: T(8) });
  ins('heartbeat_unread', { content: 'old note', source_channel_id: 'web-1', source_user_id: 'default_user', created_at: T(7), read_at: T(8) });
  ins('heartbeat_state', { id: 1, state_md: '# State\nAll good.', updated_at: T(8) });
  ins('network_contacts', { peer_id: 'peerabc', peer_url: 'https://peer.example', last_connected_at: T(8), session_id: 'sess-web' });
  ins('model_limits', { key: 'openrouter:x', kind: 'learned', entry_id: 'x', max_input_tokens: 32000, observed_at: T(8) });
  e.close();

  const sch = new DatabaseSync(join(root, 'session_db/scheduler.db'));
  sch.exec(`CREATE TABLE scheduled_jobs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_description TEXT NOT NULL, fire_at_utc TEXT NOT NULL, created_at_utc TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', notes TEXT NOT NULL DEFAULT '', recurrence_rule TEXT NOT NULL DEFAULT '')`);
  const job = sch.prepare('INSERT INTO scheduled_jobs VALUES (?,?,?,?,?,?,?,?)');
  job.run('job-daily', 'sess-web', 'Water the plants', '2026-12-20T07:00:00Z', '2026-11-17T10:00:00Z', 'pending', '', 'daily:07:00');
  job.run('job-old', 'sess-web', 'Water the plants', '2026-11-18T07:00:00Z', '2026-11-17T10:00:00Z', 'fired', '', 'daily:07:00');
  job.run('job-resume', 'sess-web', '[Resume] sleep_wait timed out after 60s', '2026-12-20T08:00:00Z', '2026-11-17T10:00:00Z', 'pending', '', '');
  job.run('job-default', 'default', 'Weekly report', '2026-12-21T09:00:00Z', '2026-11-17T10:00:00Z', 'paused', 'quiet', 'weekly:0:09:00');
  sch.close();

  const keyId = '0123456789abcdef';
  const secret = 'S3cr3t-token-part_abcdefghijklmnopqrstuvwxyz';
  const auth = new DatabaseSync(join(root, 'state/auth.db'));
  auth.exec(`CREATE TABLE api_keys (key_id TEXT PRIMARY KEY, name TEXT NOT NULL, secret_hash TEXT NOT NULL, role TEXT NOT NULL, origins_json TEXT NOT NULL DEFAULT '[]', trusted_user INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
    CREATE TABLE a2a_clients (client_id TEXT PRIMARY KEY, client_secret_hash TEXT NOT NULL, name TEXT NOT NULL, agent_card_url TEXT, agent_pubkey TEXT, status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL, approved_at TEXT, last_token_at TEXT);
    CREATE TABLE a2a_client_credentials (target_url TEXT PRIMARY KEY, client_id TEXT NOT NULL, client_secret TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL);`);
  auth.prepare('INSERT INTO api_keys (key_id, name, secret_hash, role, origins_json, created_at) VALUES (?,?,?,?,?,?)').run(keyId, 'ci', createHash('sha256').update(secret).digest('hex'), 'operator', '[]', T(0));
  auth.prepare('INSERT INTO a2a_clients (client_id, client_secret_hash, name, status, created_at) VALUES (?,?,?,?,?)').run('c0ffee0123456789', createHash('sha256').update('x').digest('hex'), 'Agent B', 'approved', T(0));
  auth.prepare('INSERT INTO a2a_client_credentials VALUES (?,?,?,?,?)').run('https://b.example/', 'cid', 'csecret', 'approved', T(0));
  auth.close();

  const pair = new DatabaseSync(join(root, 'state/pairing.db'));
  pair.exec(`CREATE TABLE pairing_codes (code TEXT PRIMARY KEY, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, consumed_at TEXT, grant_admin INTEGER NOT NULL DEFAULT 0, user_id TEXT NOT NULL DEFAULT '');
    CREATE TABLE devices (device_id TEXT PRIMARY KEY, device_name TEXT NOT NULL, token_hash TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT, paired_from_code TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0, user_id TEXT NOT NULL DEFAULT '');`);
  pair.prepare('INSERT INTO devices (device_id, device_name, token_hash, created_at, paired_from_code, is_admin) VALUES (?,?,?,?,?,?)')
    .run('dev1', 'Phone', createHmac('sha256', 'signing').update('dev1.s').digest('hex'), T(0), 'ABCD-EFGH', 1);
  pair.close();

  const mem = new DatabaseSync(join(root, 'memory/memory.db'));
  mem.exec('CREATE TABLE memories (job_id TEXT PRIMARY KEY, ts TEXT NOT NULL, task TEXT NOT NULL, summary TEXT NOT NULL, tools_used TEXT NOT NULL, outcome TEXT NOT NULL, session_id TEXT, user_id TEXT, is_global TEXT)');
  const m = mem.prepare('INSERT INTO memories VALUES (?,?,?,?,?,?,?,?,?)');
  m.run('fact-1a2b3c4d', T(5), '[explicit-fact] scope:global', 'The office is in Colombo.', '[]', 'note', 'sess-web', 'default_user', 'true');
  m.run('fact-5e6f7a8b', T(5), '[explicit-fact] scope:private(default_user)', 'Prefers tea.', '[]', 'note', 'sess-web', 'default_user', 'false');
  m.run('summary_1763373600', T(6), 'Rolling Session Summary', 'Talked about a.txt.', '[]', 'success', 'sess-web', 'default_user', null);
  mem.close();

  const pem = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const agentKeyPem = pem();
  const a2aKeyPem = pem();
  writeFileSync(join(root, 'memory/session_db/agent_key.pem'), agentKeyPem, { mode: 0o600 });
  writeFileSync(join(root, 'state/agent_key.pem'), a2aKeyPem, { mode: 0o600 });
  writeFileSync(join(root, 'workspace/notes/todo.md'), '- water plants\n');
  return { root, apiToken: `ak_${keyId}.${secret}`, agentKeyPem, a2aKeyPem, image };
}
