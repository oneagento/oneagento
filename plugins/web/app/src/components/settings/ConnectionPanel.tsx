import React, { useEffect, useState } from "react";
import { ModalSection } from "../ui/Modal";
import { credentialKind, loginAt } from "../../lib/api";
import { OWN_SERVER, storeKey } from "../../lib/server";
import { browserName, endToken, loginProviders, signInWithCode, SignIn } from "../../lib/signIn";
import { turnOff } from "../../lib/alerts";
import { Spinner } from "./common";

const TOKEN_LABEL: Record<string, string> = {
  admin: "admin token", apikey: "API key", visitor: "visitor token", device: "device token", jwt: "sign-in token (JWT)", login: "login token",
};

/** How the agent recognised this browser, in words. */
const WHO: Record<string, string> = {
  local: "This computer. The agent runs here and trusts its own page, so there is nothing to enter.",
  operator: "Signed in with the admin token.",
  device: "This browser has access of its own.",
  api_key: "Signed in with an API key.",
  visitor: "Signed in as a visitor.",
  jwt: "Signed in through your identity provider.",
  login: "Signed in with your account.",
};

export interface ConnectionPanelProps {
  apiBaseUrl: string;
  setApiBaseUrl: (u: string) => void;
  adminToken: string;
  setAdminToken: (t: string) => void;
  signIn: SignIn;
  /** The code from a sign-in link, or empty. */
  linkCode: string;
  /** Why coming back from a login provider did not work, or empty. */
  loginProblem: string;
  onSignedIn: () => void;
}

const small: React.CSSProperties = { fontSize: 12, color: "var(--text-secondary)" };
const note: React.CSSProperties = { fontSize: 12, color: "var(--text-muted)" };
const address = (typed: string) => typed.trim().replace(/\/+$/, "");

export const ConnectionPanel: React.FC<ConnectionPanelProps> = ({
  apiBaseUrl, setApiBaseUrl, adminToken, setAdminToken, signIn, linkCode, loginProblem, onSignedIn,
}) => {
  const [server, setServer] = useState(apiBaseUrl);
  const [code, setCode] = useState(linkCode);
  const [name, setName] = useState(browserName);
  const [tokenInput, setTokenInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(loginProblem);
  const [providers, setProviders] = useState<{ id: string; label: string }[]>([]);
  const [message, setMessage] = useState("");
  const [status, setStatus] = useState<"idle" | "testing" | "ok" | "error">("idle");

  const signedIn = signIn.state === "in";

  useEffect(() => { if (loginProblem) setError(loginProblem); }, [loginProblem]);
  useEffect(() => {
    let cancelled = false;
    if (!signedIn) void loginProviders(apiBaseUrl).then(p => { if (!cancelled) setProviders(p); });
    return () => { cancelled = true; };
  }, [apiBaseUrl, signedIn]);


  const remember = (token: string) => {
    const url = OWN_SERVER ? apiBaseUrl : address(server);
    if (!OWN_SERVER) localStorage.setItem("apiBaseUrl", url);
    if (token) localStorage.setItem(storeKey("adminToken"), token); else localStorage.removeItem(storeKey("adminToken"));
    setApiBaseUrl(url);
    setAdminToken(token);
  };

  const run = async (what: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMessage("");
    try { await what(); } catch (e) { setError(e instanceof Error ? e.message : "That did not work."); } finally { setBusy(false); }
  };

  const signInWith = (id: string) => run(async () => {
    const url = OWN_SERVER ? apiBaseUrl : address(server);
    if (!OWN_SERVER) localStorage.setItem("apiBaseUrl", url);
    await loginAt(url).start(id);
  });

  const redeem = () => run(async () => {
    const url = OWN_SERVER ? apiBaseUrl : address(server);
    const token = await signInWithCode(url, code, name.trim());
    if (adminToken) await endToken(apiBaseUrl, adminToken);
    setCode("");
    remember(token);
    onSignedIn();
  });

  const signOut = () => run(async () => {
    await turnOff(apiBaseUrl, adminToken).catch(() => undefined);
    const ended = await endToken(apiBaseUrl, adminToken);
    remember("");
    setMessage(ended ? "Signed out." : "Signed out here, but the agent did not end this browser's access. Do it there: run “agento devices list”, then “agento devices revoke <id>”.");
  });

  // Only on an agent whose auth.authenticators includes `visitor`: shows what a visitor sees.
  const asVisitor = () => run(async () => {
    const r = await fetch(`${address(server)}/api/v1/auth/visitor`, { method: "POST" });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.detail || `Request failed (${r.status})`);
    remember(d.token);
  });

  const test = async () => {
    setStatus("testing");
    try {
      const r = await fetch(`${address(server)}/health`);
      setStatus((await r.json()).status === "ok" ? "ok" : "error");
    } catch {
      setStatus("error");
    }
  };

  return (
    <div style={{ maxWidth: 520, display: "flex", flexDirection: "column", gap: 14 }}>
      {!OWN_SERVER && (
        <ModalSection label="Agent" note={<>The agent has to allow this page: add <code>{window.location.origin}</code> to <code>server.cors_allow_origins</code> in its <code>agento.yaml</code>.</>}>
          <label style={small}>
            Address
            <input className="inp" value={server} onChange={e => { setServer(e.target.value); setStatus("idle"); }} placeholder="http://localhost:14014" style={{ marginTop: 4 }} />
          </label>
          <div style={{ display: "flex", gap: 10, alignItems: "center", ...small }}>
            <button className="btn btn-ghost" onClick={test} disabled={status === "testing"}>Test</button>
            <span role="status" style={{ color: status === "ok" ? "var(--success)" : status === "error" ? "var(--error)" : undefined }}>
              {status === "testing" ? "Testing…" : status === "ok" ? "The agent answers." : status === "error" ? "No answer." : ""}
            </span>
          </div>
        </ModalSection>
      )}

      {signedIn && (
        <ModalSection label="Signed in">
          <div style={{ fontSize: 13 }}>{WHO[signIn.me.kind] ?? "The agent knows this browser."}</div>
          <div style={note}>{signIn.me.scopes.includes("*") ? "Full control of the agent." : `Limited access (role ${signIn.me.role || "none"}): some pages stay empty.`}</div>
          {adminToken && (
            <button className="btn btn-ghost" style={{ alignSelf: "flex-start" }} onClick={signOut} disabled={busy}>
              {busy ? <Spinner /> : null} Sign out
            </button>
          )}
        </ModalSection>
      )}

      {!signedIn && providers.length > 0 && (
        <ModalSection label="Sign in with your account">
          {signIn.state === "unsure" && <div style={{ fontSize: 12, color: "var(--warning)" }}>The agent cannot check your sign-in just now. It tries again by itself; there is no need to sign in anew.</div>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {providers.map(p => <button key={p.id} className="btn btn-primary" onClick={() => void signInWith(p.id)} disabled={busy}>Sign in with {p.label}</button>)}
          </div>
        </ModalSection>
      )}

      {(!signedIn || code) && (
        <ModalSection
          label={signedIn ? "Sign in again with a new code" : "Sign in with a one-time code"}
          note={<>On the computer of the agent, run <code style={{ whiteSpace: "nowrap" }}>agento pair --admin</code> and enter the code here. Without <code style={{ whiteSpace: "nowrap" }}>--admin</code> the code only allows chatting. This browser then gets access of its own, which you can end at any time.</>}
        >
          {signIn.state === "unreachable" && OWN_SERVER && <div style={{ fontSize: 12, color: "var(--error)" }}>The agent does not answer. Is it running?</div>}
          {signIn.state === "unsure" && !providers.length && <div style={{ fontSize: 12, color: "var(--warning)" }}>The agent cannot check your sign-in just now. It tries again by itself; there is no need to sign in anew.</div>}
          {signIn.state === "out" && adminToken && <div style={{ fontSize: 12, color: "var(--warning)" }}>The access saved in this browser no longer works.</div>}
          <form style={{ display: "flex", flexDirection: "column", gap: 10 }} onSubmit={e => { e.preventDefault(); void redeem(); }}>
            <label style={small}>
              Code
              <input className="inp" value={code} onChange={e => setCode(e.target.value.toUpperCase())} placeholder="ABCD-2345" maxLength={20} autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} style={{ marginTop: 4, fontFamily: "monospace", letterSpacing: "0.08em" }} />
            </label>
            <label style={small}>
              Name of this browser, for your list of devices
              <input className="inp" value={name} onChange={e => setName(e.target.value)} maxLength={100} style={{ marginTop: 4 }} />
            </label>
            <button type="submit" className="btn btn-primary" style={{ alignSelf: "flex-start" }} disabled={busy || code.replace(/[^A-Za-z0-9]/g, "").length !== 8}>
              {busy ? <Spinner /> : null} Sign in
            </button>
          </form>
        </ModalSection>
      )}

      {error && <div role="alert" style={{ fontSize: 12, color: "var(--error)" }}>{error}</div>}
      {message && <div role="status" style={{ fontSize: 12, color: "var(--text-secondary)" }}>{message}</div>}

      {!signedIn && (
        <details>
          <summary style={{ cursor: "pointer", ...small }}>Use a token instead</summary>
          <form style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 10 }} onSubmit={e => { e.preventDefault(); remember(tokenInput.trim()); setTokenInput(""); }}>
            <label style={small}>
              API key, visitor token or admin token
              <input className="inp" type="password" autoComplete="off" value={tokenInput} onChange={e => setTokenInput(e.target.value)} style={{ marginTop: 4 }} />
            </label>
            {tokenInput && <div style={note}>Recognised as: {TOKEN_LABEL[credentialKind(tokenInput.trim())]}</div>}
            <div style={note}>This browser keeps what you enter. Better not the admin token: it cannot be taken back from one browser alone.</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="submit" className="btn btn-ghost" disabled={busy || !tokenInput.trim()}>Use this token</button>
              <button type="button" className="btn btn-ghost" onClick={asVisitor} disabled={busy}>Use as visitor</button>
            </div>
          </form>
        </details>
      )}
    </div>
  );
};
