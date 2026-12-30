import React, { useState } from "react";
import { PendingApproval } from "../../types";
import { apiFetch } from "../../lib/api";
import { connectAccount } from "../../lib/connections";
import { Icon } from "../ui/Icon";

type Decision = "accept_once" | "accept_session" | "deny" | "custom";

const PATH_KEYS = ["path", "file_path", "filepath", "source", "src", "destination", "dest", "url", "name"];

function target(args: Record<string, unknown>): string | null {
  for (const k of PATH_KEYS) if (typeof args[k] === "string" && args[k]) return args[k] as string;
  return null;
}

// Edit-style tools (old_string/new_string, content) get a diff-shaped
// preview; anything else shows its arguments as JSON.
const ArgsPreview: React.FC<{ args: Record<string, unknown> }> = ({ args }) => {
  const oldS = typeof args.old_string === "string" ? args.old_string : null;
  const newS = typeof args.new_string === "string" ? args.new_string : null;
  const content = typeof args.content === "string" ? args.content : null;
  const command = typeof args.command === "string" ? args.command : null;
  const message = typeof args.message === "string" ? args.message : null;

  const box: React.CSSProperties = {
    margin: 0, padding: "10px 12px", borderRadius: 10, background: "rgba(0,0,0,0.35)",
    fontSize: 12, lineHeight: 1.6, overflow: "auto", maxHeight: 180, whiteSpace: "pre-wrap", wordBreak: "break-word",
  };

  if (oldS !== null || newS !== null) {
    return (
      <pre className="mono" style={box}>
        {(oldS ?? "").split("\n").map((l, i) => <div key={`o${i}`} style={{ color: "var(--error)" }}>- {l}</div>)}
        {(newS ?? "").split("\n").map((l, i) => <div key={`n${i}`} style={{ color: "var(--success)" }}>+ {l}</div>)}
      </pre>
    );
  }
  if (message) return <blockquote style={{ ...box, margin: 0, fontFamily: "inherit", fontSize: 13.5, color: "#E6E8EF" }}>“{message}”</blockquote>;
  if (command) return <pre className="mono" style={{ ...box, color: "#E6E8EF" }}>$ {command}</pre>;
  if (content) return <pre className="mono" style={{ ...box, color: "var(--text-secondary)" }}>{content.slice(0, 1500)}{content.length > 1500 ? "\n…" : ""}</pre>;
  if (!Object.keys(args).length) return null;
  return <pre className="mono" style={{ ...box, color: "var(--text-secondary)" }}>{JSON.stringify(args, null, 2)}</pre>;
};

interface ApprovalTrayProps {
  apiBaseUrl: string;
  adminToken: string;
  sessionId: string;
  approvals: PendingApproval[];
  otherChannels: number;
  onResolved: (approvalId: string, decision: Decision) => void;
  /** Called (possibly after the component has unmounted) when the background
   *  API call fails — the parent should surface this in its own notice bar. */
  onError?: (msg: string) => void;
}

export const ApprovalTray: React.FC<ApprovalTrayProps> = ({ apiBaseUrl, adminToken, sessionId, approvals, otherChannels, onResolved, onError }) => {
  const [index, setIndex] = useState(0);
  const [customText, setCustomText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);

  const i = Math.min(index, approvals.length - 1);
  const approval = approvals[i];
  if (!approval) return null;
  const where = target(approval.args);
  const { connect } = approval;

  const goConnect = async () => {
    if (!connect) return;
    setError(null);
    setLeaving(true);
    try {
      await connectAccount(apiBaseUrl, adminToken, connect.service, { page: "chat", sub: sessionId }, approval.approval_id);
    } catch (e) {
      setLeaving(false);
      setError(e instanceof Error ? e.message : "That did not work.");
    }
  };

  const resolve = async (decision: Decision) => {
    if (decision === "custom" && !customText.trim()) {
      setError("Enter text to send a custom reply.");
      return;
    }
    // Capture current values before clearing state / unmounting
    const capturedId = approval.approval_id;
    const capturedText = customText;
    setCustomText("");
    setError(null);
    // Optimistic dismiss — the tray disappears immediately on click without
    // waiting for the network round-trip. The API call fires in the background;
    // any error is forwarded to the parent's notice bar via onError (this
    // component may already be unmounted by the time the response arrives).
    onResolved(capturedId, decision);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken,
        `/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(capturedId)}`,
        { method: "POST", body: JSON.stringify({ decision, custom_text: decision === "custom" ? capturedText.trim() : undefined }) });
      if (!r.ok && r.status !== 409) {
        const d = await r.json().catch(() => ({}));
        onError?.((r.status === 401 || r.status === 403) && !approval.own
          ? "Approving needs the admin token. Add it in Settings › Connection."
          : d.detail || "Couldn't send your decision.");
      }
    } catch {
      onError?.("Couldn't reach the server.");
    }
  };

  return (
    <section aria-label={connect ? "Account needed" : "Approval needed"} className="animate-rise" style={{
      borderRadius: 16, border: "1px solid rgba(251,191,36,0.38)",
      background: "linear-gradient(180deg, rgba(251,191,36,0.09), rgba(251,191,36,0.03))",
      padding: "12px 14px", display: "flex", flexDirection: "column", gap: 10,
    }}>
      <div style={{ display: "flex", alignItems: "center", gap: "6px 10px", flexWrap: "wrap" }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--warning)" }}>
          <Icon name="shield" size={14} strokeWidth={2.4} /> {connect ? "Account needed" : "Approval needed"}
        </span>
        <span style={{ fontSize: 13.5, minWidth: 0 }}>
          <span className="mono">{approval.tool_name}</span>
          {connect ? <> needs your {connect.title} account</> : where && <> wants to use <span className="mono" style={{ overflowWrap: "anywhere" }}>{where}</span></>}
        </span>
        <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text-muted)" }}>
          {otherChannels > 0 && <span>Also shown on {otherChannels} other {otherChannels === 1 ? "channel" : "channels"}</span>}
          {approvals.length > 1 && (
            <>
              <button className="btn btn-quiet btn-sm btn-icon" aria-label="Previous request" disabled={i === 0} onClick={() => setIndex(i - 1)}><Icon name="chevronLeft" size={14} /></button>
              <span style={{ fontVariantNumeric: "tabular-nums" }}>{i + 1} of {approvals.length}</span>
              <button className="btn btn-quiet btn-sm btn-icon" aria-label="Next request" disabled={i === approvals.length - 1} onClick={() => setIndex(i + 1)}><Icon name="chevronRight" size={14} /></button>
            </>
          )}
        </span>
      </div>

      <ArgsPreview args={approval.args} />

      {connect ? (
        <>
          <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>You sign in at {connect.title} itself; the agent never sees your password. When you come back, this step runs.</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button className="btn btn-primary" disabled={leaving} onClick={() => void goConnect()}>Connect {connect.title}</button>
            <button className="btn btn-ghost" disabled={leaving} onClick={() => resolve("deny")}>Not now</button>
          </div>
        </>
      ) : <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <button className="btn btn-primary" onClick={() => resolve("accept_once")}>Allow once</button>
        <button className="btn btn-ghost" onClick={() => resolve("accept_session")}>Allow for this session</button>
        <button className="btn btn-danger" onClick={() => resolve("deny")}>Deny</button>
        <form style={{ flex: "1 1 220px", display: "flex", gap: 6, minWidth: 0 }} onSubmit={e => { e.preventDefault(); resolve("custom"); }}>
          <label className="sr-only" htmlFor={`approval-alt-${approval.approval_id}`}>Tell the agent what to do instead</label>
          <input
            id={`approval-alt-${approval.approval_id}`} className="inp" value={customText} onChange={e => setCustomText(e.target.value)}
            placeholder="Or tell it what to do instead…" style={{ flex: 1, minWidth: 0, background: "rgba(0,0,0,0.25)" }}
          />
          {customText.trim() && <button type="submit" className="btn btn-ghost">Send</button>}
        </form>
      </div>}
      {error && <div role="alert" style={{ fontSize: 12.5, color: "var(--error)" }}>{error}</div>}
    </section>
  );
};
