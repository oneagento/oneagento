import { publicAddress } from '@oneagento/config';
import type { ConfigService } from '@oneagento/config';

/** `network.p2p` (ADR 0019); the schema lives with the network section. */
export interface P2pSettings {
  enabled: boolean;
  public_url: string;
  allow_plaintext: boolean;
  require_signed: boolean;
  role: string;
  auto_reply_limit: number;
  requests_per_hour: number;
  max_pending: number;
}

const DEFAULTS: P2pSettings = {
  enabled: false, public_url: '', allow_plaintext: false, require_signed: true, role: 'p2p_peer', auto_reply_limit: 3, requests_per_hour: 10, max_pending: 50,
};

export function p2pSettings(config: ConfigService): P2pSettings {
  return { ...DEFAULTS, ...(config.get<Partial<P2pSettings> | undefined>('network.p2p') ?? {}) };
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/**
 * This agent's public address, which peers reach through the operator's tunnel or proxy
 * (ADR 0019 §2): `network.p2p.public_url`, else the A2A one, else the general one (`server.public_url`).
 */
export function publicUrl(config: ConfigService): string {
  const url = str(p2pSettings(config).public_url) || str(config.get('a2a.server.public_url')) || publicAddress(config);
  return url.replace(/\/+$/, '');
}

export const allowHosts = (config: ConfigService): string[] => config.get<string[] | undefined>('egress.allow_hosts') ?? [];
