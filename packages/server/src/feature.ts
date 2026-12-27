import { knowledgeRoutes } from './routes/knowledge.ts';
import { housekeepingRoutes } from './routes/housekeeping.ts';
import { OPERATIONS, Operations, operationRoutes } from './operations.ts';
import { PRESENCE, Presence } from './presence.ts';
import { LIVE_CONNECTIONS, LiveConnections } from './live.ts';
import { openApiRoutes } from './routes/openapi.ts';
import { AUTH, PostureError, postureBlocking } from '@oneagento/auth';
import { CLOCK, CONFIG } from '@oneagento/config';
import { EVENT_BUS } from '@oneagento/engine';
import type { Feature } from '@oneagento/config';
import { DIAGNOSTICS, token } from '@oneagento/kernel';
import type { ServiceContainer } from '@oneagento/kernel';
import { CONVERSATIONS, MEDIA } from '@oneagento/store';
import { HTTP_ROUTES, HttpServer, PUBLIC_ADDRESSES } from './http.ts';
import { adminRoutes } from './routes/admin.ts';
import { healthRoutes } from './routes/health.ts';
import { MEDIA_LINKS, MediaLinks, mediaRoutes, registerMediaSchema } from './media.ts';
import { logRoutes } from './routes/logs.ts';
import { pairingRoutes } from './routes/pairing.ts';
import { registryRoutes } from './routes/registries.ts';
import { toolRoutes } from './routes/tools.ts';
import { sessionRoutes } from './routes/sessions.ts';
import { compatConfigRoutes } from './compat/config-routes.ts';
import { compatRoutes } from './compat/routes.ts';
import { LLM_PROVIDERS } from '@oneagento/llm';
import { RESTART, RestartSwitch } from './restart.ts';
import { v1Socket } from './compat/socket.ts';
import { CompatState } from './compat/state.ts';
import { WS_UPGRADES, attachUpgrades, attachWebSocket } from './ws.ts';

export const HTTP_SERVER = token<HttpServer>('http-server');
export const HTTP_PUBLIC = token<HttpServer>('http-public');
/** The release of this server (the CLI package's version), shown on /health. */
export const RELEASE_VERSION = token<string>('release-version');

export interface ServerFeatureOptions {
  mode: 'desktop' | 'server';
  /** False for one-shot commands: routes are still collected, nothing listens. */
  listen?: boolean;
  /** The release, from the CLI's package.json. */
  version?: string;
}

export function serverFeature(options: ServerFeatureOptions): Feature {
  return {
    name: 'server',
    schema: registerMediaSchema,
    plugin: {
      name: 'server',
      critical: true,
      requires: ['auth'],
      setup(ctx) {
        if (options.version) ctx.services.provideValue(RELEASE_VERSION, options.version);
        ctx.services.provideValue(RESTART, new RestartSwitch());
        ctx.register(HTTP_ROUTES, 'health', healthRoutes);
        ctx.register(HTTP_ROUTES, 'sessions', sessionRoutes);
        ctx.register(HTTP_ROUTES, 'admin', adminRoutes);
        ctx.register(HTTP_ROUTES, 'registries', registryRoutes);
        ctx.register(HTTP_ROUTES, 'tools', toolRoutes);
        ctx.register(HTTP_ROUTES, 'logs', logRoutes);
        ctx.register(HTTP_ROUTES, 'pairing', pairingRoutes);
        ctx.register(HTTP_ROUTES, 'media', mediaRoutes);
        ctx.register(HTTP_ROUTES, 'openapi', openApiRoutes);
        ctx.register(HTTP_ROUTES, 'operations', operationRoutes);
        // Always present (the API document does not depend on which features run); 503 without the memory feature.
        ctx.register(HTTP_ROUTES, 'knowledge', knowledgeRoutes);
        ctx.register(HTTP_ROUTES, 'housekeeping', housekeepingRoutes);
        const compat = new CompatState();
        const compatOn = (c: ServiceContainer) => c.get(CONFIG).get<boolean>('server.compat_v1') !== false;
        const providerTypes = () => ctx.registry(LLM_PROVIDERS).names();
        ctx.register(HTTP_ROUTES, 'compat-v1', (router, c) => {
          if (!compatOn(c)) return;
          compatRoutes(compat)(router, c);
          compatConfigRoutes(providerTypes)(router, c);
        });
        const s = ctx.services;
        // Media retention: old files go, checked at start and every six hours.
        let pruner: NodeJS.Timeout | undefined;
        const prune = async () => {
          const days = s.get(CONFIG).get<number>('media.retention_days');
          if (!days || !s.has(MEDIA)) return;
          const removed = await s.get(MEDIA).prune(s.get(CLOCK).now() - days * 86_400_000);
          if (removed) ctx.logger.info('old media deleted', { removed, retentionDays: days });
        };
        ctx.onStart(() => {
          void prune().catch((err: unknown) => ctx.logger.warn('media cleanup failed', { error: err instanceof Error ? err.message : String(err) }));
          pruner = setInterval(() => void prune().catch(() => undefined), 6 * 3_600_000);
          pruner.unref();
        });
        ctx.onStop(() => clearInterval(pruner));
        s.provide(HTTP_SERVER, (c) =>
          new HttpServer({
            mode: options.mode, config: c.get(CONFIG), auth: c.get(AUTH), diagnostics: c.get(DIAGNOSTICS), services: c, logger: ctx.logger,
            modules: () => ctx.registry(HTTP_ROUTES).entries().map((e) => ({ name: e.name, module: e.value })),
            validateResponses: () => c.get(CONFIG).get<boolean>('server.validate_responses') === true,
            conversations: () => c.tryGet(CONVERSATIONS),
            refuse: () => {
              const blocking = postureBlocking(c, 'http', { mode: options.mode });
              return blocking.length ? new PostureError('the HTTP server', blocking) : undefined;
            },
            attach: (server, http) => {
              const live = c.get(LIVE_CONNECTIONS);
              const deps = { http, auth: c.get(AUTH), services: c, logger: ctx.logger, live };
              const plugins = ctx.registry(WS_UPGRADES).entries().map((e) => e.value.create({ http, services: c, logger: ctx.logger }));
              const sockets = attachWebSocket(server, { ...deps, extra: [...(compatOn(c) ? [v1Socket({ ...deps, state: compat })] : []), ...plugins] });
              // A backstop for revocations the server does not hear about (an expired token, a key removed from a file).
              const seconds = c.get(CONFIG).get<number>('server.ws_recheck_seconds');
              const timer = seconds > 0 ? setInterval(() => void live.recheck(), seconds * 1000) : undefined;
              timer?.unref();
              const unsubscribers = ['auth', 'pairing', 'identity'].map((section) => c.get(CONFIG).subscribe(section, () => void live.recheck()));
              return {
                ...sockets,
                close: () => {
                  clearInterval(timer);
                  for (const u of unsubscribers) u();
                  live.shutdown();
                  return sockets.close();
                },
              };
            },
          }),
        );
        s.provide(OPERATIONS, (c) => new Operations({ now: () => c.get(CLOCK).now() }));
        s.provide(PRESENCE, (c) => {
          const presence = new Presence((e) => c.get(EVENT_BUS).publish(e), c.get(CLOCK));
          c.get(EVENT_BUS).addAudience((sessionId) => presence.list(sessionId).length > 0);
          return presence;
        });
        s.provide(LIVE_CONNECTIONS, (c) => new LiveConnections(() => c.get(AUTH), ctx.logger));
        s.provide(MEDIA_LINKS, (c) => new MediaLinks(c, () => (options.listen === false ? undefined : c.tryGet(HTTP_SERVER))));
        // The public listener (server.public): only routes meant for the outside — what a tunnel exposes.
        s.provide(HTTP_PUBLIC, (c) =>
          new HttpServer({
            mode: options.mode, config: c.get(CONFIG), auth: c.get(AUTH), diagnostics: c.get(DIAGNOSTICS), services: c, logger: ctx.logger, surface: 'public',
            modules: () => ctx.registry(HTTP_ROUTES).entries().map((e) => ({ name: e.name, module: e.value })),
            validateResponses: () => c.get(CONFIG).get<boolean>('server.validate_responses') === true,
            conversations: () => c.tryGet(CONVERSATIONS),
            publicHosts: () => ctx.registry(PUBLIC_ADDRESSES).entries().map((e) => hostOfUrl(e.value())).filter((h): h is string => !!h),
            // Only plugin sockets meant for the outside (the P2P peer socket); never the operator's live channel.
            attach: (server, http) => attachUpgrades(server, ctx.registry(WS_UPGRADES).entries().filter((e) => e.value.surface === 'public').map((e) => e.value.create({ http, services: c, logger: ctx.logger }))),
          }),
        );
        ctx.register(PUBLIC_ADDRESSES, 'media', () => String(s.get(CONFIG).get('media.public_base_url') ?? ''));
        if (options.listen !== false) {
          ctx.supervise(s.get(HTTP_SERVER));
          if (s.get(CONFIG).get<boolean>('server.public.enabled')) ctx.supervise(s.get(HTTP_PUBLIC));
        }
      },
    },
  };
}

/** The host name of an https/http address, lower case; undefined when it is not one. */
function hostOfUrl(url: string): string | undefined {
  if (!url.trim()) return undefined;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}
