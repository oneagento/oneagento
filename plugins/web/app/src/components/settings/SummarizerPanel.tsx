import React, { useCallback, useEffect, useState } from "react";
import { createApiClient } from "../../lib/apiClient";
import { ModalSection } from "../ui/Modal";
import { Spinner, SaveResultRow, useSaveResult } from "./common";

const CHANNEL_TYPES = ["web", "cli", "mcp", "telegram", "discord", "heartbeat"] as const;

const FIELDS: { label: string; key: string; type: "toggle" | "number" }[] = [
  { label: "Enabled", key: "enabled", type: "toggle" },
  { label: "Summarize Every N Messages", key: "summarize_every_n_messages", type: "number" },
  { label: "Keep Recent Messages", key: "keep_recent_messages", type: "number" },
  { label: "Save Summaries to Memory", key: "save_to_memory", type: "toggle" },
];

const FieldRows: React.FC<{ form: any; setForm: (fn: (p: any) => any) => void }> = ({ form, setForm }) => (
  <>
    {FIELDS.map(field => (
      <label key={field.key} style={{ fontSize: 12, color: "var(--text-secondary)" }}>
        {field.type === "toggle" ? (
          <span style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <label className="toggle">
              <input type="checkbox" checked={!!form[field.key]} onChange={e => setForm((p: any) => ({ ...p, [field.key]: e.target.checked }))} />
              <span className="toggle-track" />
            </label>
            {field.label}
          </span>
        ) : (
          <>
            {field.label}
            <input className="inp" type="number" value={form[field.key] ?? 0} onChange={e => setForm((p: any) => ({ ...p, [field.key]: parseInt(e.target.value) }))} style={{ marginTop: 4 }} />
          </>
        )}
      </label>
    ))}
  </>
);

const ChannelOverrideRow: React.FC<{ channelType: string; apiBaseUrl: string; adminToken: string }> = ({ channelType, apiBaseUrl, adminToken }) => {
  const [expanded, setExpanded] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [form, setForm] = useState<any>({});
  const { saving, result, run } = useSaveResult();
  const api = createApiClient(apiBaseUrl, adminToken);

  const load = useCallback(async () => {
    try {
      const d = await api.config.getChannelOverride(channelType);
      setForm({
        enabled: d?.enabled ?? true,
        summarize_every_n_messages: d?.summarize_every_n_messages ?? 8,
        keep_recent_messages: d?.keep_recent_messages ?? 6,
        save_to_memory: d?.save_to_memory ?? true,
      });
    } catch {
      // No override configured yet for this channel is expected — fall back to defaults.
      setForm({ enabled: true, summarize_every_n_messages: 8, keep_recent_messages: 6, save_to_memory: true });
    } finally {
      setLoaded(true);
    }
  }, [apiBaseUrl, adminToken, channelType]);

  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && !loaded) load();
  };

  return (
    <div className="card" style={{ padding: 0, overflow: "hidden" }}>
      <button onClick={toggle} style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", background: "none", border: "none", cursor: "pointer", textAlign: "left" }}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"
          style={{ color: "var(--text-muted)", transform: expanded ? "rotate(90deg)" : "none", transition: "transform .15s", flexShrink: 0 }}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
        </svg>
        <span style={{ fontSize: 13, fontWeight: 500, color: "var(--text-primary)", textTransform: "capitalize" }}>{channelType}</span>
      </button>
      {expanded && (
        <div style={{ padding: "0 14px 14px", display: "flex", flexDirection: "column", gap: 10 }}>
          {!loaded ? (
            <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 12 }}><Spinner /> Loading…</div>
          ) : (
            <>
              <FieldRows form={form} setForm={setForm} />
              <SaveResultRow saving={saving} result={result} label={`Save ${channelType} override`} onClick={() => run(() => api.config.patchChannelOverride(channelType, form))} />
            </>
          )}
        </div>
      )}
    </div>
  );
};

interface SummarizerPanelProps {
  apiBaseUrl: string;
  adminToken: string;
}

export const SummarizerPanel: React.FC<SummarizerPanelProps> = ({ apiBaseUrl, adminToken }) => {
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<any>({});
  const { saving, result, run } = useSaveResult();
  const api = createApiClient(apiBaseUrl, adminToken);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await api.config.getSummarizer();
      setForm({
        enabled: d.enabled ?? true,
        summarize_every_n_messages: d.summarize_every_n_messages ?? 8,
        keep_recent_messages: d.keep_recent_messages ?? 6,
        save_to_memory: d.save_to_memory ?? true,
      });
    } catch { /* silent */ }
    finally { setLoading(false); }
  }, [apiBaseUrl, adminToken]);

  useEffect(() => { load(); }, [load]);

  if (loading) return <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 13 }}><Spinner /> Loading…</div>;

  return (
    <div style={{ maxWidth: 560, display: "flex", flexDirection: "column", gap: 20 }}>
      <ModalSection label="Summarizer" badge={<span className="badge badge-green">safe</span>}>
        <FieldRows form={form} setForm={setForm} />
        <SaveResultRow saving={saving} result={result} label="Save Summarizer Config" onClick={() => run(() => api.config.patchSummarizer(form))} />
      </ModalSection>

      <div>
        <div className="section-label">Per-Channel Overrides</div>
        <p style={{ fontSize: 12, color: "var(--text-muted)", marginTop: -4, marginBottom: 10 }}>
          Override the global summarizer settings above for one channel type (web, CLI, MCP, Telegram, Discord, heartbeat).
        </p>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {CHANNEL_TYPES.map(ct => (
            <ChannelOverrideRow key={ct} channelType={ct} apiBaseUrl={apiBaseUrl} adminToken={adminToken} />
          ))}
        </div>
      </div>
    </div>
  );
};
