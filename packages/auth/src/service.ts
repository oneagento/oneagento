import { Principal, UNTRUSTED_BY_DEFAULT } from '@oneagento/contracts';
import type { ConfigService } from '@oneagento/config';
import { MemoryRateLimiter, describeError } from '@oneagento/kernel';
import type { Logger, RateLimiter, Registry } from '@oneagento/kernel';
import { chainOf, normaliseScopes, rolesOf } from './config.ts';
import { SignInUnavailable, isRefused, isSignInUnavailable, presentsCredential } from './types.ts';
import type { AuthContext, AuthenticatorFactory, AuthServices, Identity, Refused } from './types.ts';

export interface AuthServiceDeps {
  config: ConfigService;
  authenticators: Registry<AuthenticatorFactory>;
  services: AuthServices;
  logger: Logger;
  /** Called when a caller presented a credential that nothing accepted. */
  onRejected?: (ctx: AuthContext) => void;
  /** Per-minute limits (messages, HTTP requests, pairing attempts). Default: in this process's memory. */
  limiter?: RateLimiter;
}

/**
 * Turns a credential into a Principal. The chain and the roles are read from live config on
 * every call, so edits and token rotation apply to the next request.
 */
export class AuthService {
  private readonly deps: AuthServiceDeps;
  private readonly warned = new Map<string, number>();
  readonly limiter: RateLimiter;

  constructor(deps: AuthServiceDeps) {
    this.deps = deps;
    this.limiter = deps.limiter ?? new MemoryRateLimiter();
  }

  /** Says the same thing at most once a minute: every request of every caller comes through here. */
  private warn(message: string, fields?: Record<string, unknown>): void {
    const now = this.deps.services.clock.now();
    const key = message + JSON.stringify(fields ?? {});
    if (now - (this.warned.get(key) ?? -Infinity) < 60_000) return;
    if (this.warned.size >= 200) this.warned.clear();
    this.warned.set(key, now);
    this.deps.logger.warn(message, fields);
  }

  /**
   * Who the caller is; undefined when nothing knows them. Throws `SignInUnavailable` when they presented
   * a credential and a type that might know it could not tell.
   */
  async authenticate(ctx: AuthContext): Promise<Principal | undefined> {
    const chain = chainOf(this.deps.config);
    const presented = presentsCredential(ctx);
    let refused = false;
    let unsure: SignInUnavailable | undefined;
    // Being on the right computer says nothing about a credential that was presented, so `local` is asked last,
    // wherever it stands in the list, and only about callers who presented none.
    for (const entry of [...chain.filter((e) => e.type !== 'local'), ...chain.filter((e) => e.type === 'local')]) {
      if (entry.type === 'local' && (presented || refused || unsure)) break;
      const factory = this.deps.authenticators.get(entry.type);
      if (!factory) {
        this.warn(`auth.authenticators names an unknown type '${entry.type}'; it is skipped`);
        continue;
      }
      let identity: Identity | Refused | undefined;
      try {
        const { type: _type, role: _role, ...options } = entry;
        identity = await factory(options, this.deps.services).authenticate(ctx);
      } catch (err) {
        // One faulty authenticator must never lock everyone out: the others are still asked.
        this.warn(`authenticator '${entry.type}' failed and was skipped`, { error: describeError(err) });
        if (isSignInUnavailable(err)) unsure ??= err;
        else if (presented) unsure ??= new SignInUnavailable('the sign-in could not be checked');
        continue;
      }
      if (isRefused(identity)) {
        refused = true;
        if (identity.hint) this.warn(`authenticator '${entry.type}' refused a caller`, { why: identity.hint });
        continue;
      }
      if (identity) return this.principalFor(identity, entry.role);
    }
    if (unsure) throw unsure;
    if (presented || refused) this.deps.onRejected?.(ctx);
    return undefined;
  }

  /**
   * Whether the credential behind a principal id still stands, for things that outlive the request (a
   * browser that gets pushes). Only paired devices, API keys and sign-ins can be taken back one by one.
   */
  async stillAccepted(principalId: string): Promise<boolean> {
    const kind = principalId.split(':')[0];
    const id = kind === 'login' ? principalId.slice('login:'.length) : (principalId.split(':')[1] ?? '');
    if (kind === 'device') return (await this.deps.services.pairing()?.active(id)) ?? false;
    if (kind === 'login') return (await this.deps.services.logins()?.signedIn(id)) ?? true;
    if (kind === 'apikey') return (await this.deps.services.apiKeys()?.active(id)) ?? false;
    return true;
  }

  /** Applies the role's policy. A role that is not defined grants nothing. */
  principalFor(identity: Identity, entryRole = ''): Principal {
    const role = identity.role || entryRole;
    const policy = rolesOf(this.deps.config)[role];
    const defaultUser = this.deps.config.get<string>('identity.default_user_id') || 'owner';
    return Principal.parse({
      id: identity.id,
      kind: identity.kind,
      userId: identity.userId || defaultUser,
      role,
      scopes: normaliseScopes(policy?.scopes ?? []),
      trust: policy?.trust ?? identity.trust ?? (UNTRUSTED_BY_DEFAULT.has(identity.kind) ? 'untrusted' : 'trusted'),
      agentPin: policy?.agent || undefined,
      memoryMode: policy ? policy.memory : 'none',
      limits: {
        ...(policy && policy.rate_per_minute > 0 ? { messagesPerMin: policy.rate_per_minute } : {}),
        ...(policy && policy.tokens_per_day > 0 ? { tokensPerDay: policy.tokens_per_day } : {}),
      },
      attributes: identity.attributes ?? {},
    });
  }

  /** The person at the keyboard of the machine the agent runs on (terminal chat, one-shot tasks). */
  console(): Principal {
    return this.principalFor({ kind: 'local', id: 'local' }, 'operator');
  }

  /** The engine acting for a user with that user's role (scheduled jobs, triggers), never with more. */
  system(userId: string, role: string): Principal {
    return this.principalFor({ kind: 'system', id: 'system', userId }, role);
  }

  /** Counts one message against the caller's per-minute limit. False = over the limit. */
  allowMessage(principal: Pick<Principal, 'id' | 'role' | 'limits'>): Promise<boolean> {
    return this.limiter.allow(`${principal.role}:${principal.id}`, principal.limits.messagesPerMin ?? 0, this.deps.services.clock.now());
  }
}
