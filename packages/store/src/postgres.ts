import pg from 'pg';
import { ColumnDefinitionNode, DataTypeNode, GeneratedNode, OperationNodeTransformer, PostgresDialect, sql } from 'kysely';
import type { DatabaseIntrospector, DatabaseMetadataOptions, Kysely, KyselyPlugin, PluginTransformQueryArgs, PluginTransformResultArgs, QueryResult, RootOperationNode, SchemaMetadata, TableMetadata, UnknownRow } from 'kysely';

/**
 * Postgres for `storage.dsn: postgres://…` (ADR 0030). The schema, the repositories and
 * the rows they read are the same as with SQLite:
 * - one set of migrations: {@link PostgresSchemaPlugin} turns SQLite's column types into
 *   Postgres ones as each statement is built;
 * - values bind the way the SQLite adapter binds them (booleans as 0/1, objects as JSON text);
 * - `int8` and `numeric` come back as numbers (epoch milliseconds, counts, sums), not strings.
 */

/** SQLite's types → Postgres': epoch milliseconds overflow `integer`, and blobs are `bytea`. */
class SchemaTransformer extends OperationNodeTransformer {
  protected override transformDataType(node: DataTypeNode): DataTypeNode {
    const t = String(node.dataType).toLowerCase();
    if (t === 'integer') return DataTypeNode.create('bigint');
    if (t === 'blob') return DataTypeNode.create('bytea');
    if (t === 'real') return DataTypeNode.create('double precision');
    return node;
  }

  protected override transformColumnDefinition(node: ColumnDefinitionNode): ColumnDefinitionNode {
    const out = super.transformColumnDefinition(node);
    // SQLite's AUTOINCREMENT is an identity column here.
    return out.autoIncrement ? ColumnDefinitionNode.cloneWith(out, { autoIncrement: false, generated: GeneratedNode.create({ identity: true, byDefault: true }) }) : out;
  }
}

export class PostgresSchemaPlugin implements KyselyPlugin {
  readonly #t = new SchemaTransformer();
  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    const k = args.node.kind;
    return k === 'CreateTableNode' || k === 'AlterTableNode' ? this.#t.transformNode(args.node) : args.node;
  }
  async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return args.result;
  }
}

/**
 * Lists only the tables of the schema this connection works in. Kysely's own introspector reads
 * every column of every table in every schema before each migration step, which takes seconds on
 * a server shared with other schemas; the migrator only needs to know that its tables exist.
 */
class ScopedIntrospector implements DatabaseIntrospector {
  readonly #db: Kysely<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  readonly #inner: DatabaseIntrospector;
  constructor(db: Kysely<any>, inner: DatabaseIntrospector) { // eslint-disable-line @typescript-eslint/no-explicit-any
    this.#db = db;
    this.#inner = inner;
  }
  getSchemas(): Promise<SchemaMetadata[]> {
    return this.#inner.getSchemas();
  }
  async getTables(_options?: DatabaseMetadataOptions): Promise<TableMetadata[]> {
    const r = await sql<{ name: string; schema: string; kind: string }>`SELECT c.relname AS name, n.nspname AS schema, c.relkind AS kind
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'v', 'p', 'f')`.execute(this.#db);
    return r.rows.map((t) => ({ name: t.name, schema: t.schema, isView: t.kind === 'v', isForeign: t.kind === 'f', columns: [] }));
  }
}

class AgentoPostgresDialect extends PostgresDialect {
  override createIntrospector(db: Kysely<any>): DatabaseIntrospector { // eslint-disable-line @typescript-eslint/no-explicit-any
    return new ScopedIntrospector(db, super.createIntrospector(db));
  }
}

function bindable(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof Date) return value.getTime();
  return JSON.stringify(value);
}

const INT8 = 20;
const NUMERIC = 1700;
const BYTEA = 17;
const types = {
  getTypeParser(oid: number, format?: 'text' | 'binary'): (v: string) => unknown {
    if (oid === INT8 || oid === NUMERIC) return (v: string) => Number(v);
    // SQLite hands blobs back as Uint8Array; so does this.
    if (oid === BYTEA) {
      const parse = pg.types.getTypeParser(BYTEA, 'text') as (v: string) => Buffer;
      return (v: string) => new Uint8Array(parse(v));
    }
    return pg.types.getTypeParser(oid, format ?? 'text') as (v: string) => unknown;
  },
};

export interface PostgresTarget {
  /** The DSN without agento's own `schema` parameter. */
  connectionString: string;
  /** `?schema=` puts every table in that schema (tests use one each). */
  schema?: string;
}

export function parsePostgresDsn(dsn: string): PostgresTarget {
  const url = new URL(dsn);
  const schema = url.searchParams.get('schema') ?? undefined;
  url.searchParams.delete('schema');
  if (schema !== undefined && !/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error(`storage.dsn: schema '${schema}' must be lowercase letters, digits and _`);
  return { connectionString: url.toString(), ...(schema ? { schema } : {}) };
}

/** A pool whose clients bind values like the SQLite adapter, behind Kysely's Postgres dialect. */
export function postgresDialect(dsn: string, opts: { max?: number } = {}): { dialect: PostgresDialect; pool: pg.Pool } {
  const target = parsePostgresDsn(dsn);
  const pool = new pg.Pool({
    connectionString: target.connectionString,
    max: opts.max ?? 10,
    types,
    ...(target.schema ? { options: `-c search_path=${target.schema}` } : {}),
  });
  // An idle client that loses its connection must not crash the process.
  pool.on('error', () => undefined);
  // The schema must exist before the first statement runs in it (once per pool).
  let ready: Promise<unknown> | undefined;
  const ensureSchema = (client: pg.PoolClient) => (ready ??= client.query(`CREATE SCHEMA IF NOT EXISTS ${target.schema ?? 'public'}`).catch((err: unknown) => {
    ready = undefined;
    throw err;
  }));
  const wrapped = {
    connect: async () => {
      const client = await pool.connect();
      if (target.schema) {
        try {
          await ensureSchema(client);
        } catch (err) {
          client.release();
          throw err;
        }
      }
      return {
        query: (sql: string, params?: readonly unknown[]) => client.query(sql, params?.map(bindable)),
        release: () => client.release(),
      };
    },
    end: () => pool.end(),
  };
  return { dialect: new AgentoPostgresDialect({ pool: wrapped as unknown as pg.Pool }), pool };
}
