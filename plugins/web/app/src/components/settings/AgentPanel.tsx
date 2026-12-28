import React, { useCallback, useEffect, useState } from "react";
import { createApiClient } from "../../lib/apiClient";
import { ModalSection } from "../ui/Modal";
import { Spinner, SaveResultRow, useSaveResult } from "./common";

interface AgentPanelProps {
  apiBaseUrl: string;
  adminToken: string;
}

export const AgentPanel: React.FC<AgentPanelProps> = ({ apiBaseUrl, adminToken }) => {
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<any>({});
  const { saving, result, run } = useSaveResult();
  const api = createApiClient(apiBaseUrl, adminToken);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await api.config.getAgent();
      setForm({
        name: d.name || "",
        system_prompt: d.system_prompt || "",
        max_iterations: d.max_iterations ?? 50,
        debug: d.debug ?? false,
      });
    } catch { /* silent */ }
    finally { setLoading(false); }
  }, [apiBaseUrl, adminToken]);

  useEffect(() => { load(); }, [load]);

  if (loading) return <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 13 }}><Spinner /> Loading…</div>;

  return (
    <div style={{ maxWidth: 600 }}>
      <ModalSection label="Agent Settings">
        <label style={{ fontSize: 12, color: "var(--text-secondary)" }}>
          Name
          <input className="inp" value={form.name} onChange={e => setForm((p: any) => ({ ...p, name: e.target.value }))} style={{ marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 12, color: "var(--text-secondary)" }}>
          Max Iterations
          <input className="inp" type="number" value={form.max_iterations} onChange={e => setForm((p: any) => ({ ...p, max_iterations: parseInt(e.target.value) }))} style={{ marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 12, color: "var(--text-secondary)", display: "flex", alignItems: "center", gap: 10 }}>
          <label className="toggle">
            <input type="checkbox" checked={form.debug} onChange={e => setForm((p: any) => ({ ...p, debug: e.target.checked }))} />
            <span className="toggle-track" />
          </label>
          Debug Mode
          <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>
            — dumps each turn's full raw AI response JSON to logs/sessions/raw_responses/. Applies immediately.
          </span>
        </label>
        <label style={{ fontSize: 12, color: "var(--text-secondary)" }}>
          System Prompt <span className="badge badge-yellow" style={{ marginLeft: 6, verticalAlign: "middle" }}>breaking</span>
          <textarea
            className="inp" rows={6} value={form.system_prompt}
            onChange={e => setForm((p: any) => ({ ...p, system_prompt: e.target.value }))}
            style={{ marginTop: 4, fontFamily: "var(--font-geist-mono)", fontSize: 11, resize: "vertical" }}
          />
        </label>
        <SaveResultRow
          saving={saving} result={result} label="Save Agent Config"
          onClick={() => run(() => api.config.patchAgent({
            name: form.name, max_iterations: form.max_iterations, debug: form.debug, system_prompt: form.system_prompt,
          }))}
        />
      </ModalSection>
    </div>
  );
};
