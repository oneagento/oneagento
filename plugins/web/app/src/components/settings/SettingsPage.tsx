import React, { useState } from "react";
import { createApiClient, ApiError } from "../../lib/apiClient";
import { ConnectionPanel } from "./ConnectionPanel";
import type { ConnectionPanelProps } from "./ConnectionPanel";
import { AccountsPanel } from "./AccountsPanel";
import { EnvironmentPanel } from "./EnvironmentPanel";
import { AgentPanel } from "./AgentPanel";
import { ModelsPanel } from "./ModelsPanel";
import { MemoryPanel } from "./MemoryPanel";
import { SummarizerPanel } from "./SummarizerPanel";
import { SkillsPanel } from "./SkillsPanel";
import { BrowserAlerts } from "./BrowserAlerts";
import { NotificationsPanel } from "./NotificationsPanel";
import { FullConfigPanel } from "./FullConfigPanel";
import { PageHeader } from "../ui/primitives";
import { Spinner } from "../ui/Icon";

export type SettingsSection =
  | "connection" | "accounts" | "agent" | "models" | "memory" | "summarizer"
  | "skills" | "notifications" | "environment" | "raw";

const SECTIONS: { id: SettingsSection; label: string; hint: string }[] = [
  { id: "connection", label: "Connection", hint: "sign in, sign out" },
  { id: "accounts", label: "My accounts", hint: "calendar, mail and others" },
  { id: "agent", label: "Agent", hint: "name, prompt, limits" },
  { id: "models", label: "Models", hint: "registry and roles" },
  { id: "memory", label: "Memory", hint: "backend, auto-feed" },
  { id: "summarizer", label: "Summarizer", hint: "context cap" },
  { id: "skills", label: "Skills", hint: "loaded skills" },
  { id: "notifications", label: "Notifications", hint: "alerts here, sources" },
  { id: "environment", label: "Environment", hint: "secrets and variables" },
  { id: "raw", label: "Raw config", hint: "every section, reload, reset" },
];

interface SettingsPageProps extends ConnectionPanelProps {
  section: SettingsSection;
  onSection: (s: SettingsSection) => void;
}

const RawConfigTools: React.FC<{ apiBaseUrl: string; adminToken: string }> = ({ apiBaseUrl, adminToken }) => {
  const [confirmReset, setConfirmReset] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const act = async (kind: "reload" | "reset") => {
    setBusy(true);
    setMsg(null);
    setConfirmReset(false);
    try {
      const api = createApiClient(apiBaseUrl, adminToken);
      if (kind === "reload") await api.config.reload(); else await api.config.reset();
      setMsg({ ok: true, text: kind === "reload" ? "Read the settings from disk again." : "Back to agento.yaml. Open conversations keep their settings until they are rebuilt." });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : `${kind} failed` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel" style={{ padding: "16px 20px", display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
      <div style={{ flex: "1 1 280px", fontSize: 13, color: "var(--text-secondary)" }}>
        Reload picks up hand edits to <code>agento.yaml</code>. Reset drops every change made here and goes back to it.
      </div>
      <button className="btn btn-ghost" disabled={busy} onClick={() => act("reload")}>{busy && <Spinner />} Reload from disk</button>
      {confirmReset ? (
        <>
          <span style={{ fontSize: 13, color: "var(--warning)" }}>Discard every runtime change?</span>
          <button className="btn btn-danger" disabled={busy} onClick={() => act("reset")}>Yes, reset</button>
          <button className="btn btn-quiet" onClick={() => setConfirmReset(false)}>Cancel</button>
        </>
      ) : (
        <button className="btn btn-danger" disabled={busy} onClick={() => setConfirmReset(true)}>Factory reset</button>
      )}
      {msg && <div role="status" style={{ flexBasis: "100%", fontSize: 13, color: msg.ok ? "var(--success)" : "var(--error)" }}>{msg.text}</div>}
    </div>
  );
};

export const SettingsPage: React.FC<SettingsPageProps> = ({
  section, onSection, ...connection
}) => {
  const { apiBaseUrl, adminToken } = connection;
  const props = { apiBaseUrl, adminToken };
  return (
    <div className="page">
      <div className="page-inner" style={{ maxWidth: 1180 }}>
        <PageHeader
          title="Settings"
          subtitle={<>Changes made here are kept apart from your <code>agento.yaml</code>, which is never modified.</>}
        />
        <div style={{ display: "flex", flexWrap: "wrap", gap: 28, alignItems: "flex-start" }}>
          <nav aria-label="Settings sections" style={{ flex: "1 1 200px", maxWidth: 230, display: "flex", flexDirection: "column", gap: 2 }}>
            {SECTIONS.map(s => (
              <button
                key={s.id}
                type="button"
                className={`nav-item ${section === s.id ? "active" : ""}`}
                aria-current={section === s.id ? "page" : undefined}
                onClick={() => onSection(s.id)}
                style={{ flexDirection: "column", alignItems: "flex-start", gap: 0 }}
              >
                {s.label}
                <span style={{ fontSize: 12, fontWeight: 400, color: "var(--text-muted)" }}>{s.hint}</span>
              </button>
            ))}
          </nav>
          <div style={{ flex: "999 1 560px", minWidth: 0, display: "flex", flexDirection: "column", gap: 16 }}>
            {section === "connection" && (
              <div>
                <ConnectionPanel key={connection.linkCode} {...connection} />
              </div>
            )}
            {section === "accounts" && <AccountsPanel {...props} />}
            {section === "agent" && <div><AgentPanel {...props} /></div>}
            {section === "models" && <ModelsPanel {...props} />}
            {section === "memory" && <div><MemoryPanel {...props} /></div>}
            {section === "summarizer" && <div><SummarizerPanel {...props} /></div>}
            {section === "skills" && <div><SkillsPanel {...props} /></div>}
            {section === "notifications" && <><BrowserAlerts {...props} signIn={connection.signIn} /><NotificationsPanel {...props} /></>}
            {section === "environment" && <div><EnvironmentPanel {...props} /></div>}
            {section === "raw" && (
              <>
                <RawConfigTools {...props} />
                <div><FullConfigPanel {...props} /></div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
