import React, { useState } from "react";
import { Modal } from "../../ui/Modal";
import { createApiClient, ApiError } from "../../../lib/apiClient";

interface AddEnvVarModalProps {
  open: boolean;
  onClose: () => void;
  apiBaseUrl: string;
  adminToken: string;
  onAdded: () => void;
}

export const AddEnvVarModal: React.FC<AddEnvVarModalProps> = ({ open, onClose, apiBaseUrl, adminToken, onAdded }) => {
  const [key, setKey] = useState("");
  const [val, setVal] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    const k = key.trim().toUpperCase();
    if (!k || !val) return;
    setSaving(true);
    setError(null);
    try {
      const api = createApiClient(apiBaseUrl, adminToken);
      await api.env.set(k, val);
      setKey("");
      setVal("");
      onAdded();
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Add Custom Variable" size="sm" stacked>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <input
          className="inp"
          autoFocus
          value={key}
          onChange={e => setKey(e.target.value.replace(/[^a-zA-Z0-9_]/g, "").toUpperCase())}
          placeholder="VARIABLE_NAME"
          style={{ fontFamily: "var(--font-geist-mono)" }}
        />
        <input
          className="inp"
          type="password"
          value={val}
          onChange={e => setVal(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") handleSave(); }}
          placeholder="Value…"
          style={{ fontFamily: "var(--font-geist-mono)" }}
        />
        {error && <div style={{ fontSize: 12, color: "var(--error)" }}>{error}</div>}
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn btn-primary" style={{ fontSize: 12 }} disabled={saving || !key.trim() || !val} onClick={handleSave}>
            {saving ? "Saving…" : "Save"}
          </button>
          <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </Modal>
  );
};
