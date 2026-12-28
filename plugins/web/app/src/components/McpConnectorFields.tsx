import React from "react";
import { KVPairEditor } from "./KVPairEditor";
import { KVPair } from "../lib/kvPairs";
import { McpConnectorFormState, McpAuthMode, OauthClientMode } from "../lib/mcpConnector";

// The transport/command/args/url/headers/env + OAuth auth-mode fields for
// "add a new MCP connector" — shared by SessionToolsPanel.tsx's session-scoped
// live-connect form and settings/forms/AddMcpServerModal.tsx's global/config
// form, so the two don't drift out of sync with each other.
// Purely presentational/controlled — owns no state and makes no network
// calls; each caller wires its own state and its own submit/connect logic.

export interface McpConnectorFieldsProps {
  form: McpConnectorFormState;
  onFormChange: (form: McpConnectorFormState) => void;
  envPairs: KVPair[];
  onEnvPairsChange: (pairs: KVPair[]) => void;
  headerPairs: KVPair[];
  onHeaderPairsChange: (pairs: KVPair[]) => void;
  authMode: McpAuthMode;
  onAuthModeChange: (mode: McpAuthMode) => void;
  oauthClientMode: OauthClientMode;
  onOauthClientModeChange: (mode: OauthClientMode) => void;
  oauthClientId: string;
  onOauthClientIdChange: (v: string) => void;
  oauthClientSecret: string;
  onOauthClientSecretChange: (v: string) => void;
}

export const McpConnectorFields: React.FC<McpConnectorFieldsProps> = ({
  form, onFormChange, envPairs, onEnvPairsChange, headerPairs, onHeaderPairsChange,
  authMode, onAuthModeChange, oauthClientMode, onOauthClientModeChange,
  oauthClientId, onOauthClientIdChange, oauthClientSecret, onOauthClientSecretChange,
}) => {
  const set = (patch: Partial<McpConnectorFormState>) => onFormChange({ ...form, ...patch });

  return (
    <>
      <input
        className="inp" placeholder="Name (e.g. brave-search)" value={form.name}
        onChange={e => set({ name: e.target.value })} style={{ fontSize: 12 }}
      />
      <select
        className="inp" value={form.transport}
        onChange={e => set({ transport: e.target.value })} style={{ fontSize: 12 }}
      >
        <option value="stdio">stdio</option>
        <option value="sse">sse</option>
        <option value="http">http</option>
      </select>
      {form.transport === "stdio" ? (
        <>
          <div style={{ fontSize: 10, color: "var(--text-muted)", marginTop: -4 }}>
            OAuth authentication only applies to sse/http connectors — a stdio server is a
            local subprocess, not a network endpoint to sign in to.
          </div>
          <input
            className="inp" placeholder="Command (e.g. npx)" value={form.command}
            onChange={e => set({ command: e.target.value })} style={{ fontSize: 12 }}
          />
          <input
            className="inp" placeholder="Args (space-separated)" value={form.args}
            onChange={e => set({ args: e.target.value })} style={{ fontSize: 12 }}
          />
          <KVPairEditor
            label="Env vars" placeholderKey="KEY" placeholderValue="value or secret:ENV_VAR_NAME"
            pairs={envPairs} onChange={onEnvPairsChange}
          />
        </>
      ) : (
        <>
          <input
            className="inp" placeholder="URL (e.g. http://localhost:8005/mcp)" value={form.url}
            onChange={e => set({ url: e.target.value })} style={{ fontSize: 12 }}
          />
          <KVPairEditor
            label="Headers" placeholderKey="Authorization" placeholderValue="Bearer ... or secret:ENV_VAR_NAME"
            pairs={headerPairs} onChange={onHeaderPairsChange}
          />

          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 2 }}>
            <div className="section-label" style={{ margin: 0 }}>Authentication</div>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button" onClick={() => onAuthModeChange("none")}
                className={authMode === "none" ? "btn btn-primary" : "btn btn-ghost"}
                style={{ fontSize: 11, padding: "4px 10px", flex: 1 }}
              >
                None
              </button>
              <button
                type="button" onClick={() => onAuthModeChange("oauth")}
                className={authMode === "oauth" ? "btn btn-primary" : "btn btn-ghost"}
                style={{ fontSize: 11, padding: "4px 10px", flex: 1 }}
              >
                OAuth
              </button>
            </div>

            {authMode === "oauth" && (
              <div style={{
                display: "flex", flexDirection: "column", gap: 8, padding: 8,
                background: "var(--bg-elevated)", borderRadius: 6,
              }}>
                <label style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 11, cursor: "pointer" }}>
                  <input
                    type="radio" checked={oauthClientMode === "auto"}
                    onChange={() => onOauthClientModeChange("auto")} style={{ marginTop: 2 }}
                  />
                  <span>
                    <b style={{ color: "var(--text-primary)" }}>Register automatically</b>
                    <div style={{ color: "var(--text-muted)" }}>
                      This connector registers itself with the server via Dynamic Client Registration.
                      Works with most OAuth-enabled MCP servers, nothing to set up.
                    </div>
                  </span>
                </label>
                <label style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 11, cursor: "pointer" }}>
                  <input
                    type="radio" checked={oauthClientMode === "custom"}
                    onChange={() => onOauthClientModeChange("custom")} style={{ marginTop: 2 }}
                  />
                  <span>
                    <b style={{ color: "var(--text-primary)" }}>Use your own OAuth client</b>
                    <div style={{ color: "var(--text-muted)" }}>
                      Enter a client ID you registered with the server yourself.
                    </div>
                  </span>
                </label>
                {oauthClientMode === "custom" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingLeft: 22 }}>
                    <input
                      className="inp" placeholder="OAuth Client ID" value={oauthClientId}
                      onChange={e => onOauthClientIdChange(e.target.value)} style={{ fontSize: 12 }}
                    />
                    <input
                      className="inp" placeholder="OAuth Client Secret (optional)" type="password"
                      value={oauthClientSecret} onChange={e => onOauthClientSecretChange(e.target.value)}
                      style={{ fontSize: 12 }}
                    />
                  </div>
                )}
                <div style={{ fontSize: 10, color: "var(--text-muted)" }}>
                  A browser popup will open for you to sign in once you connect.
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
};
