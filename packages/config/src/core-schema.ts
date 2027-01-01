import { z } from 'zod';
import { meta } from './schema.ts';
import { parseCidr } from './cidr.ts';
import type { SchemaRegistry } from './schema.ts';

/**
 * Sections owned by the platform itself. Feature sections (models, agents, channels,
 * auth, …) are registered by the packages that own them.
 */
export function registerCoreSchema(registry: SchemaRegistry): void {
  registry.section('apiVersion', z.string().default('agento/v1').meta(meta({ mutableBy: 'none', description: 'Config format version.' })));
  registry.section('include', z.array(z.string()).default([]).meta(meta({ mutableBy: 'none', impact: 'restart', description: 'Further YAML files (relative to this one) merged under it, e.g. a shared models file. This file wins where both set a value.' })));
  registry.section('kind', z.string().default('Instance').meta(meta({ mutableBy: 'none', description: 'What this file describes: an instance.' })));

  registry.section(
    'profile',
    z
      .union([z.string(), z.array(z.string())])
      .optional()
      .meta(meta({ impact: 'restart', mutableBy: 'none', description: 'Named presets applied under this file, in order.' })),
  );

  registry.section(
    'plugins',
    z
      .array(z.union([z.string(), z.object({ name: z.string(), critical: z.boolean().default(false) })]))
      .default([])
      .meta(meta({ impact: 'restart', mutableBy: 'none', description: 'Extra plugins to load.' })),
  );

  registry.section(
    'locks',
    z
      .array(z.string())
      .default([])
      .meta(meta({ impact: 'live', mutableBy: 'none', security: true, description: 'Path globs that cannot be changed at runtime. ["**"] locks everything.' })),
  );

  registry.section(
    'runtime_overlay',
    z
      .object({
        reset_on_change: z.boolean().default(true).meta(meta({ description: 'Drop a runtime change when the configured value under it changes.' })),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'none' })),
  );

  registry.section(
    'logging',
    z
      .object({
        level: z.enum(['debug', 'info', 'warn', 'error']).default('info').meta(meta({ impact: 'live', description: 'Least important messages kept: debug, info, warn or error.' })),
        format: z.enum(['auto', 'json', 'pretty']).default('auto').meta(meta({ description: 'What the terminal shows: `json` lines, `pretty` text, or `auto` (pretty in a terminal, json otherwise).' })),
        file: z
          .object({
            enabled: z.boolean().default(true).meta(meta({ description: 'Also write logs to files in the instance\'s logs folder.' })),
            max_size_mb: z.number().positive().default(10).meta(meta({ description: 'A log file that reaches this size is closed and a new one started.' })),
            max_files: z.number().int().positive().default(5).meta(meta({ description: 'Closed log files kept; the oldest go first.' })),
            retention_days: z.number().int().positive().default(30).meta(meta({ description: 'Log files older than this are deleted.' })),
          })
          .prefault({}),
        levels: z.record(z.string(), z.enum(['debug', 'info', 'warn', 'error'])).default({}).meta(meta({ impact: 'live', description: 'Per-subsystem level overrides.' })),
      })
      .prefault({})
      .meta(meta({ impact: 'restart' })),
  );

  registry.section(
    'storage',
    z
      .object({
        dsn: z.string().default('sqlite:./data/agento.db').meta(meta({ description: 'sqlite:<path>, or postgres://user:${secret:PG_PASSWORD}@host:5432/db.' })),
        prefix: z.string().regex(/^(?!pg_|information_schema$)([a-z_][a-z0-9_]{0,62})?$/, 'lowercase letters, digits and _, starting with a letter, and not with pg_ (for example shop)').default('')
          .meta(meta({ description: 'Name of this agent in a Postgres database it shares with other agents, e.g. shop: its tables are kept apart as shop.messages and so on (a Postgres schema). Copies of one agent use the same name, other agents another one. Also starts its names in Redis, unless redis.prefix is set. A new name starts with empty tables.' })),
        pool_max: z.number().int().min(1).max(200).default(10).meta(meta({ description: 'Postgres: connections in the pool.' })),
        media_dir: z.string().default('./data/media').meta(meta({ description: 'Folder for uploaded and sent files, relative to the instance folder.' })),
      })
      .prefault({})
      .meta(meta({ impact: 'restart', mutableBy: 'none' })),
  );

  registry.section(
    'server',
    z
      .object({
        host: z.string().default('127.0.0.1').meta(meta({ security: true, risk: 'exposed_beyond_loopback', description: 'Address the API listens on. 127.0.0.1: only this computer. 0.0.0.0: everyone who can reach it.' })),
        port: z.number().int().min(1).max(65535).default(14014).meta(meta({ description: 'Port of the API. In desktop mode the next free one is used when it is taken; in server mode the start fails.' })),
        public: z
          .object({
            enabled: z.boolean().default(false).meta(meta({ description: 'A second listener with only the routes meant for the outside (OAuth callbacks, media links, webhooks, agent-to-agent calls): what a tunnel or proxy should expose instead of the whole API.' })),
            host: z.string().default('127.0.0.1').meta(meta({ security: true, risk: 'exposed_beyond_loopback', description: 'Address the public listener uses.' })),
            port: z.number().int().min(1).max(65535).default(14015).meta(meta({ description: 'Port of the public listener.' })),
          })
          .prefault({}),
        restart: z.enum(['disabled', 'exit']).default('disabled').meta(meta({ impact: 'live', security: true, description: 'Whether an operator may restart the agent over the API (POST /api/v2/system/restart). `exit`: it stops cleanly with exit code 0 and relies on a supervisor that always starts it again (Docker `restart: unless-stopped`, systemd `Restart=always`, launchd `KeepAlive`).' })),
        shutdown_budget_ms: z.number().int().positive().default(8000).meta(meta({ description: 'How long a stop may take. Turns still running are cut off then and continue at the next start.' })),
        public_url: z.string().default('').refine((u) => u === '' || /^https?:$/.test(URL.parse(u)?.protocol ?? ''), 'not an http(s) address')
          .meta(meta({ impact: 'live', security: true, description: 'The address people and other systems reach this agent at, e.g. https://agent.example.com: used in sign-in callbacks, links and the tokens it signs. With the path when a gateway publishes the agent under one. Its host name is accepted without an entry in allowed_hosts, and pages of its origin without one in cors_allow_origins. Empty: only this computer.' })),
        cors_allow_origins: z.array(z.string()).default([]).meta(meta({ impact: 'live', security: true, description: 'Web origins allowed to call the API from a browser.' })),
        allowed_hosts: z.array(z.string()).default([]).meta(meta({ impact: 'live', security: true, description: 'Extra Host names accepted (a domain or tunnel in front of the server). Loopback names are always accepted.' })),
        trusted_proxies: z
          .array(z.string().refine((s) => parseCidr(s) !== undefined, 'not an IP address or CIDR range (e.g. 10.0.0.0/8)'))
          .default([])
          .meta(meta({ impact: 'live', security: true, description: 'Reverse proxies (addresses or CIDR ranges) whose X-Forwarded-For is believed: per-address limits, visitor tokens and logs then use the client address the proxy reports. Empty: the socket address is the client.' })),
        docs_enabled: z.boolean().default(true).meta(meta({ impact: 'live', security: true, description: 'Serve the API document at /api/v2/openapi.json without sign-in. Hosted profiles turn it off.' })),
        metrics: z.boolean().default(true).meta(meta({ impact: 'live', description: 'Serve GET /metrics (Prometheus text format) to callers with diagnostics:read. It holds counts and timings by route, model and tool; no users, conversations or texts.' })),
        body_limit_kb: z.number().int().positive().default(1024).meta(meta({ description: 'Largest request body accepted. Uploads have their own limit, media.max_upload_mb.' })),
        requests_per_minute_per_address: z.number().int().min(0).default(1200).meta(meta({ impact: 'live', security: true, description: 'HTTP requests one address may make per minute before it gets 429 (0 = no limit). Checked before sign-in.' })),
        ws_recheck_seconds: z.number().int().min(0).default(60).meta(meta({ security: true, description: 'How often open WebSocket connections re-check their credential (0 = only when something is revoked here). Revoking a device or key, or changing auth settings, re-checks at once.' })),
        validate_responses: z.boolean().default(false).meta(meta({ impact: 'live', description: 'Check every JSON answer against the shape the API document promises; a mismatch answers 500. For tests and development.' })),
        compat_v1: z.boolean().default(true).meta(meta({ description: 'Also serve the routes and WebSocket the existing web and mobile apps use (/engine/*, /sessions/*/approvals). Turn off once they use /api/v2.' })),
      })
      // Two listeners on one port: the second could never bind. Different
      // specific addresses may share a port; a wildcard address overlaps every other.
      .superRefine((s, ctx) => {
        const wild = (h?: string) => h === undefined || h === '0.0.0.0' || h === '::' || h === '';
        const overlap = s.host === s.public.host || wild(s.host) || wild(s.public.host);
        // Runs on raw input too when a port itself is invalid; that port is reported (and defaulted) on its own.
        if (s.public.enabled && s.public.port === s.port && s.port >= 1 && overlap) ctx.addIssue({ code: 'custom', path: ['public', 'enabled'], message: `server.public.port is the same as server.port (${s.port}); the public listener stays off until they differ` });
      })
      .prefault({})
      .meta(meta({ impact: 'restart', mutableBy: 'operator' })),
  );
}

/**
 * The address this instance is reached at from outside, without a trailing slash; '' when none is set.
 * `media.public_base_url` was the general one before `server.public_url` existed.
 */
export function publicAddress(config: { get(path: string): unknown }): string {
  for (const path of ['server.public_url', 'media.public_base_url']) {
    const url = config.get(path);
    if (typeof url === 'string' && url.trim()) return url.trim().replace(/\/+$/, '');
  }
  return '';
}
