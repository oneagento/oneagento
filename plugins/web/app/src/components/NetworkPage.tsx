import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { createApiClient, ApiError } from "../lib/apiClient";
import { ApprovalTray } from "./chat/ApprovalTray";
import { PairingPanel } from "./settings/PairingPanel";
import { Icon, Spinner as Spin } from "./ui/Icon";
import { EmptyState, Notice, PageHeader, StatusPill, Switch } from "./ui/primitives";
import { PendingApproval } from "../types";

interface NetworkPageProps {
  apiBaseUrl: string;
  adminToken: string;
}

// They mirror the server's response shapes.
// client_secret/server_secret exist on the backend row but are deliberately
// not typed/rendered here — no reason to surface secrets in the UI.
interface SelfInfo {
  network_enabled: boolean;
  agent_id: string | null;
  public_url: string | null;
  transport?: "ngrok" | "webrtc" | "both";
}

// A row from GET /api/v1/network/webrtc/pending — an outbound invite this
// instance created and is still waiting on an answer code for. Shares the
// PersistedNetworkRequest shape with PendingRequest above (peer_url is
// always the literal "webrtc" sentinel for these).
interface WebrtcPendingInvite {
  request_id: string;
  peer_url: string;
  created_at: string;
  expires_at: string;
}

interface PendingRequest {
  request_id: string;
  role: "inbound" | "outbound";
  peer_id: string;
  peer_url: string;
  is_self_assigned: boolean;
  status: string;
  created_at: string;
  expires_at: string;
}

interface ConnectedPeer {
  peer_id: string;
  session_id: string | null;
  // "webrtc" = direct and end-to-end encrypted (ngrok, if involved at all,
  // only carried the handshake); "ngrok-ws" = messages go through the tunnel.
  transport?: "webrtc" | "ngrok-ws" | null;
  safety_number?: string | null;
}

// Same hostname, ignoring
// scheme, case, path and trailing slashes.
function sameHost(a: string, b: string): boolean {
  try {
    const withScheme = (u: string) => (/^[a-z]+:\/\//i.test(u) ? u : `https://${u}`);
    return new URL(withScheme(a.trim())).hostname === new URL(withScheme(b.trim())).hostname;
  } catch {
    return false;
  }
}

function timeLeft(iso: string, now: number): string {
  const ms = new Date(iso).getTime() - now;
  if (ms <= 0) return "expired";
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s left` : `${Math.floor(s / 60)}m ${s % 60}s left`;
}

export const NetworkPage: React.FC<NetworkPageProps> = ({ apiBaseUrl, adminToken }) => {
  const api = useMemo(() => createApiClient(apiBaseUrl, adminToken), [apiBaseUrl, adminToken]);

  const [self, setSelf] = useState<SelfInfo | null>(null);
  const [pending, setPending] = useState<PendingRequest[]>([]);
  const [peers, setPeers] = useState<ConnectedPeer[]>([]);
  // "Continue this conversation?" approvals, keyed
  // by session_id — one per connected peer that's currently gated past
  // AUTO_REPLY_LIMIT. null = checked, none pending.
  const [conversationApprovals, setConversationApprovals] = useState<Record<string, PendingApproval | null>>({});
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [now, setNow] = useState(Date.now());

  // Per-row action state
  const [acting, setActing] = useState<Record<string, boolean>>({});
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});

  // Connect composer (ngrok transport)
  const [connectUrl, setConnectUrl] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [justConnected, setJustConnected] = useState<string | null>(null);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Direct connection (WebRTC transport) — a 3-call round trip with a human
  // relaying a code between each instance's own call. No live session state
  // ties these three calls together beyond the invite's own nonce (verified
  // server-side); this component just holds each step's latest result.
  const [webrtcPending, setWebrtcPending] = useState<WebrtcPendingInvite[]>([]);
  const [myInviteCode, setMyInviteCode] = useState<string | null>(null);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);

  const [pasteInviteCode, setPasteInviteCode] = useState("");
  const [myAnswerCode, setMyAnswerCode] = useState<{ code: string; peerId: string } | null>(null);
  const [acceptingInvite, setAcceptingInvite] = useState(false);
  const [acceptError, setAcceptError] = useState<string | null>(null);

  const [pasteAnswerCode, setPasteAnswerCode] = useState("");
  const [completedConn, setCompletedConn] = useState<{ peerId: string; safetyNumber: string } | null>(null);
  const [completingAnswer, setCompletingAnswer] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      // self has no auth requirement on the backend — fetched even without
      // an admin token so identity always shows; the other two need it.
      const selfInfo = await api.network.self();
      setSelf(selfInfo);
      if (selfInfo.network_enabled) {
        const [pendingResult, peersResult] = await Promise.all([
          api.network.pending(),
          api.network.peers(),
        ]);
        const connectedPeers: ConnectedPeer[] = peersResult.peers || [];
        setPending(pendingResult.pending || []);
        setPeers(connectedPeers);

        try {
          const webrtcPendingResult = await api.network.webrtcPending();
          setWebrtcPending(webrtcPendingResult.pending || []);
        } catch {
          // Non-fatal — the rest of the page still renders without it.
        }

        // One conversation can be gated at a time per connection (the next
        // "done" only creates a new pending approval once the last one
        // resolves), so a single
        // list-approvals call per peer session is enough.
        const approvalEntries = await Promise.all(
          connectedPeers
            .filter((p) => p.session_id)
            .map(async (p) => {
              try {
                const d = await api.sessions.listApprovals(p.session_id as string);
                const found = (d.pending || []).find((a: PendingApproval) => a.tool_name === "continue_p2p_conversation");
                return [p.session_id as string, found || null] as const;
              } catch {
                return [p.session_id as string, null] as const;
              }
            }),
        );
        setConversationApprovals(Object.fromEntries(approvalEntries));
      } else {
        setPending([]);
        setPeers([]);
        setConversationApprovals({});
        setWebrtcPending([]);
      }
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not reach this instance.");
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { refresh(); }, [refresh]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(refresh, 3000);
    return () => clearInterval(id);
  }, [autoRefresh, refresh]);

  // Separate fast tick just for the countdown text, independent of the
  // 3s data poll — a request's actual expiry doesn't need re-fetching to
  // display accurately, just re-rendering against the current clock.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    return () => { if (confirmTimer.current) clearTimeout(confirmTimer.current); };
  }, []);

  const act = async (requestId: string, action: "accept" | "reject") => {
    setActing((prev) => ({ ...prev, [requestId]: true }));
    setActionErrors((prev) => { const next = { ...prev }; delete next[requestId]; return next; });
    try {
      await (action === "accept" ? api.network.accept(requestId) : api.network.reject(requestId));
      await refresh();
    } catch (err) {
      setActionErrors((prev) => ({
        ...prev,
        [requestId]: err instanceof ApiError ? err.message : `Failed to ${action}`,
      }));
    } finally {
      setActing((prev) => ({ ...prev, [requestId]: false }));
    }
  };

  const connect = async (e: React.FormEvent) => {
    e.preventDefault();
    const url = connectUrl.trim();
    if (!url || connecting) return;
    // Easy to paste by accident with both URLs on screen; the backend
    // rejects it too, this just says so without a round trip.
    if (self?.public_url && sameHost(url, self.public_url)) {
      setConnectError("That's this agent's own P2P URL — an agent can't connect to itself. Use the other agent's URL instead.");
      return;
    }
    setConnecting(true);
    setConnectError(null);
    try {
      const result = await api.network.connect(url);
      setConnectUrl("");
      setJustConnected(result.peer_id);
      if (confirmTimer.current) clearTimeout(confirmTimer.current);
      confirmTimer.current = setTimeout(() => setJustConnected(null), 4000);
      refresh();
    } catch (err) {
      setConnectError(err instanceof ApiError ? err.message : "Failed to send connection request");
    } finally {
      setConnecting(false);
    }
  };

  const createInvite = async () => {
    setCreatingInvite(true);
    setInviteError(null);
    try {
      const result = await api.network.webrtcInvite();
      setMyInviteCode(result.invite_code);
      refresh();
    } catch (err) {
      setInviteError(err instanceof ApiError ? err.message : "Failed to create invite");
    } finally {
      setCreatingInvite(false);
    }
  };

  const acceptInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = pasteInviteCode.trim();
    if (!code || acceptingInvite) return;
    setAcceptingInvite(true);
    setAcceptError(null);
    try {
      const result = await api.network.webrtcAccept(code);
      setMyAnswerCode({ code: result.answer_code, peerId: result.peer_id });
      setPasteInviteCode("");
    } catch (err) {
      setAcceptError(err instanceof ApiError ? err.message : "Failed to answer invite");
    } finally {
      setAcceptingInvite(false);
    }
  };

  const completeAnswer = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = pasteAnswerCode.trim();
    if (!code || completingAnswer) return;
    setCompletingAnswer(true);
    setCompleteError(null);
    try {
      const result = await api.network.webrtcComplete(code);
      setCompletedConn({ peerId: result.peer_id, safetyNumber: result.safety_number });
      setPasteAnswerCode("");
      setMyInviteCode(null);
      refresh();
    } catch (err) {
      setCompleteError(err instanceof ApiError ? err.message : "Failed to complete connection");
    } finally {
      setCompletingAnswer(false);
    }
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {});
  };

  const [connectMode, setConnectMode] = useState<"direct" | "tunnel">("direct");
  const codeBox: React.CSSProperties = { width: "100%", fontSize: 12, minHeight: 38, resize: "vertical" };
  const step: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 8, padding: "14px 0", borderTop: "1px solid var(--line)" };

  return (
    <div className="page" style={{ background: "radial-gradient(900px 420px at 90% -10%, rgba(34,211,238,0.08), transparent 60%), var(--bg-base)" }}>
      <div className="page-inner">
        <PageHeader
          title="Network and devices"
          subtitle="Other agents that can talk to this one, and phones that can control it"
          actions={
            <>
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--text-secondary)" }}>
                Auto-refresh <Switch label="Auto-refresh" checked={autoRefresh} onChange={setAutoRefresh} />
              </label>
              <button className="btn btn-ghost btn-sm" onClick={refresh} disabled={loading}>{loading ? <Spin size={12} /> : <Icon name="refresh" size={14} />} Refresh</button>
            </>
          }
        />

        {loadError && <Notice tone="error">{loadError}</Notice>}

        <div style={{ display: "flex", flexWrap: "wrap", gap: 18, alignItems: "flex-start" }}>
          <div style={{ flex: "999 1 560px", minWidth: 0, display: "flex", flexDirection: "column", gap: 16 }}>
            {self && !self.network_enabled && !loadError && (
              <div className="panel">
                <EmptyState icon="network" title="Agent-to-agent networking is off">
                  Turn on <code>network.p2p.enabled</code> in Settings › Raw config to let other agents connect to this one.
                </EmptyState>
              </div>
            )}

            {self?.network_enabled && (
              <>
                <section aria-label="This agent" className="panel" style={{ padding: "16px 20px", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "12px 20px" }}>
                  <div style={{ flex: "1 1 280px", minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
                    <span className="section-label" style={{ margin: 0 }}>This agent</span>
                    <span className="mono" style={{ fontSize: 14, overflowWrap: "anywhere" }}>{self.agent_id}</span>
                    <span className="mono" style={{ fontSize: 12.5, color: "var(--text-muted)", overflowWrap: "anywhere" }}>{self.public_url ?? "No public URL yet. Direct connections still work."}</span>
                  </div>
                  <StatusPill tone={peers.length ? "ok" : "idle"} dot>{peers.length} connected</StatusPill>
                  {self.public_url && <button className="btn btn-ghost btn-sm" onClick={() => copyToClipboard(self.public_url!)}><Icon name="copy" size={13} /> Copy URL</button>}
                </section>

                {pending.map(r => (
                  <section key={r.request_id} aria-label={`Connection request from ${r.peer_id}`} className="animate-rise" style={{
                    borderRadius: 16, padding: "16px 20px", display: "flex", flexDirection: "column", gap: 10,
                    border: "1px solid rgba(34,211,238,.35)", background: "linear-gradient(180deg, rgba(34,211,238,.08), rgba(34,211,238,.02))",
                  }}>
                    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 12px" }}>
                      <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--accent-cyan)" }}>
                        {r.role === "inbound" ? "Wants to connect" : "Waiting for them to accept"}
                      </span>
                      <span className={`badge ${r.is_self_assigned ? "badge-yellow" : "badge-green"}`}>{r.is_self_assigned ? "unverified id" : "verified id"}</span>
                      <span style={{ marginLeft: "auto", fontSize: 12.5, color: "var(--warning)", fontVariantNumeric: "tabular-nums" }}>{timeLeft(r.expires_at, now)}</span>
                    </div>
                    <div>
                      <div className="mono" style={{ fontSize: 14, overflowWrap: "anywhere" }}>{r.peer_id}</div>
                      <div className="mono" style={{ fontSize: 12.5, color: "var(--text-muted)", overflowWrap: "anywhere" }}>{r.peer_url}</div>
                    </div>
                    {actionErrors[r.request_id] && <div role="alert" style={{ fontSize: 13, color: "var(--error)" }}>{actionErrors[r.request_id]}</div>}
                    {r.role === "inbound" && (
                      <div style={{ display: "flex", gap: 8 }}>
                        <button className="btn btn-primary" onClick={() => act(r.request_id, "accept")} disabled={!!acting[r.request_id]}>{acting[r.request_id] && <Spin />} Accept</button>
                        <button className="btn btn-danger" onClick={() => act(r.request_id, "reject")} disabled={!!acting[r.request_id]}>Reject</button>
                      </div>
                    )}
                  </section>
                ))}

                <section aria-labelledby="peers-h" className="panel" style={{ overflow: "hidden" }}>
                  <div className="panel-head"><h2 id="peers-h" className="panel-title">Connected agents</h2></div>
                  {peers.length === 0 ? (
                    <EmptyState icon="network" title="No agents connected">Connect below, or share this agent's URL or an invite code with another operator.</EmptyState>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column" }}>
                      {peers.map((p, i) => {
                        const approval = p.session_id ? conversationApprovals[p.session_id] : null;
                        return (
                          <div key={p.peer_id} style={{ padding: "12px 20px", borderTop: i ? "1px solid rgba(255,255,255,.06)" : undefined, display: "flex", flexDirection: "column", gap: 10 }}>
                            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 12px" }}>
                              <span className="dot" style={{ background: "var(--success)" }} />
                              <span className="mono" style={{ overflowWrap: "anywhere" }}>{p.peer_id}</span>
                              {p.transport === "webrtc" ? <span className="badge badge-green">direct · encrypted</span> : <span className="badge badge-yellow">via tunnel</span>}
                              {p.safety_number && <span style={{ marginLeft: "auto", fontSize: 12.5, color: "var(--text-muted)" }}>safety number <span className="mono" style={{ color: "var(--text-primary)" }}>{p.safety_number}</span></span>}
                              {p.session_id && (
                                <a href={`#/chat/${encodeURIComponent(p.session_id)}`} className="btn btn-quiet btn-sm">Open conversation</a>
                              )}
                            </div>
                            {approval && p.session_id && (
                              <ApprovalTray
                                apiBaseUrl={apiBaseUrl} adminToken={adminToken} sessionId={p.session_id}
                                approvals={[approval]} otherChannels={0}
                                onResolved={() => { setConversationApprovals(prev => ({ ...prev, [p.session_id as string]: null })); refresh(); }}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                <section aria-labelledby="connect-h" className="panel" style={{ padding: "16px 20px 6px" }}>
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
                    <h2 id="connect-h" className="panel-title" style={{ marginRight: "auto" }}>Connect to another agent</h2>
                    <div role="tablist" aria-label="Connection method" style={{ display: "flex", gap: 6 }}>
                      <button role="tab" aria-selected={connectMode === "direct"} aria-pressed={connectMode === "direct"} className="chip" onClick={() => setConnectMode("direct")}>Direct (code)</button>
                      <button role="tab" aria-selected={connectMode === "tunnel"} aria-pressed={connectMode === "tunnel"} className="chip" onClick={() => setConnectMode("tunnel")}>Their URL</button>
                    </div>
                  </div>

                  {connectMode === "direct" ? (
                    <>
                      <p style={{ margin: "8px 0 4px", fontSize: 13, color: "var(--text-muted)" }}>
                        No public URL needed and end-to-end encrypted. You and the other operator swap two codes over any channel you trust.
                      </p>
                      <div style={step}>
                        <span style={{ fontWeight: 500 }}>1. Start: create a code and send it to them</span>
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                          <button className="btn btn-primary btn-sm" onClick={createInvite} disabled={creatingInvite}>{creatingInvite && <Spin size={12} />} Create invite code</button>
                          {myInviteCode && <button className="btn btn-ghost btn-sm" onClick={() => copyToClipboard(myInviteCode)}><Icon name="copy" size={13} /> Copy</button>}
                          {webrtcPending.length > 0 && <span style={{ fontSize: 12.5, color: "var(--text-muted)", alignSelf: "center" }}>{webrtcPending.length} waiting for an answer</span>}
                        </div>
                        {myInviteCode && <textarea readOnly aria-label="Your invite code" className="inp mono" value={myInviteCode} rows={2} style={codeBox} onFocus={e => e.currentTarget.select()} />}
                        {inviteError && <span role="alert" style={{ fontSize: 13, color: "var(--error)" }}>{inviteError}</span>}
                      </div>
                      <form onSubmit={completeAnswer} style={step}>
                        <label htmlFor="answer-code" style={{ fontWeight: 500 }}>2. Finish: paste the answer they send back</label>
                        <div style={{ display: "flex", gap: 8 }}>
                          <textarea id="answer-code" className="inp mono" placeholder="AGENTO1:…" value={pasteAnswerCode} onChange={e => setPasteAnswerCode(e.target.value)} disabled={completingAnswer} rows={1} style={{ ...codeBox, flex: 1 }} />
                          <button type="submit" className="btn btn-primary btn-sm" disabled={completingAnswer || !pasteAnswerCode.trim()}>{completingAnswer && <Spin size={12} />} Connect</button>
                        </div>
                        {completedConn && (
                          <Notice tone="ok" title={`Connected to ${completedConn.peerId}.`}>
                            Safety number <span className="mono" style={{ color: "var(--text-primary)" }}>{completedConn.safetyNumber}</span>. Read it to the other operator over a different channel before you trust this link.
                          </Notice>
                        )}
                        {completeError && <span role="alert" style={{ fontSize: 13, color: "var(--error)" }}>{completeError}</span>}
                      </form>
                      <form onSubmit={acceptInvite} style={step}>
                        <label htmlFor="invite-code" style={{ fontWeight: 500 }}>Got a code from someone? Paste it to answer</label>
                        <div style={{ display: "flex", gap: 8 }}>
                          <textarea id="invite-code" className="inp mono" placeholder="AGENTO1:…" value={pasteInviteCode} onChange={e => setPasteInviteCode(e.target.value)} disabled={acceptingInvite} rows={1} style={{ ...codeBox, flex: 1 }} />
                          <button type="submit" className="btn btn-ghost btn-sm" disabled={acceptingInvite || !pasteInviteCode.trim()}>{acceptingInvite && <Spin size={12} />} Answer</button>
                        </div>
                        {myAnswerCode && (
                          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                            <span style={{ fontSize: 13, color: "var(--text-secondary)" }}>Send this back to {myAnswerCode.peerId}:</span>
                            <div style={{ display: "flex", gap: 8 }}>
                              <textarea readOnly aria-label="Your answer code" className="inp mono" value={myAnswerCode.code} rows={2} style={{ ...codeBox, flex: 1 }} onFocus={e => e.currentTarget.select()} />
                              <button type="button" className="btn btn-ghost btn-sm" onClick={() => copyToClipboard(myAnswerCode.code)}><Icon name="copy" size={13} /> Copy</button>
                            </div>
                          </div>
                        )}
                        {acceptError && <span role="alert" style={{ fontSize: 13, color: "var(--error)" }}>{acceptError}</span>}
                      </form>
                    </>
                  ) : (
                    <form onSubmit={connect} style={{ ...step, borderTop: 0 }}>
                      <label htmlFor="peer-url" style={{ fontSize: 13, color: "var(--text-muted)" }}>Their agent's public URL (for example an ngrok tunnel). They accept the request on their side.</label>
                      <div style={{ display: "flex", gap: 8 }}>
                        <input id="peer-url" className="inp mono" style={{ flex: 1, minWidth: 0 }} placeholder="https://their-agent.ngrok-free.app" value={connectUrl} onChange={e => setConnectUrl(e.target.value)} disabled={connecting} />
                        <button type="submit" className="btn btn-primary" disabled={connecting || !connectUrl.trim()}>{connecting && <Spin />} Send request</button>
                      </div>
                      {justConnected && <span role="status" style={{ fontSize: 13, color: "var(--success)" }}>Connected to {justConnected}.</span>}
                      {connectError && <span role="alert" style={{ fontSize: 13, color: "var(--error)" }}>{connectError}</span>}
                    </form>
                  )}
                </section>
              </>
            )}
          </div>

          <section aria-labelledby="pair-h" className="panel" style={{ flex: "1 1 340px", minWidth: 0, padding: 20, display: "flex", flexDirection: "column", gap: 12 }}>
            <div>
              <h2 id="pair-h" className="panel-title" style={{ fontSize: 17 }}>Phones</h2>
              <span style={{ fontSize: 13, color: "var(--text-muted)" }}>Pair the phone app to chat and approve tools on the go</span>
            </div>
            <PairingPanel apiBaseUrl={apiBaseUrl} adminToken={adminToken} />
          </section>
        </div>
      </div>
    </div>
  );
};
