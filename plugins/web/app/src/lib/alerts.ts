import { apiFetch, credentialKind, socketProtocols } from "./api";
import { storeKey } from "./server";

export interface AgentAlert {
  id: string;
  level: "info" | "warning" | "critical";
  text: string;
  source: string;
  createdAt: number;
  originSessionId?: string;
}

// ── live, while the app is open ──────────────────────────────────────────────

/** Calls `onAlert` for every alert raised from now on. Connects again by itself; returns how to stop. */
export function followAlerts(apiBaseUrl: string, token: string, onAlert: (a: AgentAlert) => void): () => void {
  let ws: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wait = 1000;
  let stopped = false;
  const again = () => {
    timer = setTimeout(connect, wait);
    wait = Math.min(wait * 2, 60_000);
  };
  const connect = async () => {
    let protocols: string[];
    try { protocols = await socketProtocols(apiBaseUrl, token, "agento.v2"); } catch { if (!stopped) again(); return; }
    if (stopped) return;
    ws = new WebSocket(`${apiBaseUrl.replace(/^http/, "ws")}/api/v2/ws`, protocols);
    ws.onmessage = e => {
      let frame: { type?: string; event?: { type?: string; payload?: AgentAlert } };
      try { frame = JSON.parse(e.data); } catch { return; }
      if (frame.type === "ready") ws?.send(JSON.stringify({ type: "alerts", id: "alerts" }));
      else if (frame.type === "ack") wait = 1000;
      // This credential may not read alerts: asking again would not change that.
      else if (frame.type === "error") { stopped = true; ws?.close(); }
      else if (frame.type === "event" && frame.event?.type === "notification.created" && frame.event.payload) onAlert(frame.event.payload);
    };
    ws.onclose = e => {
      if (stopped || e.code === 4401) return;
      again();
    };
  };
  void connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    ws?.close();
  };
}

/** `#/alert/<id>`, where a notification leads; taken out of the address. */
export function takeAlertId(): string {
  const m = /^#\/?alert\/([\w-]{1,80})$/.exec(window.location.hash);
  if (!m) return "";
  window.history.replaceState(null, "", "#/chat");
  return m[1];
}

export async function getAlert(apiBaseUrl: string, token: string, id: string): Promise<AgentAlert | null> {
  const r = await apiFetch(apiBaseUrl, token, `/api/v2/notifications/${encodeURIComponent(id)}`);
  return r.ok ? r.json() : null;
}

export async function markRead(apiBaseUrl: string, token: string, id: string): Promise<void> {
  await apiFetch(apiBaseUrl, token, `/api/v2/notifications/${encodeURIComponent(id)}/read`, { method: "POST" }).catch(() => undefined);
}

/** The conversation to deal with an alert in. For the answer of a scheduled task it is the one it was given in. */
export async function continueAlert(apiBaseUrl: string, token: string, id: string): Promise<string> {
  const r = await apiFetch(apiBaseUrl, token, `/api/v2/notifications/${encodeURIComponent(id)}/continue?wait=false`, { method: "POST" });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.detail || "Couldn't open that alert.");
  return d.sessionId as string;
}

// ── notifications of this browser ────────────────────────────────────────────

/** `push`: also while the page is closed. `open`: only while it is open somewhere, because the browser has no push. */
export type Mode = "push" | "open" | "off";
const MODE = storeKey("alertsHere");
const PUSH_ID = storeKey("pushId");
const PUSH_FOR = storeKey("pushFor");
const PUSH = "/api/v2/notifications/push";

export interface PushState { publicKey: string; levels: string[]; subscriptions: { id: string; service: string; createdAt: number }[] }

const read = (key: string) => { try { return localStorage.getItem(key) ?? ""; } catch { return ""; } };

export const currentMode = (): Mode => {
  const m = read(MODE);
  return "Notification" in window && Notification.permission === "granted" && (m === "push" || m === "open") ? m : "off";
};
export const ownPushId = () => read(PUSH_ID);

/** Why this browser cannot show notifications here, or empty. */
export function whyNot(): string {
  const ios = /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  if (!window.isSecureContext) return "Browsers show notifications only for https addresses and for pages on this computer itself. This page came over plain http.";
  if (!("Notification" in window) || !("serviceWorker" in navigator)) return ios ? "On an iPhone or iPad, add this page to the home screen first (Share, then Add to Home Screen) and open it from there." : "This browser cannot show notifications.";
  return "";
}

export async function pushState(apiBaseUrl: string, token: string): Promise<PushState> {
  const r = await apiFetch(apiBaseUrl, token, PUSH);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.detail || `Request failed (${r.status})`);
  return d;
}

async function worker(): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register("./sw.js");
  return navigator.serviceWorker.ready;
}

const sameKey = (a: ArrayBuffer | null | undefined, publicKey: string) =>
  !!a && btoa(String.fromCharCode(...new Uint8Array(a))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") === publicKey;

/** Subscribes this browser and tells the agent. Throws when the browser has no push. */
async function subscribe(apiBaseUrl: string, token: string, publicKey: string): Promise<void> {
  const reg = await worker();
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options.applicationServerKey, publicKey)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
  const r = await apiFetch(apiBaseUrl, token, PUSH, { method: "POST", body: JSON.stringify(sub) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Refused(d.detail || `Request failed (${r.status})`);
  localStorage.setItem(PUSH_ID, d.id);
  localStorage.setItem(PUSH_FOR, accessName(token));
}

/** Names the access without holding its secret. The agent ends a subscription with the access it was made with. */
const accessName = (token: string) => (/^(dvt|ak)_/.test(token) ? token.split(".")[0] : token && credentialKind(token));

/** The agent said no, which is not the browser's fault. */
class Refused extends Error {}

/** After a click. Returns what this browser can do, or throws with a reason a person can act on. */
export async function turnOn(apiBaseUrl: string, token: string): Promise<Mode> {
  if ((await Notification.requestPermission()) !== "granted") throw new Error("The browser did not allow notifications for this page. You can change that in its settings for this site.");
  const { publicKey } = await pushState(apiBaseUrl, token);
  let mode: Mode = "push";
  try {
    await subscribe(apiBaseUrl, token, publicKey);
  } catch (e) {
    if (e instanceof Refused) throw e;
    mode = "open";
  }
  localStorage.setItem(MODE, mode);
  return mode;
}

/** The browser forgets its subscription, so nothing arrives even when the agent cannot be told now. */
export async function turnOff(apiBaseUrl: string, token: string): Promise<void> {
  const id = ownPushId();
  try { localStorage.removeItem(MODE); localStorage.removeItem(PUSH_ID); localStorage.removeItem(PUSH_FOR); } catch { /* nothing kept */ }
  if (!("serviceWorker" in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration("./");
  const sub = await reg?.pushManager?.getSubscription();
  await sub?.unsubscribe().catch(() => false);
  if (id) await apiFetch(apiBaseUrl, token, `${PUSH}/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => undefined);
}

/** At the start and after signing in: the agent may have lost this browser, or it signed in anew. */
export async function keepOn(apiBaseUrl: string, token: string): Promise<void> {
  if (currentMode() !== "push") return;
  const { publicKey, subscriptions } = await pushState(apiBaseUrl, token);
  const sameAccess = read(PUSH_FOR) === accessName(token);
  const sub = await (await navigator.serviceWorker.getRegistration("./"))?.pushManager.getSubscription();
  if (sub && sameAccess && sameKey(sub.options.applicationServerKey, publicKey) && subscriptions.some(s => s.id === ownPushId())) return;
  await subscribe(apiBaseUrl, token, publicKey);
}

/** For a browser without push: shown by the open page when nobody sees it. */
export function showHere(a: AgentAlert, open: () => void): void {
  try {
    const n = new Notification(a.level === "info" ? "OneAgento" : `OneAgento: ${a.level}`, { body: a.text, tag: a.id, icon: "./icon-192.png" });
    n.onclick = () => { window.focus(); n.close(); open(); };
  } catch { /* some phones allow only the service worker to do this, and those have push */ }
}

// ── the agent's setting ──────────────────────────────────────────────────────

const LEVELS = ["info", "warning", "critical"] as const;
interface Router { enabled: boolean; routes: Record<(typeof LEVELS)[number], string[]> }

export async function alertRouter(apiBaseUrl: string, token: string): Promise<Router> {
  const r = await apiFetch(apiBaseUrl, token, "/api/v2/config/explain?path=notify_router");
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.detail || `Request failed (${r.status})`);
  return d.value;
}

/** Adds browsers to the places alerts go. The other places stay. */
export async function sendToBrowsers(apiBaseUrl: string, token: string, now: Router): Promise<void> {
  const ops = [
    { path: "notify_router.enabled", value: true },
    ...LEVELS.map(l => ({ path: `notify_router.routes.${l}`, value: [...new Set([...now.routes[l], "web_push"])] })),
  ];
  const r = await apiFetch(apiBaseUrl, token, "/api/v2/config", { method: "PATCH", body: JSON.stringify({ ops }) });
  const d = await r.json().catch(() => ({}));
  const why = r.ok ? d.rejected?.[0]?.reason : d.detail || `Request failed (${r.status})`;
  if (why) throw new Error(`The agent did not take the setting: ${why}`);
}
