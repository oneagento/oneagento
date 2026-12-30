import { PostgresAdapter, sql } from 'kysely';
import type { Kysely } from 'kysely';
import { Migrator } from 'kysely/migration';
import type { Migration } from 'kysely/migration';

export type { Migration };
import type { Db } from './driver.ts';
import { createExtension, ensurePgvector } from './pgvector.ts';
import type { PgvectorState } from './pgvector.ts';

const isPg = (db: Kysely<any>): boolean => db.getExecutor().adapter instanceof PostgresAdapter; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A message's text parts joined by newlines, in order (Postgres; SQLite uses json_each). */
const PG_TEXT_OF = (parts: string) => `SELECT string_agg(p.v ->> 'text', E'\\n' ORDER BY p.i) AS t FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${parts}::jsonb) = 'array' THEN ${parts}::jsonb ELSE '[]'::jsonb END) WITH ORDINALITY AS p(v, i) WHERE p.v ->> 'type' = 'text'`;

/**
 * `agento_fts(text)`: the words of a text as Postgres full-text search sees them, matching
 * SQLite's `unicode61 remove_diacritics 2` (lower case, no stemming, accents removed when the
 * `unaccent` extension can be used). Immutable, so a generated column can use it.
 */
async function pgFtsFunctions(db: Kysely<any>): Promise<void> { // eslint-disable-line @typescript-eslint/no-explicit-any
  let unaccent: string | undefined;
  // Not installed or not allowed: words keep their accents.
  await createExtension(db, 'unaccent');
  const ext = await sql<{ nspname: string }>`SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'unaccent'`.execute(db);
  const schema = ext.rows[0]?.nspname;
  if (schema && /^[a-z_][a-z0-9_]*$/.test(schema)) unaccent = `${schema}.unaccent('${schema}.unaccent'::regdictionary, $1)`;
  await sql.raw(`CREATE FUNCTION agento_unaccent(text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT ${unaccent ?? '$1'} $$`).execute(db);
  await sql.raw(`CREATE FUNCTION agento_fts(text) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT to_tsvector('simple'::regconfig, agento_unaccent($1)) $$`).execute(db);
  await sql.raw(`CREATE FUNCTION agento_ntok(tsvector) RETURNS integer LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT coalesce(sum(coalesce(array_length(positions, 1), 1)), 0)::integer FROM unnest($1) $$`).execute(db);
}

const core: Record<string, Migration> = {
  '0001_core': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('users')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('display_name', 'text')
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .execute();

      await db.schema
        .createTable('identities')
        .addColumn('surface', 'text', (c) => c.notNull())
        .addColumn('platform_ref', 'text', (c) => c.notNull())
        .addColumn('user_id', 'text', (c) => c.notNull().references('users.id').onDelete('cascade'))
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addPrimaryKeyConstraint('identities_pk', ['surface', 'platform_ref'])
        .execute();
      await db.schema.createIndex('identities_user').on('identities').column('user_id').execute();

      await db.schema
        .createTable('config_overrides')
        .addColumn('path', 'text', (c) => c.primaryKey())
        .addColumn('value', 'text', (c) => c.notNull())
        .addColumn('baseline', 'text')
        .addColumn('actor', 'text', (c) => c.notNull())
        .addColumn('reason', 'text')
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .execute();

      await db.schema
        .createTable('jobs')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('key', 'text')
        .addColumn('payload', 'text', (c) => c.notNull())
        .addColumn('run_at', 'integer', (c) => c.notNull())
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('lease_until', 'integer')
        .addColumn('attempts', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('max_attempts', 'integer', (c) => c.notNull().defaultTo(5))
        .addColumn('last_error', 'text')
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('updated_at', 'integer', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('jobs_due').on('jobs').columns(['status', 'run_at']).execute();
      // One live job per idempotency key; finished jobs do not block a new one.
      await sql`CREATE UNIQUE INDEX jobs_live_key ON jobs (key) WHERE key IS NOT NULL AND status IN ('pending', 'leased')`.execute(db);

      await db.schema
        .createTable('security_events')
        .addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement())
        .addColumn('ts', 'integer', (c) => c.notNull())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('principal_id', 'text')
        .addColumn('detail', 'text', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('security_events_ts').on('security_events').column('ts').execute();
    },
  },
  '0002_conversation': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('sessions')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('owner_user_id', 'text', (c) => c.notNull().references('users.id').onDelete('cascade'))
        .addColumn('tenant_id', 'text')
        .addColumn('agent', 'text', (c) => c.notNull())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('parent_id', 'text', (c) => c.references('sessions.id').onDelete('cascade'))
        .addColumn('visibility', 'text', (c) => c.notNull())
        .addColumn('state', 'text', (c) => c.notNull())
        .addColumn('model_override', 'text')
        .addColumn('title', 'text')
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('last_active_at', 'integer', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('sessions_owner').on('sessions').columns(['owner_user_id', 'last_active_at']).execute();
      await db.schema.createIndex('sessions_parent').on('sessions').column('parent_id').execute();

      await db.schema
        .createTable('messages')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('session_id', 'text', (c) => c.notNull().references('sessions.id').onDelete('cascade'))
        .addColumn('turn_id', 'text')
        .addColumn('seq', 'integer', (c) => c.notNull())
        .addColumn('role', 'text', (c) => c.notNull())
        .addColumn('parts', 'text', (c) => c.notNull())
        .addColumn('author', 'text')
        .addColumn('meta', 'text', (c) => c.notNull())
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('messages_session_seq').on('messages').columns(['session_id', 'seq']).unique().execute();

      await db.schema
        .createTable('message_revisions')
        .addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement())
        .addColumn('message_id', 'text', (c) => c.notNull().references('messages.id').onDelete('cascade'))
        .addColumn('parts', 'text', (c) => c.notNull())
        .addColumn('replaced_at', 'integer', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('message_revisions_message').on('message_revisions').column('message_id').execute();

      await db.schema
        .createTable('tool_results')
        .addColumn('session_id', 'text', (c) => c.notNull().references('sessions.id').onDelete('cascade'))
        .addColumn('call_id', 'text', (c) => c.notNull())
        .addColumn('message_id', 'text', (c) => c.notNull().references('messages.id').onDelete('cascade'))
        .addColumn('status', 'text', (c) => c.notNull())
        .addPrimaryKeyConstraint('tool_results_pk', ['session_id', 'call_id'])
        .execute();

      await db.schema
        .createTable('turns')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('session_id', 'text', (c) => c.notNull().references('sessions.id').onDelete('cascade'))
        .addColumn('trigger', 'text', (c) => c.notNull())
        .addColumn('trust', 'text', (c) => c.notNull())
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('started_at', 'integer', (c) => c.notNull())
        .addColumn('completed_at', 'integer')
        .addColumn('usage', 'text')
        .addColumn('ledger', 'text')
        .addColumn('error', 'text')
        .execute();
      await db.schema.createIndex('turns_session').on('turns').columns(['session_id', 'started_at']).execute();
      await db.schema.createIndex('turns_status').on('turns').column('status').execute();

      await db.schema
        .createTable('inbox')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('session_id', 'text', (c) => c.notNull().references('sessions.id').onDelete('cascade'))
        .addColumn('command', 'text', (c) => c.notNull())
        .addColumn('idempotency_key', 'text')
        .addColumn('received_at', 'integer', (c) => c.notNull())
        .addColumn('processed_at', 'integer')
        .execute();
      await sql`CREATE INDEX inbox_pending ON inbox (session_id, id) WHERE processed_at IS NULL`.execute(db);
      await sql`CREATE UNIQUE INDEX inbox_idempotency ON inbox (session_id, idempotency_key) WHERE idempotency_key IS NOT NULL`.execute(db);

      await db.schema
        .createTable('events')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('session_id', 'text', (c) => c.notNull().references('sessions.id').onDelete('cascade'))
        .addColumn('seq', 'integer', (c) => c.notNull())
        .addColumn('type', 'text', (c) => c.notNull())
        .addColumn('turn_id', 'text')
        .addColumn('payload', 'text', (c) => c.notNull())
        .addColumn('origin', 'text')
        .addColumn('ts', 'integer', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('events_session_seq').on('events').columns(['session_id', 'seq']).unique().execute();
    },
  },
  '0003_pending_tool_calls': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('pending_tool_calls')
        .addColumn('session_id', 'text', (c) => c.notNull().references('sessions.id').onDelete('cascade'))
        .addColumn('call_id', 'text', (c) => c.notNull())
        .addColumn('turn_id', 'text', (c) => c.notNull())
        .addColumn('tool', 'text', (c) => c.notNull())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('ref', 'text', (c) => c.notNull())
        .addColumn('suspend', 'integer', (c) => c.notNull())
        .addColumn('args', 'text')
        .addColumn('preview', 'text')
        .addColumn('principal', 'text', (c) => c.notNull())
        .addColumn('trust', 'text', (c) => c.notNull())
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('expires_at', 'integer')
        .addColumn('resolved_at', 'integer')
        .addPrimaryKeyConstraint('pending_tool_calls_pk', ['session_id', 'call_id'])
        .execute();
      await db.schema.createIndex('pending_tool_calls_ref').on('pending_tool_calls').column('ref').execute();
      await db.schema.createIndex('pending_tool_calls_status').on('pending_tool_calls').columns(['status', 'expires_at']).execute();
    },
  },
  '0004_api_keys': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('api_keys')
        .addColumn('key_id', 'text', (c) => c.primaryKey())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('secret_hash', 'text', (c) => c.notNull())
        .addColumn('role', 'text', (c) => c.notNull())
        .addColumn('origins', 'text', (c) => c.notNull())
        .addColumn('trusted_user', 'integer', (c) => c.notNull())
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('last_used_at', 'integer')
        .addColumn('revoked_at', 'integer')
        .execute();
    },
  },
  '0005_session_bindings': {
    async up(db: Kysely<unknown>) {
      // A name a surface uses for a conversation (an MCP caller's session_id, a chat id), per user.
      await db.schema
        .createTable('session_bindings')
        .addColumn('surface', 'text', (c) => c.notNull())
        .addColumn('owner_user_id', 'text', (c) => c.notNull())
        .addColumn('key', 'text', (c) => c.notNull())
        .addColumn('session_id', 'text', (c) => c.notNull().references('sessions.id').onDelete('cascade'))
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addPrimaryKeyConstraint('session_bindings_pk', ['surface', 'owner_user_id', 'key'])
        .execute();
    },
  },
  '0006_session_tool_selector': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('sessions').addColumn('tool_selector', 'text').execute();
    },
  },
  '0007_pairing': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('pairing_codes')
        .addColumn('code', 'text', (c) => c.primaryKey())
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('expires_at', 'integer', (c) => c.notNull())
        .addColumn('consumed_at', 'integer')
        .addColumn('grant_admin', 'integer', (c) => c.notNull())
        .addColumn('user_id', 'text')
        .addColumn('created_by', 'text')
        .execute();
      await db.schema
        .createTable('devices')
        .addColumn('device_id', 'text', (c) => c.primaryKey())
        .addColumn('device_name', 'text', (c) => c.notNull())
        .addColumn('token_hash', 'text', (c) => c.notNull())
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('last_seen_at', 'integer')
        .addColumn('revoked_at', 'integer')
        .addColumn('paired_from_code', 'text')
        .addColumn('is_admin', 'integer', (c) => c.notNull())
        .addColumn('user_id', 'text')
        .execute();
    },
  },
  '0008_media': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('media')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('session_id', 'text', (c) => c.references('sessions.id').onDelete('cascade'))
        .addColumn('owner_user_id', 'text', (c) => c.notNull())
        .addColumn('turn_id', 'text')
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('mime', 'text', (c) => c.notNull())
        .addColumn('filename', 'text', (c) => c.notNull())
        .addColumn('size', 'integer', (c) => c.notNull())
        .addColumn('sha256', 'text', (c) => c.notNull())
        .addColumn('blob_key', 'text', (c) => c.notNull())
        .addColumn('direction', 'text', (c) => c.notNull())
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('media_session').on('media').columns(['session_id', 'created_at']).execute();
    },
  },
  '0009_credentials': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('credentials')
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('data', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'integer', (c) => c.notNull())
        .addPrimaryKeyConstraint('credentials_pk', ['kind', 'name'])
        .execute();
    },
  },
  '0010_model_limits': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('model_limits')
        .addColumn('key', 'text', (c) => c.notNull())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('entry_id', 'text', (c) => c.notNull().defaultTo(''))
        .addColumn('max_input_tokens', 'integer', (c) => c.notNull())
        .addColumn('max_output_tokens', 'integer')
        .addColumn('limit_includes_output', 'integer')
        .addColumn('detail', 'text', (c) => c.notNull().defaultTo(''))
        .addColumn('observed_at', 'integer', (c) => c.notNull())
        .addPrimaryKeyConstraint('model_limits_pk', ['key', 'kind'])
        .execute();
    },
  },
  // What the model sees of a conversation: everything from `kept_from_seq`, after the summary of what came before.
  '0011_context_state': {
    async up(db) {
      await db.schema
        .createTable('context_state')
        .addColumn('session_id', 'text', (c) => c.primaryKey().references('sessions.id').onDelete('cascade'))
        .addColumn('summary_message_id', 'text')
        .addColumn('kept_from_seq', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('cleared_before_seq', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('summary', 'text', (c) => c.notNull().defaultTo(''))
        .addColumn('compactions', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('updated_at', 'integer', (c) => c.notNull())
        .execute();
    },
  },
  // Memory and knowledge vectors: items with their text and metadata, a stamp per
  // collection naming the embedding model, and a full-text index for keyword search.
  '0012_vectors': {
    async up(db) {
      await db.schema
        .createTable('vec_collections')
        .addColumn('name', 'text', (c) => c.primaryKey())
        .addColumn('model_id', 'text', (c) => c.notNull())
        .addColumn('provider', 'text', (c) => c.notNull())
        .addColumn('model', 'text', (c) => c.notNull())
        .addColumn('dims', 'integer')
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .execute();
      await db.schema
        .createTable('vec_items')
        .addColumn('collection', 'text', (c) => c.notNull())
        .addColumn('id', 'text', (c) => c.notNull())
        .addColumn('text', 'text', (c) => c.notNull())
        .addColumn('meta', 'text', (c) => c.notNull().defaultTo('{}'))
        .addColumn('vector', 'blob')
        .addColumn('dims', 'integer')
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('updated_at', 'integer', (c) => c.notNull())
        .addPrimaryKeyConstraint('vec_items_pk', ['collection', 'id'])
        .execute();
      if (isPg(db)) {
        await pgFtsFunctions(db);
        // ntok: the text's word count, which BM25 needs (FTS5 keeps it itself).
        await sql`CREATE TABLE vec_fts (collection text NOT NULL, id text NOT NULL, text text NOT NULL,
          tsv tsvector GENERATED ALWAYS AS (agento_fts(text)) STORED, ntok integer GENERATED ALWAYS AS (agento_ntok(agento_fts(text))) STORED, PRIMARY KEY (collection, id))`.execute(db);
        await sql`CREATE INDEX vec_fts_tsv ON vec_fts USING gin (tsv)`.execute(db);
        return;
      }
      await sql`CREATE VIRTUAL TABLE vec_fts USING fts5(collection UNINDEXED, id UNINDEXED, text, tokenize='unicode61 remove_diacritics 2')`.execute(db);
    },
  },
  // Full-text search over what people and the agent said (history_search, spec 13 MEM-138..139).
  // Triggers keep it in step with messages, including deletes by cascade.
  '0013_messages_fts': {
    async up(db) {
      if (isPg(db)) {
        await sql`CREATE TABLE messages_fts (message_id text PRIMARY KEY, session_id text NOT NULL, text text NOT NULL, tsv tsvector GENERATED ALWAYS AS (agento_fts(text)) STORED)`.execute(db);
        await sql`CREATE INDEX messages_fts_tsv ON messages_fts USING gin (tsv)`.execute(db);
        await sql`CREATE INDEX messages_fts_session ON messages_fts (session_id)`.execute(db);
        // One trigger does what SQLite's three do: the text parts, in order, of user and assistant messages.
        await sql.raw(`CREATE FUNCTION messages_fts_sync() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF TG_OP <> 'INSERT' THEN DELETE FROM messages_fts WHERE message_id = OLD.id; END IF;
            IF TG_OP <> 'DELETE' AND NEW.role IN ('user', 'assistant') THEN
              INSERT INTO messages_fts (text, message_id, session_id)
              SELECT t, NEW.id, NEW.session_id FROM (${PG_TEXT_OF('NEW.parts')}) x WHERE t IS NOT NULL AND t <> '';
            END IF;
            RETURN NULL;
          END $$`).execute(db);
        await sql`CREATE TRIGGER messages_fts_sync AFTER INSERT OR DELETE OR UPDATE OF parts ON messages FOR EACH ROW EXECUTE FUNCTION messages_fts_sync()`.execute(db);
        await sql.raw(`INSERT INTO messages_fts (text, message_id, session_id) SELECT x.t, m.id, m.session_id FROM messages m, LATERAL (${PG_TEXT_OF('m.parts')}) x WHERE m.role IN ('user', 'assistant') AND x.t IS NOT NULL AND x.t <> ''`).execute(db);
        return;
      }
      await sql`CREATE VIRTUAL TABLE messages_fts USING fts5(text, message_id UNINDEXED, session_id UNINDEXED, tokenize='unicode61 remove_diacritics 2')`.execute(db);
      const textOf = (row: string) => sql.raw(`(SELECT group_concat(json_extract(p.value, '$.text'), char(10)) FROM json_each(${row}.parts) AS p WHERE json_extract(p.value, '$.type') = 'text')`);
      await sql`CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages WHEN new.role IN ('user', 'assistant') BEGIN
        INSERT INTO messages_fts (text, message_id, session_id) SELECT t, new.id, new.session_id FROM (SELECT ${textOf('new')} AS t) WHERE t IS NOT NULL AND t <> '';
      END`.execute(db);
      await sql`CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN DELETE FROM messages_fts WHERE message_id = old.id; END`.execute(db);
      await sql`CREATE TRIGGER messages_fts_au AFTER UPDATE OF parts ON messages WHEN new.role IN ('user', 'assistant') BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
        INSERT INTO messages_fts (text, message_id, session_id) SELECT t, new.id, new.session_id FROM (SELECT ${textOf('new')} AS t) WHERE t IS NOT NULL AND t <> '';
      END`.execute(db);
      await sql`INSERT INTO messages_fts (text, message_id, session_id) SELECT t, id, session_id FROM (SELECT m.id, m.session_id, ${textOf('m')} AS t FROM messages m WHERE m.role IN ('user', 'assistant')) WHERE t IS NOT NULL AND t <> ''`.execute(db);
    },
  },
  // Knowledge bases: which file was indexed with which content, so a sync only touches what changed.
  '0014_kb_files': {
    async up(db) {
      await db.schema
        .createTable('kb_files')
        .addColumn('base', 'text', (c) => c.notNull())
        .addColumn('path', 'text', (c) => c.notNull())
        .addColumn('sha', 'text', (c) => c.notNull())
        .addColumn('chunks', 'integer', (c) => c.notNull())
        .addColumn('synced_at', 'integer', (c) => c.notNull())
        .addPrimaryKeyConstraint('kb_files_pk', ['base', 'path'])
        .execute();
    },
  },
  // How a knowledge file is shown in citations (its source folder's name and the path inside it).
  '0015_kb_files_label': {
    async up(db) {
      await db.schema.alterTable('kb_files').addColumn('label', 'text').execute();
    },
  },
  // What people, agents and config scheduled (spec 15 §4.8). Firing goes through the job queue.
  '0016_schedules': {
    async up(db) {
      await db.schema
        .createTable('schedules')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('owner_user_id', 'text', (c) => c.notNull())
        .addColumn('session_id', 'text')
        .addColumn('agent', 'text')
        .addColumn('description', 'text', (c) => c.notNull())
        .addColumn('notes', 'text', (c) => c.notNull().defaultTo(''))
        .addColumn('rule', 'text', (c) => c.notNull().defaultTo(''))
        .addColumn('timezone', 'text', (c) => c.notNull().defaultTo('UTC'))
        .addColumn('first_fire_at', 'integer', (c) => c.notNull())
        .addColumn('next_fire_at', 'integer')
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('target', 'text', (c) => c.notNull().defaultTo('origin_session'))
        .addColumn('target_name', 'text')
        .addColumn('catch_up', 'text', (c) => c.notNull().defaultTo('latest'))
        .addColumn('run_as', 'text', (c) => c.notNull())
        .addColumn('created_by', 'text', (c) => c.notNull())
        .addColumn('config_id', 'text', (c) => c.unique())
        .addColumn('last_fired_at', 'integer')
        .addColumn('last_done_at', 'integer')
        .addColumn('fire_count', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('updated_at', 'integer', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('schedules_due').on('schedules').columns(['status', 'next_fire_at']).execute();
      await db.schema.createIndex('schedules_owner').on('schedules').columns(['owner_user_id', 'session_id']).execute();
    },
  },
  '0017_heartbeat': {
    async up(db) {
      await db.schema
        .createTable('heartbeat_notes')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('content', 'text', (c) => c.notNull())
        .addColumn('source', 'text', (c) => c.notNull())
        .addColumn('author_user_id', 'text', (c) => c.notNull())
        .addColumn('author_id', 'text', (c) => c.notNull())
        .addColumn('trust', 'text', (c) => c.notNull())
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('read_at', 'integer')
        .addColumn('cycle_id', 'text')
        .execute();
      await sql`CREATE INDEX heartbeat_notes_unread ON heartbeat_notes (created_at) WHERE read_at IS NULL`.execute(db);
      // One row: the agent's scratchpad and the loop's bookkeeping.
      await db.schema
        .createTable('heartbeat_state')
        .addColumn('id', 'integer', (c) => c.primaryKey().check(sql`id = 1`))
        .addColumn('state_md', 'text', (c) => c.notNull().defaultTo(''))
        .addColumn('state_updated_at', 'integer')
        .addColumn('last_fired_at', 'integer')
        .addColumn('last_status', 'text')
        .addColumn('last_error', 'text')
        .addColumn('cycles', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
    },
  },
  '0018_notifications': {
    async up(db) {
      await db.schema
        .createTable('notifications')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('user_id', 'text', (c) => c.notNull())
        .addColumn('source', 'text', (c) => c.notNull())
        .addColumn('level', 'text', (c) => c.notNull())
        .addColumn('text', 'text', (c) => c.notNull())
        .addColumn('handover', 'text', (c) => c.notNull().defaultTo(''))
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('origin_session_id', 'text')
        .addColumn('session_id', 'text')
        .addColumn('actioned_by', 'text')
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('actioned_at', 'integer')
        .execute();
      await db.schema.createIndex('notifications_user').on('notifications').columns(['user_id', 'created_at']).execute();
      await db.schema.createIndex('notifications_status').on('notifications').columns(['status', 'created_at']).execute();
      // One row per sink a notification was routed to: what happened there.
      await db.schema
        .createTable('notification_deliveries')
        .addColumn('notification_id', 'text', (c) => c.notNull().references('notifications.id').onDelete('cascade'))
        .addColumn('sink', 'text', (c) => c.notNull())
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('attempts', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('error', 'text')
        .addColumn('updated_at', 'integer', (c) => c.notNull())
        .addPrimaryKeyConstraint('notification_deliveries_pk', ['notification_id', 'sink'])
        .execute();
    },
  },
  // A workspace file is matched to the attachment it was saved from by its bytes.
  '0019_media_sha256': {
    async up(db) {
      await db.schema.createIndex('media_sha256').on('media').columns(['sha256']).execute();
    },
  },
  // The surface a conversation started on, so per-channel settings (compaction.by_channel) apply to it.
  '0020_session_surface': {
    async up(db) {
      await db.schema.alterTable('sessions').addColumn('surface', 'text').execute();
    },
  },
  // ADR 0018: A2A tasks (the layout @a2a-js/sdk's DatabaseTaskStore uses, scoped per
  // caller), agents that registered to call us, and our credentials for calling others.
  '0021_a2a': {
    async up(db) {
      await db.schema
        .createTable('a2a_tasks')
        .addColumn('tenant', 'text', (c) => c.notNull().defaultTo(''))
        .addColumn('owner', 'text', (c) => c.notNull())
        .addColumn('id', 'text', (c) => c.notNull())
        .addColumn('context_id', 'text', (c) => c.notNull())
        .addColumn('status_last_updated', 'integer', (c) => c.notNull())
        .addColumn('status_state', 'text')
        .addColumn('status', 'text')
        .addColumn('artifacts', 'text')
        .addColumn('history', 'text')
        .addColumn('metadata', 'text')
        .addColumn('protocol_version', 'text')
        .addPrimaryKeyConstraint('a2a_tasks_pk', ['tenant', 'owner', 'id'])
        .execute();
      await db.schema.createIndex('a2a_tasks_by_owner').on('a2a_tasks').columns(['tenant', 'owner', 'status_last_updated']).execute();
      await db.schema
        .createTable('a2a_clients')
        .addColumn('client_id', 'text', (c) => c.primaryKey())
        .addColumn('client_secret_hash', 'text', (c) => c.notNull().defaultTo(''))
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('agent_card_url', 'text')
        .addColumn('agent_pubkey', 'text')
        .addColumn('status', 'text', (c) => c.notNull().defaultTo('pending'))
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('approved_at', 'integer')
        .addColumn('last_token_at', 'integer')
        .execute();
      await db.schema
        .createTable('a2a_credentials')
        .addColumn('target_url', 'text', (c) => c.primaryKey())
        .addColumn('client_id', 'text', (c) => c.notNull())
        .addColumn('client_secret', 'text', (c) => c.notNull().defaultTo(''))
        .addColumn('status', 'text', (c) => c.notNull().defaultTo('pending'))
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .execute();
    },
  },
  // ADR 0019: P2P contacts (pinned key, E2E pin, their conversation) and handshakes in progress.
  '0022_p2p': {
    async up(db) {
      await db.schema
        .createTable('p2p_contacts')
        .addColumn('peer_id', 'text', (c) => c.primaryKey())
        .addColumn('peer_url', 'text', (c) => c.notNull())
        .addColumn('pubkey', 'text')
        .addColumn('e2e', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('session_id', 'text')
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('last_connected_at', 'integer', (c) => c.notNull())
        .execute();
      await db.schema
        .createTable('p2p_pending')
        .addColumn('request_id', 'text', (c) => c.primaryKey())
        .addColumn('role', 'text', (c) => c.notNull())
        .addColumn('peer_id', 'text', (c) => c.notNull())
        .addColumn('peer_url', 'text', (c) => c.notNull())
        .addColumn('client_secret', 'text', (c) => c.notNull())
        .addColumn('server_secret', 'text')
        .addColumn('pubkey', 'text')
        .addColumn('e2e', 'text')
        .addColumn('status', 'text', (c) => c.notNull().defaultTo('pending'))
        .addColumn('address', 'text')
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('expires_at', 'integer', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('p2p_pending_by_secret').on('p2p_pending').column('client_secret').execute();
      await db.schema.createIndex('p2p_pending_by_status').on('p2p_pending').columns(['status', 'expires_at']).execute();
    },
  },
  '0023_p2p_held': {
    async up(db) {
      await db.schema
        .createTable('p2p_held')
        .addColumn('held_id', 'text', (c) => c.primaryKey())
        .addColumn('peer_id', 'text', (c) => c.notNull())
        .addColumn('session_id', 'text')
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('text', 'text', (c) => c.notNull())
        .addColumn('args', 'text')
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .execute();
    },
  },
  // The agents taking part in a conversation, for the multi-agent prompt block.
  '0024_session_participants': {
    async up(db) {
      await db.schema.alterTable('sessions').addColumn('participants', 'text').execute();
    },
  },
  // The transcript of a voice note or audio file, made once and reused on every model call.
  '0025_media_transcript': {
    async up(db) {
      await db.schema.alterTable('media').addColumn('transcript', 'text').execute();
    },
  },
  // Inbound poll sources keep their snapshot across restarts.
  '0026_inbound_state': {
    async up(db) {
      await db.schema
        .createTable('inbound_state')
        .addColumn('source', 'text', (c) => c.primaryKey())
        .addColumn('fingerprint', 'text', (c) => c.notNull())
        .addColumn('state', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'integer', (c) => c.notNull())
        .execute();
    },
  },
  '0027_session_leases': {
    async up(db) {
      // No foreign key: a lease outlives nothing, and a session erased mid-turn must not fail the release.
      await db.schema
        .createTable('session_leases')
        .addColumn('session_id', 'text', (c) => c.primaryKey())
        .addColumn('owner', 'text', (c) => c.notNull())
        .addColumn('expires_at', 'integer', (c) => c.notNull())
        .addColumn('cancel_at', 'integer')
        .execute();
      await db.schema.alterTable('inbox').addColumn('outcome', 'text').execute();
    },
  },
  // The daily usage ledger outlives conversations; a sub-agent job's token tally survives a restart.
  '0028_usage_ledger': {
    async up(db) {
      // No foreign keys: deleting a conversation or its owner's sessions must not take the tokens back.
      await db.schema
        .createTable('usage_daily')
        .addColumn('user_id', 'text', (c) => c.notNull())
        .addColumn('day', 'integer', (c) => c.notNull())
        .addColumn('input_tokens', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('output_tokens', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('turns', 'integer', (c) => c.notNull().defaultTo(0))
        .addPrimaryKeyConstraint('usage_daily_pk', ['user_id', 'day'])
        .execute();
      // What the turns still stored say, so an upgrade does not reset today's allowance.
      const tokens = (field: string) => (isPg(db) ? `coalesce((t.usage::jsonb ->> '${field}')::bigint, 0)` : `coalesce(json_extract(t.usage, '$.${field}'), 0)`);
      await sql.raw(`INSERT INTO usage_daily (user_id, day, input_tokens, output_tokens, turns)
        SELECT s.owner_user_id, t.started_at - (t.started_at % 86400000), sum(${tokens('inputTokens')}), sum(${tokens('outputTokens')}), count(*)
        FROM turns t JOIN sessions s ON s.id = t.session_id WHERE t.usage IS NOT NULL
        GROUP BY s.owner_user_id, t.started_at - (t.started_at % 86400000)`).execute(db);
      await db.schema.alterTable('pending_tool_calls').addColumn('used_input_tokens', 'integer', (c) => c.notNull().defaultTo(0)).execute();
      await db.schema.alterTable('pending_tool_calls').addColumn('used_output_tokens', 'integer', (c) => c.notNull().defaultTo(0)).execute();
    },
  },
  // Erasing a conversation read whole tables once per message, holding up everyone else.
  '0029_fast_erase': {
    async up(db) {
      await db.schema.createIndex('tool_results_message').on('tool_results').column('message_id').execute();
      await db.schema.createIndex('session_bindings_session').on('session_bindings').column('session_id').execute();
      // The inbox's own index leaves out what was processed, which is nearly everything.
      await db.schema.createIndex('inbox_session_all').on('inbox').column('session_id').execute();
      if (isPg(db)) return; // its search table has a key already
      // An FTS5 table can only be searched by its row number, so the number of each message is kept beside
      // it. (Not the message's own rowid: VACUUM may change that.)
      await sql`CREATE TABLE messages_fts_rows (id INTEGER PRIMARY KEY, message_id TEXT NOT NULL UNIQUE)`.execute(db);
      await sql`INSERT INTO messages_fts_rows (id, message_id) SELECT rowid, message_id FROM messages_fts`.execute(db);
      for (const t of ['ai', 'ad', 'au']) await sql.raw(`DROP TRIGGER messages_fts_${t}`).execute(db);
      const text = `(SELECT group_concat(json_extract(p.value, '$.text'), char(10)) FROM json_each(new.parts) AS p WHERE json_extract(p.value, '$.type') = 'text')`;
      const add = `INSERT INTO messages_fts_rows (message_id) SELECT new.id WHERE coalesce(${text}, '') <> '';
        INSERT INTO messages_fts (rowid, text, message_id, session_id) SELECT r.id, ${text}, new.id, new.session_id FROM messages_fts_rows r WHERE r.message_id = new.id;`;
      const remove = `DELETE FROM messages_fts WHERE rowid = (SELECT id FROM messages_fts_rows WHERE message_id = old.id);
        DELETE FROM messages_fts_rows WHERE message_id = old.id;`;
      await sql.raw(`CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages WHEN new.role IN ('user', 'assistant') BEGIN ${add} END`).execute(db);
      await sql.raw(`CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN ${remove} END`).execute(db);
      await sql.raw(`CREATE TRIGGER messages_fts_au AFTER UPDATE OF parts ON messages WHEN new.role IN ('user', 'assistant') BEGIN ${remove} ${add} END`).execute(db);
    },
  },
  // An approval is for the tool of one provider, not for whatever has that name later.
  '0030_pending_call_source': {
    async up(db) {
      await db.schema.alterTable('pending_tool_calls').addColumn('source', 'text').execute();
    },
  },
  // Browsers that get a person's alerts while the page is closed (Web Push).
  '0031_push_subscriptions': {
    async up(db) {
      await db.schema
        .createTable('push_subscriptions')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('user_id', 'text', (c) => c.notNull())
        .addColumn('endpoint', 'text', (c) => c.notNull().unique())
        .addColumn('p256dh', 'text', (c) => c.notNull())
        .addColumn('auth', 'text', (c) => c.notNull())
        .addColumn('vapid_key', 'text', (c) => c.notNull())
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('push_subscriptions_user').on('push_subscriptions').columns(['user_id', 'created_at']).execute();
    },
  },
  // Which credential subscribed: a device that was signed out gets no more alerts.
  '0032_push_principal': {
    async up(db) {
      await db.schema.alterTable('push_subscriptions').addColumn('principal_id', 'text').execute();
    },
  },
  // People signing in with Google, GitHub or their company, and what is on its way in between.
  '0033_sign_ins': {
    async up(db) {
      await db.schema
        .createTable('one_time')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('data', 'text', (c) => c.notNull())
        .addColumn('expires_at', 'integer', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('one_time_expiry').on('one_time').column('expires_at').execute();
      await db.schema
        .createTable('sign_ins')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('user_id', 'text', (c) => c.notNull())
        .addColumn('provider', 'text', (c) => c.notNull())
        .addColumn('person', 'text', (c) => c.notNull())
        .addColumn('renewal', 'integer', (c) => c.notNull())
        .addColumn('created_at', 'integer', (c) => c.notNull())
        .addColumn('renewed_at', 'integer', (c) => c.notNull())
        .addColumn('expires_at', 'integer', (c) => c.notNull())
        .addColumn('ended_at', 'integer')
        .execute();
      await db.schema.createIndex('sign_ins_user').on('sign_ins').columns(['user_id', 'created_at']).execute();
    },
  },
  '0034_connections': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('connections')
        .addColumn('service', 'text', (c) => c.notNull())
        .addColumn('user_id', 'text', (c) => c.notNull())
        .addColumn('data', 'text', (c) => c.notNull())
        .addColumn('version', 'integer', (c) => c.notNull())
        .addColumn('renewing_until', 'integer', (c) => c.notNull())
        .addColumn('connected_at', 'integer', (c) => c.notNull())
        .addColumn('updated_at', 'integer', (c) => c.notNull())
        .addPrimaryKeyConstraint('connections_pk', ['service', 'user_id'])
        .execute();
      await db.schema.createIndex('connections_user').on('connections').column('user_id').execute();
      await db.schema.alterTable('pending_tool_calls').addColumn('account', 'text').execute();
    },
  },
};

export interface MigrationReport {
  applied: string[];
  error?: string;
  /** Postgres: whether vector search runs in the database (pgvector), or why not. */
  pgvector?: PgvectorState | 'failed';
  pgvectorError?: string;
}

/**
 * Runs pending migrations in name order. `extra` lets plugins add their own tables; their
 * names are prefixed with the plugin name so they sort after core and never collide.
 * `upTo` stops at that migration: upgrade tests seed a database at an older schema (spec 09 D3).
 */
export async function migrate(db: Db, extra: Record<string, Migration> = {}, opts: { upTo?: string } = {}): Promise<MigrationReport> {
  const all = { ...core, ...extra };
  // Postgres: keep Kysely's bookkeeping in this database's own schema (it otherwise finds one in any schema).
  const schema = isPg(db) ? (await sql<{ s: string }>`SELECT current_schema() AS s`.execute(db)).rows[0]?.s : undefined;
  const migrator = new Migrator({ db, provider: { getMigrations: async () => all }, allowUnorderedMigrations: true, ...(schema ? { migrationTableSchema: schema } : {}) });
  const { error, results } = opts.upTo ? await migrator.migrateTo(opts.upTo) : await migrator.migrateToLatest();
  const applied = (results ?? []).filter((r) => r.status === 'Success').map((r) => r.migrationName);
  const message = error ? (error instanceof Error ? error.message : String(error)) : undefined;
  if (!schema || message || opts.upTo) return { applied, error: message };
  // Every start, not a numbered migration: pgvector may be installed after the first one.
  try {
    return { applied, error: undefined, pgvector: await ensurePgvector(db) };
  } catch (err) {
    return { applied, error: undefined, pgvector: 'failed', pgvectorError: err instanceof Error ? err.message : String(err) };
  }
}
