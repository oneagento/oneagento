import { createRequire } from 'node:module';
import { z } from 'zod';
import { CONFIG, SECRETS, meta, secretRef } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { TOOLS } from '@oneagento/engine';
import { P2P_NETWORK, P2P_RTC, p2pSettings } from '@oneagento/p2p';
import type { RtcConnection, RtcProvider, RtcSettings } from '@oneagento/p2p';
import { NdcConnection, iceServers } from './datachannel.ts';
import type { NdcLibrary } from './datachannel.ts';
import { webrtcTools } from './tools.ts';

export const WEBRTC_SECTION = 'webrtc';

export interface WebRtcSection {
  enabled: boolean;
  in_handshake: boolean;
  ice_servers: string[];
  turn_url: string;
  turn_username: string;
  turn_credential?: string;
  connect_timeout_seconds: number;
}

export interface WebRtcFeatureOptions {
  /** Replaces node-datachannel (tests). */
  library?: NdcLibrary;
}

/** node-datachannel's process-wide threads end only with cleanup(); several agents in one process share them. */
let running = 0;

function loadLibrary(): NdcLibrary {
  const require = createRequire(import.meta.url);
  return require('node-datachannel') as NdcLibrary;
}

/**
 * Direct WebRTC links between agents (spec 14 §4.8–4.9, NET-701…713 and NET-805…807;
 * ADR 0027). Gives `@oneagento/p2p` a data channel through node-datachannel: inside the signed
 * handshake, and by connection codes people paste. Needs `network.p2p.enabled`.
 */
export function webrtcFeature(options: WebRtcFeatureOptions = {}): Feature {
  return {
    name: 'network-webrtc',
    schema(registry) {
      registry.section(
        WEBRTC_SECTION,
        z
          .object({
            enabled: z.boolean().default(true).meta(meta({ description: 'Offer WebRTC links to other agents (the plugin being listed under plugins: is the switch; this turns it off without removing it). Needs network.p2p.enabled.' })),
            in_handshake: z.boolean().default(true).meta(meta({ description: 'Also offer a WebRTC link inside the P2P handshake (connect by URL). Off: WebRTC only through pasted connection codes.' })),
            ice_servers: z.array(z.string().regex(/^stuns?:/i, 'a STUN address, e.g. stun:stun.l.google.com:19302')).default(['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'])
              .meta(meta({ description: 'STUN servers, which tell each agent its public address. They learn this agent\'s address; [] uses only local addresses (same network).' })),
            turn_url: z.string().default('').meta(meta({ description: 'A TURN relay (turn:host:port, turns:host:port, ?transport=tcp) for when both agents are behind NAT that STUN cannot get through. Never set by default; the relay carries only encrypted traffic.' })),
            turn_username: z.string().default('').meta(meta({ description: 'The TURN relay\'s user name.' })),
            turn_credential: secretRef('The TURN relay\'s password, e.g. ${secret:TURN_CREDENTIAL}.'),
            connect_timeout_seconds: z.number().positive().max(300).default(30).meta(meta({ description: 'How long a WebRTC connection may take to open (NET-708).' })),
          })
          .prefault({})
          .meta(meta({ impact: 'live', mutableBy: 'operator' })),
      );
    },
    plugin: {
      name: 'network-webrtc',
      requires: ['p2p'],
      setup(ctx) {
        const s = ctx.services;
        const section = () => s.get(CONFIG).get<WebRtcSection>(WEBRTC_SECTION);
        const conns = new Set<NdcConnection>();
        let lib: NdcLibrary | undefined;
        let loadError: string | undefined;
        let started = false;
        const library = (): NdcLibrary => {
          if (lib) return lib;
          try {
            lib = options.library ?? loadLibrary();
            return lib;
          } catch (err) {
            loadError = err instanceof Error ? err.message : String(err);
            throw new Error(`node-datachannel did not load on this computer: ${loadError}`, { cause: err });
          }
        };
        const provider: RtcProvider = {
          library: 'node-datachannel',
          settings: (): RtcSettings => {
            const c = section();
            return { enabled: c.enabled && !loadError, inHandshake: c.in_handshake, connectTimeoutMs: c.connect_timeout_seconds * 1000 };
          },
          create: (): RtcConnection => {
            const c = section();
            const credential = c.turn_credential ? s.get(SECRETS).resolve(c.turn_credential) : undefined;
            if (credential && !credential.ok) throw new Error(`webrtc.turn_credential names the secret ${credential.name}, which is not set`);
            const conn = new NdcConnection(library(), iceServers({ ...c, ...(credential?.ok ? { turn_credential: credential.value } : {}) }), (x) => conns.delete(x));
            conns.add(conn);
            return conn;
          },
        };
        s.provide(P2P_RTC, () => provider);

        const check = () => {
          const c = section();
          if (!c.enabled) return ctx.diagnostics.disabled('webrtc.enabled is false');
          if (!p2pSettings(s.get(CONFIG)).enabled) return ctx.diagnostics.disabled('P2P is off (network.p2p.enabled), and WebRTC links are P2P links');
          try {
            library();
          } catch (err) {
            return ctx.diagnostics.degraded(err instanceof Error ? err.message : String(err), { fix: { kind: 'install', hint: 'agento plugin add @oneagento/network-webrtc (node-datachannel ships prebuilt binaries for macOS, Linux and Windows on x64 and arm64)' } });
          }
          try {
            iceServers(c);
          } catch (err) {
            return ctx.diagnostics.degraded(err instanceof Error ? err.message : String(err), { fix: { kind: 'config', path: `${WEBRTC_SECTION}.turn_url`, hint: 'turn:host:port' } });
          }
          const stun = c.ice_servers.length ? `${c.ice_servers.length} STUN server(s)` : 'local addresses only (no STUN)';
          ctx.diagnostics.ok(`node-datachannel ready; ${stun}${c.turn_url ? ', TURN relay set' : ''}; ${c.in_handshake ? 'offered in handshakes and by connection codes' : 'connection codes only'}`);
        };
        ctx.onCheck(check);
        ctx.onStart(() => {
          running += 1;
          started = true;
          check();
          for (const name of ['network', WEBRTC_SECTION]) ctx.onStop(s.get(CONFIG).subscribe(name, check));
          // NET-805…807: while P2P and WebRTC are both on (live).
          const registry = s.tryGet(TOOLS);
          if (!registry) return;
          const tools = webrtcTools({ network: () => s.get(P2P_NETWORK) });
          let on = false;
          const sync = () => {
            const want = p2pSettings(s.get(CONFIG)).enabled && section().enabled;
            if (want === on) return;
            registry.removeSource('plugin:network-webrtc');
            if (want) for (const t of tools) registry.add(t, { source: 'plugin:network-webrtc', priority: 40 });
            on = want;
          };
          sync();
          for (const name of ['network', WEBRTC_SECTION]) ctx.onStop(s.get(CONFIG).subscribe(name, sync));
        });
        ctx.onStop(() => {
          for (const c of [...conns]) c.close();
          if (!started) return;
          started = false;
          running -= 1;
          // The native threads keep the process alive until this; another agent in the process may still use them.
          if (running === 0 && lib && !options.library) lib.cleanup();
        });
      },
    },
  };
}
