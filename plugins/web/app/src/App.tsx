import React, { useState, useEffect, useCallback } from "react";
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
import { apiFetch } from "./lib/api";
import { readStored, startingServer } from "./lib/server";
import { SignIn, takePairCode, whoAmI } from "./lib/signIn";

// Before anything else reads the address.
const STARTING_CODE = takePairCode();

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

export default function App() {
  const [apiBaseUrl, setApiBaseUrl] = useState(startingServer);
  const [adminToken, setAdminToken] = useState(() => readStored("adminToken", ""));
  const [signIn, setSignIn] = useState<SignIn>({ state: "checking" });
  const [linkCode, setLinkCode] = useState(STARTING_CODE);
  const [route, setRoute] = useState(parseHash);
  const [navOpen, setNavOpen] = useState(false);
  const [health, setHealth] = useState<Health>("unknown");
  const [warnings, setWarnings] = useState<HealthWarning[]>([]);
  const [engineActive, setEngineActive] = useState(false);
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const isMobile = useIsMobile();

  useEffect(() => {
    const onHash = () => {
      const code = takePairCode();
      if (code) setLinkCode(code);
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
    void whoAmI(apiBaseUrl, adminToken).then(s => {
      if (cancelled) return;
      setSignIn(s);
      if (s.state === "out" || (s.state === "unreachable" && !adminToken)) navigate("settings", "connection");
    });
    return () => { cancelled = true; };
  }, [apiBaseUrl, adminToken, navigate]);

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

        <main style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden" }}>
          <div style={{ flex: 1, display: page === "chat" ? "flex" : "none", flexDirection: "column", minHeight: 0 }}>
            <ChatPage {...shared} engineActive={engineActive} openSessionId={page === "chat" ? sub : undefined} onPendingApprovalsChange={setPendingApprovals} onNavigate={navigate} />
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
              onSignedIn={() => { setLinkCode(""); navigate("chat"); }}
              section={(sub as SettingsSection) || "connection"}
              onSection={s => navigate("settings", s)}
            />
          )}
        </main>

        <ApplyChangesBar {...shared} />
      </div>
    </div>
  );
}
