import React, { useState, useEffect, useCallback, useRef } from "react";
import { SessionTool } from "../../types";
import { apiFetch } from "../../lib/api";
import { KVPair, kvPairsToObject } from "../../lib/kvPairs";
import { McpConnectorFields } from "../McpConnectorFields";
import {
  EMPTY_MCP_CONNECTOR_FORM, McpConnectorFormState,
  McpAuthMode, OauthClientMode, oauthClientIdMissing,
} from "../../lib/mcpConnector";
import { Icon, Spinner } from "../ui/Icon";
import { Switch } from "../ui/primitives";

const SELF_CONFIG_TOOL_NAMES = ["set_position_model", "add_model_reference", "toggle_tool", "add_mcp_client_live"];

interface ToolsMenuProps {
  apiBaseUrl: string;
  adminToken: string;
  sessionId: string;
  refreshTick: number;
  oauthError?: { mcpName: string; error: string } | null;
  onDismissOauthError?: () => void;
  oauthAuthorizeUrl?: { flowId: string; mcpName: string; authorizeUrl: string } | null;
  toolWarnings?: string[];
  onManageDefaults: () => void;
}

// Session-scoped tool registry as a compact popover anchored to the
// composer — enable/disable, live-connect an MCP client (incl. OAuth),
// hot-load self-config tools, rebuild. Backs /engine/sessions/{id}/tools*.
export const ToolsMenu: React.FC<ToolsMenuProps> = ({
  apiBaseUrl, adminToken, sessionId, refreshTick, oauthError, onDismissOauthError, oauthAuthorizeUrl, toolWarnings, onManageDefaults,
}) => {
  const [open, setOpen] = useState(false);
  const [tools, setTools] = useState<SessionTool[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [showMcpForm, setShowMcpForm] = useState(false);
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpForm, setMcpForm] = useState<McpConnectorFormState>(EMPTY_MCP_CONNECTOR_FORM);
  const [envPairs, setEnvPairs] = useState<KVPair[]>([]);
  const [headerPairs, setHeaderPairs] = useState<KVPair[]>([]);
  const [authMode, setAuthMode] = useState<McpAuthMode>("none");
  const [oauthClientMode, setOauthClientMode] = useState<OauthClientMode>("auto");
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [pendingOauth, setPendingOauth] = useState<{ mcpName: string; flowId: string } | null>(null);
  const oauthPopupRef = useRef<Window | null>(null);
  const handledAuthorizeFlowRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => { if (refreshTick > 0) setPendingOauth(null); }, [refreshTick]);

  // Navigate the popup opened synchronously on click once the backend
  // learns the real authorize_url (tool_oauth_authorize_url WS event).
  useEffect(() => {
    if (!oauthAuthorizeUrl || !pendingOauth) return;
    if (oauthAuthorizeUrl.flowId !== pendingOauth.flowId) return;
    if (handledAuthorizeFlowRef.current === oauthAuthorizeUrl.flowId) return;
    handledAuthorizeFlowRef.current = oauthAuthorizeUrl.flowId;
    const popup = oauthPopupRef.current;
    if (popup && !popup.closed) {
      try { popup.location.href = oauthAuthorizeUrl.authorizeUrl; }
      catch { window.open(oauthAuthorizeUrl.authorizeUrl, "_blank"); }
    } else {
      window.open(oauthAuthorizeUrl.authorizeUrl, "_blank");
    }
  }, [oauthAuthorizeUrl, pendingOauth]);

  useEffect(() => {
    if (oauthError || pendingOauth) setOpen(true);
  }, [oauthError, pendingOauth]);

  const loadTools = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, `/engine/sessions/${encodeURIComponent(sessionId)}/tools`);
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        setError(r.status === 404 ? null : d.detail || "Couldn't load tools.");
        setTools([]);
        return;
      }
      setTools((await r.json()).tools ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load tools.");
    } finally {
      setLoading(false);
    }
  }, [apiBaseUrl, adminToken, sessionId]);

  useEffect(() => { loadTools(); }, [loadTools, refreshTick]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("mousedown", onDown); };
  }, [open]);

  const patchTool = (name: string, enable: boolean) =>
    apiFetch(apiBaseUrl, adminToken, `/engine/sessions/${encodeURIComponent(sessionId)}/tools/${encodeURIComponent(name)}/${enable ? "enable" : "disable"}`, { method: "PATCH" })
      .then(r => r.ok).catch(() => false);

  const toggleTool = async (name: string, enable: boolean) => {
    setBusy(name);
    setError(null);
    if (await patchTool(name, enable)) setTools(prev => prev.map(t => t.name === name ? { ...t, enabled: enable } : t));
    else setError(`Couldn't ${enable ? "turn on" : "turn off"} ${name}. Toggling tools needs the admin token.`);
    setBusy(null);
  };

  const toggleGroup = async (group: string, enable: boolean) => {
    setBusy(`group:${group}`);
    setError(null);
    const groupTools = tools.filter(t => t.group === group);
    const results = await Promise.all(groupTools.map(async t => ({ name: t.name, ok: await patchTool(t.name, enable) })));
    const failed = new Set(results.filter(r => !r.ok).map(r => r.name));
    setTools(prev => prev.map(t => (t.group === group && !failed.has(t.name)) ? { ...t, enabled: enable } : t));
    if (failed.size) setError(`Couldn't change: ${[...failed].join(", ")}`);
    setBusy(null);
  };

  const postAction = async (path: string, key: string, failMsg: string) => {
    setBusy(key);
    setError(null);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, path, { method: "POST" });
      if (!r.ok) { const d = await r.json().catch(() => ({})); setError(d.detail || failMsg); return; }
      await loadTools();
    } catch (e) {
      setError(e instanceof Error ? e.message : failMsg);
    } finally {
      setBusy(null);
    }
  };

  const addMcpClient = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!mcpForm.name.trim() || mcpBusy) return;
    const isOauth = mcpForm.transport !== "stdio" && authMode === "oauth";

    // Opened before any await so the popup blocker treats it as user-initiated.
    let popup: Window | null = null;
    if (isOauth) {
      popup = window.open("about:blank", "oauth_popup", "width=520,height=680");
      if (!popup) { setMcpError("Popup blocked. Allow popups for this site and try again."); return; }
      popup.document.title = "Connecting…";
      popup.document.body.innerHTML = "<p style=\"font:13px sans-serif;color:#666;padding:24px\">Waiting for the server…</p>";
      oauthPopupRef.current = popup;
    }

    setMcpBusy(true);
    setMcpError(null);
    try {
      const body: Record<string, unknown> = { name: mcpForm.name.trim(), transport: mcpForm.transport };
      if (mcpForm.transport === "stdio") {
        body.command = mcpForm.command.trim();
        body.args = mcpForm.args.trim() ? mcpForm.args.trim().split(/\s+/) : [];
        body.env = kvPairsToObject(envPairs);
      } else {
        body.url = mcpForm.url.trim();
        body.headers = kvPairsToObject(headerPairs);
        if (isOauth) {
          body.auth = {
            mode: "oauth",
            client_id: oauthClientMode === "custom" ? oauthClientId.trim() : "",
            client_secret: oauthClientMode === "custom" ? oauthClientSecret.trim() : "",
          };
        }
      }
      const r = await apiFetch(apiBaseUrl, adminToken, `/engine/sessions/${encodeURIComponent(sessionId)}/tools/mcp-client`, {
        method: "POST", body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setMcpError(d.detail || "Couldn't connect that MCP server."); popup?.close(); return; }

      const connectedName = mcpForm.name.trim();
      setMcpForm(EMPTY_MCP_CONNECTOR_FORM);
      setEnvPairs([]);
      setHeaderPairs([]);
      setAuthMode("none");
      setOauthClientMode("auto");
      setOauthClientId("");
      setOauthClientSecret("");
      setShowMcpForm(false);

      if (d.pending) {
        handledAuthorizeFlowRef.current = null;
        setPendingOauth({ mcpName: connectedName, flowId: d.flow_id });
      } else {
        popup?.close();
        await loadTools();
      }
    } catch (err) {
      setMcpError(err instanceof Error ? err.message : "Couldn't connect.");
      popup?.close();
    } finally {
      setMcpBusy(false);
    }
  };

  const enabledCount = tools.filter(t => t.enabled).length;
  const hasSelfConfig = SELF_CONFIG_TOOL_NAMES.every(n => tools.some(t => t.name === n));
  const q = filter.trim().toLowerCase();

  const groups: { group: string; items: SessionTool[] }[] = [];
  for (const t of tools) {
    let g = groups.find(x => x.group === t.group);
    if (!g) { g = { group: t.group, items: [] }; groups.push(g); }
    g.items.push(t);
  }
  const visibleGroups = groups
    .map(g => ({ ...g, items: q ? g.items.filter(t => t.name.toLowerCase().includes(q) || g.group.toLowerCase().includes(q)) : g.items }))
    .filter(g => g.items.length > 0);

  const warnCount = toolWarnings?.length ?? 0;

  return (
    <div ref={rootRef} style={{ position: "static" }}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        aria-haspopup="dialog"
        style={{
          display: "inline-flex", alignItems: "center", gap: 6, height: 32, padding: "0 10px", borderRadius: 9, cursor: "pointer",
          fontSize: 12.5, fontWeight: 500,
          border: `1px solid ${open ? "var(--brand-line)" : "transparent"}`,
          background: open ? "var(--brand-soft)" : "var(--glass)",
          color: open ? "var(--text-primary)" : "var(--text-secondary)",
        }}
      >
        <Icon name="tools" size={15} />
        Tools{tools.length > 0 && <> · {enabledCount} on</>}
        {warnCount > 0 && <span className="dot" style={{ width: 7, height: 7, background: "var(--warning)" }} aria-label={`${warnCount} startup warnings`} role="img" />}
        {loading && <Spinner size={11} />}
      </button>

      {open && (
        <div role="dialog" aria-label="Tools for this session" className="animate-rise" style={{
          position: "absolute", left: 0, bottom: "calc(100% + 8px)", width: "min(460px, 100%)", maxHeight: "min(520px, 62vh)",
          display: "flex", flexDirection: "column", borderRadius: 16, background: "#0E1018",
          border: "1px solid var(--line-strong)", boxShadow: "var(--shadow-pop)", zIndex: 20, overflow: "hidden",
        }}>
          <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8, padding: "14px 16px 10px" }}>
            <div style={{ display: "flex", flexDirection: "column" }}>
              <span style={{ fontSize: 14, fontWeight: 600 }}>Tools for this session</span>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Changes apply here only, right away.</span>
            </div>
            <button className="btn btn-quiet btn-sm btn-icon" aria-label="Close tools" onClick={() => setOpen(false)}><Icon name="close" size={14} /></button>
          </div>

          <div style={{ padding: "0 16px 10px" }}>
            <label className="sr-only" htmlFor="tools-filter">Filter tools</label>
            <input id="tools-filter" type="search" className="inp" placeholder={`Filter ${tools.length} tools`} value={filter} onChange={e => setFilter(e.target.value)} />
          </div>

          <div style={{ overflowY: "auto", padding: "0 8px 8px", display: "flex", flexDirection: "column", gap: 2 }}>
            {warnCount > 0 && (
              <div style={{ margin: "0 8px 8px", padding: "8px 10px", borderRadius: 10, background: "var(--warning-soft)", fontSize: 12.5 }}>
                <div style={{ fontWeight: 600, color: "var(--warning)", marginBottom: 2 }}>Didn't connect when this session started</div>
                {toolWarnings!.map((w, i) => <div key={i} style={{ color: "var(--text-secondary)", overflowWrap: "anywhere" }}>{w}</div>)}
              </div>
            )}
            {error && <div role="alert" style={{ margin: "0 8px 6px", fontSize: 12.5, color: "var(--error)" }}>{error}</div>}
            {tools.length === 0 && !loading && !error && (
              <div style={{ padding: "12px 8px", fontSize: 13, color: "var(--text-muted)" }}>
                Tools load once the session has started. Send a message first.
              </div>
            )}

            {visibleGroups.map(g => {
              const all = groups.find(x => x.group === g.group)!.items;
              const onCount = all.filter(t => t.enabled).length;
              const expanded = expandedGroup === g.group || !!q;
              return (
                <div key={g.group} style={{ borderRadius: 10, background: expanded ? "var(--glass)" : "transparent" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 8px" }}>
                    <button type="button" onClick={() => setExpandedGroup(expanded && !q ? null : g.group)} aria-expanded={expanded}
                      style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 8, background: "none", border: 0, cursor: "pointer", textAlign: "left", padding: 0 }}>
                      <Icon name="chevronRight" size={13} style={{ color: "var(--text-muted)", transform: expanded ? "rotate(90deg)" : undefined, transition: "transform .12s", flexShrink: 0 }} />
                      <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                        <span style={{ fontSize: 13.5, fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{g.group}</span>
                        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{onCount} of {all.length} on</span>
                      </span>
                    </button>
                    {busy === `group:${g.group}` && <Spinner size={12} />}
                    <Switch label={`All tools in ${g.group}`} checked={onCount === all.length} disabled={!!busy} onChange={v => toggleGroup(g.group, v)} />
                  </div>
                  {expanded && g.items.map(t => (
                    <div key={t.name} style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 8px 6px 29px" }}>
                      <span className="mono" style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: t.enabled ? "var(--text-primary)" : "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.name}</span>
                      {t.permission === "approval_required" && !t.always_allowed && <span className="badge badge-yellow" title="Asks before running">asks</span>}
                      {busy === t.name && <Spinner size={12} />}
                      <Switch label={t.name} checked={t.enabled} disabled={busy === t.name} onChange={v => toggleTool(t.name, v)} />
                    </div>
                  ))}
                </div>
              );
            })}

            {showMcpForm && (
              <form onSubmit={addMcpClient} style={{ margin: "6px 8px", padding: 12, borderRadius: 12, border: "1px solid var(--brand-line)", background: "rgba(139,92,246,.06)", display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ fontSize: 13.5, fontWeight: 600 }}>Connect an MCP server to this session</div>
                <McpConnectorFields
                  form={mcpForm} onFormChange={setMcpForm}
                  envPairs={envPairs} onEnvPairsChange={setEnvPairs}
                  headerPairs={headerPairs} onHeaderPairsChange={setHeaderPairs}
                  authMode={authMode} onAuthModeChange={setAuthMode}
                  oauthClientMode={oauthClientMode} onOauthClientModeChange={setOauthClientMode}
                  oauthClientId={oauthClientId} onOauthClientIdChange={setOauthClientId}
                  oauthClientSecret={oauthClientSecret} onOauthClientSecretChange={setOauthClientSecret}
                />
                {mcpError && <div role="alert" style={{ fontSize: 12.5, color: "var(--error)" }}>{mcpError}</div>}
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button type="button" className="btn btn-quiet" onClick={() => setShowMcpForm(false)}>Cancel</button>
                  <button type="submit" className="btn btn-primary" disabled={mcpBusy || !mcpForm.name.trim() || oauthClientIdMissing(authMode, oauthClientMode, oauthClientId)}>
                    {mcpBusy && <Spinner />} Connect
                  </button>
                </div>
              </form>
            )}

            {pendingOauth && (
              <div style={{ margin: "6px 8px", padding: "10px 12px", borderRadius: 12, background: "var(--warning-soft)", display: "flex", alignItems: "center", gap: 10, fontSize: 13 }}>
                <Spinner />
                <span style={{ flex: 1 }}>Finish signing in to <b>{pendingOauth.mcpName}</b> in the popup window.</span>
                <button className="btn btn-quiet btn-sm" onClick={() => setPendingOauth(null)}>Dismiss</button>
              </div>
            )}
            {oauthError && (
              <div role="alert" style={{ margin: "6px 8px", padding: "10px 12px", borderRadius: 12, background: "var(--error-soft)", display: "flex", alignItems: "flex-start", gap: 10, fontSize: 13 }}>
                <span style={{ flex: 1 }}><b>Couldn't connect {oauthError.mcpName}.</b> <span style={{ color: "var(--text-secondary)" }}>{oauthError.error}</span></span>
                <button className="btn btn-quiet btn-sm" onClick={onDismissOauthError}>Dismiss</button>
              </div>
            )}
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, padding: "10px 12px", borderTop: "1px solid var(--line)" }}>
            {!showMcpForm && <button className="btn btn-quiet btn-sm" onClick={() => setShowMcpForm(true)}><Icon name="plus" size={13} /> Connect MCP server</button>}
            {!hasSelfConfig && tools.length > 0 && (
              <button className="btn btn-quiet btn-sm" disabled={!!busy} onClick={() => postAction(`/engine/sessions/${encodeURIComponent(sessionId)}/tools/self-config`, "self", "Couldn't add self-config tools.")}
                title="Lets the agent switch models, toggle tools and add MCP servers itself (each asks first)">
                {busy === "self" && <Spinner size={12} />} Add self-config tools
              </button>
            )}
            <button className="btn btn-quiet btn-sm" disabled={!!busy} onClick={() => postAction(`/engine/sessions/${encodeURIComponent(sessionId)}/rebuild`, "rebuild", "Rebuild failed.")}
              title="Reload this session's tools from the current config. History is kept; per-session toggles reset.">
              {busy === "rebuild" ? <Spinner size={12} /> : <Icon name="refresh" size={13} />} Reload from config
            </button>
            <button className="btn btn-quiet btn-sm" style={{ marginLeft: "auto" }} onClick={() => { setOpen(false); onManageDefaults(); }}>Manage defaults</button>
          </div>
        </div>
      )}
    </div>
  );
};
