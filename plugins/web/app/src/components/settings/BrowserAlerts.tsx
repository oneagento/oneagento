import React, { useCallback, useEffect, useState } from "react";
import { ModalSection } from "../ui/Modal";
import { apiFetch } from "../../lib/api";
import { alertRouter, currentMode, Mode, ownPushId, PushState, pushState, sendToBrowsers, turnOff, turnOn, whyNot } from "../../lib/alerts";
import type { SignIn } from "../../lib/signIn";
import { Spinner } from "./common";

const text: React.CSSProperties = { fontSize: 13, color: "var(--text-secondary)" };

/** The button that makes this browser show the agent's alerts. */
export const BrowserAlerts: React.FC<{ apiBaseUrl: string; adminToken: string; signIn: SignIn }> = ({ apiBaseUrl, adminToken, signIn }) => {
  const [mode, setMode] = useState<Mode>(currentMode);
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  /** Places that would start getting alerts too, when alerts are switched off as a whole. */
  const [alsoStarts, setAlsoStarts] = useState<string[] | null>(null);

  const scopes = signIn.state === "in" ? signIn.me.scopes : [];
  const mayConfigure = scopes.some(s => s === "*" || s === "config:write");
  const cannot = whyNot();
  const blocked = !cannot && Notification.permission === "denied";
  const others = state?.subscriptions.filter(s => s.id !== ownPushId()) ?? [];

  const load = useCallback(async () => {
    try { setState(await pushState(apiBaseUrl, adminToken)); } catch { setState(null); }
  }, [apiBaseUrl, adminToken]);
  useEffect(() => { void load(); }, [load]);

  const run = async (what: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMessage("");
    try { await what(); } catch (e) { setError(e instanceof Error ? e.message : "That did not work."); } finally { await load(); setBusy(false); }
  };

  /** Nothing is sent to browsers unless a route says so: whoever may, sets it with the same click. */
  const route = async (confirmed: boolean) => {
    if (!mayConfigure) return;
    const now = await alertRouter(apiBaseUrl, adminToken);
    const places = [...new Set(Object.values(now.routes).flat())];
    if (!now.enabled && places.length && !confirmed) return setAlsoStarts(places);
    setAlsoStarts(null);
    await sendToBrowsers(apiBaseUrl, adminToken, now);
  };

  const on = () => run(async () => {
    const got = await turnOn(apiBaseUrl, adminToken);
    setMode(got);
    if (got === "push" && !(await pushState(apiBaseUrl, adminToken)).levels.length) await route(false);
  });
  const off = () => run(async () => { await turnOff(apiBaseUrl, adminToken); setMode("off"); setAlsoStarts(null); });
  const test = () => run(async () => {
    const r = await apiFetch(apiBaseUrl, adminToken, `/api/v2/notifications/push/${encodeURIComponent(ownPushId())}/test`, { method: "POST" });
    const d = await r.json().catch(() => ({}));
    if (!d.ok) throw new Error(d.error || d.detail || `Request failed (${r.status})`);
    setMessage("Sent. Nothing to see? Check that the system lets this browser show notifications, and that no focus mode is on.");
  });
  const stop = (id: string) => run(async () => { await apiFetch(apiBaseUrl, adminToken, `/api/v2/notifications/push/${encodeURIComponent(id)}`, { method: "DELETE" }); });

  return (
    <div style={{ maxWidth: 500 }}>
      <ModalSection label="Alerts in this browser" note="Reminders, answers of scheduled tasks nobody saw, and whatever your agent wants to tell you. They travel through the push service of the browser's maker, which cannot read them.">
        {cannot ? <div style={text}>{cannot}</div> : blocked ? (
          <div style={text}>This browser blocks notifications for this page. Allow them in its settings for this site, then reload the page.</div>
        ) : mode === "off" ? (
          <button className="btn btn-primary" style={{ alignSelf: "flex-start" }} onClick={on} disabled={busy}>{busy ? <Spinner /> : null} Turn on notifications</button>
        ) : (
          <>
            <div style={text}>{mode === "push" ? "On, also while this page is closed." : "On while this page is open. This browser could not reach a push service, so nothing arrives when the page is closed."}</div>
            <div style={{ display: "flex", gap: 8 }}>
              {mode === "push" && <button className="btn btn-ghost" onClick={test} disabled={busy}>Send a test</button>}
              <button className="btn btn-ghost" onClick={off} disabled={busy}>Turn off</button>
            </div>
          </>
        )}
        {mode === "push" && state && !busy && (state.levels.length === 0 ? (
          alsoStarts ? (
            <div style={{ ...text, color: "var(--warning)", display: "flex", flexDirection: "column", gap: 8 }}>
              Alerts are switched off for this agent. Switching them on also starts sending them to: {alsoStarts.join(", ")}.
              <button className="btn btn-ghost" style={{ alignSelf: "flex-start" }} onClick={() => run(() => route(true))}>Switch alerts on</button>
            </div>
          ) : mayConfigure ? (
            <div style={{ ...text, color: "var(--warning)", display: "flex", flexDirection: "column", gap: 8 }}>
              The agent does not send alerts to browsers yet.
              <button className="btn btn-ghost" style={{ alignSelf: "flex-start" }} onClick={() => run(() => route(false))}>Send them to browsers</button>
            </div>
          ) : <div style={{ ...text, color: "var(--warning)" }}>The agent does not send alerts to browsers yet. Ask whoever runs it to add <code>web_push</code> to <code>notify_router.routes</code>.</div>
        ) : state.levels.length < 3 && <div style={text}>The agent sends only these levels to browsers: {state.levels.join(", ")} (<code>notify_router.routes</code>).</div>)}
        {error && <div role="alert" style={{ fontSize: 12, color: "var(--error)" }}>{error}</div>}
        {message && <div role="status" style={{ fontSize: 12, color: "var(--text-secondary)" }}>{message}</div>}
        {others.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, borderTop: "1px solid var(--line)", paddingTop: 10 }}>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Your other browsers</span>
            {others.map(s => (
              <div key={s.id} style={{ display: "flex", alignItems: "center", gap: 10, ...text }}>
                <span style={{ marginRight: "auto" }}>{maker(s.service)}, since {new Date(s.createdAt).toLocaleDateString()}</span>
                <button className="btn btn-quiet btn-sm" onClick={() => stop(s.id)} disabled={busy}>Stop</button>
              </div>
            ))}
          </div>
        )}
      </ModalSection>
    </div>
  );
};

const maker = (service: string) =>
  /googleapis/.test(service) ? "Chrome or similar" : /mozilla/.test(service) ? "Firefox" : /apple/.test(service) ? "Safari" : /windows/.test(service) ? "Edge" : service;
