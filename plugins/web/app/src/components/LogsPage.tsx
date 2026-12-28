import React, { useState, useEffect, useCallback, useRef } from "react";
import { apiFetch } from "../lib/api";
import { useIsMobile } from "../lib/useIsMobile";

interface LogsPageProps {
  apiBaseUrl: string;
  adminToken: string;
}

interface LogEntry {
  ts: string;
  event: string;
  level?: string;
  [key: string]: any;
}

const Spinner = () => (
  <svg className="animate-spin" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
    <circle cx="12" cy="12" r="10" style={{ opacity: .25 }}/>
    <path style={{ opacity: .75 }} fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/>
  </svg>
);

function eventColor(event: string): string {
  if (event.includes("ERROR") || event.includes("FAIL")) return "var(--error)";
  if (event.includes("OK") || event.includes("START") || event.includes("LOADED")) return "var(--success)";
  if (event.includes("WARN") || event.includes("TOGGLE") || event.includes("PYTHON")) return "var(--warning)";
  if (event.includes("CONFIG") || event.includes("PATCH") || event.includes("CHANGE")) return "var(--brand-400)";
  return "var(--text-muted)";
}

function fmtTs(ts: string) {
  try { return new Date(ts).toLocaleTimeString(); }
  catch { return ts; }
}

type LogTab = "api" | "session" | "jobs";
const LOG_TABS: { id: LogTab; label: string }[] = [
  { id: "api",     label: "API Logs" },
  { id: "session", label: "Session Logs" },
  { id: "jobs",    label: "Job Logs" },
];

const LEVEL_COLORS: Record<string, string> = {
  DEBUG:   "var(--text-muted)",
  INFO:    "var(--info)",
  WARNING: "var(--warning)",
  ERROR:   "var(--error)",
  CRITICAL:"var(--error)",
};

const LOG_LEVELS = ["DEBUG", "INFO", "WARNING", "ERROR"];

export const LogsPage: React.FC<LogsPageProps> = ({ apiBaseUrl, adminToken }) => {
  const [tab, setTab] = useState<LogTab>("api");
  const [apiLogs, setApiLogs] = useState<LogEntry[]>([]);
  const [logLevel, setLogLevel] = useState("INFO");
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [filter, setFilter] = useState("");
  const [levelFilter, setLevelFilter] = useState<string | null>(null);
  const [eventFilter, setEventFilter] = useState<string | null>(null);
  const [settingLevel, setSettingLevel] = useState(false);

  // Session logs
  const [sessionFiles, setSessionFiles] = useState<string[]>([]);
  const [selectedSession, setSelectedSession] = useState<string | null>(null);
  const [sessionLog, setSessionLog] = useState<any[]>([]);
  const [loadingSessionLog, setLoadingSessionLog] = useState(false);

  // Job logs
  const [jobFiles, setJobFiles] = useState<string[]>([]);
  const [selectedJob, setSelectedJob] = useState<string | null>(null);

  const isMobile = useIsMobile();
  const [mobileShowList, setMobileShowList] = useState(true);
  useEffect(() => {
    if (!isMobile) return;
    if (tab === "session") setMobileShowList(!selectedSession);
    else if (tab === "jobs") setMobileShowList(!selectedJob);
    else setMobileShowList(true);
  }, [selectedSession, selectedJob, tab, isMobile]);
  const [jobLog, setJobLog] = useState("");
  const [loadingJobLog, setLoadingJobLog] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchApiLogs = useCallback(async () => {
    setLoadingLogs(true);
    try {
      const params = new URLSearchParams({ limit: "200" });
      if (eventFilter) params.set("event", eventFilter);
      if (levelFilter) params.set("level", levelFilter);
      const r = await apiFetch(apiBaseUrl, adminToken, `/logs/api?${params}`);
      if (r.ok) {
        const d = await r.json();
        // API may return array directly, or {logs: [...]} envelope
        setApiLogs(Array.isArray(d) ? d : Array.isArray(d?.logs) ? d.logs : []);
      }
    } catch { /* silent */ }
    finally { setLoadingLogs(false); }
  }, [apiBaseUrl, adminToken, eventFilter, levelFilter]);

  const fetchCurrentLevel = useCallback(async () => {
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, `/logs/level`);
      if (r.ok) {
        const d = await r.json();
        setLogLevel(d.level || "INFO");
      }
    } catch { /* silent */ }
  }, [apiBaseUrl, adminToken]);

  const fetchSessionFiles = useCallback(async () => {
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, `/logs/sessions`);
      if (r.ok) { const d = await r.json(); setSessionFiles(d.sessions || []); }
    } catch { /* silent */ }
  }, [apiBaseUrl, adminToken]);

  const fetchJobFiles = useCallback(async () => {
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, `/logs/jobs`);
      if (r.ok) { const d = await r.json(); setJobFiles(d.jobs || []); }
    } catch { /* silent */ }
  }, [apiBaseUrl, adminToken]);

  useEffect(() => {
    fetchCurrentLevel();
    if (tab === "api") fetchApiLogs();
    if (tab === "session") fetchSessionFiles();
    if (tab === "jobs") fetchJobFiles();
  }, [tab, fetchApiLogs, fetchCurrentLevel, fetchSessionFiles, fetchJobFiles]);

  useEffect(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    if (autoRefresh && tab === "api") {
      pollRef.current = setInterval(fetchApiLogs, 3000);
    }
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [autoRefresh, tab, fetchApiLogs]);

  // Auto-scroll on new logs
  useEffect(() => {
    if (autoRefresh) {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
    }
  }, [apiLogs, autoRefresh]);

  const setLevel = async (level: string) => {
    setSettingLevel(true);
    try {
      await apiFetch(apiBaseUrl, adminToken, "/logs/level", {
        method: "PATCH",
        body: JSON.stringify({ level }),
      });
      setLogLevel(level);
      await fetchApiLogs();
    } catch { /* silent */ }
    finally { setSettingLevel(false); }
  };

  const loadSessionLog = async (sid: string) => {
    setSelectedSession(sid);
    setLoadingSessionLog(true);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, `/logs/sessions/${encodeURIComponent(sid)}`);
      if (r.ok) {
        const d = await r.json();
        setSessionLog(d.messages || d || []);
      }
    } catch { /* silent */ }
    finally { setLoadingSessionLog(false); }
  };

  const loadJobLog = async (fname: string) => {
    setSelectedJob(fname);
    setLoadingJobLog(true);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, `/logs/jobs/${encodeURIComponent(fname)}`);
      if (r.ok) setJobLog(await r.text());
    } catch { /* silent */ }
    finally { setLoadingJobLog(false); }
  };

  // Filter api logs (guard: apiLogs must be an array)
  const safeApiLogs = Array.isArray(apiLogs) ? apiLogs : [];
  const filtered = safeApiLogs.filter(l => {
    const text = filter.toLowerCase();
    if (!text) return true;
    return JSON.stringify(l).toLowerCase().includes(text);
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {/* Header bar */}
      <div style={{
        padding: "12px 24px", borderBottom: "1px solid var(--bg-border)",
        display: "flex", alignItems: "center", gap: 12, background: "var(--bg-surface)", flexShrink: 0, flexWrap: "wrap",
      }}>
        <span style={{ fontWeight: 700, fontSize: 14, color: "var(--text-primary)" }}>Logs</span>

        {/* Log level pills */}
        <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
          <span style={{ fontSize: 11, color: "var(--text-muted)", marginRight: 4 }}>Level:</span>
          {LOG_LEVELS.map(l => (
            <button key={l} disabled={settingLevel} onClick={() => setLevel(l)} style={{
              padding: "3px 10px", borderRadius: 6, fontSize: 11, fontWeight: 600,
              cursor: "pointer", border: "1px solid transparent", transition: "all .12s",
              background: logLevel === l ? "var(--bg-elevated)" : "transparent",
              color: logLevel === l ? LEVEL_COLORS[l] : "var(--text-muted)",
              borderColor: logLevel === l ? "var(--bg-border)" : "transparent",
            }}>
              {l}
            </button>
          ))}
        </div>

        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 10 }}>
          {tab === "api" && (
            <>
              <input className="inp" placeholder="Search logs..." value={filter}
                onChange={e => setFilter(e.target.value)}
                style={{ width: 180, padding: "5px 10px", fontSize: 12 }}/>
              <label style={{ fontSize: 12, color: "var(--text-secondary)", display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                <label className="toggle" style={{ width: 30, height: 17 }}>
                  <input type="checkbox" checked={autoRefresh} onChange={e => setAutoRefresh(e.target.checked)}/>
                  <span className="toggle-track"/>
                </label>
                Auto-refresh
              </label>
              <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={fetchApiLogs} disabled={loadingLogs}>
                {loadingLogs ? <Spinner /> : (
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.3"/>
                  </svg>
                )}
                Refresh
              </button>
            </>
          )}
        </div>
      </div>

      {/* Sub tabs */}
      <div style={{ display: "flex", gap: 2, padding: "8px 24px", borderBottom: "1px solid var(--bg-border)", background: "var(--bg-surface)", flexShrink: 0 }}>
        {LOG_TABS.map(t => (
          <button key={t.id} onClick={() => setTab(t.id)} style={{
            padding: "5px 14px", borderRadius: 7, fontSize: 12, fontWeight: 500,
            cursor: "pointer", border: "none",
            background: tab === t.id ? "var(--bg-elevated)" : "transparent",
            color: tab === t.id ? "var(--text-primary)" : "var(--text-muted)",
            transition: "all .12s",
          }}>
            {t.label}
          </button>
        ))}
      </div>

      {/* Body */}
      <div style={{ flex: 1, overflow: "hidden", display: "flex" }}>

        {/* ── API LOGS ── */}
        {tab === "api" && (
          <div ref={scrollRef} style={{ flex: 1, overflowY: "auto", padding: "12px 24px", display: "flex", flexDirection: "column", gap: 4 }}>
            {loadingLogs && filtered.length === 0 ? (
              <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 13, margin: "auto" }}>
                <Spinner /> Loading logs...
              </div>
            ) : filtered.length === 0 ? (
              <div style={{ color: "var(--text-muted)", fontSize: 13, margin: "auto" }}>No log entries found.</div>
            ) : (
              filtered.map((entry, i) => {
                const { ts, event, level, ...rest } = entry;
                const evColor = eventColor(event || "");
                return (
                  <div key={i} style={{
                    display: "flex", gap: 12, padding: "6px 10px",
                    background: "var(--bg-surface)", borderRadius: 6,
                    borderLeft: `3px solid ${evColor}`,
                    fontSize: 11, fontFamily: "var(--font-geist-mono)",
                    animation: "fadeIn .1s ease",
                  }}>
                    <span style={{ color: "var(--text-muted)", flexShrink: 0, minWidth: 70 }}>{fmtTs(ts)}</span>
                    {level && (
                      <span style={{ color: LEVEL_COLORS[level] || "var(--text-muted)", flexShrink: 0, minWidth: 55 }}>{level}</span>
                    )}
                    <span style={{ color: evColor, flexShrink: 0, minWidth: 180, fontWeight: 600 }}>{event}</span>
                    <span style={{ color: "var(--text-secondary)", flex: 1, wordBreak: "break-all" }}>
                      {Object.keys(rest).length > 0 ? JSON.stringify(rest) : ""}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* ── SESSION LOGS ── */}
        {tab === "session" && (
          <div style={{ display: "flex", flex: 1, overflow: "hidden" }}>
            <div style={{
              width: isMobile ? "100%" : 220, flexShrink: 0, borderRight: isMobile ? "none" : "1px solid var(--bg-border)",
              overflowY: "auto", padding: 8, display: (!isMobile || mobileShowList) ? "block" : "none",
            }}>
              <div className="section-label" style={{ padding: "8px 8px 4px" }}>Sessions</div>
              {sessionFiles.map(f => (
                <div key={f} onClick={() => { loadSessionLog(f); if (isMobile) setMobileShowList(false); }} style={{
                  padding: "8px 10px", borderRadius: 7, cursor: "pointer", fontSize: 12,
                  background: selectedSession === f ? "var(--bg-elevated)" : "transparent",
                  color: selectedSession === f ? "var(--text-primary)" : "var(--text-secondary)",
                  border: `1px solid ${selectedSession === f ? "var(--bg-border)" : "transparent"}`,
                  marginBottom: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                }}>
                  {f}
                </div>
              ))}
              {sessionFiles.length === 0 && <div style={{ fontSize: 12, color: "var(--text-muted)", padding: 8 }}>No session logs</div>}
            </div>
            <div style={{ flex: 1, overflowY: "auto", padding: "12px 20px", display: (!isMobile || !mobileShowList) ? "block" : "none" }}>
              {isMobile && selectedSession && (
                <button onClick={() => setMobileShowList(true)} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, background: "none", border: "none", color: "var(--text-secondary)", cursor: "pointer", padding: 0, marginBottom: 12 }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="15 18 9 12 15 6"/></svg>
                  Sessions
                </button>
              )}
              {loadingSessionLog ? (
                <div style={{ display: "flex", gap: 8, color: "var(--text-muted)", fontSize: 13 }}><Spinner /> Loading...</div>
              ) : !selectedSession ? (
                <div style={{ color: "var(--text-muted)", fontSize: 13 }}>Select a session to view its log</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {(Array.isArray(sessionLog) ? sessionLog : []).map((msg: any, i) => (
                    <div key={i} className="card" style={{ fontSize: 12, padding: "8px 12px" }}>
                      <div style={{ display: "flex", gap: 8, marginBottom: 4 }}>
                        <span style={{ fontSize: 10, color: "var(--text-muted)" }}>{msg.role || "?"}</span>
                        {msg.timestamp && <span style={{ fontSize: 10, color: "var(--text-muted)" }}>{fmtTs(msg.timestamp)}</span>}
                      </div>
                      <div style={{ color: "var(--text-secondary)", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                        {typeof msg.content === "string" ? msg.content : JSON.stringify(msg, null, 2)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── JOB LOGS ── */}
        {tab === "jobs" && (
          <div style={{ display: "flex", flex: 1, overflow: "hidden" }}>
            <div style={{
              width: isMobile ? "100%" : 220, flexShrink: 0, borderRight: isMobile ? "none" : "1px solid var(--bg-border)",
              overflowY: "auto", padding: 8, display: (!isMobile || mobileShowList) ? "block" : "none",
            }}>
              <div className="section-label" style={{ padding: "8px 8px 4px" }}>Job Files</div>
              {jobFiles.map(f => (
                <div key={f} onClick={() => { loadJobLog(f); if (isMobile) setMobileShowList(false); }} style={{
                  padding: "8px 10px", borderRadius: 7, cursor: "pointer", fontSize: 12,
                  background: selectedJob === f ? "var(--bg-elevated)" : "transparent",
                  color: selectedJob === f ? "var(--text-primary)" : "var(--text-secondary)",
                  border: `1px solid ${selectedJob === f ? "var(--bg-border)" : "transparent"}`,
                  marginBottom: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                }}>
                  {f}
                </div>
              ))}
              {jobFiles.length === 0 && <div style={{ fontSize: 12, color: "var(--text-muted)", padding: 8 }}>No job logs</div>}
            </div>
            <div style={{ flex: 1, overflowY: "auto", padding: "12px 20px", display: (!isMobile || !mobileShowList) ? "block" : "none" }}>
              {isMobile && selectedJob && (
                <button onClick={() => setMobileShowList(true)} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, background: "none", border: "none", color: "var(--text-secondary)", cursor: "pointer", padding: 0, marginBottom: 12 }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="15 18 9 12 15 6"/></svg>
                  Job Files
                </button>
              )}
              {loadingJobLog ? (
                <div style={{ display: "flex", gap: 8, color: "var(--text-muted)", fontSize: 13 }}><Spinner /> Loading...</div>
              ) : !selectedJob ? (
                <div style={{ color: "var(--text-muted)", fontSize: 13 }}>Select a job log file to view</div>
              ) : (
                <pre style={{
                  fontSize: 11, color: "var(--text-secondary)", fontFamily: "var(--font-geist-mono)",
                  whiteSpace: "pre-wrap", wordBreak: "break-word",
                  background: "var(--bg-surface)", borderRadius: 8, padding: 16, border: "1px solid var(--bg-border)",
                }}>
                  {jobLog}
                </pre>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
