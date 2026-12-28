import React, { useState } from "react";
import { Modal } from "../../ui/Modal";
import { createApiClient, ApiError } from "../../../lib/apiClient";

interface ImportMcpConfigModalProps {
  open: boolean;
  onClose: () => void;
  apiBaseUrl: string;
  adminToken: string;
  onImported: () => void;
}

export const ImportMcpConfigModal: React.FC<ImportMcpConfigModalProps> = ({ open, onClose, apiBaseUrl, adminToken, onImported }) => {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const handleImport = async () => {
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      setMsg({ ok: false, text: "Not valid JSON." });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const api = createApiClient(apiBaseUrl, adminToken);
      const d = await api.config.importMcpClients(payload);
      const parts = [];
      if (d.added?.length) parts.push(`added: ${d.added.join(", ")}`);
      if (d.skipped?.length) parts.push(`skipped (already exist): ${d.skipped.map((s: any) => s.name).join(", ")}`);
      setMsg({ ok: true, text: parts.join(" — ") || "Nothing to import." });
      setText("");
      onImported();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : "Import failed" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Paste MCP Config"
      subtitle={'Accepts a Claude-Desktop/Cursor-style {"mcpServers": {...}} blob, a bare {name: {...}} dict, or this project\'s native entry shape.'}
      size="md"
      stacked
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <textarea
          className="inp" rows={8}
          value={text}
          onChange={e => setText(e.target.value)}
          placeholder='{"mcpServers": {"my-server": {"command": "npx", "args": ["-y", "some-mcp-server"]}}}'
          style={{ fontFamily: "var(--font-geist-mono)", fontSize: 11, resize: "vertical" }}
        />
        {msg && <div style={{ fontSize: 11, color: msg.ok ? "var(--success)" : "var(--error)" }}>{msg.text}</div>}
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn btn-primary" style={{ fontSize: 12 }} disabled={busy || !text.trim()} onClick={handleImport}>
            {busy ? "Importing…" : "Import"}
          </button>
          <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={onClose}>Close</button>
        </div>
      </div>
    </Modal>
  );
};
