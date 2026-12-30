import { Role } from '@a2a-js/sdk';
import { DefaultRequestHandler } from '@a2a-js/sdk/server';
import type { A2ARequestHandler, TaskStore } from '@a2a-js/sdk/server';
import { DatabaseTaskStore } from '@a2a-js/sdk/server/database';
import { CLOCK, CONFIG, SECRETS } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { POSTURE_RULES, postureBlocking, rolesOf } from '@oneagento/auth';
import type { PostureRule } from '@oneagento/auth';
import { ABILITIES, EVENT_BUS, MESSAGE_CHECKS, TOOLS } from '@oneagento/engine';
import { sharedLimiter, token } from '@oneagento/kernel';
import { IDENTITY } from '@oneagento/network';
import { HTTP_ROUTES, PUBLIC_ADDRESSES } from '@oneagento/server';
import { CREDENTIALS, DB } from '@oneagento/store';
import { RPC_PATH } from './card.ts';
import { A2aClientTools, a2aClientTools } from './client-tools.ts';
import { A2aClientStore } from './clients.ts';
import { baseUrl, clientSettings, registerA2aSchema, serverSettings } from './config.ts';
import { AgentoExecutor } from './executor.ts';
import { A2aOAuth } from './oauth.ts';
import { oauthRoutes } from './oauth-routes.ts';
import { a2aRoutes, currentCard } from './routes.ts';
import { A2A_CLIENTS, A2A_OAUTH } from './services.ts';
import { TokenSigner, tokenKeyPath } from './tokens.ts';

/** The A2A request handler: one per instance, so running tasks can be cancelled or followed. */
export const A2A_HANDLER = token<A2ARequestHandler>('a2a-handler');

/**
 * Tasks as the protocol library keeps them, which is before the agent sees them. While messages are
 * checked first (message_hooks), what callers wrote is left out: a refused message would stay here.
 */
export function withoutUnchecked(store: TaskStore, checked: () => boolean): TaskStore {
  return {
    save: (task, context) => store.save(checked() ? { ...task, history: (task.history ?? []).filter((m) => m.role !== Role.ROLE_USER) } : task, context),
    load: (id, context) => store.load(id, context),
    list: (params, context) => store.list(params, context),
  };
}

/** SEC-V25 (ADR 0018 §9): risks an A2A setup can add. auto_approve is an error (SEC-V03): not honoured unless accepted. */
export const a2aPosture: PostureRule = ({ config }) => {
  const s = serverSettings(config);
  if (!s.enabled) return [];
  const out: ReturnType<PostureRule> = [];
  if (s.auto_approve) {
    out.push({
      code: 'a2a_auto_approve', level: 'error', surface: 'a2a',
      message: 'a2a.server.auto_approve lets any agent that registers call this one, without asking you; registrations wait for approval until this risk is accepted',
      fix: 'set a2a.server.auto_approve: false and approve agents with `agento a2a connections approve <id>`, or list a2a_auto_approve in security.accept_risks',
    });
  }
  const role = rolesOf(config)[s.role];
  if (!role) {
    out.push({ code: 'a2a_role_missing', level: 'warning', message: `a2a.server.role '${s.role}' is not defined, so A2A callers can do nothing.`, fix: `define auth.roles.${s.role}, or set a2a.server.role: a2a_agent` });
  } else if (role.trust === 'trusted') {
    out.push({ code: 'a2a_role_trusted', level: 'warning', message: `A2A callers (role '${s.role}') run trusted turns: other agents get the tools your own sessions get.`, fix: `remove trust: trusted from auth.roles.${s.role}` });
  }
  return out;
};

/** Other agents call this one over A2A (spec 14 §4.3, ADR 0018). */
export function a2aFeature(options: { version: string; baseDir: string }): Feature {
  return {
    name: 'a2a',
    schema: registerA2aSchema,
    plugin: {
      name: 'a2a',
      setup(ctx) {
        const s = ctx.services;
        s.provide(A2A_HANDLER, (c) =>
          // Tasks are stored with the caller as owner (a2a_tasks, migration 0021).
          new DefaultRequestHandler(currentCard(c, options.version), withoutUnchecked(new DatabaseTaskStore(c.get(DB) as never, { tableName: 'a2a_tasks' }), () => c.get(MESSAGE_CHECKS).checks('before_store')), new AgentoExecutor(c, ctx.logger)),
        );
        s.provide(A2A_CLIENTS, (c) => new A2aClientStore(c.get(DB), () => c.get(CLOCK).now(), () => c.tryGet(CREDENTIALS)));
        // The token key is made the first time a token is minted or checked.
        let signer: TokenSigner | undefined;
        const keyPath = tokenKeyPath(options.baseDir);
        s.provide(A2A_OAUTH, (c) => new A2aOAuth({
          config: c.get(CONFIG), identity: () => c.get(IDENTITY), store: c.get(A2A_CLIENTS), signer: () => (signer ??= TokenSigner.fromFile(keyPath)), logger: ctx.logger, now: () => c.get(CLOCK).now(),
          limiter: sharedLimiter(c), blocking: () => postureBlocking(c, 'a2a', { rule: a2aPosture }),
        }));
        // A connect-back still running finishes (each request has its own 10 s limit).
        ctx.onStop(async () => {
          if (s.has(A2A_OAUTH)) await Promise.allSettled([...s.get(A2A_OAUTH).background]);
        });
        ctx.register(POSTURE_RULES, 'a2a', a2aPosture);
        ctx.register(ABILITIES, 'a2a', {
          title: 'Other agents over the network (A2A)', about: 'you ask agents of other people or teams for something, and they can ask you.',
          state: () => {
            const [client, server] = [clientSettings(s.get(CONFIG)).enabled, serverSettings(s.get(CONFIG)).enabled];
            return { on: client || server, ...(client !== server ? { detail: client ? 'You can ask others; they cannot ask you (a2a.server.enabled is false).' : 'Others can ask you; you cannot ask them (a2a.client.enabled is false).' } : {}) };
          },
          setup: 'a2a.client.enabled: true to ask others, a2a.server.enabled: true to be asked; the guide "Connect agents to each other" has the steps.',
        });
        ctx.register(HTTP_ROUTES, 'a2a', a2aRoutes(() => s.get(A2A_HANDLER), options.version));
        ctx.register(HTTP_ROUTES, 'a2a-oauth', oauthRoutes());
        // Other agents reach the card and /a2a at this address, through a tunnel or proxy.
        ctx.register(PUBLIC_ADDRESSES, 'a2a', () => (serverSettings(s.get(CONFIG)).enabled ? baseUrl(s.get(CONFIG)) : ''));
        const report = () => {
          const config = s.get(CONFIG);
          if (serverSettings(config).enabled) ctx.diagnostics.ok(`serving A2A at ${baseUrl(config)}${RPC_PATH}`);
          else ctx.diagnostics.disabled('off (a2a.server.enabled)');
        };
        ctx.onStart(report);
        ctx.onCheck(report);
        ctx.onStart(() => void s.get(CONFIG).subscribe('a2a', report));

        // NET-301: the client tools, while a2a.client.enabled (live).
        ctx.onStart(() => {
          const registry = s.tryGet(TOOLS);
          if (!registry) return;
          const client = new A2aClientTools({
            config: s.get(CONFIG), secrets: () => s.get(SECRETS), store: () => s.get(A2A_CLIENTS), oauth: () => s.get(A2A_OAUTH), logger: ctx.logger, now: () => s.get(CLOCK).now(),
          });
          let on: string | undefined;
          const sync = () => {
            const c = clientSettings(s.get(CONFIG));
            const want = c.enabled ? String(c.timeout_seconds) : undefined;
            if (want === on) return;
            registry.removeSource('builtin:a2a');
            if (c.enabled) for (const t of a2aClientTools(() => client, c.timeout_seconds)) registry.add(t, { source: 'builtin:a2a', priority: 40 });
            on = want;
          };
          sync();
          ctx.onStop(s.get(CONFIG).subscribe('a2a.client', sync));
          const bus = s.tryGet(EVENT_BUS);
          if (bus) ctx.onStop(bus.subscribeAll((e) => { if (e.type === 'session.closed') client.forgetSession(e.sessionId); }, { remote: true }));
        });
      },
    },
  };
}
