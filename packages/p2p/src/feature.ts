import { CLOCK, CONFIG } from '@oneagento/config';
import { AUTH } from '@oneagento/auth';
import { ABILITIES, ENGINE, EVENT_BUS, HUB, INGRESS, PROMPT_SECTIONS, TOOLS } from '@oneagento/engine';
import { NOTIFIER } from '@oneagento/triggers';
import type { Feature } from '@oneagento/config';
import { POSTURE_RULES } from '@oneagento/auth';
import type { PostureRule } from '@oneagento/auth';
import { IDENTITY, TEAMS } from '@oneagento/network';
import { HTTP_ROUTES, PUBLIC_ADDRESSES, WS_UPGRADES, refuse } from '@oneagento/server';
import { CONVERSATIONS, DB, HOUSEKEEPERS } from '@oneagento/store';
import { P2P_PROMPT, P2P_SURFACE, PeerConversations } from './conversations.ts';
import { p2pSettings, publicUrl } from './config.ts';
import { P2pNetwork, WS_PREFIX } from './network.ts';
import type { P2pNetworkOptions } from './network.ts';
import { p2pRoutes } from './routes.ts';
import { p2pTools } from './tools.ts';
import { P2P_CONVERSATIONS, P2P_NETWORK, P2P_STORE } from './services.ts';
import { P2P_RTC } from './rtc.ts';
import { P2pStore } from './store.ts';

/** Settings that weaken P2P (ADR 0019 §4). */
export const p2pPosture: PostureRule = ({ config }) => {
  const s = p2pSettings(config);
  if (!s.enabled) return [];
  const out: ReturnType<PostureRule> = [];
  if (s.allow_plaintext) {
    out.push({ code: 'p2p_plaintext', level: 'warning', message: 'network.p2p.allow_plaintext lets agents connect without end-to-end encryption: whoever carries the traffic (e.g. the tunnel provider) can read those conversations.', fix: 'set network.p2p.allow_plaintext: false unless you need a Python peer' });
  }
  if (!s.require_signed) {
    out.push({ code: 'p2p_unsigned', level: 'warning', message: 'network.p2p.require_signed is off: agents that do not prove their identity may ask to connect.', fix: 'set network.p2p.require_signed: true' });
  }
  if (!publicUrl(config)) {
    out.push({ code: 'p2p_no_public_url', level: 'warning', message: 'P2P is on but this agent has no public address, so it can neither connect nor be reached.', fix: 'set network.p2p.public_url to the https address of your tunnel or proxy' });
  }
  return out;
};

/** P2P between agents over WebSocket, end-to-end encrypted (spec 14 §4.6/4.7, ADR 0019). */
export function p2pFeature(options: Pick<P2pNetworkOptions, 'dialDelaysMs' | 'redialDelaysMs'> = {}): Feature {
  return {
    name: 'p2p',
    plugin: {
      name: 'p2p',
      requires: ['network'],
      setup(ctx) {
        const s = ctx.services;
        s.provide(P2P_STORE, (c) => new P2pStore(c.get(DB), () => c.get(CLOCK).now()));
        s.provide(P2P_NETWORK, (c) => new P2pNetwork({
          config: () => c.get(CONFIG), identity: () => c.get(IDENTITY), store: () => c.get(P2P_STORE), teams: () => c.tryGet(TEAMS),
          logger: ctx.logger, now: () => c.get(CLOCK).now(), rtc: () => c.tryGet(P2P_RTC), ...options,
        }));
        s.provide(P2P_CONVERSATIONS, (c) => new PeerConversations({
          network: c.get(P2P_NETWORK), store: () => c.get(P2P_STORE), config: () => c.get(CONFIG), auth: () => c.get(AUTH), ingress: () => c.get(INGRESS),
          engine: () => c.get(ENGINE), hub: () => c.get(HUB), conversations: () => c.get(CONVERSATIONS), teams: () => c.tryGet(TEAMS), logger: ctx.logger,
          // Held replies and task requests reach the operator through the notifier (Telegram, the phone app…), when there is one.
          notify: async (text) => {
            const notifier = c.tryGet(NOTIFIER);
            if (!notifier) return;
            const userId = c.get(CONFIG).get<string>('identity.default_user_id') || 'owner';
            await notifier.notify({ userId, source: 'p2p', level: 'warning', text }).catch((err: unknown) => ctx.logger.warn('P2P notice not delivered', { error: err instanceof Error ? err.message : String(err) }));
          },
        }));
        ctx.register(HTTP_ROUTES, 'p2p', p2pRoutes());
        // Erasing a conversation leaves no contact or held message pointing at it (spec 09 D4).
        // It unlinks and removes nothing; the erasure report counts the rows unlinked.
        ctx.register(HOUSEKEEPERS, 'p2p', {
          eraseSession: async (sessionId) => (s.has(DB) ? s.get(P2P_STORE).forgetSession(sessionId) : 0),
        });
        ctx.register(POSTURE_RULES, 'p2p', p2pPosture);
        ctx.register(ABILITIES, 'p2p', {
          title: 'Direct links to other agents (P2P)', about: 'an encrypted conversation with an agent of someone you know, without a service in between.',
          state: () => ({ on: p2pSettings(s.get(CONFIG)).enabled }),
          setup: 'set network.p2p.enabled: true and network.p2p.public_url; the guide "Connect agents to each other" has the steps.',
        });
        ctx.register(PROMPT_SECTIONS, 'p2p', { surface: P2P_SURFACE, text: P2P_PROMPT });
        // The peer socket, on the operator listener and the public one; checked before upgrading.
        ctx.register(WS_UPGRADES, 'p2p', {
          surface: 'public',
          create: ({ http }) => ({
            match: (path) => path.startsWith(WS_PREFIX),
            handle: (req, socket, head) => {
              if (!http.hostAllowed(req.headers.host)) return refuse(socket, 421, 'Misdirected Request');
              s.get(P2P_NETWORK).handleUpgrade(req, socket, head, (status, title) => refuse(socket, status, title));
            },
            close: async () => undefined,
          }),
        });
        ctx.register(PUBLIC_ADDRESSES, 'p2p', () => (p2pSettings(s.get(CONFIG)).enabled ? publicUrl(s.get(CONFIG)) : ''));
        const report = () => {
          const config = s.get(CONFIG);
          const set = p2pSettings(config);
          if (!set.enabled) return ctx.diagnostics.disabled('off (network.p2p.enabled)');
          const url = publicUrl(config);
          if (!url) return ctx.diagnostics.degraded('on, but no public address (network.p2p.public_url)', { fix: { kind: 'config', path: 'network.p2p.public_url', hint: 'set it to the https address of your tunnel or proxy' } });
          const rtc = s.get(P2P_NETWORK).webrtc.status();
          ctx.diagnostics.ok(`reachable at ${url}${set.allow_plaintext ? ' (plaintext peers allowed)' : ' (end-to-end encrypted only)'}${rtc.enabled ? '; WebRTC on' : ''}`);
        };
        let sweeper: NodeJS.Timeout | undefined;
        ctx.onStart(() => {
          report();
          ctx.onStop(s.get(CONFIG).subscribe('network', report));
          const net = s.get(P2P_NETWORK);
          sweeper = setInterval(() => void net.sweep().catch(() => undefined), 60_000);
          sweeper.unref();
          net.reconnectAll();
        });
        // Peer messages become turns once the engine is up.
        ctx.onStart(async () => {
          if (!s.has(ENGINE)) return;
          ctx.onStop(await s.get(P2P_CONVERSATIONS).start(s.tryGet(EVENT_BUS)));
        });
        // NET-801…804: the agent's P2P tools, while network.p2p.enabled (live).
        ctx.onStart(() => {
          const registry = s.tryGet(TOOLS);
          if (!registry) return;
          const tools = p2pTools({ network: () => s.get(P2P_NETWORK), conversations: () => s.get(P2P_CONVERSATIONS), config: () => s.get(CONFIG) });
          let on = false;
          const sync = () => {
            const want = p2pSettings(s.get(CONFIG)).enabled;
            if (want === on) return;
            registry.removeSource('builtin:p2p');
            if (want) for (const t of tools) registry.add(t, { source: 'builtin:p2p', priority: 40 });
            on = want;
          };
          sync();
          ctx.onStop(s.get(CONFIG).subscribe('network', sync));
        });
        ctx.onCheck(report);
        ctx.onStop(async () => {
          clearInterval(sweeper);
          if (s.has(P2P_NETWORK)) await s.get(P2P_NETWORK).stop();
        });
      },
    },
  };
}
