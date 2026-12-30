// Shared fetch wrapper — every request to the backend goes through here so
// the admin bearer token is attached in exactly one place instead of at
// each of the ~30 call sites scattered across the page components.
export function apiFetch(
  apiBaseUrl: string,
  adminToken: string,
  path: string,
  init?: RequestInit
): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (adminToken) headers.set("Authorization", `Bearer ${adminToken}`);
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return fetch(`${apiBaseUrl}${path}`, { ...init, headers }).then((r) => {
    // The token may have been taken back, or have ended, while the page was open.
    if (r.status === 401 && adminToken && path !== "/api/v2/me") window.dispatchEvent(new Event(TOKEN_REFUSED));
    return r;
  });
}

/** Fired on `window` when the agent refuses the token of this browser. */
export const TOKEN_REFUSED = "agento:token-refused";

// Which kind of credential a token is, by its prefix — the server's auth
// chain reads WebSocket credentials as "agento.<kind>.<token>".
// Anything without a known prefix is treated as the operator's admin token.
export type CredentialKind = "admin" | "apikey" | "visitor" | "device" | "jwt";

export function credentialKind(token: string): CredentialKind {
  if (token.startsWith("ak_")) return "apikey";
  if (token.startsWith("vt_")) return "visitor";
  if (token.startsWith("dvt_")) return "device";
  if (/^[\w-]+\.[\w-]+\.[\w-]*$/.test(token) && token.startsWith("eyJ")) return "jwt";
  return "admin";
}
