import { z } from 'zod';
import { meta } from '@oneagento/config';
import type { ConfigService, SchemaRegistry } from '@oneagento/config';
import { registryKind } from '@oneagento/kernel';
import type { Diagnostics, Logger, Registry } from '@oneagento/kernel';
import { isLoopback, isLoopbackName } from './loopback.ts';
import { mixedAlgorithms } from './jwt-algorithms.ts';
import { chainOf, normaliseScopes, rolesOf } from './config.ts';

export interface PostureFinding {
  /** Stable name; `security.accept_risks` lists codes the operator has accepted. */
  code: string;
  level: 'warning' | 'error';
  /** The surface an error keeps from starting. Default `http`. */
  surface?: string;
  message: string;
  fix: string;
  /**
   * What the system does about it: `refuse` — an error keeps its surface from
   * acting until it is fixed or accepted; `report` — shown, nothing stops. Filled in by `check`.
   */
  action?: 'refuse' | 'report';
}

export interface PostureContext {
  config: ConfigService;
  adminTokenSet: boolean;
  /** The server listens on more than this machine. */
  exposed: boolean;
}

export type PostureRule = (ctx: PostureContext) => PostureFinding[];

/** Extension point: any plugin (channels, network, MCP) adds rules for the risks it introduces. */
export const POSTURE_RULES = registryKind<PostureRule>('posture-rule');

export function registerSecuritySchema(registry: SchemaRegistry): void {
  registry.section(
    'security',
    z
      .object({
        accept_risks: z.array(z.string()).default([]).meta(meta({ description: 'Posture error codes this deployment has decided to live with.' })),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'none', security: true })),
    'auth',
  );
}

export function isExposed(host: string): boolean {
  return !(host === '' || host === 'localhost' || isLoopback(host));
}

const PRIVILEGED = ['*', 'config:', 'secrets:', 'logs:', 'auth:', 'sessions:all', 'plugins:', 'network:', 'pairing:'];

/** Roles anyone can obtain: anonymous visitors, or a chat channel open to everybody. */
export function openRoles(config: ConfigService): string[] {
  const out = new Set<string>();
  for (const e of chainOf(config)) {
    if ((e.type === 'visitor' || e.type === 'anonymous') && e.role) out.add(e.role);
    // Anybody in the world can make an account at Google or GitHub.
    if (e.type === 'login' && e.role && e.who === 'anyone') out.add(e.role);
    if (e.type === 'channel_allowlist' && e.role && Array.isArray(e.ids) && e.ids.map(String).includes('all')) out.add(e.role);
  }
  return [...out];
}

/**
 * Roles callers can be given: by an authenticator, its role map or admin role, or an
 * agent-to-agent surface that is on. (Reads the a2a/p2p sections by path; absent means off.)
 */
export function callerRoles(config: ConfigService): string[] {
  const out = new Set<string>();
  for (const e of chainOf(config)) {
    if (e.role) out.add(e.role);
    if (typeof e.admin_role === 'string' && e.admin_role) out.add(e.admin_role);
    if (e.role_map && typeof e.role_map === 'object') for (const v of Object.values(e.role_map as Record<string, unknown>)) if (typeof v === 'string' && v) out.add(v);
  }
  if (config.get('a2a.server.enabled') === true) out.add(String(config.get('a2a.server.role') ?? 'a2a_agent'));
  if (config.get('network.p2p.enabled') === true) out.add(String(config.get('network.p2p.role') ?? 'p2p_peer'));
  return [...out];
}

/** RFC 8725 checks for each `jwt` authenticator (spec 12 SEC-V24), and one user id for one person across all outside sign-ins. */
function jwtRules(config: ConfigService): PostureFinding[] {
  const findings: PostureFinding[] = [];
  const prefixes = new Map<string, number>();
  chainOf(config).forEach((e, i) => {
    if (e.type !== 'jwt' && e.type !== 'ask_url') return;
    const where = `auth.authenticators[${i}]`;
    const prefix = typeof e.user_prefix === 'string' ? e.user_prefix : e.type === 'jwt' ? 'jwt-' : 'ext-';
    const earlier = prefixes.get(prefix);
    if (earlier !== undefined) {
      findings.push({ code: `jwt_shared_user_prefix:${i}`, level: 'error', message: `${where} and auth.authenticators[${earlier}] both name users '${prefix}<subject>', so the same subject at two identity providers would be one user, with one set of conversations`, fix: `give each of them its own user_prefix (for example 'idp-a-')` });
    } else prefixes.set(prefix, i);
    if (e.type !== 'jwt') return;
    const algorithms = Array.isArray(e.algorithms) ? e.algorithms.map(String) : [];
    if (mixedAlgorithms(algorithms)) {
      findings.push({ code: `jwt_mixed_algorithms:${i}`, level: 'error', message: `${where} accepts both shared-secret (HS*) and public-key algorithms, so a public key could be used as a shared secret; it accepts no tokens until this is fixed`, fix: `list algorithms of one family in ${where}.algorithms, or remove it to use the default` });
    }
    if (typeof e.issuer !== 'string' || !e.issuer) findings.push({ code: `jwt_no_issuer:${i}`, level: 'warning', message: `${where} does not check who issued a token (no issuer), so a token from any issuer that shares its keys is accepted`, fix: `set ${where}.issuer` });
    if (typeof e.audience !== 'string' || !e.audience) findings.push({ code: `jwt_no_audience:${i}`, level: 'warning', message: `${where} does not check who a token is for (no audience), so tokens the identity provider issued for other applications are accepted`, fix: `set ${where}.audience` });
  });
  for (const [id, p] of Object.entries(config.get<Record<string, { user_prefix?: string }> | undefined>('auth.providers') ?? {})) {
    const prefix = p.user_prefix ?? `${id}-`;
    if (prefixes.has(prefix)) findings.push({ code: `login_shared_user_prefix:${id}`, level: 'error', message: `auth.providers.${id} names users '${prefix}<id>', and so does another way to sign in, so two people could be one user, with one set of conversations`, fix: `give auth.providers.${id} its own user_prefix` });
    else prefixes.set(prefix, -1);
  }
  return findings;
}

/** `type: login` entries that let nobody in, or name what does not exist. */
function loginRules(config: ConfigService): PostureFinding[] {
  const findings: PostureFinding[] = [];
  const providers = config.get<Record<string, unknown> | undefined>('auth.providers') ?? {};
  chainOf(config).forEach((e, i) => {
    if (e.type !== 'login') return;
    const where = `auth.authenticators[${i}]`;
    if (e.who === undefined) findings.push({ code: `login_without_who:${i}`, level: 'warning', message: `${where} does not say who may sign in, so it lets nobody in: anybody can have an account at Google or GitHub`, fix: `set ${where}.who to anyone, or to { domains: [example.com] }, { emails: […] } or { claims: … }` });
    const missing = (Array.isArray(e.providers) ? e.providers.map(String) : []).filter((p) => !Object.hasOwn(providers, p));
    if (missing.length || !Object.keys(providers).length) findings.push({ code: `login_unknown_provider:${i}`, level: 'warning', message: missing.length ? `${where} names ${missing.map((m) => `'${m}'`).join(', ')}, which auth.providers does not have` : `${where} has nobody to sign in with: auth.providers is empty`, fix: 'add the provider under auth.providers' });
  });
  return findings;
}

export const coreRules: PostureRule = ({ config, adminTokenSet, exposed }) => {
  const findings: PostureFinding[] = [];
  const chain = chainOf(config);
  const roles = rolesOf(config);
  const agents = new Set(['assistant', ...((config.get<{ id: string }[] | undefined>('agents.catalog') ?? []).map((a) => a.id))]);

  if (exposed && !adminTokenSet) {
    findings.push({ code: 'exposed_without_admin_token', level: 'error', message: 'the server is reachable from the network but has no admin token', fix: 'set identity.admin_token, or bind server.host to 127.0.0.1' });
  }
  if (exposed && chain.some((e) => e.type === 'local')) {
    findings.push({
      code: 'local_trust_while_exposed', level: 'warning',
      message: 'requests from this machine are trusted as the owner while the server is reachable from the network; a proxy or tunnel on this machine would make outside requests look local',
      fix: "remove the 'local' authenticator from auth.authenticators, or bind server.host to 127.0.0.1",
    });
  }
  const gateway = chain.findIndex((e) => e.type === 'jwt' && typeof e.header === 'string' && e.header.toLowerCase() !== 'authorization');
  if (gateway >= 0 && chain.some((e) => e.type === 'local')) {
    findings.push({
      code: 'local_trust_behind_gateway', level: 'warning',
      message: `auth.authenticators[${gateway}] takes the user from a gateway in front, and requests from this machine without a token are trusted as the owner; a gateway on this machine that forgets the header would make its callers the owner`,
      fix: "remove the 'local' authenticator from auth.authenticators",
    });
  }
  // Shown at start and in /health for as long as it is on (SEC-V05).
  if (config.get<boolean | undefined>('llm.debug_capture') === true) {
    findings.push({ code: 'debug_capture_on', level: 'warning', message: 'model request capture is on: every request, with conversation content, is written to logs/llm', fix: 'set llm.debug_capture to false when you are done debugging' });
  }
  if (config.get<string[]>('server.cors_allow_origins').includes('*')) {
    findings.push({ code: 'cors_wildcard', level: 'warning', message: 'any website may call this API from a browser', fix: 'list the exact origins in server.cors_allow_origins' });
  }
  const address = URL.parse(config.get<string>('server.public_url'));
  if (address?.protocol === 'http:' && !isLoopbackName(address.host)) {
    findings.push({ code: 'public_url_without_https', level: 'warning', message: `server.public_url (${address.origin}) is not https, so sign-ins and links that go through it can be read on the way`, fix: 'put a proxy or tunnel with https in front and set server.public_url to its address' });
  }
  for (const [name, role] of Object.entries(roles)) {
    if (role.agent && !agents.has(role.agent)) {
      findings.push({ code: `role_agent_missing:${name}`, level: 'warning', message: `role '${name}' is limited to agent '${role.agent}', which is not defined; its callers are refused`, fix: `define agent '${role.agent}' under agents.catalog, or change auth.roles.${name}.agent` });
    }
  }
  for (const name of openRoles(config)) {
    const role = roles[name];
    if (!role) continue; // an undefined role grants nothing
    const scopes = normaliseScopes(role.scopes);
    if (!role.agent) {
      findings.push({ code: `open_role_unrestricted:${name}`, level: 'error', message: `anyone can get role '${name}', and it is not limited to one agent, so they get the default agent with all its tools`, fix: `set auth.roles.${name}.agent to a restricted agent (for example one with tools: {modes: [r]})` });
    }
    if (scopes.some((s) => PRIVILEGED.some((p) => s === p || s.startsWith(p)))) {
      findings.push({ code: `open_role_privileged:${name}`, level: 'error', message: `anyone can get role '${name}', and it carries administrative permissions`, fix: `reduce auth.roles.${name}.scopes to chat and sessions:own` });
    }
    if (role.rate_per_minute <= 0) {
      findings.push({ code: `open_role_unlimited:${name}`, level: 'warning', message: `anyone can get role '${name}', and it has no message limit`, fix: `set auth.roles.${name}.rate_per_minute` });
    }
    if (role.tokens_per_day <= 0) {
      findings.push({ code: `open_role_no_budget:${name}`, level: 'warning' as const, message: `anyone can get role '${name}', and it has no daily token allowance, so model costs are unbounded`, fix: `set auth.roles.${name}.tokens_per_day` });
    }
    if (role.trust === 'trusted') {
      findings.push({ code: `open_role_trusted:${name}`, level: 'error', message: `anyone can get role '${name}', and its input is marked trusted`, fix: `remove auth.roles.${name}.trust` });
    }
  }

  // Spec 12 SEC-V25: risks that only show when settings meet roles.
  const others = callerRoles(config).filter((n) => roles[n] && !normaliseScopes(roles[n].scopes).includes('*'));
  if (config.get('llm.debug_capture') === true && others.length) {
    findings.push({
      code: 'debug_capture_other_callers', level: 'warning',
      message: `llm.debug_capture writes every model request to logs/llm, including the conversations of callers with role ${others.map((n) => `'${n}'`).join(', ')}`,
      fix: 'switch llm.debug_capture off once you have what you need',
    });
  }
  if (config.get('skills.self_config_enabled') === true) {
    for (const name of others) {
      if (roles[name]?.agent) continue;
      findings.push({
        code: `self_config_unpinned:${name}`, level: 'warning',
        message: `the agent may change its own settings (skills.self_config_enabled), and callers with role '${name}' talk to it without being limited to one agent, so they can ask it to`,
        fix: `set auth.roles.${name}.agent to an agent without self-config tools, or switch skills.self_config_enabled off`,
      });
    }
  }
  findings.push(...jwtRules(config), ...loginRules(config));
  return findings;
};

export interface PostureDeps {
  config: ConfigService;
  rules: Registry<PostureRule>;
  diagnostics: Diagnostics;
  logger: Logger;
  adminTokenSet: () => boolean;
}

/**
 * Looks at the configuration as a whole for dangerous combinations. Findings are shown in
 * diagnostics. An error keeps the affected surface from starting when the instance is a
 * server or reachable from the network — the one place where configuration can stop
 * something — unless the operator lists the code in `security.accept_risks`.
 */
export class PostureService {
  private readonly deps: PostureDeps;
  private shown = new Set<string>();

  constructor(deps: PostureDeps) {
    this.deps = deps;
  }

  exposed(): boolean {
    return isExposed(String(this.deps.config.get('server.host')));
  }

  check(): PostureFinding[] {
    const ctx: PostureContext = { config: this.deps.config, adminTokenSet: this.deps.adminTokenSet(), exposed: this.exposed() };
    const findings: PostureFinding[] = [];
    for (const { name, value } of this.deps.rules.entries()) {
      try {
        for (const f of value(ctx)) findings.push({ ...f, action: f.action ?? (f.level === 'error' ? 'refuse' : 'report') });
      } catch (err) {
        // A broken rule must not hide the others or stop startup.
        this.deps.logger.warn(`posture rule '${name}' failed`, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    return findings;
  }

  accepted(): string[] {
    return this.deps.config.get<string[]>('security.accept_risks');
  }

  /** Publishes findings as `security:<code>` components, logs each new one once, clears those that are gone. */
  report(): PostureFinding[] {
    const findings = this.check();
    const accepted = new Set(this.accepted());
    const now = new Set<string>();
    for (const f of findings) {
      const component = `security:${f.code}`;
      now.add(component);
      const waived = accepted.has(f.code);
      this.deps.diagnostics.for(component).degraded(`${f.message}${waived ? ' (accepted in security.accept_risks)' : ''}`, { fix: { kind: 'config', hint: f.fix } });
      if (!this.shown.has(component)) this.deps.logger[f.level === 'error' && !waived ? 'error' : 'warn'](`security: ${f.message}`, { code: f.code, fix: f.fix });
    }
    for (const gone of this.shown) if (!now.has(gone)) this.deps.diagnostics.clear(gone);
    this.shown = now;
    return findings;
  }

  /**
   * Errors that keep `surface` from starting (or, for a2a, from acting without the operator):
   * the one check every surface makes. Only the HTTP listener is spared on a desktop
   * that listens locally; chat bots and agent-to-agent surfaces reach the outside whatever
   * `server.host` says.
   */
  blocking(surface: string, mode: 'desktop' | 'server' = 'server'): PostureFinding[] {
    if (surface === 'http' && mode === 'desktop' && !this.exposed()) return [];
    return blockingFindings(this.check(), surface, this.accepted());
  }
}

/** Errors for `surface` the operator has not accepted in `security.accept_risks`. */
export function blockingFindings(findings: readonly PostureFinding[], surface: string, accepted: readonly string[]): PostureFinding[] {
  const ok = new Set(accepted);
  return findings.filter((f) => f.level === 'error' && (f.surface ?? 'http') === surface && !ok.has(f.code));
}

export class PostureError extends Error {
  readonly findings: PostureFinding[];
  constructor(surface: string, findings: PostureFinding[]) {
    super(`${surface} was not started because of ${findings.length} security problem(s): ${findings.map((f) => `${f.message} [${f.code}]`).join('; ')}`);
    this.name = 'PostureError';
    this.findings = findings;
  }
}
