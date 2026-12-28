// The server stamps an absolute origin onto every media link, but it can only
// ever guess one: a single attachment may be broadcast to several clients at
// once (this browser tab on the LAN, a phone over a tunnel), and on a
// free-tier tunnel that origin changes every time the server restarts — which
// is exactly how previously-working images start 404ing.
//
// So treat the origin as advisory and rewrite it to the address this client is
// actually talking to (apiBaseUrl — the one the user fixes in the Connection
// panel). Safe because the link's HMAC covers media_id:expiry only and never
// the host, so the signed ?token=
// still verifies verbatim against whatever origin we point it at.

export function normalizeMediaUrl(url: string, baseUrl: string): string {
  if (!url || !baseUrl) return url;
  const base = baseUrl.replace(/\/+$/, "");
  if (url.startsWith("/")) return base + url;
  const schemeEnd = url.indexOf("://");
  if (schemeEnd === -1) return url;
  const pathStart = url.indexOf("/", schemeEnd + 3);
  // Origin with no path at all — nothing sensible to rewrite onto.
  if (pathStart === -1) return url;
  return base + url.slice(pathStart);
}

export function normalizeAttachments<T extends { url: string }>(
  list: T[] | undefined,
  baseUrl: string,
): T[] {
  if (!list?.length) return list ?? [];
  return list.map(a => ({ ...a, url: normalizeMediaUrl(a.url, baseUrl) }));
}
