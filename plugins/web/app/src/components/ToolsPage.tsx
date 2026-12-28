import React, { useCallback, useEffect, useState } from "react";
import type { HealthWarning } from "../App";
import { createApiClient, ApiError } from "../lib/apiClient";
import { recordImpact } from "../lib/pendingApply";
import { AddMcpServerModal } from "./settings/forms/AddMcpServerModal";
import { ImportMcpConfigModal } from "./settings/forms/ImportMcpConfigModal";
import { AddWorkerAgentModal } from "./settings/forms/AddWorkerAgentModal";
import { Icon, Spinner } from "./ui/Icon";
import { EmptyState, Notice, PageHeader, StatusDot, StatusPill, Switch } from "./ui/primitives";

interface Props { apiBaseUrl: string; adminToken: string; warnings: HealthWarning[] }

interface ServerState { name: string; enabled: boolean; disabled_tools: string[] }
interface McpClientCfg { name: string; transport?: string; url?: string | null; command?: string | null; auth_mode?: string }
type Section = "mcp_clients" | "worker_agents";

interface BuiltinGroup {
  section: string;
  field: string;
  label: string;
  detail: (cfg: Record<string, any>) => string;
  warn?: string;
}

const BUILTINS: BuiltinGroup[] = [
  { section: "file_ops_tools", field: "enabled", label: "File operations", detail: c => {
    const conf = c.file_ops_tools?.confine_to;
    return `Read, write, edit, move, delete · ${Array.isArray(conf) && conf.length ? `confined to ${conf.join(", ")}` : "not confined"}`;
  } },
  { section: "command_tools", field: "enabled", label: "Commands", detail: c => {
    const ct = c.command_tools ?? {};
    return `Run shell commands · ${ct.auto_approve?.length ?? 0} allowed without asking, ${ct.deny?.length ?? 0} refused`;
  }, warn: "Runs real commands on this machine." },
  { section: "scheduler", field: "enabled", label: "Scheduler", detail: () => "Lets the agent schedule its own future turns" },
  { section: "skills", field: "self_config_enabled", label: "Self-config", detail: () => "Agent may switch models, toggle tools and add MCP servers (each asks first)" },
  { section: "send_file_tool", field: "enabled", label: "Send file", detail: c => `Send files to the user · up to ${Math.round((c.send_file_tool?.max_file_size_bytes ?? 0) / 1048576)} MB` },
  { section: "image_tools", field: "enabled", label: "Image tools", detail: () => "Save images, take screenshots, read text from images" },
  { section: "image_gen_tools", field: "enabled", label: "Image generation", detail: () => "Needs an image model in Settings › Models" },
  { section: "audio_tools", field: "enabled", label: "Audio", detail: () => "Transcribe, speak, record (needs ffmpeg)" },
  { section: "sub_agents", field: "enabled", label: "Sub-agents", detail: c => `Spawn helper agents · up to ${c.sub_agents?.max_concurrent ?? "?"} at once per session` },
];

const RuleList: React.FC<{
  title: string; tone: "ok" | "error"; items: string[]; busy: boolean;
  onChange: (next: string[]) => void; placeholder: string;
}> = ({ title, tone, items, busy, onChange, placeholder }) => {
  const [draft, setDraft] = useState("");
  const color = tone === "ok" ? "var(--success)" : "var(--error)";
  const add = () => {
    const v = draft.trim();
    if (!v || items.includes(v)) return;
    onChange([...items, v]);
    setDraft("");
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      <span style={{ fontSize: 12, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color }}>{title}</span>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {items.length === 0 && <span style={{ fontSize: 13, color: "var(--text-muted)" }}>None</span>}
        {items.map(it => (
          <span key={it} className="mono" style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12.5, padding: "3px 4px 3px 10px", borderRadius: 8, background: tone === "ok" ? "rgba(52,211,153,.10)" : "rgba(251,113,133,.10)" }}>
            {it}
            <button type="button" className="btn btn-quiet btn-sm btn-icon" aria-label={`Remove ${it}`} disabled={busy} onClick={() => onChange(items.filter(x => x !== it))} style={{ minHeight: 24, width: 24 }}>
              <Icon name="close" size={12} />
            </button>
          </span>
        ))}
      </div>
      <form onSubmit={e => { e.preventDefault(); add(); }} style={{ display: "flex", gap: 6 }}>
        <label className="sr-only" htmlFor={`rule-${title}`}>Add to {title}</label>
        <input id={`rule-${title}`} className="inp mono" value={draft} onChange={e => setDraft(e.target.value)} placeholder={placeholder} style={{ flex: 1, minWidth: 0 }} />
        <button type="submit" className="btn btn-ghost btn-sm" disabled={busy || !draft.trim()}>Add</button>
      </form>
    </div>
  );
};

export const ToolsPage: React.FC<Props> = ({ apiBaseUrl, adminToken, warnings }) => {
  const api = createApiClient(apiBaseUrl, adminToken);
  const [loading, setLoading] = useState(true);
  const [servers, setServers] = useState<{ mcp_clients: ServerState[]; worker_agents: ServerState[] }>({ mcp_clients: [], worker_agents: [] });
  const [clientCfg, setClientCfg] = useState<Record<string, McpClientCfg>>({});
  const [liveTools, setLiveTools] = useState<Record<string, string[]>>({});
  const [cfg, setCfg] = useState<Record<string, any>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [modal, setModal] = useState<"mcp" | "import" | "worker" | null>(null);

  const load = useCallback(async () => {
    const c = createApiClient(apiBaseUrl, adminToken);
    try {
      const [tools, clients, config] = await Promise.all([c.tools.list(), c.config.listMcpClients(), c.config.getAll()]);
      setServers(tools);
      setClientCfg(Object.fromEntries((clients.mcp_clients ?? []).map((m: McpClientCfg) => [m.name, m])));
      setCfg(config);
      const enabled = [...tools.mcp_clients, ...tools.worker_agents].filter((s: ServerState) => s.enabled);
      const details = await Promise.all(enabled.map(async (s: ServerState) => {
        try {
          const d = await c.tools.get(s.name);
          const names = new Set<string>();
          Object.values(d.live_sessions ?? {}).forEach((rows: any) => (rows as { name: string }[]).forEach(r => names.add(r.name)));
          return [s.name, [...names].sort()] as const;
        } catch { return [s.name, []] as const; }
      }));
      setLiveTools(Object.fromEntries(details));
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : "Couldn't load tools." });
    } finally {
      setLoading(false);
    }
  }, [apiBaseUrl, adminToken]);

  useEffect(() => { load(); }, [load]);

  const act = async (key: string, label: string, fn: () => Promise<any>) => {
    setBusy(key);
    setMsg(null);
    try {
      const d = await fn();
      recordImpact(d?.change_impact, label);
      await load();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : "That change didn't save." });
    } finally {
      setBusy(null);
    }
  };

  const toggleServer = (s: ServerState, on: boolean) =>
    act(`srv:${s.name}`, `${s.name} ${on ? "on" : "off"}`, () => on ? api.tools.enableServer(s.name) : api.tools.disableServer(s.name));
  const toggleServerTool = (server: string, tool: string, on: boolean) =>
    act(`tool:${server}:${tool}`, `${server} · ${tool} ${on ? "on" : "off"}`, () => on ? api.tools.enableTool(server, tool) : api.tools.disableTool(server, tool));
  const removeServer = (section: Section, name: string) => {
    setConfirmRemove(null);
    return act(`rm:${name}`, `Removed ${name}`, () => section === "mcp_clients" ? api.config.removeMcpClient(name) : api.config.removeWorkerAgent(name));
  };
  const toggleBuiltin = (g: BuiltinGroup, on: boolean) =>
    act(`b:${g.section}`, `${g.label} ${on ? "on" : "off"}`, () => api.config.patchRaw(g.section, { [g.field]: on }));
  const setRules = (field: "auto_approve" | "deny", next: string[]) =>
    act(`rules:${field}`, field === "auto_approve" ? "Commands allowed without asking" : "Refused commands", () => api.config.patchRaw("command_tools", { [field]: next }));
  const refreshFromFile = () => act("refresh", "MCP servers reloaded from file", () => api.config.refreshMcpClients());

  const toolWarnings = warnings.filter(w => /mcp|tool|worker/i.test(w.component));
  const ct = cfg.command_tools ?? {};

  const serverCard = (section: Section, s: ServerState) => {
    const c = clientCfg[s.name];
    const transport = section === "worker_agents" ? "worker" : c?.transport ?? "mcp";
    const target = c?.url || c?.command || "";
    const open = expanded === s.name;
    const live = liveTools[s.name] ?? [];
    const allTools = [...new Set([...live, ...s.disabled_tools])].sort();
    return (
      <article key={s.name} style={{
        display: "flex", flexDirection: "column", gap: 10, padding: 16, borderRadius: 16,
        background: s.enabled ? "var(--glass)" : "rgba(255,255,255,.025)", border: "1px solid var(--line)",
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <StatusDot tone={s.enabled ? "ok" : "idle"} />
          <span style={{ fontWeight: 600, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", color: s.enabled ? undefined : "var(--text-secondary)" }}>{s.name}</span>
          <span className="mono badge badge-gray">{transport}{c?.auth_mode === "oauth" ? " · OAuth" : ""}</span>
          {busy === `srv:${s.name}` && <Spinner size={12} />}
          <Switch label={`${s.name} enabled`} checked={s.enabled} disabled={!!busy} onChange={v => toggleServer(s, v)} />
        </div>
        <span style={{ fontSize: 13, color: "var(--text-secondary)" }}>
          {s.enabled ? (live.length ? `${live.length} tools in live sessions` : "On · tools appear once a session uses it") : "Off"}
          {s.disabled_tools.length > 0 && ` · ${s.disabled_tools.length} turned off`}
        </span>
        {target && <span className="mono" style={{ fontSize: 12, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={target}>{target}</span>}
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: "auto" }}>
          <button className="btn btn-ghost btn-sm" aria-expanded={open} onClick={() => setExpanded(open ? null : s.name)} disabled={allTools.length === 0}>
            {open ? "Hide tools" : "Choose tools"}
          </button>
          {confirmRemove === s.name ? (
            <>
              <button className="btn btn-danger btn-sm" onClick={() => removeServer(section, s.name)}>Remove {s.name}</button>
              <button className="btn btn-quiet btn-sm" onClick={() => setConfirmRemove(null)}>Keep</button>
            </>
          ) : (
            <button className="btn btn-quiet btn-sm" style={{ color: "var(--error)" }} onClick={() => setConfirmRemove(s.name)}>Remove</button>
          )}
        </div>
        {open && (
          <div style={{ borderTop: "1px solid var(--line)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 2 }}>
            {allTools.map(t => {
              const on = !s.disabled_tools.includes(t);
              return (
                <div key={t} style={{ display: "flex", alignItems: "center", gap: 10, padding: "5px 0" }}>
                  <span className="mono" style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: on ? undefined : "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis" }}>{t}</span>
                  {busy === `tool:${s.name}:${t}` && <Spinner size={12} />}
                  <Switch label={t} checked={on} disabled={!!busy || !s.enabled} onChange={v => toggleServerTool(s.name, t, v)} />
                </div>
              );
            })}
          </div>
        )}
      </article>
    );
  };

  return (
    <div className="page">
      <div className="page-inner" style={{ maxWidth: 1180 }}>
        <PageHeader
          title="Tools and MCP"
          subtitle="Defaults for new sessions. Any conversation can switch tools on or off from its own Tools button."
          actions={
            <>
              <button className="btn btn-quiet btn-sm" onClick={refreshFromFile} disabled={!!busy}>{busy === "refresh" ? <Spinner size={12} /> : <Icon name="refresh" size={14} />} Reload from file</button>
              <button className="btn btn-ghost" onClick={() => setModal("import")}>Paste config</button>
              <button className="btn btn-primary" onClick={() => setModal("mcp")}><Icon name="plus" size={15} strokeWidth={2.4} /> Connect MCP server</button>
            </>
          }
        />

        {toolWarnings.map(w => <Notice key={w.component} tone={w.level === "error" ? "error" : "warn"} title={`${w.component}:`}>{w.message}</Notice>)}
        {msg && <Notice tone={msg.ok ? "ok" : "error"}>{msg.text}</Notice>}

        {loading ? (
          <div style={{ display: "flex", justifyContent: "center", padding: 40, color: "var(--text-muted)" }}><Spinner size={20} /></div>
        ) : (
          <>
            <section aria-labelledby="mcp-h" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <h2 id="mcp-h" style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>MCP servers</h2>
                <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                  {servers.mcp_clients.filter(s => s.enabled).length} of {servers.mcp_clients.length} on · changes reach live sessions after apply
                </span>
              </div>
              {servers.mcp_clients.length === 0 ? (
                <div className="panel"><EmptyState icon="server" title="No MCP servers yet" action={<button className="btn btn-primary" onClick={() => setModal("mcp")}>Connect one</button>}>
                  MCP servers give the agent new tools: GitHub, search, databases, your own scripts.
                </EmptyState></div>
              ) : (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(280px, 100%), 1fr))", gap: 12 }}>
                  {servers.mcp_clients.map(s => serverCard("mcp_clients", s))}
                </div>
              )}
            </section>

            <section aria-labelledby="bi-h" className="panel" style={{ overflow: "hidden" }}>
              <div className="panel-head">
                <h2 id="bi-h" className="panel-title" style={{ marginRight: "auto" }}>Built-in tools</h2>
                <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>Risky actions ask first; see “asks” in a chat's Tools menu</span>
              </div>
              <div>
                {BUILTINS.filter(g => cfg[g.section] !== undefined).map((g, i) => {
                  const on = !!cfg[g.section]?.[g.field];
                  return (
                    <div key={g.section} style={{ display: "flex", alignItems: "center", gap: 14, padding: "12px 20px", borderTop: i ? "1px solid rgba(255,255,255,.06)" : undefined }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 500, color: on ? undefined : "var(--text-secondary)" }}>{g.label}</div>
                        <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>{g.detail(cfg)}</div>
                        {on && g.warn && <div style={{ fontSize: 12, color: "var(--warning)" }}>{g.warn}</div>}
                      </div>
                      {busy === `b:${g.section}` && <Spinner size={12} />}
                      <Switch label={g.label} checked={on} disabled={!!busy} onChange={v => toggleBuiltin(g, v)} />
                    </div>
                  );
                })}
              </div>
            </section>

            {cfg.command_tools && (
              <section aria-labelledby="cmd-h" className="panel" style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: 14 }}>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
                  <h2 id="cmd-h" style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Command rules</h2>
                  <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>Prefix match: “git status” also allows “git status -s”</span>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(300px, 100%), 1fr))", gap: 18 }}>
                  <RuleList title="Run without asking" tone="ok" items={ct.auto_approve ?? []} busy={busy === "rules:auto_approve"} onChange={v => setRules("auto_approve", v)} placeholder="git status" />
                  <RuleList title="Always refuse" tone="error" items={ct.deny ?? []} busy={busy === "rules:deny"} onChange={v => setRules("deny", v)} placeholder="rm -rf /" />
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <span style={{ fontSize: 12, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--text-muted)" }}>Where commands run</span>
                    <span className="mono" style={{ fontSize: 13 }}>{Array.isArray(ct.confine_to) && ct.confine_to.length ? ct.confine_to.join(", ") : "Anywhere (not confined)"}</span>
                    <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                      Environment: {ct.env_mode === "inherit" ? <StatusPill tone="warn">full, includes secrets</StatusPill> : "scoped (PATH, HOME, LANG only)"}
                    </span>
                  </div>
                </div>
              </section>
            )}

            <section aria-labelledby="wk-h" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div>
                  <h2 id="wk-h" style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Worker agents</h2>
                  <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>Other agents this one can hand tasks to</span>
                </div>
                <button className="btn btn-ghost btn-sm" onClick={() => setModal("worker")}><Icon name="plus" size={14} /> Add worker</button>
              </div>
              {servers.worker_agents.length === 0 ? (
                <div style={{ fontSize: 13, color: "var(--text-muted)" }}>None yet.</div>
              ) : (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(280px, 100%), 1fr))", gap: 12 }}>
                  {servers.worker_agents.map(s => serverCard("worker_agents", s))}
                </div>
              )}
            </section>
          </>
        )}
      </div>

      <AddMcpServerModal open={modal === "mcp"} onClose={() => setModal(null)} apiBaseUrl={apiBaseUrl} adminToken={adminToken} onAdded={() => { recordImpact("rebuild_required", "New MCP server"); load(); }} />
      <ImportMcpConfigModal open={modal === "import"} onClose={() => setModal(null)} apiBaseUrl={apiBaseUrl} adminToken={adminToken} onImported={() => { recordImpact("rebuild_required", "Imported MCP servers"); load(); }} />
      <AddWorkerAgentModal open={modal === "worker"} onClose={() => setModal(null)} apiBaseUrl={apiBaseUrl} adminToken={adminToken} onAdded={() => { recordImpact("rebuild_required", "New worker agent"); load(); }} />
    </div>
  );
};
