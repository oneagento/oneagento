import React, { useCallback, useEffect, useState } from "react";
import { createApiClient } from "../../lib/apiClient";
import { ModalSection } from "../ui/Modal";
import { Spinner, SaveResultRow, useSaveResult } from "./common";

interface NotificationsPanelProps {
  apiBaseUrl: string;
  adminToken: string;
}

export const NotificationsPanel: React.FC<NotificationsPanelProps> = ({ apiBaseUrl, adminToken }) => {
  const [loading, setLoading] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const { saving, result, run } = useSaveResult();
  const api = createApiClient(apiBaseUrl, adminToken);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await api.config.getNotifications();
      setEnabled(!!d.enabled);
    } catch { /* silent */ }
    finally { setLoading(false); }
  }, [apiBaseUrl, adminToken]);

  useEffect(() => { load(); }, [load]);

  if (loading) return <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 13 }}><Spinner /> Loading…</div>;

  return (
    <div style={{ maxWidth: 500 }}>
      <ModalSection
        label="Notifications"
        note="Configured notification sources (Discord, Telegram, watched files, webhooks — set up via Environment Variables) feed the agent as instructions. This is the master on/off switch."
      >
        <label style={{ fontSize: 12, color: "var(--text-secondary)", display: "flex", alignItems: "center", gap: 10 }}>
          <label className="toggle">
            <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
            <span className="toggle-track" />
          </label>
          Notifications Enabled
        </label>
        <SaveResultRow saving={saving} result={result} label="Save Notifications Config" onClick={() => run(() => api.config.patchNotifications({ enabled }))} />
      </ModalSection>
    </div>
  );
};
