import React, { useCallback, useEffect, useState } from "react";
import type { NavPage } from "../lib/nav";
import { apiFetch } from "../lib/api";
import { createApiClient, ApiError } from "../lib/apiClient";
import { recordImpact } from "../lib/pendingApply";
import { relativeTime } from "../lib/format";
import { Icon, Spinner } from "./ui/Icon";
import { EmptyState, PageHeader, StatusPill, Switch } from "./ui/primitives";

interface Props { apiBaseUrl: string; adminToken: string; onNavigate: (p: NavPage, sub?: string) => void }

interface HeartbeatCfg {
  enabled: boolean;
  interval_seconds: number;
  prompt: string;
  quiet_hours: string[];
  tool_scope: "restricted" | "full";
  model_id: string;
}

interface Alert {
  notification_id: string;
  level: string;
  user_notify_text: string;
  status: string;
  created_at: string;
  session_id: string | null;
}

interface Job {
  id: string;
  session_id: string;
  task_description: string;
  fire_at: string;
  created_at: string;
  status: "pending" | "paused" | "fired" | "cancelled" | "done";
  notes: string;
  recurrence_rule: string;
  next_fire: string | null;
  next_recurrence: string | null;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

// Rules are UTC on the server; show them in the viewer's local time.
function utcHHMMToLocal(hhmm: string, weekday?: number): { time: string; day?: number } {
  const [h, m] = hhmm.split(":").map(Number);
  const d = new Date(Date.UTC(2024, 0, 1 + (weekday ?? 0), h, m));
  const day = (d.getDay() + 6) % 7;
  return { time: d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }), day };
}

function describeRule(rule: string): string {
  if (!rule) return "Once";
  const [kind, ...rest] = rule.split(":");
  if (kind === "interval") {
    const s = Number(rest[0]);
    if (s % 86400 === 0) return `Every ${s / 86400} day${s === 86400 ? "" : "s"}`;
    if (s % 3600 === 0) return `Every ${s / 3600} hour${s === 3600 ? "" : "s"}`;
    return `Every ${Math.round(s / 60)} min`;
  }
  if (kind === "daily") return `Daily at ${utcHHMMToLocal(`${rest[0]}:${rest[1]}`).time}`;
  if (kind === "weekly") {
    const { time, day } = utcHHMMToLocal(`${rest[1]}:${rest[2]}`, Number(rest[0]));
    return `${WEEKDAYS[day ?? 0]}s at ${time}`;
  }
  return rule;
}

function formatWhen(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const today = new Date();
  const tomorrow = new Date(today.getTime() + 86400000);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return `Today ${time}`;
  if (d.toDateString() === tomorrow.toDateString()) return `Tomorrow ${time}`;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

function untilText(iso: string | null): string {
  if (!iso) return "";
  const mins = Math.round((new Date(iso).getTime() - Date.now()) / 60000);
  if (mins < 0) return "due now";
  if (mins < 60) return `in ${mins} min`;
  if (mins < 1440) return `in ${Math.round(mins / 60)} h`;
  return `in ${Math.round(mins / 1440)} days`;
}

const HeartbeatCard: React.FC<{ apiBaseUrl: string; adminToken: string; onNavigate: Props["onNavigate"] }> = ({ apiBaseUrl, adminToken, onNavigate }) => {
  const [cfg, setCfg] = useState<HeartbeatCfg | null>(null);
  const [draft, setDraft] = useState<HeartbeatCfg | null>(null);
  const [heartbeatModel, setHeartbeatModel] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [note, setNote] = useState("");
  const [noteBusy, setNoteBusy] = useState(false);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [continuing, setContinuing] = useState<string | null>(null);

  const load = useCallback(async () => {
    const c = createApiClient(apiBaseUrl, adminToken);
    try {
      const [all, models] = await Promise.all([c.config.getAll(), c.models.list()]);
      const hb = all.heartbeat ?? {};
      const v: HeartbeatCfg = {
        enabled: !!hb.enabled, interval_seconds: Number(hb.interval_seconds ?? 300), prompt: hb.prompt ?? "",
        quiet_hours: Array.isArray(hb.quiet_hours) ? hb.quiet_hours : [], tool_scope: hb.tool_scope === "full" ? "full" : "restricted",
        model_id: hb.model_id ?? "",
      };
      setCfg(v);
      setDraft(v);
      setHeartbeatModel(models.positions?.heartbeat || models.registry?.[0]?.id || "");
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : "Couldn't load heartbeat settings." });
    }
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, "/engine/db/notifications?source=heartbeat&page_size=8");
      if (r.ok) setAlerts((await r.json()).notifications ?? []);
    } catch { /* alerts are optional */ }
  }, [apiBaseUrl, adminToken]);

  useEffect(() => { load(); }, [load]);

  if (!draft || !cfg) return <section className="panel" style={{ flex: "1 1 400px", padding: 20 }}><Spinner /></section>;

  const dirty = JSON.stringify(draft) !== JSON.stringify(cfg);
  const quiet = draft.quiet_hours[0]?.split("-") ?? ["", ""];
  const setQuiet = (from: string, to: string) =>
    setDraft({ ...draft, quiet_hours: from && to ? [`${from}-${to}`, ...draft.quiet_hours.slice(1)] : draft.quiet_hours.slice(1) });

  const save = async (patch?: Partial<HeartbeatCfg>) => {
    const next = { ...draft, ...patch };
    setSaving(true);
    setMsg(null);
    try {
      const d = await createApiClient(apiBaseUrl, adminToken).config.patchRaw("heartbeat", {
        enabled: next.enabled, interval_seconds: next.interval_seconds, prompt: next.prompt,
        quiet_hours: next.quiet_hours, tool_scope: next.tool_scope,
      });
      recordImpact(d.change_impact, "Heartbeat settings");
      setCfg(next);
      setDraft(next);
      setMsg({ ok: true, text: d.change_impact === "safe" ? "Saved." : "Saved. Takes effect after apply or the next restart." });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : "Couldn't save." });
    } finally {
      setSaving(false);
    }
  };

  const sendNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!note.trim()) return;
    setNoteBusy(true);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, "/engine/heartbeat/note", { method: "POST", body: JSON.stringify({ text: note.trim() }) });
      setMsg(r.ok ? { ok: true, text: "Note left for the next check." } : { ok: false, text: "Couldn't leave the note." });
      if (r.ok) setNote("");
    } catch { setMsg({ ok: false, text: "Couldn't reach the server." }); }
    finally { setNoteBusy(false); }
  };

  const continueAlert = async (a: Alert) => {
    setContinuing(a.notification_id);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, `/engine/db/notifications/${encodeURIComponent(a.notification_id)}/continue`, { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.session_id) onNavigate("chat", d.session_id);
      else setMsg({ ok: false, text: d.detail || "Couldn't open that alert." });
    } catch { setMsg({ ok: false, text: "Couldn't reach the server." }); }
    finally { setContinuing(null); }
  };

  const minutes = Math.round(draft.interval_seconds / 60);

  return (
    <section aria-labelledby="hb-h" className="panel" style={{ flex: "1 1 400px", minWidth: 0, padding: 20, display: "flex", flexDirection: "column", gap: 18 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
        <span aria-hidden="true" style={{ width: 48, height: 48, borderRadius: 14, background: "rgba(34,211,238,.12)", color: "var(--accent-cyan)", display: "flex", alignItems: "center", justifyContent: "center" }}>
          <Icon name="pulse" size={24} />
        </span>
        <div style={{ flex: 1 }}>
          <h2 id="hb-h" style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Heartbeat</h2>
          <span style={{ fontSize: 13, color: "var(--text-secondary)" }}>
            {cfg.enabled ? <>Checks in every <strong style={{ color: "var(--accent-cyan)" }}>{Math.round(cfg.interval_seconds / 60)} min</strong> on a fixed cadence</> : "Off. Turn it on to have the agent check in by itself."}
          </span>
        </div>
        <Switch label="Heartbeat enabled" checked={draft.enabled} disabled={saving} onChange={v => save({ enabled: v })} />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(170px, 100%), 1fr))", gap: 14 }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 500 }}>
          Every (minutes)
          <input type="number" min={1} className="inp" value={minutes} onChange={e => setDraft({ ...draft, interval_seconds: Math.max(1, Number(e.target.value) || 1) * 60 })} />
        </label>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 500 }}>
          <span id="quiet-l">Quiet hours (UTC)</span>
          <div role="group" aria-labelledby="quiet-l" style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input type="time" aria-label="Quiet from" className="inp" value={quiet[0] ?? ""} onChange={e => setQuiet(e.target.value, quiet[1] || "07:00")} style={{ flex: 1, minWidth: 0 }} />
            <span style={{ color: "var(--text-muted)" }}>to</span>
            <input type="time" aria-label="Quiet until" className="inp" value={quiet[1] ?? ""} onChange={e => setQuiet(quiet[0] || "22:00", e.target.value)} style={{ flex: 1, minWidth: 0 }} />
          </div>
          {draft.quiet_hours.length > 1 && <span style={{ fontSize: 12, fontWeight: 400, color: "var(--text-muted)" }}>+{draft.quiet_hours.length - 1} more ranges in Raw config</span>}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 500 }}>
          <span id="scope-l">Tool access</span>
          <div role="radiogroup" aria-labelledby="scope-l" style={{ display: "flex", padding: 3, borderRadius: 10, background: "var(--bg-sunken)", border: "1px solid var(--line-strong)" }}>
            {(["restricted", "full"] as const).map(s => (
              <button key={s} type="button" role="radio" aria-checked={draft.tool_scope === s} onClick={() => setDraft({ ...draft, tool_scope: s })}
                style={{ flex: 1, minHeight: 32, border: 0, borderRadius: 8, cursor: "pointer", fontSize: 13, background: draft.tool_scope === s ? "rgba(139,92,246,.3)" : "transparent", color: draft.tool_scope === s ? "var(--text-primary)" : "var(--text-secondary)", fontWeight: draft.tool_scope === s ? 600 : 400 }}>
                {s === "restricted" ? "Read-only" : "Full"}
              </button>
            ))}
          </div>
        </div>
      </div>

      <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 500 }}>
        What to check
        <textarea className="inp" rows={4} value={draft.prompt} onChange={e => setDraft({ ...draft, prompt: e.target.value })} />
        <span style={{ fontSize: 12, fontWeight: 400, color: "var(--text-muted)" }}>
          Runs on <button type="button" className="btn-quiet" onClick={() => onNavigate("settings", "models")} style={{ background: "none", border: 0, padding: 0, color: "var(--brand-400)", cursor: "pointer", font: "inherit" }}>{heartbeatModel || "the default model"}</button>. Alerts are saved below and pushed to your notification channels, <button type="button" onClick={() => onNavigate("settings", "notifications")} style={{ background: "none", border: 0, padding: 0, color: "var(--brand-400)", cursor: "pointer", font: "inherit" }}>such as this browser</button>.
        </span>
      </label>

      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        {msg && <span role={msg.ok ? "status" : "alert"} style={{ fontSize: 13, color: msg.ok ? "var(--success)" : "var(--error)" }}>{msg.text}</span>}
        <button className="btn btn-quiet" style={{ marginLeft: "auto" }} disabled={!dirty || saving} onClick={() => setDraft(cfg)}>Undo</button>
        <button className="btn btn-primary" disabled={!dirty || saving} onClick={() => save()}>{saving && <Spinner />} Save</button>
      </div>

      <form onSubmit={sendNote} style={{ display: "flex", gap: 8, borderTop: "1px solid var(--line)", paddingTop: 14 }}>
        <label className="sr-only" htmlFor="hb-note">Note for the next check</label>
        <input id="hb-note" className="inp" value={note} onChange={e => setNote(e.target.value)} placeholder="Leave a note for the next check, e.g. “watch the deploy”" style={{ flex: 1, minWidth: 0 }} />
        <button type="submit" className="btn btn-ghost" disabled={noteBusy || !note.trim()}>{noteBusy && <Spinner />} Leave note</button>
      </form>

      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
          <span className="section-label" style={{ margin: 0 }}>Recent alerts</span>
          <button className="btn btn-quiet btn-sm" onClick={() => onNavigate("chat", "heartbeat-history")}>Full transcript <Icon name="chevronRight" size={13} /></button>
        </div>
        {alerts.length === 0 && <span style={{ fontSize: 13, color: "var(--text-muted)" }}>No alerts. The heartbeat only raises one when something needs you.</span>}
        {alerts.map(a => (
          <div key={a.notification_id} style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "8px 0" }}>
            <span className="dot" style={{ marginTop: 6, background: a.level === "error" ? "var(--error)" : a.level === "warning" ? "var(--warning)" : "var(--info)" }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13.5, overflowWrap: "anywhere" }}>{a.user_notify_text}</div>
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{relativeTime(a.created_at)}{a.status === "actioned" ? " · handled" : ""}</div>
            </div>
            <button className="btn btn-quiet btn-sm" disabled={continuing === a.notification_id} onClick={() => continueAlert(a)}>
              {continuing === a.notification_id && <Spinner size={12} />} {a.status === "actioned" ? "Open" : "Continue in chat"}
            </button>
          </div>
        ))}
      </div>
    </section>
  );
};

const NewJobForm: React.FC<{ apiBaseUrl: string; adminToken: string; onCreated: () => void; onCancel: () => void }> = ({ apiBaseUrl, adminToken, onCreated, onCancel }) => {
  const soon = new Date(Date.now() + 15 * 60000);
  const localDefault = new Date(soon.getTime() - soon.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const [task, setTask] = useState("");
  const [when, setWhen] = useState(localDefault);
  const [repeat, setRepeat] = useState<"once" | "interval" | "daily" | "weekly">("once");
  const [every, setEvery] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!task.trim() || !when) return;
    const first = new Date(when);
    const hh = String(first.getUTCHours()).padStart(2, "0");
    const mm = String(first.getUTCMinutes()).padStart(2, "0");
    const rule =
      repeat === "interval" ? `interval:${Math.max(1, every) * 60}` :
      repeat === "daily" ? `daily:${hh}:${mm}` :
      repeat === "weekly" ? `weekly:${(first.getUTCDay() + 6) % 7}:${hh}:${mm}` : "";
    setBusy(true);
    setError(null);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, "/engine/scheduler/jobs", {
        method: "POST",
        body: JSON.stringify({ task_description: task.trim(), fire_at_utc: first.toISOString().replace(/\.\d{3}Z$/, "Z"), recurrence_rule: rule }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setError(typeof d.detail === "string" ? d.detail : "Couldn't create the job."); return; }
      onCreated();
    } catch { setError("Couldn't reach the server."); }
    finally { setBusy(false); }
  };

  return (
    <form onSubmit={submit} aria-label="New scheduled job" className="animate-rise" style={{ margin: "0 20px 16px", padding: 16, borderRadius: 14, border: "1px solid var(--brand-line)", background: "rgba(139,92,246,.06)", display: "flex", flexDirection: "column", gap: 12 }}>
      <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 500 }}>
        What should the agent do?
        <textarea className="inp" rows={2} value={task} onChange={e => setTask(e.target.value)} placeholder="Summarize unread GitHub notifications and message me the important ones" />
      </label>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(200px, 100%), 1fr))", gap: 12 }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 500 }}>
          First run (your time)
          <input type="datetime-local" className="inp" value={when} onChange={e => setWhen(e.target.value)} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 500 }}>
          Repeat
          <select className="inp" value={repeat} onChange={e => setRepeat(e.target.value as typeof repeat)}>
            <option value="once">Don't repeat</option>
            <option value="interval">Every few minutes</option>
            <option value="daily">Daily at that time</option>
            <option value="weekly">Weekly on that day</option>
          </select>
        </label>
        {repeat === "interval" && (
          <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 500 }}>
            Every (minutes)
            <input type="number" min={1} className="inp" value={every} onChange={e => setEvery(Number(e.target.value))} />
          </label>
        )}
      </div>
      {error && <div role="alert" style={{ fontSize: 13, color: "var(--error)" }}>{error}</div>}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <button type="button" className="btn btn-quiet" onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={busy || !task.trim()}>{busy && <Spinner />} Schedule</button>
      </div>
    </form>
  );
};

const JobsPanel: React.FC<{ apiBaseUrl: string; adminToken: string; onNavigate: Props["onNavigate"] }> = ({ apiBaseUrl, adminToken, onNavigate }) => {
  const [state, setState] = useState<{ enabled: boolean; poll: number | null; detail: string | null; jobs: Job[] } | null>(null);
  const [showDone, setShowDone] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, `/engine/scheduler/jobs?status=${showDone ? "all" : "active"}`);
      if (r.status === 404) { setState({ enabled: false, poll: null, detail: "This server doesn't have the scheduler routes yet. Update the backend.", jobs: [] }); return; }
      const d = await r.json();
      if (!r.ok) { setState({ enabled: false, poll: null, detail: d.detail ?? "Couldn't load jobs.", jobs: [] }); return; }
      setState({ enabled: d.enabled, poll: d.poll_interval_seconds, detail: d.detail, jobs: d.jobs ?? [] });
    } catch {
      setState({ enabled: false, poll: null, detail: "Couldn't reach the server.", jobs: [] });
    }
  }, [apiBaseUrl, adminToken, showDone]);

  useEffect(() => {
    load();
    const id = setInterval(load, 15000);
    return () => clearInterval(id);
  }, [load]);

  const act = async (job: Job, action: "pause" | "resume" | "delete") => {
    setBusy(`${action}:${job.id}`);
    setMsg(null);
    setConfirmDelete(null);
    try {
      const path = `/engine/scheduler/jobs/${encodeURIComponent(job.id)}`;
      const r = await apiFetch(apiBaseUrl, adminToken, action === "delete" ? path : `${path}/${action}`, { method: action === "delete" ? "DELETE" : "POST" });
      if (!r.ok) { const d = await r.json().catch(() => ({})); setMsg(d.detail || `Couldn't ${action} that job.`); }
      await load();
    } catch { setMsg("Couldn't reach the server."); }
    finally { setBusy(null); }
  };

  const jobs = [...(state?.jobs ?? [])].sort((a, b) => {
    const rank = (j: Job) => (j.status === "pending" ? 0 : j.status === "paused" ? 1 : 2);
    return rank(a) - rank(b) || String(a.next_fire ?? a.fire_at).localeCompare(String(b.next_fire ?? b.fire_at));
  });
  const counts = { on: jobs.filter(j => j.status === "pending").length, paused: jobs.filter(j => j.status === "paused").length };

  return (
    <section aria-labelledby="jobs-h" className="panel" style={{ flex: "999 1 560px", minWidth: 0, overflow: "hidden" }}>
      <div className="panel-head">
        <div style={{ marginRight: "auto" }}>
          <h2 id="jobs-h" className="panel-title">Scheduled jobs</h2>
          <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
            {state?.enabled ? `Checked every ${state.poll ?? 15}s · ${counts.on} on${counts.paused ? `, ${counts.paused} paused` : ""}` : "Scheduler is off"}
          </span>
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--text-secondary)" }}>
          Show finished <Switch label="Show finished jobs" checked={showDone} onChange={setShowDone} />
        </label>
        {!creating && <button className="btn btn-primary btn-sm" disabled={!state?.enabled} onClick={() => setCreating(true)}><Icon name="plus" size={14} strokeWidth={2.4} /> New job</button>}
      </div>

      {creating && <div style={{ paddingTop: 16 }}><NewJobForm apiBaseUrl={apiBaseUrl} adminToken={adminToken} onCancel={() => setCreating(false)} onCreated={() => { setCreating(false); load(); }} /></div>}
      {msg && <div role="alert" style={{ padding: "8px 20px", fontSize: 13, color: "var(--error)" }}>{msg}</div>}

      {!state ? (
        <div style={{ padding: 30, display: "flex", justifyContent: "center" }}><Spinner /></div>
      ) : !state.enabled ? (
        <EmptyState icon="clock" title="The scheduler is off" action={<button className="btn btn-ghost" onClick={() => onNavigate("tools")}>Turn it on in Tools</button>}>
          {state.detail ?? "Turn it on to let you and the agent schedule work."}
        </EmptyState>
      ) : jobs.length === 0 ? (
        <EmptyState icon="clock" title="Nothing scheduled">Create a job here, or ask the agent in chat, e.g. “every weekday at 8, summarize my inbox”.</EmptyState>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className="data-table" style={{ minWidth: 700 }}>
            <thead><tr><th scope="col">Job</th><th scope="col">When</th><th scope="col">Next run</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {jobs.map(j => (
                <tr key={j.id}>
                  <td style={{ maxWidth: 360 }}>
                    <div style={{ fontWeight: 500, color: j.status === "pending" ? undefined : "var(--text-secondary)", overflowWrap: "anywhere" }}>{j.task_description}</div>
                    <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                      {j.session_id && j.session_id !== "default" ? <>Runs in <button type="button" onClick={() => onNavigate("chat", j.session_id)} style={{ background: "none", border: 0, padding: 0, color: "var(--brand-400)", cursor: "pointer", font: "inherit" }}>{j.session_id}</button></> : "Runs in its own session"}
                      {j.notes ? ` · ${j.notes}` : ""}
                    </div>
                  </td>
                  <td>
                    <div>{describeRule(j.recurrence_rule)}</div>
                    {j.recurrence_rule && <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{j.recurrence_rule} UTC</div>}
                  </td>
                  <td>
                    {j.next_fire ? (
                      <>
                        <div style={{ color: "var(--accent-cyan)", fontWeight: 500, fontVariantNumeric: "tabular-nums" }}>{formatWhen(j.next_fire)}</div>
                        <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>{untilText(j.next_fire)}</div>
                      </>
                    ) : <span style={{ color: "var(--text-muted)" }}>{j.status === "paused" ? "Paused" : "—"}</span>}
                  </td>
                  <td>
                    {j.status === "pending" && <StatusPill tone="ok">On</StatusPill>}
                    {j.status === "paused" && <StatusPill tone="idle">Paused</StatusPill>}
                    {j.status === "fired" && <StatusPill tone="busy">Running</StatusPill>}
                    {j.status === "done" && <StatusPill tone="idle">Done</StatusPill>}
                    {j.status === "cancelled" && <StatusPill tone="idle">Cancelled</StatusPill>}
                  </td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    {j.status === "pending" && <button className="btn btn-quiet btn-sm" disabled={!!busy} onClick={() => act(j, "pause")}>{busy === `pause:${j.id}` ? <Spinner size={12} /> : <Icon name="pause" size={13} />} Pause</button>}
                    {j.status === "paused" && <button className="btn btn-quiet btn-sm" disabled={!!busy} onClick={() => act(j, "resume")}>{busy === `resume:${j.id}` ? <Spinner size={12} /> : <Icon name="play" size={13} />} Resume</button>}
                    {(j.status === "pending" || j.status === "paused") && (
                      confirmDelete === j.id ? (
                        <>
                          <button className="btn btn-danger btn-sm" onClick={() => act(j, "delete")}>Delete</button>
                          <button className="btn btn-quiet btn-sm" onClick={() => setConfirmDelete(null)}>Keep</button>
                        </>
                      ) : (
                        <button className="btn btn-quiet btn-sm" style={{ color: "var(--error)" }} disabled={!!busy} onClick={() => setConfirmDelete(j.id)}>Delete</button>
                      )
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 20px", borderTop: "1px solid var(--line)", fontSize: 13, color: "var(--text-muted)" }}>
        <Icon name="info" size={15} style={{ flexShrink: 0 }} />
        The agent can schedule work from chat too. Those jobs show up here alongside yours.
      </div>
    </section>
  );
};

export const AutomationsPage: React.FC<Props> = ({ apiBaseUrl, adminToken, onNavigate }) => (
  <div className="page" style={{ background: "radial-gradient(900px 400px at 10% -10%, rgba(124,58,237,0.08), transparent 60%), var(--bg-base)" }}>
    <div className="page-inner">
      <PageHeader title="Automations" subtitle="Work the agent does without being asked" />
      <div style={{ display: "flex", flexWrap: "wrap", gap: 18, alignItems: "flex-start" }}>
        <HeartbeatCard apiBaseUrl={apiBaseUrl} adminToken={adminToken} onNavigate={onNavigate} />
        <JobsPanel apiBaseUrl={apiBaseUrl} adminToken={adminToken} onNavigate={onNavigate} />
      </div>
    </div>
  </div>
);
