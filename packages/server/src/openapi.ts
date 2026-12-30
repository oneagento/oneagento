import { z } from 'zod';
import type { RouteDef } from './http.ts';

/** Route modules that only exist for the existing apps; they are not part of the documented API. */
const COMPAT_MODULES = /compat-v1$/;

const TAGS: Record<string, string> = {
  health: 'Health', sessions: 'Sessions', admin: 'Admin', registries: 'Registries', tools: 'Tools', logs: 'Logs',
  pairing: 'Pairing', media: 'Media', operations: 'Operations', mcp: 'MCP', 'mcp-endpoint': 'MCP', 'mcp-oauth': 'MCP',
};

export interface OpenApiInfo {
  title?: string;
  version: string;
  description?: string;
  /** Answer shapes used by several routes; they become components. */
  shared?: Record<string, z.ZodType>;
}

export const API_DESCRIPTION = `HTTP API of the OneAgento agent server. Generated from the server's route definitions
(\`npm run openapi\`); the tests check real answers against the shapes shown here.

All errors are RFC 9457 \`application/problem+json\` documents with a machine-readable \`code\`.

**Signing in.** \`Authorization: Bearer <token>\`: the admin token (\`state/admin-token\`), an API key
(\`ak_…\`, also accepted as \`X-API-Key\`), a device token (\`dvt_…\`), a visitor token (\`vt_…\`) or a
JWT, depending on \`auth.authenticators\`. With the \`local\` authenticator (personal profile), requests
from this machine without forwarding headers, and not from a page of another web origin, are the owner. Each operation lists the scope it needs
(\`x-required-scope\`); public ones say why they are public.

**Live events.** \`GET /api/v2/ws\` with WebSocket subprotocol \`agento.v2\` (and the credential as a
second subprotocol \`agento.<kind>.<value>\`) streams a conversation's events; not described here.

**Compatibility routes (not described here).** While \`server.compat_v1\` is on (default) the server
also answers the routes and WebSocket the existing web and phone apps use (\`/engine/*\`, \`/config/*\`,
\`/env*\`, \`/tools*\`, \`/logs*\`, \`/sessions/{id}/approvals*\`, \`/api/v1/*\`), with the same sign-in
and scopes. New clients should use v2.

**Versions.** \`info.version\` is the version of this API contract; it changes when the API does. The
release of the server is \`version\` on \`GET /health\` (and \`agento version\`).`;

const PROBLEM = { $ref: '#/components/responses/Problem' };
const ERROR_TEXT: Record<number, string> = {
  400: 'The request body or query is not valid.',
  401: 'Not signed in.',
  403: 'Signed in, but without the scope this needs.',
  404: 'Not found (or not yours).',
  409: 'Conflicts with something that exists.',
  413: 'Too large.',
  422: 'Understood, but cannot be done.',
  429: 'Too many requests.',
  503: 'A part of the system this needs is not running, or (`sign_in_unavailable`) the sign-in could not be checked just now.',
};

function jsonSchema(schema: z.ZodType, io: 'input' | 'output'): Record<string, unknown> {
  const out = z.toJSONSchema(schema, { io, unrepresentable: 'any', target: 'draft-2020-12' }) as Record<string, unknown>;
  delete out.$schema;
  return out;
}

/** Answers may carry more fields than documented, so `additionalProperties: false` is not promised. */
function openEnded(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(openEnded);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if ((k === 'additionalProperties' && v === false) || k === '$schema' || k === '$id') continue;
      out[k] = openEnded(v);
    }
    return out;
  }
  return value;
}

function refsIn(value: unknown, into: Set<string>): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => refsIn(v, into));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === '$ref' && typeof v === 'string') into.add(v.replace('#/components/schemas/', ''));
      else refsIn(v, into);
    }
  }
  return into;
}

/**
 * JSON Schemas for the answers of many routes at once, so that shapes used in several places
 * (`shared`) appear once under components and are referenced elsewhere.
 */
function answerSchemas(entries: { id: string; schema: z.ZodType }[], shared: Record<string, z.ZodType>): { byId: Map<string, Record<string, unknown>>; components: Record<string, unknown> } {
  const registry = z.registry<{ id: string }>();
  const idOf = new Map<z.ZodType, string>();
  for (const [id, schema] of Object.entries(shared)) {
    registry.add(schema, { id });
    idOf.set(schema, id);
  }
  const alias = new Map<string, string>();
  for (const e of entries) {
    const existing = idOf.get(e.schema);
    if (existing) alias.set(e.id, existing);
    else {
      registry.add(e.schema, { id: e.id });
      idOf.set(e.schema, e.id);
    }
  }
  const all = (z.toJSONSchema(registry, { io: 'output', unrepresentable: 'any', uri: (id) => `#/components/schemas/${id}` }) as { schemas: Record<string, unknown> }).schemas;
  const clean = Object.fromEntries(Object.entries(all).map(([id, sch]) => [id, openEnded(sch) as Record<string, unknown>]));
  const referenced = new Set<string>(Object.keys(shared));
  for (const sch of Object.values(clean)) refsIn(sch, referenced);
  const byId = new Map<string, Record<string, unknown>>();
  for (const e of entries) {
    const target = alias.get(e.id) ?? e.id;
    byId.set(e.id, referenced.has(target) ? { $ref: `#/components/schemas/${target}` } : (clean[target] as Record<string, unknown>));
  }
  return { byId, components: Object.fromEntries([...referenced].filter((id) => clean[id]).sort().map((id) => [id, clean[id]])) };
}

const openApiPath = (path: string) => path.replace(/:([A-Za-z_]+)/g, '{$1}');

function operationId(def: RouteDef): string {
  const words = def.path.split('/').filter(Boolean).filter((w) => w !== 'api' && w !== 'v2').map((w) => (w.startsWith(':') ? `by-${w.slice(1)}` : w));
  const camel = [def.method.toLowerCase(), ...words].join('-').replace(/[-_]+([a-zA-Z0-9])/g, (_, c: string) => c.toUpperCase());
  return camel;
}

/** Routes that belong in the API document. */
export function documentedRoutes(routes: readonly RouteDef[]): RouteDef[] {
  return routes.filter((r) => !r.hidden && !(r.module && COMPAT_MODULES.test(r.module)));
}

/**
 * The OpenAPI 3.1 document for the routes this server declares. Paths, methods, sign-in,
 * parameters and bodies come from the route definitions themselves, so the document cannot
 * list a route that does not exist or miss one that does; answer shapes come from each
 * route's `response` schema, which the tests check against real answers.
 */
export function openApiDocument(routes: readonly RouteDef[], info: OpenApiInfo): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const tags = new Set<string>();
  const documented = documentedRoutes(routes).sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  const answers = answerSchemas(documented.flatMap((d) => (d.response && !d.produces ? [{ id: `${operationId(d)}Response`, schema: d.response }] : [])), info.shared ?? {});
  for (const def of documented) {
    const tag = TAGS[def.module ?? ''] ?? (def.module ? def.module[0]?.toUpperCase() + def.module.slice(1) : 'Other');
    tags.add(tag);
    const parameters: Record<string, unknown>[] = [];
    for (const name of def.path.match(/:([A-Za-z_]+)/g) ?? []) parameters.push({ name: name.slice(1), in: 'path', required: true, schema: { type: 'string' } });
    if (def.query) {
      const q = jsonSchema(def.query, 'input') as { properties?: Record<string, Record<string, unknown>>; required?: string[] };
      for (const [name, schema] of Object.entries(q.properties ?? {})) {
        const { description, ...rest } = schema;
        parameters.push({ name, in: 'query', required: (q.required ?? []).includes(name), ...(description ? { description } : {}), schema: rest });
      }
    }
    if (def.method === 'POST') {
      parameters.push({
        name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', maxLength: 200 },
        description: 'Retrying with the same key (and body) within 24 hours returns the first answer instead of doing it again.',
      });
    }
    const status = def.status ?? 200;
    const success: Record<string, unknown> = { description: def.summary ?? 'Done.' };
    if (def.produces) success.content = { [def.produces]: { schema: def.produces.startsWith('text/') ? { type: 'string' } : { type: 'string', contentMediaType: def.produces } } };
    else if (def.response) success.content = { 'application/json': { schema: answers.byId.get(`${operationId(def)}Response`) } };
    const responses: Record<string, unknown> = { [String(status)]: success };
    const errors = new Set<number>(def.errors ?? []);
    if (def.body || def.query) errors.add(400);
    if (def.scope) {
      errors.add(401);
      errors.add(403);
      errors.add(503);
    }
    if (def.session) errors.add(404);
    for (const code of [...errors].sort()) responses[String(code)] = { ...PROBLEM, description: ERROR_TEXT[code] ?? 'Error.' };

    const who = def.public ? `Public: ${def.public}.` : def.scope === 'authenticated' ? 'Any signed-in caller.' : `Requires \`${def.scope}\`${def.orScope ? ` or \`${def.orScope}\`` : ''}${def.session ? ' and the session must be the caller\'s (or `sessions:all`)' : ''}.`;
    const op: Record<string, unknown> = {
      operationId: operationId(def),
      summary: def.summary ?? `${def.method} ${openApiPath(def.path)}`,
      description: [def.description, who].filter(Boolean).join('\n\n'),
      tags: [tag],
      ...(def.public ? { security: [] } : { 'x-required-scope': def.scope }),
      ...(parameters.length ? { parameters } : {}),
      ...(def.body ? { requestBody: { required: true, content: { 'application/json': { schema: jsonSchema(def.body, 'input') } } } } : {}),
      ...(def.consumes ? { requestBody: { required: true, content: { [def.consumes]: { schema: { type: 'string', contentMediaType: def.consumes } } } } } : {}),
      responses,
    };
    (paths[openApiPath(def.path)] ??= {})[def.method.toLowerCase()] = op;
  }
  return {
    openapi: '3.1.0',
    info: { title: info.title ?? 'OneAgento API', version: info.version, ...(info.description ? { description: info.description } : {}) },
    servers: [{ url: 'http://127.0.0.1:14014', description: 'Default local address' }],
    security: [{ bearer: [] }],
    tags: [...tags].sort().map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', description: 'Admin token, API key (`ak_…`), device token (`dvt_…`), visitor token (`vt_…`) or a JWT, depending on `auth.authenticators`.' },
      },
      schemas: {
        ...answers.components,
        Problem: {
          type: 'object',
          description: 'RFC 9457 problem document.',
          required: ['type', 'title', 'status'],
          properties: {
            type: { type: 'string' }, title: { type: 'string' }, status: { type: 'integer' }, detail: { type: 'string' }, code: { type: 'string' },
            errors: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, message: { type: 'string' } } } },
          },
        },
      },
      responses: {
        Problem: { description: 'Error.', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } } },
      },
    },
  };
}
