import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { NavPage, Health } from "../lib/nav";
import type { HealthWarning } from "../App";
import { apiFetch } from "../lib/api";
import { DbSession, totalTokens } from "../hooks/useSessionHistory";
import { clockTime, formatTokens, relativeTime, sessionTitle } from "../lib/format";
import { Icon, Spinner } from "./ui/Icon";
import { EmptyState, Notice, PageHeader, StatTile, StatusDot, StatusPill, Tone } from "./ui/primitives";
import { LogsPage } from "./LogsPage";

interface Props {
  apiBaseUrl: string;
  adminToken: string;
  warnings: HealthWarning[];
  health: Health;
  tab?: string;
  onTab: (t: string) => void;
  onNavigate: (p: NavPage, sub?: string) => void;
}

interface LogRow { ts: string; event: string; level?: string; message?: string; [k: string]: unknown }

interface OverviewData {
  live: DbSession[];
  approvals: Record<string, number>;
  webConnections: number;
  todayTokens: number;
  agentName: string;
  agentModel: { id: string; provider: string; model_name: string } | null;
  mcp: { enabled: number; total: number } | null;
  memory: { enabled: boolean; backend: string } | null;
  heartbeat: { enabled: boolean; interval: number } | null;
  scheduler: { enabled: boolean; pending: number; nextFire: string | null } | null;
  logs: LogRow[];
}

const FILTERS: { id: string; label: string; match: (r: LogRow) => boolean }[] = [
  { id: "all", label: "All", match: () => true },
  { id: "config", label: "Config changes", match: r => r.event.startsWith("CONFIG") || r.event === "MCP_ENABLE_CHANGE" || r.event === "DEBUG_TOGGLE" },
  { id: "errors", label: "Errors and warnings", match: r => r.event.includes("ERROR") || (r.event === "PYTHON_LOG" && /WARN|ERROR|CRITICAL/.test(String(r.level))) },
  { id: "sessions", label: "Sessions", match: r => r.event.startsWith("SESSION") || r.event.startsWith("SERVER") },
  { id: "automations", label: "Automations", match: r => r.event.startsWith("SCHEDULER") || r.event.startsWith("HEARTBEAT") },
];

function logTone(r: LogRow): Tone {
  if (r.event.includes("ERROR") || /ERROR|CRITICAL/.test(String(r.level))) return "error";
  if (r.event === "PYTHON_LOG" && /WARN/.test(String(r.level))) return "warn";
  if (r.event.startsWith("CONFIG") || r.event === "MCP_ENABLE_CHANGE") return "info";
  if (r.event.startsWith("SESSION_BOOT_OK") || r.event === "SERVER_START") return "ok";
  return "idle";
}

const SKIP_KEYS = new Set(["ts", "event", "level", "logger", "filename", "lineno"]);

function logSummary(r: LogRow): string {
  if (typeof r.message === "string" && r.message) return r.message;
  return Object.entries(r)
    .filter(([k]) => !SKIP_KEYS.has(k))
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    .join(" · ");
}

async function getJson<T>(p: Promise<Response>): Promise<T | null> {
  try { const r = await p; return r.ok ? (await r.json()) as T : null; } catch { return null; }
}

function useOverviewData(apiBaseUrl: string, adminToken: string) {
  const [data, setData] = useState<OverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const f = (path: string) => apiFetch(apiBaseUrl, adminToken, path);
    const [sessions, channels, models, cfg, tools, sched, logs] = await Promise.all([
      getJson<{ sessions: DbSession[] }>(f("/engine/db/sessions?page_size=100")),
      getJson<{ active_connections: string[] }>(f("/engine/channels")),
      getJson<{ registry: { id: string; provider: string; model_name: string }[]; positions: { agent: string } }>(f("/engine/models")),
      getJson<Record<string, any>>(f("/config")),
      getJson<{ mcp_clients: { enabled: boolean }[] }>(f("/tools")),
      getJson<{ enabled: boolean; jobs: { status: string; next_fire: string | null }[] }>(f("/engine/scheduler/jobs?status=active")),
      getJson<{ logs: LogRow[] }>(f("/logs/api?limit=150")),
    ]);
    if (!sessions && !cfg) {
      setError("Couldn't load the overview. Is the server reachable?");
      setLoading(false);
      return;
    }
    const rows = sessions?.sessions ?? [];
    const live = rows.filter(s => s.is_live);
    const approvalCounts = await Promise.all(live.map(async s => {
      const d = await getJson<{ pending: unknown[] }>(f(`/sessions/${encodeURIComponent(s.session_id)}/approvals`));
      return [s.session_id, d?.pending?.length ?? 0] as const;
    }));
    const today = new Date().toDateString();
    const agentId = models?.positions?.agent || models?.registry?.[0]?.id || "";
    const pendingJobs = (sched?.jobs ?? []).filter(j => j.status === "pending" && j.next_fire);
    pendingJobs.sort((a, b) => String(a.next_fire).localeCompare(String(b.next_fire)));

    setData({
      live,
      approvals: Object.fromEntries(approvalCounts),
      webConnections: channels?.active_connections?.length ?? 0,
      todayTokens: rows.filter(s => s.last_active && new Date(s.last_active).toDateString() === today).reduce((n, s) => n + totalTokens(s), 0),
      agentName: cfg?.agent?.name ?? "Agent",
      agentModel: models?.registry?.find(m => m.id === agentId) ?? null,
      mcp: tools ? { enabled: tools.mcp_clients.filter(m => m.enabled).length, total: tools.mcp_clients.length } : null,
      memory: cfg?.memory ? { enabled: !!cfg.memory.enabled, backend: String(cfg.memory.backend ?? "") } : null,
      heartbeat: cfg?.heartbeat ? { enabled: !!cfg.heartbeat.enabled, interval: Number(cfg.heartbeat.interval_seconds ?? 0) } : null,
      scheduler: sched ? { enabled: sched.enabled, pending: pendingJobs.length, nextFire: pendingJobs[0]?.next_fire ?? null } : null,
      logs: [...(logs?.logs ?? [])].reverse(),
    });
    setError(null);
    setLoading(false);
  }, [apiBaseUrl, adminToken]);

  useEffect(() => {
    load();
    const id = setInterval(load, 10000);
    return () => clearInterval(id);
  }, [load]);

  return { data, loading, error, reload: load };
}

const HealthRow: React.FC<{ tone: Tone; label: React.ReactNode; detail: React.ReactNode; onClick?: () => void }> = ({ tone, label, detail, onClick }) => (
  <li style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 18px", minHeight: 40 }}>
    <StatusDot tone={tone} />
    <span style={{ flex: 1, minWidth: 0 }}>{label}</span>
    {onClick ? (
      <button className="btn btn-quiet btn-sm" onClick={onClick} style={{ color: "var(--brand-400)", maxWidth: "60%" }}>{detail}</button>
    ) : (
      <span style={{ fontSize: 12.5, color: "var(--text-muted)", textAlign: "right", maxWidth: "60%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{detail}</span>
    )}
  </li>
);

const OverviewMain: React.FC<{
  apiBaseUrl: string; adminToken: string; warnings: HealthWarning[]; health: Health; onNavigate: Props["onNavigate"];
}> = ({ apiBaseUrl, adminToken, warnings, health, onNavigate }) => {
  const { data, loading, error, reload } = useOverviewData(apiBaseUrl, adminToken);
  const [filter, setFilter] = useState("all");
  const [busy, setBusy] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  const warnFor = (prefix: string) => warnings.find(w => w.component.startsWith(prefix));
  const totalApprovals = data ? Object.values(data.approvals).reduce((a, b) => a + b, 0) : 0;
  const visibleLogs = useMemo(() => {
    const f = FILTERS.find(x => x.id === filter) ?? FILTERS[0];
    return (data?.logs ?? []).filter(f.match).slice(0, 60);
  }, [data, filter]);

  const sessionAction = async (id: string, action: "rebuild" | "shutdown") => {
    setBusy(`${action}:${id}`);
    setActionMsg(null);
    try {
      const path = action === "rebuild"
        ? `/engine/sessions/${encodeURIComponent(id)}/rebuild`
        : `/engine/sessions/${encodeURIComponent(id)}/shutdown`;
      const r = await apiFetch(apiBaseUrl, adminToken, path, { method: "POST" });
      const d = await r.json().catch(() => ({}));
      setActionMsg(r.ok
        ? (action === "rebuild" ? `Rebuilt ${id} from the current config.` : `Stopped ${id}. It resumes with its history when someone writes to it.`)
        : d.detail || `Couldn't ${action} ${id}.`);
      reload();
    } catch { setActionMsg("Couldn't reach the server."); }
    finally { setBusy(null); }
  };

  if (loading && !data) return <div style={{ display: "flex", justifyContent: "center", padding: 60, color: "var(--text-muted)" }}><Spinner size={20} /></div>;
  if (!data) return <Notice tone="error" title="Overview unavailable.">{error}</Notice>;

  const healthLabel = health === "error" ? "Unreachable" : warnings.length ? `Healthy · ${warnings.length} ${warnings.length === 1 ? "warning" : "warnings"}` : "Healthy";

  return (
    <>
      <PageHeader
        title="Overview"
        subtitle={<>{data.agentName} · <span className="mono">{apiBaseUrl.replace(/^https?:\/\//, "")}</span></>}
        actions={
          <>
            <StatusPill tone={health === "error" ? "error" : warnings.length ? "warn" : "ok"} dot>{healthLabel}</StatusPill>
            <button className="btn btn-ghost btn-sm" onClick={reload}><Icon name="refresh" size={14} /> Refresh</button>
          </>
        }
      />

      {warnings.map(w => (
        <Notice key={w.component} tone={w.level === "error" ? "error" : "warn"} title={`${w.component.replace(/_/g, " ")}:`}
          action={<button className="btn btn-ghost btn-sm" onClick={() => onNavigate("settings", /key|token|secret/i.test(w.message) ? "environment" : "models")}>Fix in Settings</button>}>
          <span style={{ whiteSpace: "pre-wrap" }}>{w.message}</span>
        </Notice>
      ))}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(220px, 100%), 1fr))", gap: 12 }}>
        <StatTile label="Live sessions" value={data.live.length} sub={totalApprovals ? `${Object.values(data.approvals).filter(Boolean).length} waiting on you` : "none waiting on you"} />
        <StatTile label="Web connections" value={data.webConnections} sub="Open browser tabs on this server" />
        {totalApprovals > 0 ? (
          <button type="button" onClick={() => {
            const sid = Object.entries(data.approvals).find(([, n]) => n > 0)?.[0];
            onNavigate("chat", sid);
          }} style={{ textAlign: "left", padding: 0, border: 0, background: "none", cursor: "pointer", color: "inherit" }}>
            <StatTile tone="warn" label="Pending approvals" value={totalApprovals} sub="Open the conversation →" />
          </button>
        ) : (
          <StatTile label="Pending approvals" value={0} sub="Nothing needs you" />
        )}
        <StatTile label="Tokens today" value={formatTokens(data.todayTokens)} sub="Sessions active today" />
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-start" }}>
        <section aria-labelledby="live-h" className="panel" style={{ flex: "999 1 560px", minWidth: 0, overflow: "hidden" }}>
          <div className="panel-head">
            <h2 id="live-h" className="panel-title" style={{ marginRight: "auto" }}>Live sessions</h2>
            <button className="btn btn-quiet btn-sm" onClick={() => onNavigate("chat")}>Open chat</button>
          </div>
          {actionMsg && <div role="status" style={{ padding: "8px 20px", fontSize: 13, color: "var(--text-secondary)", borderBottom: "1px solid var(--line)" }}>{actionMsg}</div>}
          {data.live.length === 0 ? (
            <EmptyState icon="chat" title="No live sessions">Sessions show up here while someone is talking to the agent, on any channel.</EmptyState>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table className="data-table" style={{ minWidth: 640 }}>
                <thead><tr><th scope="col">Session</th><th scope="col">Model</th><th scope="col">State</th><th scope="col">Tokens</th><th scope="col">Last activity</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  {data.live.map(s => {
                    const waiting = (data.approvals[s.session_id] ?? 0) > 0;
                    return (
                      <tr key={s.session_id}>
                        <td>
                          <button className="btn-quiet" onClick={() => onNavigate("chat", s.session_id)} style={{ background: "none", border: 0, padding: 0, cursor: "pointer", textAlign: "left", color: "inherit" }}>
                            <div style={{ fontWeight: 500 }}>{sessionTitle(s)}</div>
                            {sessionTitle(s) !== s.session_id && <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{s.session_id}</div>}
                          </button>
                        </td>
                        <td className="mono" style={{ color: "var(--text-secondary)" }}>{s.model_id || data.agentModel?.id || "default"}</td>
                        <td>{waiting ? <StatusPill tone="warn">Waiting on you</StatusPill> : <StatusPill tone="ok">Live</StatusPill>}</td>
                        <td style={{ fontVariantNumeric: "tabular-nums", color: "var(--text-secondary)" }}>{formatTokens(totalTokens(s))}</td>
                        <td style={{ color: "var(--text-muted)" }}>{relativeTime(s.last_active)}</td>
                        <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                          <button className="btn btn-quiet btn-sm" disabled={!!busy} onClick={() => sessionAction(s.session_id, "rebuild")} title="Reload tools and config. History and model are kept.">
                            {busy === `rebuild:${s.session_id}` ? <Spinner size={12} /> : <Icon name="refresh" size={13} />} Rebuild
                          </button>
                          <button className="btn btn-quiet btn-sm" disabled={!!busy} onClick={() => sessionAction(s.session_id, "shutdown")} title="Free its memory. It resumes from history on the next message.">
                            {busy === `shutdown:${s.session_id}` ? <Spinner size={12} /> : <Icon name="stop" size={13} />} Stop
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section aria-labelledby="health-h" className="panel" style={{ flex: "1 1 340px", minWidth: 0 }}>
          <div className="panel-head"><h2 id="health-h" className="panel-title">System health</h2></div>
          <ul style={{ listStyle: "none", margin: 0, padding: "6px 0" }}>
            <HealthRow tone={health === "error" ? "error" : "ok"} label="Engine" detail={health === "error" ? "Unreachable" : "Running"} />
            <HealthRow
              tone={warnFor("llm") ? "warn" : data.agentModel ? "ok" : "warn"}
              label={<>{data.agentModel?.id ?? "No agent model"} <span style={{ color: "var(--text-muted)" }}>{data.agentModel ? `· ${data.agentModel.provider}` : ""}</span></>}
              detail={warnFor("llm") ? "Not responding" : data.agentModel?.model_name ?? "Set one"}
              onClick={warnFor("llm") || !data.agentModel ? () => onNavigate("settings", "models") : undefined}
            />
            {data.mcp && (
              <HealthRow tone="ok" label="MCP servers" detail={`${data.mcp.enabled} of ${data.mcp.total} enabled`} onClick={() => onNavigate("tools")} />
            )}
            {data.memory && (
              <HealthRow tone={!data.memory.enabled ? "idle" : warnFor("memory") ? "warn" : "ok"} label={<>Memory <span style={{ color: "var(--text-muted)" }}>· {data.memory.backend}</span></>}
                detail={!data.memory.enabled ? "Off" : warnFor("memory") ? "Needs attention" : "Ready"}
                onClick={warnFor("memory") ? () => onNavigate("settings", "memory") : undefined} />
            )}
            {data.scheduler && (
              <HealthRow tone={data.scheduler.enabled ? "ok" : "idle"} label="Scheduler"
                detail={!data.scheduler.enabled ? "Off" : data.scheduler.pending ? `${data.scheduler.pending} jobs · next ${clockTime(data.scheduler.nextFire).slice(0, 5)}` : "No jobs"}
                onClick={() => onNavigate("automations")} />
            )}
            {data.heartbeat && (
              <HealthRow tone={data.heartbeat.enabled ? "ok" : "idle"} label="Heartbeat"
                detail={data.heartbeat.enabled ? `Every ${Math.round(data.heartbeat.interval / 60)} min` : "Off"}
                onClick={() => onNavigate("automations")} />
            )}
          </ul>
        </section>
      </div>

      <section aria-labelledby="act-h" className="panel" style={{ overflow: "hidden" }}>
        <div className="panel-head">
          <h2 id="act-h" className="panel-title" style={{ marginRight: "auto" }}>System activity</h2>
          <div role="group" aria-label="Filter activity" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {FILTERS.map(f => <button key={f.id} type="button" className="chip" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.label}</button>)}
          </div>
        </div>
        {visibleLogs.length === 0 ? (
          <EmptyState icon="logs" title="Nothing here yet">Config changes, errors, session starts and scheduler actions appear as they happen.</EmptyState>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <div style={{ minWidth: 680, display: "flex", flexDirection: "column", fontSize: 13 }}>
              {visibleLogs.map((r, i) => (
                <div key={`${r.ts}-${i}`} style={{ display: "grid", gridTemplateColumns: "80px 170px minmax(0, 1fr)", gap: 12, alignItems: "baseline", padding: "8px 20px", borderTop: i ? "1px solid rgba(255,255,255,.05)" : undefined }}>
                  <span className="mono" style={{ color: "var(--text-muted)", fontSize: 12 }} title={r.ts}>{clockTime(r.ts)}</span>
                  <span><StatusPill tone={logTone(r)}>{r.event.toLowerCase()}</StatusPill></span>
                  <span style={{ color: "#E6E8EF", overflowWrap: "anywhere" }}>{logSummary(r)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        <div style={{ padding: "10px 20px", borderTop: "1px solid var(--line)" }}>
          <button className="btn btn-quiet btn-sm" onClick={() => onNavigate("overview", "logs")}>Open full logs <Icon name="chevronRight" size={13} /></button>
        </div>
      </section>
    </>
  );
};

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "logs", label: "Logs" },
];

export const OverviewPage: React.FC<Props> = ({ apiBaseUrl, adminToken, warnings, health, tab, onTab, onNavigate }) => {
  const current = TABS.some(t => t.id === tab) ? tab! : "overview";
  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div role="tablist" aria-label="Overview views" style={{ display: "flex", gap: 6, padding: "14px 32px 0", flexWrap: "wrap" }}>
        {TABS.map(t => (
          <button key={t.id} role="tab" aria-selected={current === t.id} className="chip" aria-pressed={current === t.id} onClick={() => onTab(t.id)}>{t.label}</button>
        ))}
      </div>
      {current === "overview" && (
        <div className="page" style={{ paddingTop: 16 }}>
          <div className="page-inner">
            <OverviewMain apiBaseUrl={apiBaseUrl} adminToken={adminToken} warnings={warnings} health={health} onNavigate={onNavigate} />
          </div>
        </div>
      )}
      {current === "logs" && <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}><LogsPage apiBaseUrl={apiBaseUrl} adminToken={adminToken} /></div>}
    </div>
  );
};
