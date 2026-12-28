import React, { useState } from "react";
import { Modal } from "../../ui/Modal";
import { KVPair, kvPairsToObject } from "../../../lib/kvPairs";
import { McpConnectorFields } from "../../McpConnectorFields";
import {
  EMPTY_MCP_CONNECTOR_FORM, McpConnectorFormState,
  McpAuthMode, OauthClientMode, oauthClientIdMissing,
} from "../../../lib/mcpConnector";
import { useMcpOauthConnect } from "../../../hooks/useMcpOauthConnect";

interface AddMcpServerModalProps {
  open: boolean;
  onClose: () => void;
  apiBaseUrl: string;
  adminToken: string;
  onAdded: () => void;
}

export const AddMcpServerModal: React.FC<AddMcpServerModalProps> = ({ open, onClose, apiBaseUrl, adminToken, onAdded }) => {
  const [form, setForm] = useState<McpConnectorFormState>(EMPTY_MCP_CONNECTOR_FORM);
  const [envPairs, setEnvPairs] = useState<KVPair[]>([]);
  const [headerPairs, setHeaderPairs] = useState<KVPair[]>([]);
  const [authMode, setAuthMode] = useState<McpAuthMode>("none");
  const [oauthClientMode, setOauthClientMode] = useState<OauthClientMode>("auto");
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");

  const { busy, pending, error, connect, dismiss } = useMcpOauthConnect();

  const reset = () => {
    setForm(EMPTY_MCP_CONNECTOR_FORM);
    setEnvPairs([]);
    setHeaderPairs([]);
    setAuthMode("none");
    setOauthClientMode("auto");
    setOauthClientId("");
    setOauthClientSecret("");
    dismiss();
  };

  const handleSave = async () => {
    if (!form.name.trim()) return;
    const body: Record<string, unknown> = { name: form.name.trim(), transport: form.transport };
    if (form.transport === "stdio") {
      body.command = form.command.trim();
      body.args = form.args.trim() ? form.args.trim().split(/\s+/) : [];
      body.env = kvPairsToObject(envPairs);
    } else {
      body.url = form.url.trim();
      body.headers = kvPairsToObject(headerPairs);
      if (authMode === "oauth") {
        body.auth = {
          mode: "oauth",
          client_id: oauthClientMode === "custom" ? oauthClientId.trim() : "",
          client_secret: oauthClientMode === "custom" ? oauthClientSecret.trim() : "",
        };
      }
    }

    const result = await connect(apiBaseUrl, adminToken, body);
    if (result.ok) {
      reset();
      onAdded();
      onClose();
    }
    // On failure, connect() already set its own `error` — stay open so the
    // operator can see it and retry without re-typing everything.
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Add MCP Server"
      subtitle="Registers a new entry in mcp_clients.json — active for every future session, including after a restart. To connect it live into a session that's already running, use that session's own Tools panel instead."
      size="sm"
      stacked
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <McpConnectorFields
          form={form} onFormChange={setForm}
          envPairs={envPairs} onEnvPairsChange={setEnvPairs}
          headerPairs={headerPairs} onHeaderPairsChange={setHeaderPairs}
          authMode={authMode} onAuthModeChange={setAuthMode}
          oauthClientMode={oauthClientMode} onOauthClientModeChange={setOauthClientMode}
          oauthClientId={oauthClientId} onOauthClientIdChange={setOauthClientId}
          oauthClientSecret={oauthClientSecret} onOauthClientSecretChange={setOauthClientSecret}
        />
        {pending && (
          <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
            Waiting for you to finish signing in, in the popup window…
          </div>
        )}
        {error && <div style={{ fontSize: 12, color: "var(--error)" }}>{error}</div>}
        <div style={{ display: "flex", gap: 8 }}>
          <button
            className="btn btn-primary" style={{ fontSize: 12 }}
            disabled={busy || pending || !form.name.trim() || oauthClientIdMissing(authMode, oauthClientMode, oauthClientId)}
            onClick={handleSave}
          >
            {busy || pending ? "Adding…" : "Add"}
          </button>
          <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </Modal>
  );
};
