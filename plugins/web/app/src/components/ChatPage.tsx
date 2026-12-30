import React, { useState, useEffect, useRef, useCallback } from "react";
import { Message, ChatEvent, PendingApproval, PresenceEndpoint, SessionState } from "../types";
import { apiFetch, socketProtocols } from "../lib/api";
import { normalizeAttachments } from "../lib/mediaUrl";
import { useSessionHistory, HistoryMessage, SessionMediaItem, totalTokens } from "../hooks/useSessionHistory";
import { useIsMobile } from "../lib/useIsMobile";
import type { NavPage } from "../lib/nav";
import { sessionTitle } from "../lib/format";
import { SessionList } from "./chat/SessionList";
import { ChatHeader, ModelEntry } from "./chat/ChatHeader";
import { MessageList } from "./chat/MessageList";
import { ApprovalTray } from "./chat/ApprovalTray";
import { ToolsMenu } from "./chat/ToolsMenu";
import { Icon, Spinner } from "./ui/Icon";

interface ChatPageProps {
  apiBaseUrl: string;
  adminToken: string;
  /** False while another page of the app is in front. */
  shown: boolean;
  engineActive: boolean;
  openSessionId?: string;
  onPendingApprovalsChange: (n: number) => void;
  onNavigate: (page: NavPage, sub?: string) => void;
}

function mediaByTurnId(media: SessionMediaItem[]): Map<string, SessionMediaItem[]> {
  const map = new Map<string, SessionMediaItem[]>();
  for (const m of media) {
    if (!m.turn_id) continue;
    const existing = map.get(m.turn_id);
    if (existing) existing.push(m);
    else map.set(m.turn_id, [m]);
  }
  return map;
}

/** New messages go before those that still wait for their turn. */
function beforeWaiting(messages: Message[], ...added: Message[]): Message[] {
  return [...messages.filter(m => !m.waiting), ...added, ...messages.filter(m => m.waiting)];
}

type HistoryToolCall = NonNullable<Message["toolCalls"]>[number];

// tool_call/tool_result rows aren't messages of their own — fold them onto
// the turn's `ai` row, mirroring how the live WS handler accumulates them.
function historyRowsToMessages(rows: HistoryMessage[], mediaMap: Map<string, SessionMediaItem[]>): Message[] {
  const messages: Message[] = [];
  const toolCallsByTurn = new Map<string, HistoryToolCall[]>();
  const answers = new Map<string, Message>();

  // Steps with no answer after them (still waiting, or the person wrote on) are shown on their own.
  const showSteps = () => {
    for (const [turnId, toolCalls] of toolCallsByTurn) {
      if (answers.has(turnId)) continue;
      messages.push({ id: `steps-${turnId}`, role: "agent", content: "", toolCalls });
      toolCallsByTurn.delete(turnId);
    }
  };

  for (const h of rows) {
    if (h.role === "human") {
      showSteps();
      messages.push({ id: h.msg_id, role: "user", content: h.content });
    } else if (h.role === "tool_call" && h.turn_id) {
      let entries = toolCallsByTurn.get(h.turn_id);
      if (!entries) { entries = []; toolCallsByTurn.set(h.turn_id, entries); }
      try {
        const calls = JSON.parse(h.content) as { name: string; args?: Record<string, unknown> }[];
        for (const c of calls) entries.push({ name: c.name, args: c.args || {}, status: "running" });
      } catch {
        // Malformed/legacy row — skip it rather than fail the whole history load.
      }
    } else if (h.role === "tool_result" && h.turn_id) {
      const entries = toolCallsByTurn.get(h.turn_id);
      if (!entries) continue;
      const toolName = h.metadata?.tool_name;
      const fromEnd = [...entries].reverse().findIndex(e => e.status === "running" && (!toolName || e.name === toolName));
      if (fromEnd !== -1 && h.metadata?.status !== "pending") {
        const idx = entries.length - 1 - fromEnd;
        entries[idx] = { ...entries[idx], status: "done", result: h.content, failed: (h.metadata?.status ?? "ok") !== "ok" };
      }
    } else if (h.role === "ai") {
      const toolCalls = h.turn_id ? toolCallsByTurn.get(h.turn_id) : undefined;
      const content = h.metadata?.empty ? "" : h.content;
      const stopped = h.metadata?.stopped === true;
      // An answer with words before and after its steps is one reply, as it was while it was written.
      const begun = h.turn_id ? answers.get(h.turn_id) : undefined;
      if (begun && begun === messages.at(-1)) {
        begun.content = [begun.content, content].filter(Boolean).join("\n\n");
        begun.stopped = begun.stopped || stopped;
        begun.toolCalls = toolCalls?.length ? toolCalls : undefined;
        continue;
      }
      const answer: Message = {
        id: h.msg_id, role: "agent", content, stopped,
        toolCalls: toolCalls && toolCalls.length > 0 ? toolCalls : undefined,
        attachments: h.turn_id ? mediaMap.get(h.turn_id) : undefined,
      };
      messages.push(answer);
      if (h.turn_id) answers.set(h.turn_id, answer);
    }
  }
  showSteps();
  return messages;
}

function randomId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID().slice(0, 12)
    : Math.random().toString(36).slice(2, 14);
}

export const ChatPage: React.FC<ChatPageProps> = ({ apiBaseUrl, adminToken, shown, engineActive, openSessionId, onPendingApprovalsChange, onNavigate }) => {
  const isMobile = useIsMobile();
  const [currentSession, setCurrentSession] = useState<string | null>(null);
  const [mobileShowList, setMobileShowList] = useState(true);
  const [messages, setMessages] = useState<Message[]>([]);
  const [inputMessage, setInputMessage] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [isCreatingSession, setIsCreatingSession] = useState(false);
  const [isBackendProcessing, setIsBackendProcessing] = useState(false);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [toolsRefreshTick, setToolsRefreshTick] = useState(0);
  const [oauthError, setOauthError] = useState<{ mcpName: string; error: string } | null>(null);
  const [oauthAuthorizeUrl, setOauthAuthorizeUrl] = useState<{ flowId: string; mcpName: string; authorizeUrl: string } | null>(null);
  const [toolWarnings, setToolWarnings] = useState<string[]>([]);
  const [sessionState, setSessionState] = useState<SessionState | null>(null);
  const [sessionReadyModelId, setSessionReadyModelId] = useState("");
  const [presence, setPresence] = useState<PresenceEndpoint[]>([]);
  const [retryNote, setRetryNote] = useState<string | null>(null);
  const [liveTokens, setLiveTokens] = useState<number | null>(null);
  const [summarizing, setSummarizing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const streamingMsgIdRef = useRef<string | null>(null);
  const messagesRef = useRef<Message[]>([]);
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  /** Messages sent while the agent was answering, oldest first. */
  const waitingRef = useRef<{ id: string; text: string }[]>([]);
  /** What this tab sent last with nothing else going on, until the server has stored it. */
  const sentRef = useRef<{ id: string; text: string } | null>(null);
  const historyLoadedRef = useRef<string | null>(null);
  const currentSessionRef = useRef<string | null>(null);
  // This tab's own channel; a session is resumed onto it via ?resume=.
  const channelIdRef = useRef<string>(`web-${randomId()}`);
  const sessionListSentinelRef = useRef<HTMLDivElement>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const prevScrollHeightRef = useRef(0);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  const {
    sessions, hasMoreSessions, isLoadingSessions, fetchSessions, loadMoreSessions,
    historyMessages, historyPage, hasMoreHistory, isLoadingHistory, isLoadingEarlier,
    loadHistory, loadEarlier, clearHistory, sessionMedia, loadMedia,
  } = useSessionHistory(apiBaseUrl, adminToken);

  useEffect(() => { onPendingApprovalsChange(pendingApprovals.length); }, [pendingApprovals.length, onPendingApprovalsChange]);
  useEffect(() => { if (isMobile) setMobileShowList(!currentSession && !wsConnected); }, [currentSession, wsConnected, isMobile]);

  // ── Models ────────────────────────────────────────────────────────────────
  const [models, setModels] = useState<ModelEntry[]>([]);
  const [defaultModelId, setDefaultModelId] = useState("");
  const [switchingModel, setSwitchingModel] = useState(false);

  const loadModels = useCallback(async () => {
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, "/engine/models");
      if (!r.ok) return;
      const d = await r.json();
      setModels((d.registry ?? []).map((m: ModelEntry) => ({ id: m.id, provider: m.provider, model_name: m.model_name })));
      setDefaultModelId(d.positions?.agent ?? "");
    } catch { /* models list is optional chrome */ }
  }, [apiBaseUrl, adminToken]);

  const switchSessionModel = async (modelId: string) => {
    if (!currentSession || switchingModel) return;
    setSwitchingModel(true);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, `/engine/sessions/${encodeURIComponent(currentSession)}/model`, {
        method: "POST", body: JSON.stringify({ model_id: modelId }),
      });
      if (r.ok) fetchSessions(1);
      else {
        const d = await r.json().catch(() => ({}));
        setNotice(r.status === 404 ? "This session isn't running right now. Send a message to wake it, then switch." : d.detail || "Couldn't switch the model.");
      }
    } catch { setNotice("Couldn't reach the server."); }
    finally { setSwitchingModel(false); }
  };

  useEffect(() => {
    if (engineActive) { fetchSessions(1); loadModels(); }
  }, [engineActive, fetchSessions, loadModels]);

  // ── Infinite scroll: sessions ────────────────────────────────────────────
  useEffect(() => {
    const sentinel = sessionListSentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(entries => {
      if (entries[0].isIntersecting && hasMoreSessions && !isLoadingSessions) loadMoreSessions();
    }, { threshold: 0.1 });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreSessions, isLoadingSessions, loadMoreSessions]);

  // ── Infinite scroll: earlier history ─────────────────────────────────────
  useEffect(() => {
    const sentinel = topSentinelRef.current;
    if (!sentinel || !currentSession) return;
    const observer = new IntersectionObserver(entries => {
      if (entries[0].isIntersecting && hasMoreHistory && !isLoadingEarlier && !isLoadingHistory) {
        const scrollEl = sentinel.closest(".overflow-y-auto") as HTMLElement | null;
        if (scrollEl) prevScrollHeightRef.current = scrollEl.scrollHeight;
        loadEarlier(currentSession);
      }
    }, { threshold: 0.1, rootMargin: "120px 0px 0px 0px" });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [currentSession, hasMoreHistory, isLoadingEarlier, isLoadingHistory, loadEarlier]);

  useEffect(() => {
    if (!isLoadingEarlier && prevScrollHeightRef.current > 0 && topSentinelRef.current) {
      const scrollEl = topSentinelRef.current.closest(".overflow-y-auto") as HTMLElement | null;
      if (scrollEl) {
        scrollEl.scrollTop += scrollEl.scrollHeight - prevScrollHeightRef.current;
        prevScrollHeightRef.current = 0;
      }
    }
  }, [isLoadingEarlier]);

  useEffect(() => {
    if (!currentSession || historyMessages.length === 0) return;
    if (historyLoadedRef.current === currentSession && historyPage === 1) return;
    if (historyPage === 1) {
      historyLoadedRef.current = currentSession;
      setMessages(historyRowsToMessages(historyMessages, mediaByTurnId(sessionMedia)));
    }
  }, [historyMessages, currentSession, historyPage, sessionMedia]);

  useEffect(() => {
    if (historyPage <= 1 || !currentSession) return;
    if (historyMessages.length > 0) setMessages(historyRowsToMessages(historyMessages, mediaByTurnId(sessionMedia)));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyMessages]);

  const loadPendingApprovals = useCallback((sessionId: string) => {
    apiFetch(apiBaseUrl, adminToken, `/sessions/${encodeURIComponent(sessionId)}/approvals`)
      .then(r => r.ok ? r.json() : null)
      .then(d => { if (d?.pending) setPendingApprovals(d.pending); })
      .catch(() => {});
  }, [apiBaseUrl, adminToken]);

  // ── WebSocket ─────────────────────────────────────────────────────────────
  const attemptRef = useRef(0);
  const disconnectWs = useCallback(() => {
    attemptRef.current += 1;
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.close();
      wsRef.current = null;
    }
    streamingMsgIdRef.current = null;
    setWsConnected(false);
  }, []);

  // Whoever cannot see the conversation counts as away: an answer that comes meanwhile is an alert.
  const shownRef = useRef(shown);
  const tellWatching = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify({ watching: shownRef.current && document.visibilityState === "visible" }));
  }, []);
  useEffect(() => {
    shownRef.current = shown;
    tellWatching();
    document.addEventListener("visibilitychange", tellWatching);
    return () => document.removeEventListener("visibilitychange", tellWatching);
  }, [shown, tellWatching]);

  const connectWs = useCallback(async (opts: { channelId: string; resumeSessionId?: string }) => {
    disconnectWs();
    const attempt = attemptRef.current;
    const wsBase = apiBaseUrl.replace(/^http/, "ws");
    const params = new URLSearchParams();
    if (opts.resumeSessionId) params.set("resume", opts.resumeSessionId);
    const qs = params.toString();
    const wsUrl = `${wsBase}/engine/ws/${encodeURIComponent(opts.channelId)}${qs ? `?${qs}` : ""}`;
    let protocols: string[] | undefined;
    try {
      if (adminToken) protocols = await socketProtocols(apiBaseUrl, adminToken, "agento.v1");
    } catch {
      setNotice("The agent does not answer just now. Try again in a moment.");
      return;
    }
    // Another conversation was opened, or the page was left, while the sign-in was renewed.
    if (attempt !== attemptRef.current) return;
    const ws = new WebSocket(wsUrl, protocols);
    wsRef.current = ws;

    ws.onopen = () => {
      setWsConnected(true);
      tellWatching();
    };

    /** The agent has taken up a message that waited: its answer goes below it. */
    const beginWaiting = (index: number) => {
      const [begun] = waitingRef.current.splice(index, 1);
      const before = streamingMsgIdRef.current;
      const answerId = `answer-${begun.id}`;
      streamingMsgIdRef.current = answerId;
      setIsStreaming(true);
      setIsBackendProcessing(true);
      setMessages(prev => beforeWaiting(
        prev.filter(m => m.id !== begun.id && !(m.id === before && !m.content && !m.toolCalls?.length)).map(m => m.id === before ? { ...m, isStreaming: false } : m),
        { id: begun.id, role: "user", content: begun.text },
        { id: answerId, role: "agent", content: "", toolCalls: [], isStreaming: true },
      ));
    };

    ws.onmessage = (event) => {
      let ev: ChatEvent;
      try { ev = JSON.parse(event.data); } catch { return; }
      const p = ev.payload || {};

      switch (ev.type) {
        case "session_ready": {
          // Arrives twice: a flat frame from the socket handler, and a bus
          // event carrying payload.tool_warnings.
          const sid = ev.session_id || (p.session_id as string | undefined);
          if (sid && sid !== currentSessionRef.current) {
            currentSessionRef.current = sid;
            setCurrentSession(sid);
            fetchSessions(1);
          }
          if (sid) loadPendingApprovals(sid);
          if (Array.isArray(p.tool_warnings)) setToolWarnings(p.tool_warnings as string[]);
          // Capture model from pre-warmed session (may arrive before DB row exists)
          const mid = (ev as { model_id?: unknown }).model_id || p.model_id;
          if (typeof mid === "string" && mid) setSessionReadyModelId(mid);
          const state = (ev as { state?: unknown }).state;
          if (typeof state === "string") setSessionState(state as SessionState);
          return;
        }
        case "session_not_found":
          setNotice("That conversation couldn't be resumed. Your next message starts a new one.");
          return;
        case "message_saved": {
          const i = waitingRef.current.findIndex(w => w.text === p.content);
          if (i !== -1) beginWaiting(i);
          // Shown as it was stored: a pasted key, or what the owner's own check changed, is gone from it.
          const sent = sentRef.current;
          sentRef.current = null;
          if (sent && i === -1 && typeof p.content === "string" && p.content !== sent.text) setMessages(prev => prev.map(m => m.id === sent.id ? { ...m, content: p.content as string } : m));
          return;
        }
        case "session_state":
          setSessionState((p.state as SessionState) ?? null);
          if (p.state === "idle") setStopping(false);
          return;
        case "presence":
          setPresence(Array.isArray(p.endpoints) ? (p.endpoints as PresenceEndpoint[]) : []);
          return;
        case "tool_enabled": case "tool_disabled": case "tools_added": case "tools_removed": case "model_switched":
          setToolsRefreshTick(t => t + 1);
          if (ev.type === "model_switched") fetchSessions(1);
          return;
        case "tool_oauth_error":
          setOauthError({ mcpName: (p.mcp_name as string) || "connector", error: (p.error as string) || "Authorization failed." });
          return;
        case "tool_oauth_authorize_url":
          if (p.flow_id && p.authorize_url) {
            setOauthAuthorizeUrl({ flowId: p.flow_id as string, mcpName: (p.mcp_name as string) || "connector", authorizeUrl: p.authorize_url as string });
          }
          return;
        case "approval_requested":
          if (p.approval_id && p.tool_name) {
            setPendingApprovals(prev => prev.some(a => a.approval_id === p.approval_id) ? prev
              : [...prev, { approval_id: p.approval_id as string, tool_name: p.tool_name as string, args: (p.args as Record<string, unknown>) || {}, own: p.own === true, connect: p.connect as PendingApproval["connect"] }]);
          }
          return;
        case "retry":
          setRetryNote(p.error_kind === "fallback"
            ? "Switching to a fallback model…"
            : `Retrying (${p.attempt ?? "?"} of ${p.max_attempts ?? "?"})…`);
          return;
      }

      if (ev.type === "done" && p.cancelled) {
        setStopping(false);
        setPendingApprovals([]);
      }
      // What this tab sent while the agent was answering was refused: back into the box with it.
      if (ev.type === "error" && !ev.event_id && waitingRef.current.length) {
        const refused = waitingRef.current.pop() as { id: string; text: string };
        setMessages(prev => prev.filter(m => m.id !== refused.id));
        setInputMessage(prev => prev || refused.text);
        setNotice(ev.content || "That message was not accepted.");
        return;
      }

      if (ev.type === "error" && !ev.event_id && sentRef.current) {
        const refused = sentRef.current;
        const answerId = streamingMsgIdRef.current;
        sentRef.current = null;
        streamingMsgIdRef.current = null;
        setIsStreaming(false);
        setIsBackendProcessing(false);
        setMessages(prev => prev.filter(m => m.id !== refused.id && m.id !== answerId));
        setInputMessage(prev => prev || refused.text);
        setNotice(ev.content || "That message was not accepted.");
        return;
      }

      // Fix: when the agent resumes after an approval (or any other async
      // wake-up — scheduler, sub-agent reply, etc.) its events arrive while
      // streamingMsgIdRef.current is null because the *original* turn ended
      // with a "done" before the human could approve. Auto-create a new
      // streaming message so the continued turn is visible in the chat
      // instead of being silently dropped.
      // A message that waited and was stored with other words (a pasted key is taken out) begins here.
      if (!streamingMsgIdRef.current && waitingRef.current.length && (ev.type === "token" || ev.type === "tool_call")) beginWaiting(0);
      if (!streamingMsgIdRef.current && (ev.type === "token" || ev.type === "tool_call")) {
        const resumeId = `resume-${Date.now()}`;
        streamingMsgIdRef.current = resumeId;
        setIsStreaming(true);
        setIsBackendProcessing(false);
        setMessages(prev => beforeWaiting(prev, { id: resumeId, role: "agent", content: "", toolCalls: [], isStreaming: true }));
      }

      // The conversation was opened while a step waited: its card came with the history.
      if (!streamingMsgIdRef.current && (ev.type === "tool_result" || (ev.type === "done" && p.cancelled))) {
        const runningIn = (m: Message) => m.toolCalls?.some(t => t.status === "running" && (ev.type === "done" || t.name === ev.name)) ?? false;
        const waiting = [...messagesRef.current].reverse().find(runningIn);
        if (waiting) streamingMsgIdRef.current = waiting.id;
      }

      const agentMsgId = streamingMsgIdRef.current;
      if (!agentMsgId) return;

      if (ev.type === "done" && typeof p.tokens === "number") setLiveTokens(p.tokens as number);
      if (ev.type === "done" || ev.type === "error" || ev.type === "token" || ev.type === "tool_call") setRetryNote(null);

      setMessages(prev => {
        const next = [...prev];
        const idx = next.findIndex(m => m.id === agentMsgId);
        if (idx === -1) return next;
        const msg = { ...next[idx] };
        msg.toolCalls = msg.toolCalls ? [...msg.toolCalls] : [];
        const content = (ev.content ?? p.content ?? p.text ?? "") as string;
        const toolName = (ev.name ?? p.name ?? "unknown_tool") as string;
        const toolArgs = (ev.args ?? p.args ?? {}) as Record<string, unknown>;

        switch (ev.type) {
          case "tool_call":
            setIsBackendProcessing(false);
            msg.toolCalls.push({ name: toolName, args: toolArgs, status: "running" });
            break;
          case "tool_result": {
            const fromEnd = [...msg.toolCalls].reverse().findIndex(tc => tc.name === toolName && tc.status === "running");
            if (fromEnd !== -1) {
              const i = msg.toolCalls.length - 1 - fromEnd;
              const resultVal = content || p.result;
              msg.toolCalls[i] = { ...msg.toolCalls[i], status: "done", failed: p.success === false, result: typeof resultVal === "string" ? resultVal : JSON.stringify(resultVal) };
            }
            if (ev.attachments?.length) {
              msg.attachments = [...(msg.attachments || []), ...normalizeAttachments(ev.attachments, apiBaseUrl)];
            }
            break;
          }
          case "token":
            setIsBackendProcessing(false);
            msg.content += content;
            break;
          case "done":
            setIsBackendProcessing(false);
            if (!msg.content && content) msg.content = content;
            if (p.cancelled) {
              msg.stopped = true;
              msg.toolCalls = msg.toolCalls.map(tc => tc.status === "running" ? { ...tc, status: "done", failed: true, result: "Stopped." } : tc);
            }
            msg.isStreaming = false;
            setIsStreaming(false);
            streamingMsgIdRef.current = null;
            setTimeout(() => fetchSessions(1), 1200);
            break;
          case "error":
            setIsBackendProcessing(false);
            msg.content += `${msg.content ? "\n\n" : ""}**Something went wrong:** ${content || (p.error as string) || "unknown error"}`;
            msg.isStreaming = false;
            setIsStreaming(false);
            streamingMsgIdRef.current = null;
            break;
        }
        next[idx] = msg;
        return next;
      });
    };

    const reset = () => { setStopping(false); setIsStreaming(false); setIsBackendProcessing(false); setRetryNote(null); streamingMsgIdRef.current = null; };
    ws.onerror = reset;
    ws.onclose = () => {
      if (wsRef.current === ws) wsRef.current = null;
      reset();
      setWsConnected(false);
      setPresence([]);
    };
  }, [apiBaseUrl, adminToken, disconnectWs, fetchSessions, loadPendingApprovals, tellWatching]);

  useEffect(() => () => disconnectWs(), [disconnectWs]);

  const resetSessionView = () => {
    setMessages([]);
    waitingRef.current = [];
    sentRef.current = null;
    setStopping(false);
    setPendingApprovals([]);
    setToolWarnings([]);
    setSessionState(null);
    setPresence([]);
    setLiveTokens(null);
    setRetryNote(null);
    setNotice(null);
    setSessionReadyModelId("");
    historyLoadedRef.current = null;
    clearHistory();
  };

  const joinSession = useCallback(async (sessionId: string) => {
    disconnectWs();
    setCurrentSession(sessionId);
    currentSessionRef.current = sessionId;
    resetSessionView();
    await Promise.all([loadHistory(sessionId, "human,ai,tool_call,tool_result"), loadMedia(sessionId)]);
    connectWs({ channelId: channelIdRef.current, resumeSessionId: sessionId });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disconnectWs, clearHistory, loadHistory, loadMedia, connectWs]);

  // Deep link: #/chat/<session_id> from Overview etc.
  useEffect(() => {
    if (engineActive && openSessionId && openSessionId !== currentSessionRef.current) joinSession(openSessionId);
  }, [engineActive, openSessionId, joinSession]);

  const createSession = () => {
    if (isCreatingSession) return;
    setIsCreatingSession(true);
    disconnectWs();
    resetSessionView();
    // Session ids are server-generated; session_ready fills in the real id
    // after the first message creates it.
    channelIdRef.current = `web-${randomId()}`;
    currentSessionRef.current = null;
    setCurrentSession(null);
    connectWs({ channelId: channelIdRef.current });
    setTimeout(() => fetchSessions(1), 800);
    setIsCreatingSession(false);
    setTimeout(() => composerRef.current?.focus(), 50);
  };

  const deleteSession = async () => {
    if (!currentSession) return;
    const id = currentSession;
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, `/engine/db/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!r.ok) { setNotice("Couldn't delete this conversation."); return; }
      disconnectWs();
      setCurrentSession(null);
      currentSessionRef.current = null;
      resetSessionView();
      fetchSessions(1);
    } catch { setNotice("Couldn't reach the server."); }
  };

  const summarizeNow = async () => {
    if (!currentSession) return;
    setSummarizing(true);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, `/engine/sessions/${encodeURIComponent(currentSession)}/summarize`, { method: "POST" });
      const d = await r.json().catch(() => ({}));
      setNotice(r.ok && d.ok ? "Older messages were summarized." : d.reason || d.detail || "Nothing to summarize yet.");
    } catch { setNotice("Couldn't reach the server."); }
    finally { setSummarizing(false); }
  };

  // Also true for work this tab did not start, for example when the conversation was opened on another device.
  const working = isStreaming || sessionState === "running" || sessionState === "awaiting_approval";

  const stopAnswer = async () => {
    const id = currentSessionRef.current;
    if (!id || stopping) return;
    setStopping(true);
    try {
      const r = await apiFetch(apiBaseUrl, adminToken, `/api/v2/sessions/${encodeURIComponent(id)}/cancel`, { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) setNotice("Couldn't stop the answer.");
      if (!r.ok || !d.cancelled) setStopping(false);
    } catch { setNotice("Couldn't reach the server."); setStopping(false); }
  };

  const sendMessage = () => {
    if (!inputMessage.trim()) return;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectWs({ channelId: channelIdRef.current, resumeSessionId: currentSession || undefined });
      setTimeout(sendMessage, 300);
      return;
    }
    const text = inputMessage.trim();
    const userMsg: Message = { id: Date.now().toString(), role: "user", content: text };
    if (working) {
      // Stored by the server at once and answered after the current answer (or in it, with engine.mid_turn: inject).
      waitingRef.current.push({ id: userMsg.id, text });
      setMessages(prev => [...prev, { ...userMsg, waiting: true }]);
      setInputMessage("");
      setNotice(null);
      ws.send(JSON.stringify({ message: text }));
      return;
    }
    const agentMsgId = (Date.now() + 1).toString();
    streamingMsgIdRef.current = agentMsgId;
    sentRef.current = { id: userMsg.id, text };
    setMessages(prev => [...prev, userMsg, { id: agentMsgId, role: "agent", content: "", toolCalls: [], isStreaming: true }]);
    setInputMessage("");
    setIsStreaming(true);
    setIsBackendProcessing(true);
    setNotice(null);
    ws.send(JSON.stringify({ message: text }));
  };

  const currentRow = sessions.find(s => s.session_id === currentSession);
  const tokens = liveTokens ?? totalTokens(currentRow);
  const awaitingToolNames = new Set(pendingApprovals.map(a => a.tool_name));
  const showChat = !isMobile || !mobileShowList;
  const showList = !isMobile || mobileShowList;
  const hasConversation = !!currentSession || wsConnected;

  return (
    <div style={{ display: "flex", height: "100%", minHeight: 0, overflow: "hidden" }}>
      {showList && (
        <SessionList
          sessions={sessions}
          currentSession={currentSession}
          isLoading={isLoadingSessions}
          engineActive={engineActive}
          creating={isCreatingSession}
          awaitingApproval={pendingApprovals.length > 0}
          sentinelRef={sessionListSentinelRef}
          onSelect={id => { joinSession(id); if (isMobile) setMobileShowList(false); }}
          onCreate={() => { createSession(); if (isMobile) setMobileShowList(false); }}
          onRefresh={() => fetchSessions(1)}
          fullWidth={isMobile}
        />
      )}

      {showChat && (
        <div style={{
          flex: "999 1 480px", minWidth: 0, height: "100%", display: "flex", flexDirection: "column",
          background: "radial-gradient(1200px 500px at 60% -10%, rgba(124,58,237,0.10), transparent 60%), var(--bg-base)",
        }}>
          {hasConversation && (
            <ChatHeader
              title={currentSession ? sessionTitle(currentRow, currentSession) : "New conversation"}
              sessionId={currentSession}
              sessionState={sessionState}
              presence={presence}
              ownChannelId={channelIdRef.current}
              tokens={tokens}
              models={models}
              defaultModelId={defaultModelId}
              currentModelId={currentRow?.model_id ?? sessionReadyModelId}
              switchingModel={switchingModel}
              onSwitchModel={switchSessionModel}
              onSummarize={summarizeNow}
              summarizing={summarizing}
              onDelete={deleteSession}
              onBack={isMobile ? () => setMobileShowList(true) : undefined}
            />
          )}

          <MessageList
            messages={messages}
            sessionKey={currentSession}
            isBackendProcessing={isBackendProcessing}
            awaitingToolNames={awaitingToolNames}
            topSentinelRef={topSentinelRef}
            isLoadingEarlier={isLoadingEarlier}
            isLoadingHistory={isLoadingHistory}
            retryNote={retryNote}
            emptyHint={
              !engineActive ? (
                <>
                  <span style={{ fontSize: 16, fontWeight: 600, color: "var(--text-secondary)" }}>Can't reach the agent</span>
                  <span style={{ fontSize: 13.5, maxWidth: 380 }}>The engine isn't running at this address. Check the server, or change the address in Settings.</span>
                  <button className="btn btn-ghost" onClick={() => onNavigate("settings", "connection")}>Open connection settings</button>
                </>
              ) : hasConversation ? (
                <>
                  <span style={{ fontSize: 16, fontWeight: 600, color: "var(--text-secondary)" }}>What should the agent work on?</span>
                  <span style={{ fontSize: 13.5, maxWidth: 380 }}>It can use tools, remember context and ask before risky steps. Approvals appear right above the message box.</span>
                </>
              ) : (
                <>
                  <span style={{ fontSize: 16, fontWeight: 600, color: "var(--text-secondary)" }}>Pick a conversation or start a new one</span>
                  <button className="btn btn-primary" onClick={createSession}><Icon name="plus" size={14} strokeWidth={2.4} /> New conversation</button>
                </>
              )
            }
          />

          {hasConversation && (
            <div style={{ padding: "8px 24px calc(18px + env(safe-area-inset-bottom, 0px))", flexShrink: 0 }}>
              <div style={{ position: "relative", maxWidth: 780, margin: "0 auto", display: "flex", flexDirection: "column", gap: 10 }}>
                {notice && (
                  <div role="status" style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 12px", borderRadius: 12, background: "var(--glass)", fontSize: 13, color: "var(--text-secondary)" }}>
                    <Icon name="info" size={15} style={{ flexShrink: 0 }} />
                    <span style={{ flex: 1 }}>{notice}</span>
                    <button className="btn btn-quiet btn-sm" onClick={() => setNotice(null)}>Dismiss</button>
                  </div>
                )}

                {currentSession && pendingApprovals.length > 0 && (
                  <ApprovalTray
                    apiBaseUrl={apiBaseUrl}
                    adminToken={adminToken}
                    sessionId={currentSession}
                    approvals={pendingApprovals}
                    otherChannels={presence.filter(p => p.channel_id !== channelIdRef.current).length}
                    onResolved={id => setPendingApprovals(prev => {
                      const rest = prev.filter(a => a.approval_id !== id);
                      if (rest.length === 0) setSessionState(st => st === "awaiting_approval" ? "running" : st);
                      return rest;
                    })}
                    onError={msg => setNotice(msg)}
                  />
                )}

                <form
                  onSubmit={e => { e.preventDefault(); sendMessage(); }}
                  style={{
                    borderRadius: 18, border: "1px solid var(--line-strong)", background: "rgba(255,255,255,0.045)",
                    padding: "12px 12px 10px 16px", display: "flex", flexDirection: "column", gap: 8, boxShadow: "0 10px 30px rgba(0,0,0,0.35)",
                  }}
                >
                  <label className="sr-only" htmlFor="chat-input">Message</label>
                  <textarea
                    id="chat-input"
                    ref={composerRef}
                    rows={2}
                    value={inputMessage}
                    onChange={e => setInputMessage(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); sendMessage(); }
                      if (e.key === "Escape" && working) { e.preventDefault(); stopAnswer(); }
                    }}
                    placeholder={working ? "Your next message… (Esc stops the answer)" : "Message the agent… (Enter to send, Shift+Enter for a new line)"}
                    style={{ resize: "none", background: "transparent", border: 0, outline: "none", fontSize: 14.5, lineHeight: 1.5, maxHeight: 220, minHeight: 44 }}
                  />
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    {currentSession ? (
                      <ToolsMenu
                        apiBaseUrl={apiBaseUrl}
                        adminToken={adminToken}
                        sessionId={currentSession}
                        refreshTick={toolsRefreshTick}
                        oauthError={oauthError}
                        onDismissOauthError={() => setOauthError(null)}
                        oauthAuthorizeUrl={oauthAuthorizeUrl}
                        toolWarnings={toolWarnings}
                        onManageDefaults={() => onNavigate("tools")}
                      />
                    ) : wsConnected ? (
                      <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>Starting session…</span>
                    ) : null}
                    <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
                      {working && (
                        <button type="button" aria-label="Stop the answer" title="Stop the answer (Esc)" disabled={stopping || !currentSession} onClick={stopAnswer}
                          className="btn btn-ghost btn-icon" style={{ width: 38, height: 38, borderRadius: 12 }}>
                          {stopping ? <Spinner size={15} /> : <Icon name="stop" size={16} strokeWidth={2.4} />}
                        </button>
                      )}
                      {(!working || !!inputMessage.trim()) && (
                        <button type="submit" aria-label="Send message" disabled={!inputMessage.trim()}
                          className="btn btn-primary btn-icon" style={{ width: 38, height: 38, borderRadius: 12 }}>
                          <Icon name="send" size={16} strokeWidth={2.4} />
                        </button>
                      )}
                    </div>
                  </div>
                </form>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
