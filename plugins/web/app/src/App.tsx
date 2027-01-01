import React, { useState, useEffect, useCallback, useRef } from "react";
import { NavRail } from "./components/NavRail";
import { NAV_ITEMS, NavPage, Health, PAGES } from "./lib/nav";
import { ChatPage } from "./components/ChatPage";
import { OverviewPage } from "./components/OverviewPage";
import { ToolsPage } from "./components/ToolsPage";
import { AutomationsPage } from "./components/AutomationsPage";
import { NetworkPage } from "./components/NetworkPage";
import { SettingsPage, SettingsSection } from "./components/settings/SettingsPage";
import { ApplyChangesBar } from "./components/ApplyChangesBar";
import { Icon, LogoMark } from "./components/ui/Icon";
import { useIsMobile } from "./lib/useIsMobile";
import { apiFetch, LOGIN, loginAt, TOKEN_REFUSED } from "./lib/api";
import { finishConnecting } from "./lib/connections";
import { readStored, startingServer, storeKey } from "./lib/server";
import { LOGIN_PROBLEM, SignIn, takePairCode, whoAmI } from "./lib/signIn";
import { AlertCards } from "./components/AlertCards";
import { AgentAlert, continueAlert, currentMode, followAlerts, getAlert, keepOn, markRead, showHere, takeAlertId } from "./lib/alerts";

// Before anything else reads the address.
const STARTING_CODE = takePairCode();
const STARTING_ALERT = takeAlertId();

export interface HealthWarning {
  component: string;
  level: "warning" | "error";
  message: string;
  since: number;
}

// #/settings/models → { page: "settings", sub: "models" }
function parseHash(): { page: NavPage; sub?: string } {
  const [page, sub] = window.location.hash.replace(/^#\/?/, "").split("/");
  return PAGES.includes(page as NavPage) ? { page: page as NavPage, sub } : { page: "chat" };
}

/** Back from a login provider: once per visit, and before the address is read for anything else. */
const STARTING_LOGIN = loginAt(startingServer()).finish();

export default function App() {
  const [apiBaseUrl, setApiBaseUrl] = useState(startingServer);
  const [adminToken, setAdminToken] = useState(() => readStored("adminToken", ""));
  const [signIn, setSignIn] = useState<SignIn>({ state: "checking" });
  const [linkCode, setLinkCode] = useState(STARTING_CODE);
  const [loginProblem, setLoginProblem] = useState("");
  const [connected, setConnected] = useState<{ ok: boolean; text: string } | null>(null);
  const [alerts, setAlerts] = useState<AgentAlert[]>([]);
  const [alertToOpen, setAlertToOpen] = useState(STARTING_ALERT);
  const [route, setRoute] = useState(parseHash);
  const [navOpen, setNavOpen] = useState(false);
  const [health, setHealth] = useState<Health>("unknown");
  const [warnings, setWarnings] = useState<HealthWarning[]>([]);
  const [engineActive, setEngineActive] = useState(false);
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const isMobile = useIsMobile();
  const loginTaken = useRef(false);

  useEffect(() => {
    const onHash = () => {
      const code = takePairCode();
      if (code) setLinkCode(code);
      const alert = takeAlertId();
      if (alert) setAlertToOpen(alert);
      setRoute(parseHash());
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const navigate = useCallback((page: NavPage, sub?: string) => {
    window.location.hash = `/${page}${sub ? `/${sub}` : ""}`;
  }, []);

  // Without access every screen would be empty: go where it is given. An agent that trusts its own
  // computer knows this browser without a token, and then there is nothing to do.
  useEffect(() => {
    let cancelled = false;
    let asking = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const ask = () => {
      if (asking) return;
      asking = true;
      clearTimeout(retry);
      void STARTING_LOGIN.catch(() => "unavailable" as const).then(async result => {
        if (result === "signed_in" && !loginTaken.current) {
          loginTaken.current = true;
          localStorage.setItem(storeKey("adminToken"), LOGIN);
          if (adminToken !== LOGIN) {
            asking = false;
            if (!cancelled) setAdminToken(LOGIN);
            return;
          }
        }
        const s = await whoAmI(apiBaseUrl, adminToken);
        if (result !== "signed_in" && result !== "none" && !loginTaken.current && !cancelled) {
          loginTaken.current = true;
          setLoginProblem(LOGIN_PROBLEM[result]);
          navigate("settings", "connection");
        }
        asking = false;
        if (cancelled) return;
        if (s.state === "in" && s.dropped) {
          localStorage.removeItem(storeKey("adminToken"));
          setAdminToken("");
        }
        setSignIn(s);
        if (s.state === "unsure") retry = setTimeout(ask, 10_000);
        if (s.state === "out" || (s.state === "unreachable" && !adminToken)) navigate("settings", "connection");
      });
    };
    ask();
    window.addEventListener(TOKEN_REFUSED, ask);
    return () => { cancelled = true; clearTimeout(retry); window.removeEventListener(TOKEN_REFUSED, ask); };
  }, [apiBaseUrl, adminToken, navigate]);

  // ── alerts ──
  const signedIn = signIn.state === "in";
  // Back from connecting an account: to the conversation, or wherever it began.
  useEffect(() => {
    if (!signedIn) return;
    void finishConnecting(apiBaseUrl, adminToken).then(r => {
      if (!r) return;
      setConnected(r);
      navigate(r.back.page, r.back.sub);
    });
  }, [signedIn, apiBaseUrl, adminToken, navigate]);

  useEffect(() => {
    if (!connected?.ok) return;
    const t = setTimeout(() => setConnected(null), 8000);
    return () => clearTimeout(t);
  }, [connected]);

  const addAlert = useCallback((a: AgentAlert) => setAlerts(prev => (prev.some(x => x.id === a.id) ? prev : [a, ...prev])), []);
  const openAlert = useCallback(async (a: AgentAlert) => {
    const sessionId = await continueAlert(apiBaseUrl, adminToken, a.id);
    setAlerts(prev => prev.filter(x => x.id !== a.id));
    navigate("chat", sessionId);
  }, [apiBaseUrl, adminToken, navigate]);

  useEffect(() => {
    if (!signedIn) { setAlerts([]); return; }
    keepOn(apiBaseUrl, adminToken).catch(() => undefined);
    return followAlerts(apiBaseUrl, adminToken, a => {
      addAlert(a);
      if (document.visibilityState === "hidden" && currentMode() === "open") showHere(a, () => setAlertToOpen(a.id));
    });
  }, [signedIn, apiBaseUrl, adminToken, addAlert]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === "alert") addAlert(e.data.alert);
      if (e.data?.type === "open-alert") setAlertToOpen(String(e.data.id));
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [addAlert]);

  // A clicked notification: a scheduled answer opens its conversation. Anything else is shown first,
  // because continuing it gives the agent work.
  useEffect(() => {
    if (!signedIn || !alertToOpen) return;
    setAlertToOpen("");
    getAlert(apiBaseUrl, adminToken, alertToOpen).then(a => {
      if (!a) return;
      if (a.source === "schedule") return openAlert(a).catch(() => addAlert(a));
      addAlert(a);
    }).catch(() => undefined);
  }, [signedIn, alertToOpen, apiBaseUrl, adminToken, openAlert, addAlert]);

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        // Warning details are only returned to an authenticated caller.
        const r = await apiFetch(apiBaseUrl, adminToken, "/health");
        if (cancelled) return;
        if (!r.ok) { setHealth("error"); setWarnings([]); return; }
        const body = await r.json();
        const w: HealthWarning[] = Array.isArray(body.warnings) ? body.warnings : [];
        setWarnings(w);
        setEngineActive(body.engine === "active");
        setHealth(w.length ? "degraded" : "ok");
      } catch {
        if (!cancelled) { setHealth("error"); setWarnings([]); }
      }
    };
    check();
    const id = setInterval(check, 15000);
    return () => { cancelled = true; clearInterval(id); };
  }, [apiBaseUrl, adminToken]);

  const healthTitle = health === "error"
    ? `Can't reach ${apiBaseUrl}`
    : warnings.length
      ? `${apiBaseUrl}\n${warnings.map(w => `• ${w.component}: ${w.message}`).join("\n")}`
      : `${apiBaseUrl} · healthy`;

  const { page, sub } = route;
  const shared = { apiBaseUrl, adminToken };
  const pageLabel = page === "settings" ? "Settings" : NAV_ITEMS.find(n => n.id === page)?.label ?? "";

  return (
    <div style={{ display: "flex", height: "100%", width: "100%", overflow: "hidden", background: "var(--bg-base)" }}>
      <NavRail
        active={page}
        onNav={p => navigate(p)}
        health={health}
        healthTitle={healthTitle}
        pendingApprovals={pendingApprovals}
        mobileOpen={navOpen}
        onMobileClose={() => setNavOpen(false)}
      />

      <div style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0 }}>
        {isMobile && (
          <div style={{
            display: "flex", alignItems: "center", gap: 10, flexShrink: 0,
            padding: "calc(8px + env(safe-area-inset-top, 0px)) 12px 8px",
            borderBottom: "1px solid var(--line)", background: "var(--bg-surface)",
          }}>
            <button className="btn btn-quiet btn-icon" aria-label="Open menu" onClick={() => setNavOpen(true)}>
              <Icon name="menu" size={20} />
            </button>
            <LogoMark size={26} />
            <span style={{ fontWeight: 600 }}>{pageLabel}</span>
          </div>
        )}

        {connected && (
          <div role="status" style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 10, padding: "8px 16px", fontSize: 13, borderBottom: "1px solid var(--line)", background: "var(--bg-surface)", color: connected.ok ? "var(--success)" : "var(--warning)" }}>
            <span style={{ flex: 1 }}>{connected.text}</span>
            <button className="btn btn-quiet btn-sm" onClick={() => setConnected(null)}>Close</button>
          </div>
        )}

        <main style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden" }}>
          <div style={{ flex: 1, display: page === "chat" ? "flex" : "none", flexDirection: "column", minHeight: 0 }}>
            <ChatPage {...shared} shown={page === "chat"} engineActive={engineActive} openSessionId={page === "chat" ? sub : undefined} onPendingApprovalsChange={setPendingApprovals} onNavigate={navigate} />
          </div>
          {page === "overview" && <OverviewPage {...shared} warnings={warnings} health={health} tab={sub} onTab={t => navigate("overview", t)} onNavigate={navigate} />}
          {page === "tools" && <ToolsPage {...shared} warnings={warnings} />}
          {page === "automations" && <AutomationsPage {...shared} onNavigate={navigate} />}
          {page === "network" && <NetworkPage {...shared} />}
          {page === "settings" && (
            <SettingsPage
              {...shared}
              setApiBaseUrl={setApiBaseUrl}
              setAdminToken={setAdminToken}
              signIn={signIn}
              linkCode={linkCode}
              loginProblem={loginProblem}
              onSignedIn={() => { setLinkCode(""); navigate("chat"); }}
              section={(sub as SettingsSection) || "connection"}
              onSection={s => navigate("settings", s)}
            />
          )}
        </main>

        <ApplyChangesBar {...shared} />
      </div>

      <AlertCards
        alerts={alerts}
        onOpen={openAlert}
        onDismiss={a => { setAlerts(prev => prev.filter(x => x.id !== a.id)); if (a.source !== "test") void markRead(apiBaseUrl, adminToken, a.id); }}
      />
    </div>
  );
}
