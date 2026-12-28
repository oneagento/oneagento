import React, { useMemo, useState } from "react";
import { DbSession } from "../../hooks/useSessionHistory";
import { Icon, Spinner } from "../ui/Icon";
import { relativeTime, sessionTitle } from "../../lib/format";

function isToday(iso: string): boolean {
  const d = new Date(iso);
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

interface SessionListProps {
  sessions: DbSession[];
  currentSession: string | null;
  isLoading: boolean;
  engineActive: boolean;
  creating: boolean;
  awaitingApproval: boolean;
  sentinelRef: React.RefObject<HTMLDivElement | null>;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRefresh: () => void;
  fullWidth?: boolean;
}

export const SessionList: React.FC<SessionListProps> = ({
  sessions, currentSession, isLoading, engineActive, creating, awaitingApproval, sentinelRef, onSelect, onCreate, onRefresh, fullWidth,
}) => {
  const [query, setQuery] = useState("");

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? sessions.filter(s => `${s.purpose} ${s.session_id} ${s.model_id}`.toLowerCase().includes(q)) : sessions;
    const today = list.filter(s => s.last_active && isToday(s.last_active));
    const earlier = list.filter(s => !(s.last_active && isToday(s.last_active)));
    return [{ label: "Today", items: today }, { label: "Earlier", items: earlier }].filter(g => g.items.length);
  }, [sessions, query]);

  return (
    <aside aria-label="Sessions" style={{
      flex: fullWidth ? "1 1 auto" : "0 0 288px", width: fullWidth ? "100%" : undefined, height: "100%",
      display: "flex", flexDirection: "column", gap: 14, padding: "18px 14px",
      borderRight: fullWidth ? "none" : "1px solid rgba(255,255,255,0.08)", background: "#07080D", minHeight: 0,
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "0 4px" }}>
        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Sessions</h2>
        <div style={{ display: "flex", gap: 6 }}>
          <button className="btn btn-quiet btn-sm btn-icon" aria-label="Refresh sessions" onClick={onRefresh} disabled={isLoading}>
            {isLoading ? <Spinner size={13} /> : <Icon name="refresh" size={14} />}
          </button>
          <button className="btn btn-primary btn-sm" onClick={onCreate} disabled={creating || !engineActive} style={{ boxShadow: "none" }}>
            {creating ? <Spinner size={12} /> : <Icon name="plus" size={14} strokeWidth={2.4} />} New
          </button>
        </div>
      </div>

      <label style={{
        display: "flex", alignItems: "center", gap: 8, height: 38, padding: "0 12px", borderRadius: 10,
        background: "var(--glass)", border: "1px solid var(--line)", color: "var(--text-muted)",
      }}>
        <Icon name="search" size={15} />
        <span className="sr-only">Search sessions</span>
        <input type="search" placeholder="Search sessions" value={query} onChange={e => setQuery(e.target.value)}
          style={{ flex: 1, minWidth: 0, background: "transparent", border: 0, outline: "none", fontSize: 13 }} />
      </label>

      <div style={{ display: "flex", flexDirection: "column", gap: 2, overflowY: "auto", flex: 1, minHeight: 0 }}>
        {!engineActive && (
          <div style={{ padding: "8px", fontSize: 13, color: "var(--text-muted)" }}>
            The engine isn't running, so there are no sessions to show. Check the server address in Settings › Connection.
          </div>
        )}
        {engineActive && sessions.length === 0 && !isLoading && (
          <div style={{ padding: "8px", fontSize: 13, color: "var(--text-muted)" }}>No conversations yet. Start one with New.</div>
        )}
        {engineActive && sessions.length > 0 && groups.length === 0 && (
          <div style={{ padding: "8px", fontSize: 13, color: "var(--text-muted)" }}>Nothing matches “{query}”.</div>
        )}

        {groups.map(g => (
          <React.Fragment key={g.label}>
            <div style={{ padding: "10px 8px 4px", fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--text-muted)" }}>{g.label}</div>
            {g.items.map(s => {
              const current = s.session_id === currentSession;
              const waiting = current && awaitingApproval;
              const dot = waiting ? "var(--warning)" : s.is_live ? "var(--success)" : "#3A3E4F";
              return (
                <button key={s.session_id} type="button" onClick={() => onSelect(s.session_id)} aria-current={current ? "true" : undefined}
                  style={{
                    display: "flex", flexDirection: "column", gap: 3, padding: "10px", borderRadius: 12, textAlign: "left", cursor: "pointer",
                    background: current ? "rgba(255,255,255,0.07)" : "transparent",
                    border: `1px solid ${current ? "rgba(139,92,246,0.35)" : "transparent"}`,
                  }}
                  onMouseEnter={e => { if (!current) e.currentTarget.style.background = "rgba(255,255,255,0.035)"; }}
                  onMouseLeave={e => { if (!current) e.currentTarget.style.background = "transparent"; }}
                >
                  <span style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13.5, fontWeight: current ? 600 : 500, color: current ? "var(--text-primary)" : "#E6E8EF", minWidth: 0 }}>
                    <span className="dot" style={{ width: 7, height: 7, background: dot, boxShadow: waiting ? "0 0 0 3px rgba(251,191,36,.18)" : undefined }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{sessionTitle(s)}</span>
                  </span>
                  <span style={{ fontSize: 12, color: "var(--text-muted)", paddingLeft: 15, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {waiting ? "Waiting on you" : s.is_live ? "Live" : relativeTime(s.last_active)}
                    {s.model_id ? ` · ${s.model_id}` : ""}
                  </span>
                </button>
              );
            })}
          </React.Fragment>
        ))}

        <div ref={sentinelRef} style={{ height: 1 }} />
        {isLoading && sessions.length > 0 && (
          <div style={{ display: "flex", justifyContent: "center", padding: 8, color: "var(--text-muted)" }}><Spinner /></div>
        )}
      </div>
    </aside>
  );
};
