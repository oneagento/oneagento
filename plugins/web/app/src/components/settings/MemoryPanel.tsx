import React, { useCallback, useEffect, useState } from "react";
import { createApiClient } from "../../lib/apiClient";
import { ModalSection } from "../ui/Modal";
import { Spinner, SaveResultRow, useSaveResult } from "./common";

interface MemoryPanelProps {
  apiBaseUrl: string;
  adminToken: string;
}

export const MemoryPanel: React.FC<MemoryPanelProps> = ({ apiBaseUrl, adminToken }) => {
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<any>({});
  const { saving, result, run } = useSaveResult();
  const api = createApiClient(apiBaseUrl, adminToken);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await api.config.getMemory();
      setForm({
        enabled: d.enabled ?? true,
        backend: d.backend || "",
        max_context_entries: d.max_context_entries ?? 10,
      });
    } catch { /* silent */ }
    finally { setLoading(false); }
  }, [apiBaseUrl, adminToken]);

  useEffect(() => { load(); }, [load]);

  if (loading) return <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 13 }}><Spinner /> Loading…</div>;

  return (
    <div style={{ maxWidth: 500 }}>
      <ModalSection label="Memory" badge={<span className="badge badge-red">rebuild_required</span>}>
        <label style={{ fontSize: 12, color: "var(--text-secondary)", display: "flex", alignItems: "center", gap: 10 }}>
          <label className="toggle">
            <input type="checkbox" checked={form.enabled} onChange={e => setForm((p: any) => ({ ...p, enabled: e.target.checked }))} />
            <span className="toggle-track" />
          </label>
          Memory Enabled
        </label>
        <label style={{ fontSize: 12, color: "var(--text-secondary)" }}>
          Backend
          <input className="inp" value={form.backend || ""} onChange={e => setForm((p: any) => ({ ...p, backend: e.target.value }))} style={{ marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 12, color: "var(--text-secondary)" }}>
          Max Context Entries
          <input className="inp" type="number" value={form.max_context_entries} onChange={e => setForm((p: any) => ({ ...p, max_context_entries: parseInt(e.target.value) }))} style={{ marginTop: 4 }} />
        </label>
        <SaveResultRow saving={saving} result={result} label="Save Memory Config" onClick={() => run(() => api.config.patchMemory(form))} />
      </ModalSection>
    </div>
  );
};
