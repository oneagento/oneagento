import { LIVE_CONNECTIONS } from '../live.ts';
import { z } from 'zod';
import { API_KEYS, AUTH, AUTH_SERVICES, chainOf, mintVisitorToken, normaliseScopes, rolesOf } from '@oneagento/auth';
import { CONFIG, REDACTOR, SECRETS, secretName } from '@oneagento/config';
import type { ConfigService } from '@oneagento/config';
import { hasScope } from '@oneagento/contracts';
import type { ServiceContainer } from '@oneagento/kernel';
import { SECURITY_EVENTS } from '@oneagento/store';
import { decodeCursor, page } from '../cursor.ts';
import { RESTART } from '../restart.ts';
import { HttpProblem, notFound } from '../http.ts';
import type { RouteModule } from '../http.ts';
import { ApiKey, ConfigIssue, ConfigView, Cursor, Explanation, NextCursor, PatchResult, SecurityEvent, VisitorToken } from '../schemas.ts';

const SECRET_KEY = /(api_?key|token|secret|password)$/i;

/** Hides literal values under secret-looking keys. `${secret:NAME}` references are names, not values, and stay. */
export function hideSecrets(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((v) => hideSecrets(v));
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideSecrets(v, k)]));
  if (typeof value === 'string' && SECRET_KEY.test(key) && value !== '' && !secretName(value)) return '***';
  return value;
}

const sectionOf = (path: string) => /^[^.[]+/.exec(path)?.[0] ?? path;

/** Reads the files again; `refused` when they cannot be read and everything stays as it was. */
export function reloadConfig(config: ConfigService): { changed: string[]; pendingRestart: string[]; refused?: HttpProblem } {
  const { refused, ...done } = config.reload();
  if (!refused.length) return done;
  const why = refused.map((i) => `${i.message}${i.source ? ` (${i.source}${i.line ? `:${i.line}` : ''})` : ''}`).join('; ');
  return { ...done, refused: new HttpProblem(422, 'Unprocessable Content', `${why}. Nothing was changed; the settings from before stay in use.`, { code: 'config_unreadable' }) };
}

export const adminRoutes: RouteModule = (router, services) => {
  const config = () => services.get(CONFIG);
  const audit = (kind: string, detail: Record<string, unknown>, principalId: string) => {
    services.tryGet(SECURITY_EVENTS)?.append(kind, detail, principalId).catch(() => undefined);
  };

  // --- restart ---
  router.add({
    method: 'POST', path: '/api/v2/system/restart', scope: 'config:write', status: 202, errors: [409],
    summary: 'Stop cleanly so the supervisor starts the agent again; needs full access and `server.restart: exit`', response: z.object({ status: z.literal('restarting') }),
    handler: ({ principal, reply }) => {
      if (!hasScope(principal, '*')) throw new HttpProblem(403, 'Forbidden', 'only an operator with full access may restart the agent', { code: 'forbidden' });
      if (config().get<string>('server.restart') !== 'exit') throw new HttpProblem(409, 'Conflict', 'restarting over the API is off; set server.restart: exit when a supervisor (Docker, systemd, launchd) starts the agent again', { code: 'restart_disabled' });
      const restart = services.tryGet(RESTART);
      if (!restart?.armed) throw new HttpProblem(409, 'Conflict', 'this agent was not started with `agento run`, so nothing would start it again', { code: 'restart_disabled' });
      audit('system.restart', {}, principal.id);
      // The answer goes out first.
      reply.raw.once('finish', () => restart.request());
      return { status: 'restarting' as const };
    },
  });

  // --- configuration ---
  router.add({
    method: 'GET', path: '/api/v2/config', scope: 'config:read', summary: 'Effective configuration', response: ConfigView,
    handler: () => {
      const c = config();
      return { version: c.snapshot().version, values: hideSecrets(c.snapshot().values), profiles: c.profiles(), locks: c.locks(), issues: c.issues() };
    },
  });
  router.add({
    method: 'GET', path: '/api/v2/config/explain', scope: 'config:read', query: z.object({ path: z.string().min(1) }),
    summary: 'One setting: value, where it comes from, who may change it, what a change needs', response: Explanation,
    handler: ({ query }) => {
      const e = config().explain(query.path);
      if (!e.known) throw notFound(`unknown setting '${query.path}'`);
      return e;
    },
  });
  router.add({
    method: 'PATCH', path: '/api/v2/config', scope: 'config:read',
    summary: 'Change settings at runtime', response: PatchResult,
    description: 'Each change needs `config:write` for its section (`config:write:<section>`). Every change is accepted or rejected on its own; literal values of secret keys are moved to the secret store.',
    body: z.object({ ops: z.array(z.object({ path: z.string().min(1).max(300), value: z.unknown().optional(), unset: z.boolean().optional(), reason: z.string().max(500).optional() })).min(1).max(100) }),
    handler: ({ principal, body }) => {
      const denied = body.ops.filter((op) => !hasScope(principal, `config:write:${sectionOf(op.path)}`));
      if (denied.length) throw new HttpProblem(403, 'Forbidden', `this credential may not change: ${denied.map((d) => d.path).join(', ')}`, { code: 'forbidden' });
      const result = config().patch(body.ops.map((op) => ({ path: op.path, value: op.unset ? undefined : op.value, reason: op.reason })), { kind: 'operator', id: principal.id, via: 'api' });
      audit('config.patch', { applied: result.applied.map((a) => a.path), rejected: result.rejected }, principal.id);
      return result;
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/config/reset', scope: 'config:write', body: z.object({ paths: z.array(z.string().max(300)).max(500).optional() }),
    summary: 'Remove runtime changes, restoring agento.yaml', status: 204,
    handler: ({ principal, body }) => {
      config().reset(body.paths);
      audit('config.reset', { paths: body.paths ?? 'all' }, principal.id);
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/config/reload', scope: 'config:write', summary: 'Re-read agento.yaml and profiles', errors: [422],
    description: 'A file that cannot be read (a typo in the YAML, or gone) changes nothing: 422 with `config_unreadable`, and the settings from before stay in use.',
    response: z.object({
      version: z.number().int(), issues: z.array(ConfigIssue),
      changed: z.array(z.string()).describe('Settings that are different now.'), pendingRestart: z.array(z.string()).describe('Settings that take effect after a restart.'),
    }),
    handler: ({ principal }) => {
      const { changed, pendingRestart, refused } = reloadConfig(config());
      audit('config.reload', { changed, pendingRestart }, principal.id);
      if (refused) throw refused;
      return { version: config().snapshot().version, issues: config().issues(), changed, pendingRestart };
    },
  });

  // --- secrets: names only, values are write-only ---
  router.add({
    method: 'GET', path: '/api/v2/secrets', scope: 'secrets:manage', summary: 'Names of stored secrets, and those the config needs but cannot find',
    response: z.object({ secrets: z.array(z.object({ name: z.string(), store: z.string() })), missing: z.array(z.object({ path: z.string(), name: z.string() })) }),
    handler: () => ({ secrets: services.get(SECRETS).names(), missing: services.get(SECRETS).missing(config().snapshot().values) }),
  });
  router.add({
    method: 'PUT', path: '/api/v2/secrets/:name', scope: 'secrets:manage', body: z.object({ value: z.string().min(1).max(65_536) }), summary: 'Store a secret (write-only)',
    response: z.object({ name: z.string(), reference: z.string().describe('Use this in the config: ${secret:NAME}.') }),
    handler: ({ principal, params, body }) => {
      const name = params.name ?? '';
      if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)) throw new HttpProblem(400, 'Bad Request', 'a secret name may contain letters, digits, _ . and -', { code: 'invalid' });
      services.tryGet(REDACTOR)?.add(body.value);
      const reference = services.get(SECRETS).store(name, body.value);
      audit('secret.set', { name }, principal.id);
      return { name, reference };
    },
  });
  router.add({
    method: 'DELETE', path: '/api/v2/secrets/:name', scope: 'secrets:manage', summary: 'Remove a stored secret', status: 204, errors: [404],
    handler: ({ principal, params }) => {
      if (!services.get(SECRETS).remove(params.name ?? '')) throw notFound('no stored secret with that name');
      audit('secret.removed', { name: params.name }, principal.id);
    },
  });

  // --- API keys and visitors ---
  router.add({
    method: 'GET', path: '/api/v2/auth/api-keys', scope: 'auth:manage', summary: 'API keys (never their tokens)', response: z.object({ keys: z.array(ApiKey) }),
    handler: async () => ({ keys: await services.get(API_KEYS).list() }),
  });
  router.add({
    method: 'POST', path: '/api/v2/auth/api-keys', scope: 'auth:manage', status: 201, errors: [400, 403],
    body: z.object({ name: z.string().max(100).default(''), role: z.string().min(1).max(100), origins: z.array(z.string().max(300)).max(50).default([]), trustedUser: z.boolean().default(false) }),
    summary: 'Create an API key; the token is shown once', response: ApiKey.extend({ token: z.string() }),
    handler: async ({ principal, body }) => {
      const role = rolesOf(config())[body.role];
      if (!role) throw new HttpProblem(400, 'Bad Request', `role '${body.role}' is not defined in auth.roles`, { code: 'invalid' });
      // A key never carries more than its maker holds (spec 11 D10): auth:manage alone must not mint an operator key.
      const beyond = normaliseScopes(role.scopes).filter((s) => !hasScope(principal, s));
      if (beyond.length) throw new HttpProblem(403, 'Forbidden', `role '${body.role}' has scopes you do not hold (${beyond.join(', ')}), so you may not make a key for it`, { code: 'forbidden' });
      // A trusted-user key may speak as any user it names, so only a full operator may make one.
      if (body.trustedUser && !hasScope(principal, '*')) throw new HttpProblem(403, 'Forbidden', 'only an operator with full access may make a key that names its own users', { code: 'forbidden' });
      const key = await services.get(API_KEYS).create(body);
      audit('api_key.created', { keyId: key.keyId, role: key.role }, principal.id);
      return key;
    },
  });
  router.add({
    method: 'DELETE', path: '/api/v2/auth/api-keys/:keyId', scope: 'auth:manage', summary: 'Revoke an API key', status: 204, errors: [404],
    handler: async ({ principal, params }) => {
      if (!(await services.get(API_KEYS).revoke(params.keyId ?? ''))) throw notFound('no active key with that id');
      audit('api_key.revoked', { keyId: params.keyId }, principal.id);
      await services.tryGet(LIVE_CONNECTIONS)?.recheck();
    },
  });
  router.add({
    method: 'POST', path: '/api/v2/auth/visitor', public: 'anonymous visitors get a token here; only when a visitor authenticator is configured, and rate-limited per address', summary: 'Get a visitor token', response: VisitorToken, errors: [404, 429, 503],
    handler: ({ clientHost }) => mintVisitor(services, clientHost),
  });

  router.add({
    method: 'GET', path: '/api/v2/security-events', scope: 'logs:read', query: z.object({ kind: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100), cursor: Cursor }),
    summary: 'Audit trail: sign-in failures, approvals, config changes, keys and devices', response: z.object({ events: z.array(SecurityEvent), nextCursor: NextCursor }),
    handler: async ({ query: { cursor, limit, kind } }) => {
      const beforeId = cursor ? Number(decodeCursor(cursor).id) : undefined;
      if (Number.isNaN(beforeId)) throw new HttpProblem(400, 'Bad Request', 'invalid cursor: it belongs to another list', { code: 'invalid' });
      const found = await services.get(SECURITY_EVENTS).list({ ...(kind ? { kind } : {}), limit: limit + 1, ...(beforeId !== undefined ? { beforeId } : {}) });
      const { rows, nextCursor } = page(found, limit, (e) => [e.ts, e.id]);
      return { events: rows, nextCursor };
    },
  });
};

/** Issues an anonymous visitor token; shared by the v2 route and its v1 alias. */
export async function mintVisitor(services: ServiceContainer, clientHost: string): Promise<{ token: string; visitorId: string; expiresAt: number }> {
  const config = () => services.get(CONFIG);
  const entry = chainOf(config()).find((e) => e.type === 'visitor' || e.type === 'anonymous');
  if (!entry) throw notFound('visitors are not enabled');
  const auth = services.get(AUTH);
  const authServices = services.get(AUTH_SERVICES);
  if (!(await auth.limiter.allow(`visitor-mint:${clientHost}`, 10, authServices.clock.now()))) throw new HttpProblem(429, 'Too Many Requests', 'too many visitor tokens requested; try again in a minute', { code: 'rate_limited', retryAfter: 60 });
  const secret = authServices.visitorSecret();
  if (!secret) throw new HttpProblem(503, 'Service Unavailable', 'visitor tokens cannot be signed: no secret store is writable', { code: 'unavailable' });
  const ttl = typeof entry.ttl_days === 'number' && entry.ttl_days > 0 ? entry.ttl_days : 30;
  const { token, visitorId, expiresAt } = mintVisitorToken(secret, ttl, authServices.clock.now());
  return { token, visitorId, expiresAt };
}
