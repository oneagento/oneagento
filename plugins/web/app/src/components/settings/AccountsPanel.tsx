import React, { useCallback, useEffect, useState } from "react";
import type { AgentoConnection } from "@oneagento/client";
import { connectAccount, connectionsAt } from "../../lib/connections";
import { StatusDot } from "../ui/primitives";
import { Spinner } from "../ui/Icon";

/** The accounts of the person who is signed in, at the services this agent works with. */
export const AccountsPanel: React.FC<{ apiBaseUrl: string; adminToken: string }> = ({ apiBaseUrl, adminToken }) => {
  const [accounts, setAccounts] = useState<AgentoConnection[] | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(() => connectionsAt(apiBaseUrl, adminToken).list().then(setAccounts, (e: Error) => { setAccounts([]); setError(e.message); }), [apiBaseUrl, adminToken]);
  useEffect(() => { void load(); }, [load]);

  const run = async (service: string, what: () => Promise<unknown>) => {
    setBusy(service);
    setError("");
    try { await what(); } catch (e) { setError(e instanceof Error ? e.message : "That did not work."); } finally { setBusy(""); }
  };

  return (
    <div style={{ maxWidth: 620, display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
        The agent uses these accounts only for you. You sign in at the service itself; the agent never sees your password.
      </div>
      {!accounts && <Spinner />}
      {accounts?.length === 0 && !error && <div style={{ fontSize: 13, color: "var(--text-muted)" }}>There is nothing to connect on this agent.</div>}
      {accounts?.map(a => (
        <div key={a.service} className="panel" style={{ padding: "12px 16px", display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
          <StatusDot tone={a.connected ? "ok" : "idle"} />
          <div style={{ flex: "1 1 200px", minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>{a.title}</div>
            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {a.connected ? `Connected${a.connectedAt ? ` on ${new Date(a.connectedAt).toLocaleDateString()}` : ""}` : "Not connected"}
            </div>
          </div>
          {busy === a.service && <Spinner />}
          {a.connected
            ? <button className="btn btn-ghost" disabled={!!busy} onClick={() => run(a.service, async () => { await connectionsAt(apiBaseUrl, adminToken).disconnect(a.service); await load(); })}>Disconnect</button>
            : <button className="btn btn-primary" disabled={!!busy} onClick={() => run(a.service, () => connectAccount(apiBaseUrl, adminToken, a.service, { page: "settings", sub: "accounts" }))}>Connect</button>}
        </div>
      ))}
      {error && <div role="alert" style={{ fontSize: 12.5, color: "var(--error)" }}>{error}</div>}
    </div>
  );
};
