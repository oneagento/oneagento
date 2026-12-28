/**
 * True when the agent itself serves this page: it then talks to the address it came from, and there
 * is nothing to configure. False on a site of its own, where the person names their server.
 */
export const OWN_SERVER = document.querySelector<HTMLMetaElement>('meta[name="agento-server"]')?.content === "self";

const DEFAULT_SERVER = "http://localhost:14014";

export function readStored(key: string, fallback: string): string {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}

export const startingServer = (): string => (OWN_SERVER ? window.location.origin : readStored("apiBaseUrl", DEFAULT_SERVER));
