import React, { useState } from "react";
import type { AgentAlert } from "../lib/alerts";
import { relativeTime } from "../lib/format";
import { Icon, Spinner } from "./ui/Icon";

const COLOR = { info: "var(--info)", warning: "var(--warning)", critical: "var(--error)" };

/** New alerts, over whatever page is open, until they are opened or dismissed. */
export const AlertCards: React.FC<{ alerts: AgentAlert[]; onOpen: (a: AgentAlert) => Promise<void>; onDismiss: (a: AgentAlert) => void }> = ({ alerts, onOpen, onDismiss }) => {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const open = async (a: AgentAlert) => {
    setBusy(a.id);
    setError("");
    try { await onOpen(a); } catch (e) { setError(e instanceof Error ? e.message : "Couldn't open that alert."); } finally { setBusy(""); }
  };
  const shown = alerts.slice(0, 3);
  return (
    <div role="region" aria-label="Alerts" aria-live="polite" style={{ position: "fixed", right: 16, bottom: 16, zIndex: 60, width: "min(380px, calc(100vw - 32px))", display: "flex", flexDirection: "column", gap: 10 }}>
      {alerts.length > shown.length && <div style={{ alignSelf: "flex-end", fontSize: 12, color: "var(--text-secondary)" }}>{alerts.length - shown.length} more</div>}
      {shown.map(a => (
        <div key={a.id} className="panel animate-rise" style={{ padding: 14, display: "flex", gap: 10, background: "var(--bg-surface)", boxShadow: "0 12px 32px rgba(0,0,0,.5)" }}>
          <span className="dot" aria-label={a.level} role="img" style={{ marginTop: 6, background: COLOR[a.level] ?? COLOR.info }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13.5, overflowWrap: "anywhere", whiteSpace: "pre-wrap", maxHeight: 180, overflowY: "auto" }}>{a.text}</div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8 }}>
              <span style={{ fontSize: 12, color: "var(--text-muted)", marginRight: "auto" }}>{relativeTime(new Date(a.createdAt).toISOString())}</span>
              {a.source !== "test" && (
                <button className="btn btn-ghost btn-sm" disabled={busy === a.id} onClick={() => void open(a)}>
                  {busy === a.id && <Spinner size={12} />} {a.source === "schedule" ? "Open" : "Continue in chat"}
                </button>
              )}
            </div>
          </div>
          <button className="btn btn-quiet btn-icon btn-sm" aria-label="Dismiss" onClick={() => onDismiss(a)}><Icon name="close" size={14} /></button>
        </div>
      ))}
      {error && <div role="alert" style={{ fontSize: 12, color: "var(--error)" }}>{error}</div>}
    </div>
  );
};
