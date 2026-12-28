import type { DbSession } from "../hooks/useSessionHistory";

export function relativeTime(iso: string | number | null | undefined): string {
  if (!iso) return "";
  const t = typeof iso === "number" ? (iso < 1e12 ? iso * 1000 : iso) : new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const mins = Math.floor((Date.now() - t) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return days === 1 ? "yesterday" : `${days}d ago`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

export function clockTime(iso: string | number | null | undefined): string {
  if (!iso) return "";
  const d = new Date(typeof iso === "number" && iso < 1e12 ? iso * 1000 : iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

export function sessionTitle(s: Pick<DbSession, "session_id" | "purpose"> | undefined, fallback = "New conversation"): string {
  if (!s) return fallback;
  if (s.purpose?.trim()) return s.purpose.trim();
  if (s.session_id === "heartbeat-history") return "Heartbeat checks";
  return s.session_id;
}

const CHANNEL_LABEL: Record<string, string> = {
  web: "Web", telegram: "Telegram", discord: "Discord", cli: "CLI", mcp: "MCP", mobile: "Mobile",
  p2p: "Peer", scheduler: "Scheduler", heartbeat: "Heartbeat",
};

export function channelLabel(type: string): string {
  return CHANNEL_LABEL[type] ?? (type ? type[0].toUpperCase() + type.slice(1) : "Channel");
}
