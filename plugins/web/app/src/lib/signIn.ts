import type { LoginResult } from "@oneagento/client";
import { LOGIN, apiFetch, credentialKind, loginAt } from "./api";
import { ApiError } from "./apiClient";

/** Who the agent says this browser is. */
export interface Me {
  kind: string;
  role: string;
  scopes: string[];
}

/**
 * `out`: the agent answered and does not know this browser. `unreachable`: no answer, so nobody knows.
 * `unsure`: the agent answers, but cannot check the sign-in just now; it may still be good.
 */
export type SignIn = { state: "checking" | "out" | "unreachable" | "unsure" } | { state: "in"; me: Me; /** Without the token that was sent: it no longer works. */ dropped?: true };

export async function whoAmI(apiBaseUrl: string, token: string): Promise<SignIn> {
  try {
    const r = await apiFetch(apiBaseUrl, token, "/api/v2/me");
    // The sign-in ran out on the way, and the agent answered to this computer, not to the person.
    const gone = token === LOGIN && !loginAt(apiBaseUrl).signedIn;
    if (r.ok) return { state: "in", me: await r.json(), ...(gone ? { dropped: true as const } : {}) };
    if (r.status === 503 || r.status === 429) return { state: "unsure" };
    if (r.status !== 401) return { state: "unreachable" };
    if (!token) return { state: "out" };
    // An agent that trusts its own computer does so only without a token: one that is refused is in the way.
    const bare = await whoAmI(apiBaseUrl, "");
    return bare.state === "in" ? { ...bare, dropped: true } : { state: "out" };
  } catch {
    return { state: "unreachable" };
  }
}

/**
 * The code of a link `…#/pair/<code>`, taken out of the address so that it does not stay in the
 * history. The part after # is never sent to a server. The code is used only when the person
 * presses the button: a browser that loads a page ahead of time must not use it up.
 */
export function takePairCode(): string {
  const m = /^#\/?pair\/([A-Za-z0-9-]{8,9})$/.exec(window.location.hash);
  if (!m) return "";
  window.history.replaceState(null, "", "#/settings/connection");
  return m[1].toUpperCase();
}

/** Trades a one-time code for a token of this browser's own. */
export async function signInWithCode(apiBaseUrl: string, code: string, deviceName: string): Promise<string> {
  let r: Response;
  try {
    r = await apiFetch(apiBaseUrl, "", "/api/v2/pairing/exchange", { method: "POST", body: JSON.stringify({ code: code.trim(), deviceName }) });
  } catch {
    throw new Error(`No answer from ${apiBaseUrl}. Is the agent running, and does it allow this page?`);
  }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(d?.detail || `Request failed (${r.status})`, r.status, d);
  return d.token as string;
}

/** Buttons such as "Sign in with Google", when the agent has any. */
export const loginProviders = (apiBaseUrl: string): Promise<{ id: string; label: string }[]> => loginAt(apiBaseUrl).providers().catch(() => []);

/** What to say when somebody comes back from a login provider without being signed in. */
export const LOGIN_PROBLEM: Record<Exclude<LoginResult, "signed_in" | "none">, string> = {
  cancelled: "The sign-in was cancelled.",
  failed: "The sign-in did not work. Please try again.",
  unavailable: "The login service does not answer just now. Try again in a moment.",
  not_allowed: "This account may not sign in here.",
};

/** Ends a device token on the agent too. False when the agent could not be asked, so the token still works there. */
export async function endToken(apiBaseUrl: string, token: string): Promise<boolean> {
  if (token === LOGIN) return loginAt(apiBaseUrl).signOut();
  if (credentialKind(token) !== "device") return true;
  try {
    const r = await apiFetch(apiBaseUrl, token, "/api/v2/devices/current", { method: "DELETE" });
    return r.ok || r.status === 401;
  } catch {
    return false;
  }
}

/** "Chrome on macOS": how this browser appears in the list of devices. */
export function browserName(agent = navigator.userAgent): string {
  const pick = (rules: [RegExp, string][], other: string) => rules.find(([re]) => re.test(agent))?.[1] ?? other;
  const browser = pick([[/Edg\//, "Edge"], [/OPR\//, "Opera"], [/Firefox|FxiOS/, "Firefox"], [/Chrome|CriOS/, "Chrome"], [/Safari/, "Safari"]], "Browser");
  const system = pick([[/iPhone|iPad/, "iOS"], [/Android/, "Android"], [/Windows/, "Windows"], [/Mac OS X/, "macOS"], [/CrOS/, "ChromeOS"], [/Linux/, "Linux"]], "");
  return system ? `${browser} on ${system}` : browser;
}
