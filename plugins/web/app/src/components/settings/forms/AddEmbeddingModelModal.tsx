import React, { useEffect, useState } from "react";
import { Modal } from "../../ui/Modal";
import { createApiClient, ApiError } from "../../../lib/apiClient";

const EMPTY_FORM = {
  id: "", provider: "ollama", model_name: "nomic-embed-text", base_url: "http://localhost:11434",
};

interface AddEmbeddingModelModalProps {
  open: boolean;
  onClose: () => void;
  apiBaseUrl: string;
  adminToken: string;
  onAdded: () => void;
  /** Pass an existing registry entry to edit it in place instead of adding a new one. */
  editing?: Record<string, any> | null;
}

export const AddEmbeddingModelModal: React.FC<AddEmbeddingModelModalProps> = ({
  open, onClose, apiBaseUrl, adminToken, onAdded, editing = null,
}) => {
  const [form, setForm] = useState<any>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isEditing = !!editing;

  useEffect(() => {
    if (open) {
      setForm(editing ? { ...EMPTY_FORM, ...editing } : EMPTY_FORM);
      setError(null);
    }
  }, [open, editing]);

  const handleSave = async () => {
    if (!form.id.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const api = createApiClient(apiBaseUrl, adminToken);
      // POST /engine/embedding-models is an upsert, same as /engine/models —
      // posting an existing id replaces that entry, so editing reuses add().
      await api.embeddingModels.add(form);
      onAdded();
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : `Failed to ${isEditing ? "save" : "add"} embedding model`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={isEditing ? "Edit Embedding Model" : "Add Embedding Model"} size="sm" stacked>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <label style={{ fontSize: 11, color: "var(--text-secondary)" }}>
          Id
          <input
            className="inp" placeholder="my-embedder" value={form.id} disabled={isEditing}
            onChange={e => setForm((p: any) => ({ ...p, id: e.target.value }))} style={{ marginTop: 4 }}
          />
          {isEditing && <span style={{ fontSize: 10, color: "var(--text-muted)" }}>Id can't be changed — remove and re-add to rename.</span>}
        </label>
        <label style={{ fontSize: 11, color: "var(--text-secondary)" }}>
          Provider
          <input className="inp" placeholder="ollama / openrouter / openai" value={form.provider} onChange={e => setForm((p: any) => ({ ...p, provider: e.target.value }))} style={{ marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 11, color: "var(--text-secondary)" }}>
          Model Name
          <input className="inp" placeholder="nomic-embed-text" value={form.model_name} onChange={e => setForm((p: any) => ({ ...p, model_name: e.target.value }))} style={{ marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 11, color: "var(--text-secondary)" }}>
          Base URL
          <input className="inp" placeholder="http://localhost:11434 (ollama only)" value={form.base_url} onChange={e => setForm((p: any) => ({ ...p, base_url: e.target.value }))} style={{ marginTop: 4 }} />
        </label>
        {error && <div style={{ fontSize: 12, color: "var(--error)" }}>{error}</div>}
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn btn-primary" style={{ fontSize: 12 }} disabled={saving || !form.id.trim()} onClick={handleSave}>
            {saving ? "Saving…" : isEditing ? "Save Changes" : "Add Embedding Model"}
          </button>
          <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </Modal>
  );
};
