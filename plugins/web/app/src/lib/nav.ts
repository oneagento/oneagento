import type { IconName } from "../components/ui/Icon";

export type NavPage = "chat" | "overview" | "tools" | "automations" | "network" | "settings";

export type Health = "ok" | "degraded" | "error" | "unknown";

export const NAV_ITEMS: { id: NavPage; label: string; icon: IconName }[] = [
  { id: "chat", label: "Chat", icon: "chat" },
  { id: "overview", label: "Overview", icon: "overview" },
  { id: "tools", label: "Tools", icon: "tools" },
  { id: "automations", label: "Automate", icon: "clock" },
  { id: "network", label: "Network", icon: "network" },
];

export const PAGES: NavPage[] = ["chat", "overview", "tools", "automations", "network", "settings"];
