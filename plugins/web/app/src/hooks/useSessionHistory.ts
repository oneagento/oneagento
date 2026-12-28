/**
 * useSessionHistory.ts
 * --------------------
 * Hook for loading engine DB sessions + paginated message history.
 *
 * Sessions — infinite scroll (append pages):
 *   fetchSessions(1)     → replaces list (refresh / initial load)
 *   loadMoreSessions()   → appends next page (called by scroll sentinel)
 *
 * Messages — scroll-to-top loads earlier:
 *   loadHistory()        → replaces list with page 1 (session open)
 *   loadEarlier()        → prepends next page (called by scroll sentinel)
 */

import { useState, useCallback, useRef } from "react";
import type { MediaAttachment } from "../types";
import { apiFetch } from "../lib/api";
import { normalizeAttachments } from "../lib/mediaUrl";

export interface DbSession {
  session_id: string;
  channel_id: string;
  created_at: string;
  last_active: string;
  purpose: string;
  is_live: boolean;
  model_id: string;
  token_usage?: Record<string, { input_tokens: number; output_tokens: number; total_tokens: number }>;
}

export function totalTokens(s: Pick<DbSession, "token_usage"> | undefined): number {
  if (!s?.token_usage) return 0;
  return Object.values(s.token_usage).reduce((n, u) => n + (u?.total_tokens ?? 0), 0);
}

export interface HistoryMessage {
  msg_id: string;
  role: "human" | "ai" | "tool_call" | "tool_result" | "system" | "summary";
  content: string;
  created_at: string;
  processed: boolean;
  channel_id: string;
  turn_id: string | null;
  // tool_result rows carry their tool name here (metadata.tool_name) —
  // content is just the tool's plain-text output, not its name.
  metadata?: { tool_name?: string; in_reply_to?: string; [key: string]: unknown };
}

// One row from GET /engine/db/sessions/{id}/media — a MediaAttachment plus
// the turn_id it's linked to, for reattaching images to the right message.
export interface SessionMediaItem extends MediaAttachment {
  turn_id: string | null;
  created_at: string;
}

const PAGE_SIZE_SESSIONS = 30;
const PAGE_SIZE_MESSAGES = 50;

export function useSessionHistory(apiBaseUrl: string, adminToken: string) {
  // ── Session list ──────────────────────────────────────────────────────────
  const [sessions, setSessions] = useState<DbSession[]>([]);
  const [sessionPage, setSessionPage] = useState(1);
  const [sessionPages, setSessionPages] = useState(1);
  const [isLoadingSessions, setIsLoadingSessions] = useState(false);

  // Track whether there are more pages to load
  const hasMoreSessions = sessionPage < sessionPages;

  // ── History ───────────────────────────────────────────────────────────────
  const [historyMessages, setHistoryMessages] = useState<HistoryMessage[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyPages, setHistoryPages] = useState(1);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);

  const hasMoreHistory = historyPage < historyPages;
  const activeSessionRef = useRef<string | null>(null);

  // ── Media (images produced/received during the session) ───────────────────
  const [sessionMedia, setSessionMedia] = useState<SessionMediaItem[]>([]);

  const loadMedia = useCallback(
    async (sessionId: string) => {
      try {
        const res = await apiFetch(
          apiBaseUrl, adminToken, `/engine/db/sessions/${encodeURIComponent(sessionId)}/media`
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (activeSessionRef.current !== sessionId) return; // stale
        // Ingress point 1 of 2 for server-issued media URLs — normalize here
        // so every render site downstream (including the URL the lightbox
        // snapshots into state) already points at the origin this client is
        // actually connected to. The server re-signs these links on every
        // fetch, so reopening an old session gets fresh, unexpired tokens.
        setSessionMedia(normalizeAttachments(data.media, apiBaseUrl));
      } catch (err) {
        console.warn("[useSessionHistory] loadMedia failed:", err);
        setSessionMedia([]);
      }
    },
    [apiBaseUrl, adminToken]
  );

  // ── Fetch / refresh session list (replace) ────────────────────────────────
  const fetchSessions = useCallback(
    async (page = 1, userId?: string) => {
      setIsLoadingSessions(true);
      try {
        const params = new URLSearchParams({
          page: String(page),
          page_size: String(PAGE_SIZE_SESSIONS),
        });
        if (userId) params.set("user_id", userId);

        const res = await apiFetch(apiBaseUrl, adminToken, `/engine/db/sessions?${params}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();

        // Replace on page 1 (refresh), append on subsequent pages
        if (page === 1) {
          setSessions(data.sessions ?? []);
        } else {
          setSessions((prev) => {
            const existingIds = new Set(prev.map((s) => s.session_id));
            const newOnes = (data.sessions ?? []).filter(
              (s: DbSession) => !existingIds.has(s.session_id)
            );
            return [...prev, ...newOnes];
          });
        }

        setSessionPage(data.page ?? 1);
        setSessionPages(data.pages ?? 1);
      } catch (err) {
        console.warn("[useSessionHistory] fetchSessions failed:", err);
        if (page === 1) setSessions([]);
      } finally {
        setIsLoadingSessions(false);
      }
    },
    [apiBaseUrl, adminToken]
  );

  // Append next page (called by IntersectionObserver at bottom of session list)
  const loadMoreSessions = useCallback(
    async (userId?: string) => {
      if (!hasMoreSessions || isLoadingSessions) return;
      await fetchSessions(sessionPage + 1, userId);
    },
    [fetchSessions, hasMoreSessions, isLoadingSessions, sessionPage]
  );

  // ── Load latest messages for a session (initial open, page 1) ─────────────
  const loadHistory = useCallback(
    async (sessionId: string, roles = "human,ai,tool_call,tool_result") => {
      activeSessionRef.current = sessionId;
      setIsLoadingHistory(true);
      setHistoryMessages([]);
      setHistoryTotal(0);
      setHistoryPage(1);
      setHistoryPages(1);
      try {
        const params = new URLSearchParams({
          page: "1",
          page_size: String(PAGE_SIZE_MESSAGES),
          roles,
        });
        const res = await apiFetch(
          apiBaseUrl, adminToken,
          `/engine/db/sessions/${encodeURIComponent(sessionId)}/messages?${params}`
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();

        if (activeSessionRef.current !== sessionId) return; // stale

        setHistoryMessages(data.messages ?? []);
        setHistoryTotal(data.total ?? 0);
        setHistoryPage(data.page ?? 1);
        setHistoryPages(data.pages ?? 1);
      } catch (err) {
        console.warn("[useSessionHistory] loadHistory failed:", err);
      } finally {
        setIsLoadingHistory(false);
      }
    },
    [apiBaseUrl, adminToken]
  );

  // Load older page and PREPEND — called by scroll-to-top sentinel
  const loadEarlier = useCallback(
    async (sessionId: string, roles = "human,ai,tool_call,tool_result") => {
      if (!hasMoreHistory || isLoadingEarlier) return;
      const nextPage = historyPage + 1;
      setIsLoadingEarlier(true);
      try {
        const params = new URLSearchParams({
          page: String(nextPage),
          page_size: String(PAGE_SIZE_MESSAGES),
          roles,
        });
        const res = await apiFetch(
          apiBaseUrl, adminToken,
          `/engine/db/sessions/${encodeURIComponent(sessionId)}/messages?${params}`
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();

        if (activeSessionRef.current !== sessionId) return;

        setHistoryMessages((prev) => [...(data.messages ?? []), ...prev]);
        setHistoryPage(nextPage);
      } catch (err) {
        console.warn("[useSessionHistory] loadEarlier failed:", err);
      } finally {
        setIsLoadingEarlier(false);
      }
    },
    [apiBaseUrl, adminToken, historyPage, hasMoreHistory, isLoadingEarlier]
  );

  const clearHistory = useCallback(() => {
    activeSessionRef.current = null;
    setHistoryMessages([]);
    setHistoryTotal(0);
    setHistoryPage(1);
    setHistoryPages(1);
    setSessionMedia([]);
  }, []);

  return {
    // Session list
    sessions,
    sessionPage,
    sessionPages,
    hasMoreSessions,
    isLoadingSessions,
    fetchSessions,
    loadMoreSessions,

    // History
    historyMessages,
    historyTotal,
    historyPage,
    historyPages,
    hasMoreHistory,
    isLoadingHistory,
    isLoadingEarlier,
    loadHistory,
    loadEarlier,
    clearHistory,

    // Media
    sessionMedia,
    loadMedia,
  };
}
