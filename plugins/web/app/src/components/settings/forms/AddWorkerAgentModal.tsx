import React, { useState } from "react";
import { Modal } from "../../ui/Modal";
import { KVPairEditor } from "../../KVPairEditor";
import { KVPair, kvPairsToObject } from "../../../lib/kvPairs";
import { createApiClient, ApiError } from "../../../lib/apiClient";

interface AddWorkerAgentModalProps {
  open: boolean;
  onClose: () => void;
  apiBaseUrl: string;
  adminToken: string;
  onAdded: () => void;
}

export const AddWorkerAgentModal: React.FC<AddWorkerAgentModalProps> = ({ open, onClose, apiBaseUrl, adminToken, onAdded }) => {
  const [form, setForm] = useState({ name: "", command: "", args: "", description: "" });
  const [envPairs, setEnvPairs] = useState<KVPair[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    if (!form.name.trim() || !form.command.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const api = createApiClient(apiBaseUrl, adminToken);
      await api.config.addWorkerAgent({
        name: form.name.trim(),
        command: form.command.trim(),
        args: form.args.trim() ? form.args.trim().split(/\s+/) : [],
        env: kvPairsToObject(envPairs),
        description: form.description.trim(),
      });
      setForm({ name: "", command: "", args: "", description: "" });
      setEnvPairs([]);
      onAdded();
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to add worker agent");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Add Worker Agent"
      subtitle="Spawned as a subprocess exposing an MCP stdio server — the orchestrator discovers its tools. Takes effect on session rebuild."
      size="sm"
      stacked
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <input className="inp" placeholder="Name" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
        <input className="inp" placeholder="Command (e.g. python)" value={form.command} onChange={e => setForm(f => ({ ...f, command: e.target.value }))} />
        <input className="inp" placeholder="Args (space-separated)" value={form.args} onChange={e => setForm(f => ({ ...f, args: e.target.value }))} />
        <input className="inp" placeholder="Description (optional)" value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} />
        <KVPairEditor label="Env vars" placeholderKey="KEY" placeholderValue="value or secret:ENV_VAR_NAME" pairs={envPairs} onChange={setEnvPairs} />
        {error && <div style={{ fontSize: 12, color: "var(--error)" }}>{error}</div>}
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn btn-primary" style={{ fontSize: 12 }} disabled={saving || !form.name.trim() || !form.command.trim()} onClick={handleSave}>
            {saving ? "Adding…" : "Add"}
          </button>
          <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </Modal>
  );
};
