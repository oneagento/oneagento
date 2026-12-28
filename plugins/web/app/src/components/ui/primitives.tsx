import React from "react";
import { Icon, IconName } from "./Icon";

export const PageHeader: React.FC<{ title: string; subtitle?: React.ReactNode; actions?: React.ReactNode }> = ({ title, subtitle, actions }) => (
  <header style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "12px 16px" }}>
    <div style={{ flex: "1 1 260px", display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
      <h1 style={{ margin: 0, fontSize: 24, fontWeight: 600, letterSpacing: "-0.02em" }}>{title}</h1>
      {subtitle && <span style={{ fontSize: 13, color: "var(--text-muted)" }}>{subtitle}</span>}
    </div>
    {actions && <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>{actions}</div>}
  </header>
);

export const Switch: React.FC<{
  checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean;
}> = ({ checked, onChange, label, disabled }) => (
  <label className="toggle" style={{ opacity: disabled ? 0.5 : 1 }}>
    <input type="checkbox" role="switch" aria-label={label} checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
    <span className="toggle-track" />
  </label>
);

export type Tone = "ok" | "warn" | "error" | "info" | "busy" | "idle";

const TONE: Record<Tone, { fg: string; bg: string }> = {
  ok:    { fg: "var(--success)", bg: "var(--success-soft)" },
  warn:  { fg: "var(--warning)", bg: "var(--warning-soft)" },
  error: { fg: "var(--error)",   bg: "var(--error-soft)" },
  info:  { fg: "var(--info)",    bg: "var(--info-soft)" },
  busy:  { fg: "var(--accent-cyan)", bg: "rgba(34,211,238,.12)" },
  idle:  { fg: "var(--text-secondary)", bg: "rgba(255,255,255,.08)" },
};

export const StatusPill: React.FC<{ tone: Tone; children: React.ReactNode; dot?: boolean }> = ({ tone, children, dot }) => (
  <span className="badge" style={{ background: TONE[tone].bg, color: TONE[tone].fg }}>
    {dot && <span className="dot" style={{ width: 6, height: 6, background: TONE[tone].fg }} />}
    {children}
  </span>
);

export const StatusDot: React.FC<{ tone: Tone; glow?: boolean; label?: string }> = ({ tone, glow, label }) => (
  <span
    className="dot"
    role={label ? "img" : undefined}
    aria-label={label}
    style={{ background: TONE[tone].fg, boxShadow: glow ? `0 0 0 3px ${TONE[tone].bg}` : undefined }}
  />
);

export const Notice: React.FC<{
  tone: "warn" | "error" | "info" | "ok"; icon?: IconName; title?: React.ReactNode; children?: React.ReactNode; action?: React.ReactNode;
}> = ({ tone, icon, title, children, action }) => {
  const border = { warn: "rgba(251,191,36,.32)", error: "rgba(251,113,133,.35)", info: "rgba(56,189,248,.3)", ok: "rgba(52,211,153,.3)" }[tone];
  const bg = { warn: "rgba(251,191,36,.07)", error: "rgba(251,113,133,.07)", info: "rgba(56,189,248,.06)", ok: "rgba(52,211,153,.06)" }[tone];
  return (
    <div role={tone === "error" ? "alert" : "status"} style={{
      display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px 14px", padding: "12px 16px",
      borderRadius: "var(--radius-lg)", border: `1px solid ${border}`, background: bg,
    }}>
      <Icon name={icon ?? (tone === "info" ? "info" : tone === "ok" ? "check" : "alert")} size={18} style={{ color: TONE[tone].fg, flexShrink: 0 }} />
      <div style={{ flex: "1 1 280px", minWidth: 0, fontSize: 13.5 }}>
        {title && <strong style={{ fontWeight: 600 }}>{title} </strong>}
        {children && <span style={{ color: "var(--text-secondary)" }}>{children}</span>}
      </div>
      {action}
    </div>
  );
};

export const EmptyState: React.FC<{ icon?: IconName; title: string; children?: React.ReactNode; action?: React.ReactNode }> = ({ icon = "info", title, children, action }) => (
  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", gap: 8, padding: "36px 20px", color: "var(--text-muted)" }}>
    <Icon name={icon} size={28} style={{ opacity: 0.6 }} />
    <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-secondary)" }}>{title}</div>
    {children && <div style={{ fontSize: 13, maxWidth: 420 }}>{children}</div>}
    {action && <div style={{ marginTop: 6 }}>{action}</div>}
  </div>
);

export const StatTile: React.FC<{ label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: "warn" }> = ({ label, value, sub, tone }) => (
  <div style={{
    padding: "16px 18px", borderRadius: 16, display: "flex", flexDirection: "column", gap: 6,
    background: tone === "warn" ? "rgba(251,191,36,.07)" : "var(--glass)",
    border: `1px solid ${tone === "warn" ? "rgba(251,191,36,.3)" : "var(--line)"}`,
  }}>
    <span style={{ fontSize: 12, fontWeight: 600, letterSpacing: "0.06em", textTransform: "uppercase", color: tone === "warn" ? "var(--warning)" : "var(--text-muted)" }}>{label}</span>
    <span style={{ fontSize: 30, fontWeight: 600, letterSpacing: "-0.02em", lineHeight: 1.1 }}>{value}</span>
    {sub && <span style={{ fontSize: 13, color: "var(--text-muted)" }}>{sub}</span>}
  </div>
);
