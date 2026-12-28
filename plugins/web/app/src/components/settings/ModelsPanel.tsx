import React, { useCallback, useEffect, useState } from "react";
import { createApiClient, ApiError } from "../../lib/apiClient";
import { recordImpact } from "../../lib/pendingApply";
import { providerFor, secretRefName, displayBaseUrl } from "../../lib/providers";
import { SaveResultRow, useSaveResult } from "./common";
import { AddEmbeddingModelModal } from "./forms/AddEmbeddingModelModal";
import { AddImageGenModelModal } from "./forms/AddImageGenModelModal";
import { ModelForm, RegistryEntry } from "./ModelForm";
import { formatTokens } from "../../lib/format";
import { Icon, Spinner } from "../ui/Icon";
import { StatusPill } from "../ui/primitives";

interface ModelsPanelProps {
  apiBaseUrl: string;
  adminToken: string;
}

interface SideRegistry { registry: RegistryEntry[]; default: string }

const ROLES: { id: "agent" | "summarizer" | "heartbeat"; label: string; hint: string }[] = [
  { id: "agent", label: "Agent", hint: "Every new conversation starts on this model" },
  { id: "summarizer", label: "Summarizer", hint: "Compresses older messages at the context cap" },
  { id: "heartbeat", label: "Heartbeat", hint: "Runs the scheduled check-ins" },
];

const sectionTitle: React.CSSProperties = { margin: 0, fontSize: 17, fontWeight: 600 };
const sectionHint: React.CSSProperties = { fontSize: 12.5, color: "var(--text-muted)" };

const KeyStatus: React.FC<{ entry: RegistryEntry; envKeys: string[] }> = ({ entry, envKeys }) => {
  const p = providerFor(entry);
  if (p.aws) {
    const refs = [entry.aws_access_key_id, entry.aws_secret_access_key].map(secretRefName);
    const missing = refs.filter(r => r && !envKeys.includes(r));
    return missing.length ? <span style={{ color: "var(--warning)" }}>AWS keys missing</span> : null;
  }
  const ref = secretRefName(entry.api_key);
  if (ref) return envKeys.includes(ref) ? null : <span style={{ color: "var(--warning)" }}>{ref} not set</span>;
  if (entry.api_key) return <span style={{ color: "var(--warning)" }}>Key stored as plain text</span>;
  if (p.keyEnv) return <span style={{ color: "var(--warning)" }}>No API key</span>;
  return null;
};

export const ModelsPanel: React.FC<ModelsPanelProps> = ({ apiBaseUrl, adminToken }) => {
  const [loading, setLoading] = useState(true);
  const [registry, setRegistry] = useState<RegistryEntry[]>([]);
  const [positions, setPositions] = useState<Record<string, string>>({});
  const [embeddings, setEmbeddings] = useState<SideRegistry>({ registry: [], default: "" });
  const [imageGen, setImageGen] = useState<SideRegistry>({ registry: [], default: "" });
  const [envKeys, setEnvKeys] = useState<string[]>([]);
  const [legacyForm, setLegacyForm] = useState<Record<string, any>>({});
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [formFor, setFormFor] = useState<RegistryEntry | "new" | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [busyRole, setBusyRole] = useState<string | null>(null);
  const [embedModal, setEmbedModal] = useState<{ open: boolean; editing: RegistryEntry | null }>({ open: false, editing: null });
  const [imageModal, setImageModal] = useState<{ open: boolean; editing: RegistryEntry | null }>({ open: false, editing: null });
  const legacy = useSaveResult("Legacy model block");
  const api = createApiClient(apiBaseUrl, adminToken);

  const loadEnv = useCallback(async () => {
    try { setEnvKeys((await createApiClient(apiBaseUrl, adminToken).env.list()).keys ?? []); } catch { /* key status is a hint only */ }
  }, [apiBaseUrl, adminToken]);

  const load = useCallback(async () => {
    const c = createApiClient(apiBaseUrl, adminToken);
    try {
      const [models, emb, img, legacyModel] = await Promise.all([
        c.models.list(), c.embeddingModels.list(), c.imageGenModels.list(), c.config.getModel(),
      ]);
      setRegistry(models.registry ?? []);
      setPositions(models.positions ?? {});
      setEmbeddings(emb);
      setImageGen(img);
      setLegacyForm({
        provider: legacyModel.provider || "", model_name: legacyModel.model_name || "",
        temperature: legacyModel.temperature ?? 0, base_url: legacyModel.base_url || "",
      });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : "Couldn't load models." });
    } finally {
      setLoading(false);
    }
  }, [apiBaseUrl, adminToken]);

  useEffect(() => { load(); loadEnv(); }, [load, loadEnv]);

  const setRole = async (role: string, modelId: string) => {
    if (!modelId || modelId === positions[role]) return;
    setBusyRole(role);
    setMsg(null);
    try {
      const d = await api.models.setPosition(role, modelId);
      setPositions(p => ({ ...p, [role]: modelId }));
      recordImpact(d.change_impact, `${role[0].toUpperCase()}${role.slice(1)} model → ${modelId}`);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : "Couldn't change the model." });
    } finally {
      setBusyRole(null);
    }
  };

  const removeModel = async (id: string) => {
    setConfirmRemove(null);
    try {
      await api.models.remove(id);
      setMsg({ ok: true, text: `Removed ${id}.` });
      load();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : "Couldn't remove it." });
    }
  };

  const sideDefault = async (kind: "embedding" | "image", id: string) => {
    if (!id) return;
    try {
      const d = kind === "embedding" ? await api.embeddingModels.setDefault(id) : await api.imageGenModels.setDefault(id);
      recordImpact(d.change_impact, `Default ${kind === "embedding" ? "embedding" : "image"} model → ${id}`);
      load();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : "Couldn't change the default." });
    }
  };

  const sideRemove = async (kind: "embedding" | "image", id: string) => {
    try {
      if (kind === "embedding") await api.embeddingModels.remove(id); else await api.imageGenModels.remove(id);
      load();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : "Couldn't remove it." });
    }
  };

  if (loading) return <div style={{ display: "flex", gap: 8, color: "var(--text-muted)" }}><Spinner /> Loading models…</div>;

  const usedBy = (id: string) => ROLES.filter(r => (positions[r.id] || registry[0]?.id) === id).map(r => r.label);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      {msg && (
        <div role={msg.ok ? "status" : "alert"} style={{ fontSize: 13, color: msg.ok ? "var(--success)" : "var(--error)" }}>{msg.text}</div>
      )}

      <section aria-labelledby="roles-h" className="panel" style={{ padding: "20px 22px", display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", gap: 8, marginBottom: 8 }}>
          <h2 id="roles-h" style={sectionTitle}>Which model does what</h2>
          <span style={sectionHint}>To switch one conversation only, use the model picker in its header</span>
        </div>
        {ROLES.map((r, i) => (
          <div key={r.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px 16px", padding: "12px 0", borderTop: i ? "1px solid rgba(255,255,255,.06)" : undefined }}>
            <div style={{ flex: "1 1 220px", display: "flex", flexDirection: "column" }}>
              <label htmlFor={`role-${r.id}`} style={{ fontWeight: 500 }}>{r.label}</label>
              <span style={sectionHint}>{r.hint}</span>
            </div>
            <select id={`role-${r.id}`} className="inp" style={{ width: 260, maxWidth: "100%" }} value={positions[r.id] || ""} disabled={busyRole === r.id} onChange={e => setRole(r.id, e.target.value)}>
              <option value="" disabled>{registry[0] ? `First in registry (${registry[0].id})` : "No models yet"}</option>
              {registry.map(m => <option key={m.id} value={m.id}>{m.id} · {providerFor(m).label}</option>)}
            </select>
            <span style={{ flex: "0 0 150px", display: "flex", justifyContent: "center" }}>
              {busyRole === r.id ? <Spinner /> : <StatusPill tone="warn">Live after apply</StatusPill>}
            </span>
          </div>
        ))}
      </section>

      <section aria-labelledby="reg-h" className="panel" style={{ padding: "20px 22px", display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <h2 id="reg-h" style={sectionTitle}>Model registry</h2>
          {formFor === null && <button className="btn btn-ghost btn-sm" onClick={() => setFormFor("new")}><Icon name="plus" size={14} /> Add model</button>}
        </div>

        {registry.length === 0 && formFor === null && (
          <div style={{ fontSize: 13, color: "var(--text-muted)" }}>No models yet. Add one to start chatting.</div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(320px, 100%), 1fr))", gap: 10 }}>
          {registry.map(m => {
            const p = providerFor(m);
            const roles = usedBy(m.id);
            const url = displayBaseUrl(m.base_url, p);
            return (
              <div key={m.id} style={{ display: "flex", gap: 12, alignItems: "flex-start", padding: 14, borderRadius: 14, border: "1px solid var(--line)", background: "rgba(255,255,255,.03)" }}>
                <span aria-hidden="true" style={{ flex: "0 0 34px", height: 34, borderRadius: 10, background: "var(--info-soft)", color: "var(--info)", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700 }}>
                  {p.label[0]}
                </span>
                <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
                  <span style={{ fontWeight: 600, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                    {m.id}
                    {roles.map(r => <span key={r} className="badge badge-violet">{r}</span>)}
                  </span>
                  <span className="mono" style={{ fontSize: 12, color: "var(--text-secondary)", overflowWrap: "anywhere" }}>{m.model_name}</span>
                  <span style={{ fontSize: 12, color: "var(--text-muted)", overflowWrap: "anywhere" }}>
                    {p.label}{url ? ` · ${url.replace(/^https?:\/\//, "")}` : ""}{m.context_length ? ` · ${formatTokens(m.context_length)} context` : ""}{" "}
                    <KeyStatus entry={m} envKeys={envKeys} />
                  </span>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {confirmRemove === m.id ? (
                    <>
                      <button className="btn btn-danger btn-sm" onClick={() => removeModel(m.id)}>Remove</button>
                      <button className="btn btn-quiet btn-sm" onClick={() => setConfirmRemove(null)}>Keep</button>
                    </>
                  ) : (
                    <>
                      <button className="btn btn-ghost btn-sm" onClick={() => setFormFor(m)} disabled={formFor !== null}>Edit</button>
                      <button className="btn btn-quiet btn-sm" style={{ color: "var(--error)" }} onClick={() => setConfirmRemove(m.id)}
                        disabled={roles.length > 0} title={roles.length ? `In use as ${roles.join(", ")}. Pick another model for that role first.` : undefined}>Remove</button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {formFor !== null && (
          <ModelForm
            key={formFor === "new" ? "new" : formFor.id}
            apiBaseUrl={apiBaseUrl}
            adminToken={adminToken}
            editing={formFor === "new" ? null : formFor}
            existingIds={registry.map(m => m.id)}
            envKeys={envKeys}
            onEnvKeysChange={loadEnv}
            onSaved={id => { setFormFor(null); setMsg({ ok: true, text: `Saved ${id}. Pick it for a role above, or switch a conversation to it.` }); load(); }}
            onCancel={() => setFormFor(null)}
          />
        )}
      </section>

      {([
        { kind: "embedding" as const, title: "Embedding models", hint: "Used by RAG memory. With none registered, memory's inline embedding settings are used.", data: embeddings, open: () => setEmbedModal({ open: true, editing: null }), edit: (m: RegistryEntry) => setEmbedModal({ open: true, editing: m }), emptyDefault: "Inline memory.rag.embedding settings" },
        { kind: "image" as const, title: "Image generation models", hint: "Used by generate_image when image tools are on.", data: imageGen, open: () => setImageModal({ open: true, editing: null }), edit: (m: RegistryEntry) => setImageModal({ open: true, editing: m }), emptyDefault: "First in registry" },
      ]).map(s => (
        <section key={s.kind} className="panel" style={{ padding: "18px 22px", display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div>
              <h2 style={{ ...sectionTitle, fontSize: 15 }}>{s.title}</h2>
              <span style={sectionHint}>{s.hint}</span>
            </div>
            <button className="btn btn-ghost btn-sm" onClick={s.open}><Icon name="plus" size={14} /> Add</button>
          </div>
          {s.data.registry.map(m => (
            <div key={m.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 0", borderTop: "1px solid rgba(255,255,255,.06)" }}>
              <span style={{ fontWeight: 500 }}>{m.id}</span>
              <span className="mono" style={{ fontSize: 12, color: "var(--text-muted)", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{m.provider} · {m.model_name}</span>
              {s.data.default === m.id && <span className="badge badge-green">default</span>}
              <button className="btn btn-quiet btn-sm" onClick={() => s.edit(m)}>Edit</button>
              <button className="btn btn-quiet btn-sm" style={{ color: "var(--error)" }} onClick={() => sideRemove(s.kind, m.id)}>Remove</button>
            </div>
          ))}
          {s.data.registry.length > 0 && (
            <label style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, fontSize: 13 }}>
              Default
              <select className="inp" style={{ width: 260, maxWidth: "100%" }} value={s.data.default || ""} onChange={e => sideDefault(s.kind, e.target.value)}>
                <option value="">{s.emptyDefault}</option>
                {s.data.registry.map(m => <option key={m.id} value={m.id}>{m.id}</option>)}
              </select>
              <StatusPill tone="info">New sessions</StatusPill>
            </label>
          )}
        </section>
      ))}

      <details className="panel" style={{ padding: "14px 22px" }}>
        <summary style={{ cursor: "pointer", fontWeight: 500 }}>Legacy single-model block <span style={sectionHint}>· only used when the registry is empty</span></summary>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(240px, 100%), 1fr))", gap: 14, marginTop: 14 }}>
          {[
            { key: "provider", label: "Provider", ph: "ollama" },
            { key: "model_name", label: "Model", ph: "qwen2.5:7b-instruct" },
            { key: "base_url", label: "Base URL", ph: "http://localhost:11434" },
          ].map(f => (
            <label key={f.key} style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 500 }}>
              {f.label}
              <input className="inp" placeholder={f.ph} value={legacyForm[f.key] ?? ""} onChange={e => setLegacyForm(p => ({ ...p, [f.key]: e.target.value }))} />
            </label>
          ))}
        </div>
        <SaveResultRow saving={legacy.saving} result={legacy.result} label="Save legacy block" onClick={() => legacy.run(() => api.config.patchModel(legacyForm))} />
      </details>

      <AddEmbeddingModelModal open={embedModal.open} onClose={() => setEmbedModal({ open: false, editing: null })} apiBaseUrl={apiBaseUrl} adminToken={adminToken} onAdded={load} editing={embedModal.editing} />
      <AddImageGenModelModal open={imageModal.open} onClose={() => setImageModal({ open: false, editing: null })} apiBaseUrl={apiBaseUrl} adminToken={adminToken} onAdded={load} editing={imageModal.editing} />
    </div>
  );
};
