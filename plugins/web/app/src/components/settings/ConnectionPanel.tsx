import React, { useState } from "react";
import { ModalSection } from "../ui/Modal";
import { credentialKind } from "../../lib/api";
import { OWN_SERVER } from "../../lib/server";

const KIND_LABEL: Record<string, string> = {
  admin: "admin token", apikey: "API key", visitor: "visitor token", device: "device token", jwt: "sign-in token (JWT)",
};

interface ConnectionPanelProps {
  apiBaseUrl: string;
  setApiBaseUrl: (u: string) => void;
  adminToken: string;
  setAdminToken: (t: string) => void;
}

export const ConnectionPanel: React.FC<ConnectionPanelProps> = ({
  apiBaseUrl, setApiBaseUrl, adminToken, setAdminToken,
}) => {
  const [input, setInput] = useState(apiBaseUrl);
  const [tokenInput, setTokenInput] = useState(adminToken);
  const [status, setStatus] = useState<"idle" | "testing" | "ok" | "error">("idle");
  const [saved, setSaved] = useState(false);
  const [visitorError, setVisitorError] = useState("");

  // Ask the server for an anonymous visitor token — only works on an
  // instance whose auth.authenticators includes `anonymous` (e.g. the
  // public_chatbot profile). Handy to see exactly what a visitor sees.
  const getVisitorToken = async () => {
    setVisitorError("");
    try {
      const r = await fetch(`${input.replace(/\/$/, "")}/api/v1/auth/visitor`, { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setVisitorError(d.detail || `Request failed (${r.status})`); return; }
      setTokenInput(d.token);
    } catch {
      setVisitorError("Could not reach the server.");
    }
  };

  const test = async () => {
    setStatus("testing");
    try {
      const r = await fetch(`${input.replace(/\/$/, "")}/health`);
      const d = await r.json();
      setStatus(d.status === "ok" ? "ok" : "error");
    } catch {
      setStatus("error");
    }
  };

  const save = () => {
    const url = input.replace(/\/$/, "");
    setApiBaseUrl(url);
    if (!OWN_SERVER) localStorage.setItem("apiBaseUrl", url);
    setAdminToken(tokenInput);
    localStorage.setItem("adminToken", tokenInput);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  return (
    <div style={{ maxWidth: 480, display: "flex", flexDirection: "column", gap: 14 }}>
      <ModalSection label="Server">
        {!OWN_SERVER && <label style={{ fontSize: 12, color: "var(--text-secondary)" }}>
          Server URL
          <input
            className="inp"
            value={input}
            onChange={e => { setInput(e.target.value); setStatus("idle"); }}
            placeholder="http://localhost:14014"
            style={{ marginTop: 4 }}
          />
        </label>}

        <label style={{ fontSize: 12, color: "var(--text-secondary)" }}>
          Access Token
          <input
            className="inp"
            type="password"
            value={tokenInput}
            onChange={e => setTokenInput(e.target.value)}
            placeholder="Admin token, API key or visitor token"
            style={{ marginTop: 4 }}
          />
        </label>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: -6, fontSize: 11, color: "var(--text-muted)" }}>
          {tokenInput ? <span>Recognised as: {KIND_LABEL[credentialKind(tokenInput)]}</span> : <span>No token set</span>}
          <button className="btn btn-ghost" type="button" onClick={getVisitorToken} style={{ marginLeft: "auto", fontSize: 11 }}>
            Use as visitor
          </button>
        </div>
        {visitorError && <div style={{ fontSize: 11, color: "var(--error)" }}>{visitorError}</div>}
        <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: -6 }}>
          The admin token is in the file <code>state/admin-token</code> of the instance folder. It gives full
          control of this agent, and this browser remembers it: enter it only on a computer you trust.
          {!OWN_SERVER && <> The agent also has to allow this page: add <code>{window.location.origin}</code> to <code>server.cors_allow_origins</code>.</>}
        </div>

        {status !== "idle" && (
          <div style={{
            padding: "6px 10px", borderRadius: 7, fontSize: 12,
            background: status === "ok" ? "rgba(34,197,94,.1)" : status === "error" ? "rgba(239,68,68,.1)" : "var(--bg-surface)",
            color: status === "ok" ? "var(--success)" : status === "error" ? "var(--error)" : "var(--text-muted)",
            border: `1px solid ${status === "ok" ? "rgba(34,197,94,.25)" : status === "error" ? "rgba(239,68,68,.25)" : "var(--bg-border)"}`,
          }}>
            {status === "testing" ? "⟳ Testing connection..." : status === "ok" ? "✓ Connected successfully" : "✗ Connection failed"}
          </div>
        )}

        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button className="btn btn-ghost" onClick={test} disabled={status === "testing"}>
            Test
          </button>
          <button className="btn btn-primary" onClick={save}>
            Save
          </button>
          {saved && <span style={{ fontSize: 12, color: "var(--success)" }}>✓ Saved</span>}
        </div>
      </ModalSection>
    </div>
  );
};
