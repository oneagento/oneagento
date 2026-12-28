import React, { useEffect, useState } from "react";
import { Modal } from "../../ui/Modal";
import { createApiClient, ApiError } from "../../../lib/apiClient";

const EMPTY_FORM = {
  id: "", provider: "openai", model_name: "gpt-image-1", base_url: "",
  size: "1024x1024", quality: "standard",
};

interface AddImageGenModelModalProps {
  open: boolean;
  onClose: () => void;
  apiBaseUrl: string;
  adminToken: string;
  onAdded: () => void;
  /** Pass an existing registry entry to edit it in place instead of adding a new one. */
  editing?: Record<string, any> | null;
}

export const AddImageGenModelModal: React.FC<AddImageGenModelModalProps> = ({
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
      // POST /engine/image-gen-models is an upsert, same as /engine/models —
      // posting an existing id replaces that entry, so editing reuses add().
      await api.imageGenModels.add(form);
      onAdded();
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : `Failed to ${isEditing ? "save" : "add"} image-gen model`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={isEditing ? "Edit Image-Gen Model" : "Add Image-Gen Model"} size="sm" stacked>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <label style={{ fontSize: 11, color: "var(--text-secondary)" }}>
          Id
          <input
            className="inp" placeholder="my-image-model" value={form.id} disabled={isEditing}
            onChange={e => setForm((p: any) => ({ ...p, id: e.target.value }))} style={{ marginTop: 4 }}
          />
          {isEditing && <span style={{ fontSize: 10, color: "var(--text-muted)" }}>Id can't be changed — remove and re-add to rename.</span>}
        </label>
        <label style={{ fontSize: 11, color: "var(--text-secondary)" }}>
          Provider
          <input className="inp" placeholder="openai / gemini / other (OpenAI-compatible)" value={form.provider} onChange={e => setForm((p: any) => ({ ...p, provider: e.target.value }))} style={{ marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 11, color: "var(--text-secondary)" }}>
          Model Name
          <input className="inp" placeholder="gpt-image-1" value={form.model_name} onChange={e => setForm((p: any) => ({ ...p, model_name: e.target.value }))} style={{ marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 11, color: "var(--text-secondary)" }}>
          Base URL
          <input className="inp" placeholder="required unless provider is openai/gemini" value={form.base_url} onChange={e => setForm((p: any) => ({ ...p, base_url: e.target.value }))} style={{ marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 11, color: "var(--text-secondary)" }}>
          Size
          <input className="inp" placeholder="1024x1024" value={form.size} onChange={e => setForm((p: any) => ({ ...p, size: e.target.value }))} style={{ marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 11, color: "var(--text-secondary)" }}>
          Quality
          <input className="inp" placeholder="standard" value={form.quality} onChange={e => setForm((p: any) => ({ ...p, quality: e.target.value }))} style={{ marginTop: 4 }} />
        </label>
        {error && <div style={{ fontSize: 12, color: "var(--error)" }}>{error}</div>}
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn btn-primary" style={{ fontSize: 12 }} disabled={saving || !form.id.trim()} onClick={handleSave}>
            {saving ? "Saving…" : isEditing ? "Save Changes" : "Add Image-Gen Model"}
          </button>
          <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </Modal>
  );
};
