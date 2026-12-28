import React, { useEffect } from "react";
import { Icon, IconName, LogoMark } from "./ui/Icon";
import { useIsMobile } from "../lib/useIsMobile";
import { NAV_ITEMS, NavPage, Health } from "../lib/nav";

const SETTINGS_ITEM = { id: "settings" as const, label: "Settings", icon: "settings" as const };

interface NavRailProps {
  active: NavPage;
  onNav: (p: NavPage) => void;
  health: Health;
  healthTitle: string;
  pendingApprovals: number;
  mobileOpen: boolean;
  onMobileClose: () => void;
}

const HEALTH_COLOR: Record<Health, string> = {
  ok: "var(--success)", degraded: "var(--warning)", error: "var(--error)", unknown: "var(--text-faint)",
};

const RailLink: React.FC<{
  item: { id: NavPage; label: string; icon: IconName };
  active: boolean; onClick: () => void; wide?: boolean; badge?: number;
}> = ({ item, active, onClick, wide, badge }) => (
  <button
    type="button"
    onClick={onClick}
    aria-current={active ? "page" : undefined}
    style={{
      position: "relative",
      width: wide ? "100%" : 60, minHeight: wide ? 44 : 54,
      display: "flex", flexDirection: wide ? "row" : "column", alignItems: "center",
      justifyContent: wide ? "flex-start" : "center", gap: wide ? 12 : 3,
      padding: wide ? "0 14px" : 0, border: 0, borderRadius: 14, cursor: "pointer",
      color: active ? "var(--text-primary)" : "#8E92A6",
      background: active ? "rgba(139,92,246,0.18)" : "transparent",
      fontSize: wide ? 14 : 11, fontWeight: active ? 600 : 500,
      transition: "background .12s, color .12s",
    }}
    onMouseEnter={e => { if (!active) e.currentTarget.style.color = "var(--text-primary)"; }}
    onMouseLeave={e => { if (!active) e.currentTarget.style.color = "#8E92A6"; }}
  >
    <Icon name={item.icon} size={20} strokeWidth={1.8} />
    {item.label}
    {!!badge && (
      <span aria-label={`${badge} waiting`} style={{
        position: "absolute", top: wide ? "50%" : 6, right: wide ? 14 : 10, transform: wide ? "translateY(-50%)" : undefined,
        minWidth: 16, height: 16, padding: "0 4px", borderRadius: 999, background: "var(--warning)",
        color: "#1A1404", fontSize: 10, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center",
      }}>{badge}</span>
    )}
  </button>
);

export const NavRail: React.FC<NavRailProps> = ({
  active, onNav, health, healthTitle, pendingApprovals, mobileOpen, onMobileClose,
}) => {
  const isMobile = useIsMobile();

  useEffect(() => {
    if (!isMobile || !mobileOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onMobileClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isMobile, mobileOpen, onMobileClose]);

  const go = (p: NavPage) => { onNav(p); onMobileClose(); };

  const healthDot = (
    <span title={healthTitle} role="img" aria-label={`Server ${health}`} style={{
      width: 9, height: 9, borderRadius: "50%", background: HEALTH_COLOR[health],
      boxShadow: health === "unknown" ? "none" : `0 0 0 3px color-mix(in srgb, ${HEALTH_COLOR[health]} 22%, transparent)`,
    }} />
  );

  if (isMobile) {
    if (!mobileOpen) return null;
    return (
      <>
        <div onClick={onMobileClose} aria-hidden="true" style={{ position: "fixed", inset: 0, background: "rgba(2,3,8,.72)", zIndex: 40 }} />
        <nav aria-label="Primary" className="animate-slide-in" style={{
          position: "fixed", top: 0, bottom: 0, left: 0, width: 260, zIndex: 41,
          background: "var(--bg-surface)", borderRight: "1px solid var(--line)",
          display: "flex", flexDirection: "column", gap: 4,
          padding: "calc(16px + env(safe-area-inset-top, 0px)) 12px calc(16px + env(safe-area-inset-bottom, 0px))",
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "0 6px 16px" }}>
            <LogoMark size={34} />
            <span style={{ fontSize: 16, fontWeight: 700, flex: 1 }}>OneAgento</span>
            {healthDot}
          </div>
          {NAV_ITEMS.map(item => (
            <RailLink key={item.id} item={item} wide active={active === item.id} onClick={() => go(item.id)}
              badge={item.id === "chat" ? pendingApprovals : undefined} />
          ))}
          <div style={{ marginTop: "auto" }}>
            <RailLink item={SETTINGS_ITEM} wide active={active === "settings"} onClick={() => go("settings")} />
          </div>
        </nav>
      </>
    );
  }

  return (
    <nav aria-label="Primary" style={{
      flex: "0 0 76px", display: "flex", flexDirection: "column", alignItems: "center", gap: 4,
      padding: "16px 0", background: "var(--bg-surface)", borderRight: "1px solid rgba(255,255,255,0.08)",
    }}>
      <div style={{ marginBottom: 14 }}><LogoMark /></div>
      {NAV_ITEMS.map(item => (
        <RailLink key={item.id} item={item} active={active === item.id} onClick={() => go(item.id)}
          badge={item.id === "chat" ? pendingApprovals : undefined} />
      ))}
      <div style={{ marginTop: "auto", display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }}>
        <RailLink item={SETTINGS_ITEM} active={active === "settings"} onClick={() => go("settings")} />
        {healthDot}
      </div>
    </nav>
  );
};
