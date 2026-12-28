import React, { useCallback, useEffect, useState } from "react";
import { createApiClient, ApiError } from "../../lib/apiClient";
import { AddEnvVarModal } from "./forms/AddEnvVarModal";
import { Spinner } from "./common";

interface EnvKey {
  name: string;
  required: boolean;
  description: string;
  status: "set" | "missing";
  masked_value: string;
}
interface EnvGroup {
  provider: string;
  label: string;
  category: "llm_provider" | "notification" | "custom";
  keys: EnvKey[];
}

function categoryLabel(cat: string): string {
  if (cat === "llm_provider") return "LLM Providers";
  if (cat === "notification") return "Notification Sources";
  return "Other";
}
function categoryOrder(cat: string): number {
  if (cat === "llm_provider") return 0;
  if (cat === "notification") return 1;
  return 2;
}

const StatusBadge: React.FC<{ status: "set" | "missing"; required: boolean }> = ({ status, required }) => {
  if (status === "set") return <span className="badge badge-green">Set</span>;
  if (required) return <span className="badge badge-red">Required</span>;
  return <span className="badge badge-gray">Optional</span>;
};

const EnvKeyRow: React.FC<{ envKey: EnvKey; apiBaseUrl: string; adminToken: string; onUpdated: () => void }> = ({
  envKey, apiBaseUrl, adminToken, onUpdated,
}) => {
  const [editing, setEditing] = useState(false);
  const [inputVal, setInputVal] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const api = createApiClient(apiBaseUrl, adminToken);

  const handleSave = async () => {
    if (!inputVal.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await api.env.set(envKey.name, inputVal);
      setEditing(false);
      setInputVal("");
      onUpdated();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!confirm(`Remove ${envKey.name} from secrets?`)) return;
    setDeleting(true);
    setError(null);
    try {
      await api.env.remove(envKey.name);
      onUpdated();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to delete");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="card" style={{
      padding: 10,
      borderColor: envKey.status === "missing" && envKey.required ? "rgba(239,68,68,.4)" : undefined,
      background: envKey.status === "missing" && envKey.required ? "rgba(239,68,68,.06)" : undefined,
    }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <code style={{ fontSize: 12, fontFamily: "var(--font-geist-mono)", color: "var(--text-primary)" }}>{envKey.name}</code>
            <StatusBadge status={envKey.status} required={envKey.required} />
          </div>
          <p style={{ fontSize: 11, color: "var(--text-muted)", margin: "3px 0 0" }}>{envKey.description}</p>
          {envKey.status === "set" && envKey.masked_value && (
            <p style={{ fontSize: 11, fontFamily: "var(--font-geist-mono)", color: "var(--text-muted)", margin: "4px 0 0", letterSpacing: 2 }}>
              {envKey.masked_value}
            </p>
          )}
        </div>
        <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
          {envKey.status === "set" ? (
            <>
              <button className="btn btn-ghost" style={{ fontSize: 11 }} onClick={() => { setEditing(true); setInputVal(""); setError(null); }}>Update</button>
              <button className="btn btn-danger" style={{ fontSize: 11 }} disabled={deleting} onClick={handleDelete}>{deleting ? "…" : "Remove"}</button>
            </>
          ) : (
            <button className="btn btn-primary" style={{ fontSize: 11 }} onClick={() => { setEditing(true); setInputVal(""); setError(null); }}>+ Set</button>
          )}
        </div>
      </div>

      {editing && (
        <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
          <input
            className="inp" type="password" autoFocus
            value={inputVal}
            onChange={e => setInputVal(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") handleSave(); if (e.key === "Escape") { setEditing(false); setInputVal(""); } }}
            placeholder={`Paste ${envKey.name} here…`}
            style={{ fontFamily: "var(--font-geist-mono)" }}
          />
          {error && <div style={{ fontSize: 11, color: "var(--error)" }}>{error}</div>}
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn btn-primary" style={{ fontSize: 11 }} disabled={saving || !inputVal.trim()} onClick={handleSave}>
              {saving ? "Saving…" : "Save"}
            </button>
            <button className="btn btn-ghost" style={{ fontSize: 11 }} onClick={() => { setEditing(false); setInputVal(""); setError(null); }}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
};

interface EnvironmentPanelProps {
  apiBaseUrl: string;
  adminToken: string;
}

export const EnvironmentPanel: React.FC<EnvironmentPanelProps> = ({ apiBaseUrl, adminToken }) => {
  const [groups, setGroups] = useState<EnvGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [secretsFile, setSecretsFile] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showAddVar, setShowAddVar] = useState(false);

  const fetchEnv = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const api = createApiClient(apiBaseUrl, adminToken);
      const [groupsData, listData] = await Promise.all([api.env.listAll(), api.env.list()]);
      setGroups(groupsData);
      setSecretsFile(listData?.secrets_file ?? "");
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to load environment variables");
    } finally {
      setLoading(false);
    }
  }, [apiBaseUrl, adminToken]);

  useEffect(() => { fetchEnv(); }, [fetchEnv]);

  if (loading) {
    return <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 13 }}><Spinner /> Loading…</div>;
  }
  if (error) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ fontSize: 13, color: "var(--error)" }}>{error}</div>
        <button className="btn btn-ghost" style={{ fontSize: 12, alignSelf: "flex-start" }} onClick={fetchEnv}>Retry</button>
      </div>
    );
  }

  const byCategory = groups.reduce<Record<string, EnvGroup[]>>((acc, g) => {
    (acc[g.category] ??= []).push(g);
    return acc;
  }, {});
  const sortedCats = Object.keys(byCategory).sort((a, b) => categoryOrder(a) - categoryOrder(b));

  return (
    <div style={{ maxWidth: 640, display: "flex", flexDirection: "column", gap: 20 }}>
      <div style={{ fontSize: 12, color: "var(--text-secondary)", background: "var(--bg-surface)", border: "1px solid var(--bg-border)", borderRadius: 8, padding: 10 }}>
        Secrets are stored permanently outside your project directory.
        {secretsFile && <div style={{ fontSize: 10, color: "var(--text-muted)", fontFamily: "var(--font-geist-mono)", marginTop: 4, wordBreak: "break-all" }}>{secretsFile}</div>}
      </div>

      {sortedCats.map(cat => (
        <div key={cat}>
          <div className="section-label">{categoryLabel(cat)}</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {byCategory[cat].map(group => {
              const isOpen = !!expanded[group.provider];
              const missingRequired = group.keys.filter(k => k.required && k.status === "missing").length;
              const allSet = group.keys.every(k => k.status === "set");
              return (
                <div key={group.provider} className="card" style={{ padding: 0, overflow: "hidden" }}>
                  <button
                    onClick={() => setExpanded(p => ({ ...p, [group.provider]: !isOpen }))}
                    style={{
                      width: "100%", display: "flex", alignItems: "center", gap: 8,
                      padding: "10px 14px", background: "none", border: "none", cursor: "pointer", textAlign: "left",
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"
                      style={{ color: "var(--text-muted)", transform: isOpen ? "rotate(90deg)" : "none", transition: "transform .15s", flexShrink: 0 }}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                    </svg>
                    <span style={{ fontSize: 13, fontWeight: 500, color: "var(--text-primary)" }}>{group.label}</span>
                    {missingRequired > 0 ? (
                      <span className="badge badge-red" style={{ marginLeft: "auto" }}>{missingRequired} missing</span>
                    ) : allSet ? (
                      <span className="badge badge-green" style={{ marginLeft: "auto" }}>✓ All set</span>
                    ) : null}
                  </button>
                  {isOpen && (
                    <div style={{ padding: "0 14px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
                      {group.keys.map(k => (
                        <EnvKeyRow key={k.name} envKey={k} apiBaseUrl={apiBaseUrl} adminToken={adminToken} onUpdated={fetchEnv} />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}

      <button className="btn btn-ghost" style={{ alignSelf: "flex-start" }} onClick={() => setShowAddVar(true)}>
        + Add Custom Variable
      </button>

      <AddEnvVarModal
        open={showAddVar}
        onClose={() => setShowAddVar(false)}
        apiBaseUrl={apiBaseUrl}
        adminToken={adminToken}
        onAdded={fetchEnv}
      />
    </div>
  );
};
