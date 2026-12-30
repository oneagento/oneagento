import { createAgentoLogin } from "@oneagento/client";
import type { AgentoLogin } from "@oneagento/client";

// Shared fetch wrapper — every request to the backend goes through here so
// the admin bearer token is attached in exactly one place instead of at
// each of the ~30 call sites scattered across the page components.
export async function apiFetch(
  apiBaseUrl: string,
  adminToken: string,
  path: string,
  init?: RequestInit
): Promise<Response> {
  if (adminToken === LOGIN) return loginFetch(apiBaseUrl, path, init);
  return tokenFetch(apiBaseUrl, adminToken, path, init);
}

/**
 * Stands where a token would for somebody who signed in through a provider: that token changes every
 * few minutes, and what is on the screen must not start again each time.
 */
export const LOGIN = "login";

const logins = new Map<string, AgentoLogin>();
export function loginAt(apiBaseUrl: string): AgentoLogin {
  let login = logins.get(apiBaseUrl);
  if (!login) logins.set(apiBaseUrl, (login = createAgentoLogin({ baseUrl: apiBaseUrl })));
  return login;
}

async function loginFetch(apiBaseUrl: string, path: string, init?: RequestInit): Promise<Response> {
  const token = await loginAt(apiBaseUrl).token();
  const r = await tokenFetch(apiBaseUrl, token ?? "", path, init, !token);
  if (r.status !== 401 || !token) return r;
  const fresh = await loginAt(apiBaseUrl).token(token);
  return tokenFetch(apiBaseUrl, fresh ?? "", path, init, true);
}

/** The subprotocols of a WebSocket: a browser cannot set headers on one, so the credential is among them. */
export async function socketProtocols(apiBaseUrl: string, adminToken: string, protocol: string): Promise<string[]> {
  const token = adminToken === LOGIN ? await loginAt(apiBaseUrl).token() : adminToken;
  // Percent-encoded: subprotocols must be tokens. The kind tells the server what it is.
  return token ? [protocol, `agento.${credentialKind(token)}.${encodeURIComponent(token).replace(/\(/g, "%28").replace(/\)/g, "%29")}`] : [protocol];
}

function tokenFetch(apiBaseUrl: string, adminToken: string, path: string, init?: RequestInit, last = true): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (adminToken) headers.set("Authorization", `Bearer ${adminToken}`);
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return fetch(`${apiBaseUrl}${path}`, { ...init, headers }).then((r) => {
    // The token may have been taken back, or have ended, while the page was open.
    if (r.status === 401 && last && path !== "/api/v2/me") window.dispatchEvent(new Event(TOKEN_REFUSED));
    return r;
  });
}

/** Fired on `window` when the agent refuses the token of this browser. */
export const TOKEN_REFUSED = "agento:token-refused";

// Which kind of credential a token is, by its prefix — the server's auth
// chain reads WebSocket credentials as "agento.<kind>.<token>".
// Anything without a known prefix is treated as the operator's admin token.
export type CredentialKind = "admin" | "apikey" | "visitor" | "device" | "jwt" | "login";

export function credentialKind(token: string): CredentialKind {
  if (token.startsWith("ak_")) return "apikey";
  if (token.startsWith("vt_")) return "visitor";
  if (token.startsWith("dvt_")) return "device";
  if (token === LOGIN || token.startsWith("lt_")) return "login";
  if (/^[\w-]+\.[\w-]+\.[\w-]*$/.test(token) && token.startsWith("eyJ")) return "jwt";
  return "admin";
}
