import React, { useState } from "react";
import { apiFetch } from "../lib/api";
import { clearPendingChanges, usePendingChanges } from "../lib/pendingApply";
import { Icon, Spinner } from "./ui/Icon";

// Shell-level bar: config saves whose impact is "breaking" or
// "rebuild_required" don't reach live sessions until each is rebuilt
// (POST /engine/sessions/{id}/rebuild keeps history and model).
export const ApplyChangesBar: React.FC<{ apiBaseUrl: string; adminToken: string }> = ({ apiBaseUrl, adminToken }) => {
  const changes = usePendingChanges();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  if (changes.length === 0 && !result) return null;

  const applyNow = async () => {
    setBusy(true);
    setResult(null);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, "/engine/sessions");
      const ids: string[] = r.ok ? (await r.json()).sessions ?? [] : [];
      const outcomes = await Promise.all(ids.map(id =>
        apiFetch(apiBaseUrl, adminToken, `/engine/sessions/${encodeURIComponent(id)}/rebuild`, { method: "POST" })
          .then(res => res.ok).catch(() => false)
      ));
      const failed = outcomes.filter(ok => !ok).length;
      clearPendingChanges();
      setResult(failed
        ? { ok: false, text: `Applied to ${ids.length - failed} of ${ids.length} live sessions. ${failed} could not be rebuilt; check Overview.` }
        : { ok: true, text: ids.length ? `Applied to ${ids.length} live ${ids.length === 1 ? "session" : "sessions"}. History was kept.` : "No live sessions right now. New sessions already use your changes." });
      setTimeout(() => setResult(null), 6000);
    } catch (e) {
      setResult({ ok: false, text: e instanceof Error ? e.message : "Apply failed." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div role="region" aria-label="Unapplied changes" className="animate-rise" style={{
      flexShrink: 0, padding: "12px 24px calc(12px + env(safe-area-inset-bottom, 0px))",
      background: "rgba(11,13,20,0.94)", backdropFilter: "blur(14px)", borderTop: "1px solid var(--line-strong)",
      display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px 14px",
    }}>
      {result ? (
        <>
          <Icon name={result.ok ? "check" : "alert"} size={16} style={{ color: result.ok ? "var(--success)" : "var(--warning)" }} />
          <span style={{ flex: 1, fontSize: 13.5, color: "var(--text-secondary)" }}>{result.text}</span>
          <button className="btn btn-quiet btn-sm" onClick={() => setResult(null)}>Dismiss</button>
        </>
      ) : (
        <>
          <span style={{ fontWeight: 600 }}>
            {changes.length} {changes.length === 1 ? "change isn't" : "changes aren't"} live yet
          </span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, flex: "1 1 320px", minWidth: 0 }}>
            {changes.map(c => (
              <span key={c.id} style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "4px 10px", borderRadius: 8, background: "var(--glass-strong)", fontSize: 12.5 }}>
                {c.label}
                <span style={{ fontWeight: 600, color: c.impact === "breaking" ? "var(--info)" : "var(--warning)" }}>
                  {c.impact === "breaking" ? "new sessions only" : "needs rebuild"}
                </span>
              </span>
            ))}
          </div>
          <span style={{ fontSize: 12, color: "var(--text-muted)", flex: "1 1 220px" }}>
            Applying rebuilds each live session. History and model are kept; per-chat tool toggles reset.
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn btn-quiet" onClick={clearPendingChanges} disabled={busy}>Later</button>
            <button className="btn btn-primary" onClick={applyNow} disabled={busy}>
              {busy && <Spinner />} Apply to live sessions
            </button>
          </div>
        </>
      )}
    </div>
  );
};
