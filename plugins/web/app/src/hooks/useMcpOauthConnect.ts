import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "../lib/api";

// Drives an OAuth-authenticated "add MCP client" POST that is NOT tied to
// any live session (POST /config/mcp-clients) — unlike
// SessionToolsPanel.tsx's session-scoped connect, which pushes progress
// over that session's WebSocket, there's no session-scoped channel to push
// through here, so this polls GET /oauth/flows/{flow_id} instead. Both
// flows share the same two real steps: open a blank popup synchronously
// (before any await, or the browser's popup blocker kills it) so it can
// later be navigated to the real sign-in URL, and wait for the OAuth
// handshake to actually finish server-side.
//
// If `body.auth.mode` isn't "oauth", this behaves like a plain POST with no
// popup — the same connect() call works for both the OAuth and non-OAuth
// path, letting a caller not branch on auth mode itself.

interface ConnectResult {
  ok: boolean;
  changeImpact?: string;
}

export interface UseMcpOauthConnect {
  busy: boolean;
  pending: boolean;   // waiting on the user to finish signing in
  error: string | null;
  connect: (apiBaseUrl: string, adminToken: string, body: Record<string, unknown>) => Promise<ConnectResult>;
  dismiss: () => void;
}

const POLL_INTERVAL_MS = 1200;

export function useMcpOauthConnect(): UseMcpOauthConnect {
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const popupRef = useRef<Window | null>(null);
  const pollRef = useRef<number | null>(null);

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => () => stopPolling(), [stopPolling]);

  const dismiss = useCallback(() => {
    stopPolling();
    setPending(false);
    setError(null);
    popupRef.current = null;
  }, [stopPolling]);

  const connect = useCallback(async (
    apiBaseUrl: string, adminToken: string, body: Record<string, unknown>
  ): Promise<ConnectResult> => {
    const auth = body.auth as { mode?: string } | undefined;
    const isOauth = auth?.mode === "oauth";

    // Open the popup HERE — synchronously, before any await — so it's
    // still associated with this call's originating click as far as the
    // browser's popup blocker is concerned. It starts blank; the poll loop
    // below navigates it once the real authorize_url is known.
    let popup: Window | null = null;
    if (isOauth) {
      popup = window.open("about:blank", "oauth_popup", "width=520,height=680");
      if (!popup) {
        setError("Popup blocked — allow popups for this site and try again.");
        return { ok: false };
      }
      popup.document.title = "Connecting…";
      popup.document.body.innerHTML =
        "<p style=\"font:13px sans-serif;color:#666;padding:24px\">Waiting for the server…</p>";
      popupRef.current = popup;
    }

    setBusy(true);
    setError(null);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, "/config/mcp-clients", {
        method: "POST",
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setError(d.detail || "Failed to add MCP client.");
        popup?.close();
        return { ok: false };
      }
      if (!d.pending) {
        // Non-OAuth path, or OAuth requested but no engine was running to
        // run the handshake (d.error carries that case) — either way,
        // nothing further to wait on.
        popup?.close();
        if (d.error) setError(d.error);
        return { ok: true, changeImpact: d.change_impact };
      }

      // OAuth path, engine ran the handshake in the background and
      // returned instantly — poll for the
      // authorize_url, then for completion.
      setPending(true);
      return await new Promise<ConnectResult>((resolve) => {
        let navigated = false;
        pollRef.current = window.setInterval(async () => {
          try {
            const sr = await fetch(`${apiBaseUrl}/oauth/flows/${encodeURIComponent(d.flow_id)}`);
            if (!sr.ok) return;   // transient — keep polling
            const sd = await sr.json();

            if (!navigated && sd.authorize_url) {
              navigated = true;
              if (popup && !popup.closed) {
                popup.location.href = sd.authorize_url;
              } else {
                // Popup was closed before the URL arrived — open a fresh
                // tab instead of leaving the operator with no way forward.
                window.open(sd.authorize_url, "_blank");
              }
            }

            if (sd.status === "connected") {
              stopPolling();
              setPending(false);
              popup?.close();
              resolve({ ok: true });
            } else if (sd.status === "error") {
              stopPolling();
              setPending(false);
              setError(sd.error || "Failed to connect.");
              resolve({ ok: false });
            }
          } catch {
            // transient network hiccup — keep polling
          }
        }, POLL_INTERVAL_MS);
      });
    } catch (e: any) {
      setError(e.message);
      popup?.close();
      return { ok: false };
    } finally {
      setBusy(false);
    }
  }, [stopPolling]);

  return { busy, pending, error, connect, dismiss };
}
