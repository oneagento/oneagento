import { createAgentoConnections } from "@oneagento/client";
import type { AgentoConnections } from "@oneagento/client";
import { apiFetch } from "./api";
import { storeKey } from "./server";

/** The person leaves this page to sign in at the other service; the address they come back to has no place for where they were. */
const BACK = storeKey("agento_connect_back");

export interface Place {
  page: "chat" | "settings";
  sub?: string;
}

export function connectionsAt(apiBaseUrl: string, adminToken: string): AgentoConnections {
  return createAgentoConnections({
    baseUrl: apiBaseUrl,
    fetch: (address, init) => apiFetch(apiBaseUrl, adminToken, address.slice(apiBaseUrl.replace(/\/+$/, "").length), init),
  });
}

/** Leaves the page. `approvalId`: the waiting step this is for. */
export async function connectAccount(apiBaseUrl: string, adminToken: string, service: string, back: Place, approvalId?: string): Promise<void> {
  sessionStorage.setItem(BACK, JSON.stringify(back));
  await connectionsAt(apiBaseUrl, adminToken).connect(service, approvalId);
}

// Read before anything else changes the address.
let returned: string | undefined = /[#&]agento_connect(_error)?=/.test(window.location.hash) ? window.location.href : undefined;

/** Ends what `connectAccount` began, once per visit. Undefined: this visit is not a return from there. */
export async function finishConnecting(apiBaseUrl: string, adminToken: string): Promise<{ ok: boolean; text: string; back: Place } | undefined> {
  if (!returned) return undefined;
  const address = returned;
  returned = undefined;
  let back: Place = { page: "settings", sub: "accounts" };
  try { back = JSON.parse(sessionStorage.getItem(BACK) ?? "") as Place; } catch { /* another tab began: the list of accounts is a good place */ }
  sessionStorage.removeItem(BACK);
  const r = await connectionsAt(apiBaseUrl, adminToken).finish(address).catch(() => ({ result: "failed" as const }));
  if (r.result === "connected") return { ok: true, text: `${r.title} is connected.`, back };
  return { ok: false, text: r.result === "cancelled" ? "Nothing was connected: you cancelled it." : "Connecting did not work. Please try again.", back };
}
