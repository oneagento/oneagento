import React, { useCallback, useEffect, useMemo, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { createApiClient, ApiError } from "../../lib/apiClient";
import { ModalSection } from "../ui/Modal";
import { OWN_SERVER } from "../../lib/server";
import { Spinner } from "./common";

interface PairingPanelProps {
  apiBaseUrl: string;
  adminToken: string;
}

interface PairingCode {
  code: string;
  expires_at: string;
  grant_admin: boolean;
}

interface PairedDevice {
  device_id: string;
  device_name: string;
  created_at: string;
  last_seen_at: string | null;
  revoked: boolean;
  is_admin: boolean;
}

function timeLeft(iso: string, now: number): string {
  const ms = new Date(iso).getTime() - now;
  if (ms <= 0) return "expired";
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export const PairingPanel: React.FC<PairingPanelProps> = ({ apiBaseUrl, adminToken }) => {
  const api = useMemo(() => createApiClient(apiBaseUrl, adminToken), [apiBaseUrl, adminToken]);

  const [pairingCode, setPairingCode] = useState<PairingCode | null>(null);
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  // Off by default: a lost/leaked phone should be a lost chat client, not a
  // lost admin session, unless explicitly opted into for this pairing.
  const [grantAdmin, setGrantAdmin] = useState(false);

  // Surfaces the ngrok tunnel's public_url (if this instance has one open)
  // as an opt-in choice for the QR payload — same source NetworkPage.tsx
  // reads, no auth requirement on the backend, so it resolves even before
  // an admin token is configured here.
  const [publicUrl, setPublicUrl] = useState<string | null>(null);
  const [useNgrok, setUseNgrok] = useState(false);

  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [devicesLoading, setDevicesLoading] = useState(true);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [off, setOff] = useState(false);
  const [revoking, setRevoking] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    api.network.self().then(d => setPublicUrl(d?.public_url || null)).catch(() => setPublicUrl(null));
  }, [api]);

  const loadDevices = useCallback(async () => {
    setDevicesLoading(true);
    setDevicesError(null);
    try {
      const d = await api.pairing.listDevices();
      setDevices(d.devices || []);
    } catch (e) {
      if (e instanceof ApiError && e.status === 503) setOff(true);
      else setDevicesError(e instanceof ApiError ? e.message : "Could not load paired devices.");
    } finally {
      setDevicesLoading(false);
    }
  }, [api]);

  useEffect(() => { loadDevices(); }, [loadDevices]);

  const turnOn = async () => {
    setGenerating(true);
    try {
      await api.config.patchRaw("pairing", { enabled: true });
      setOff(false);
      await loadDevices();
    } catch (e) {
      setGenError(e instanceof ApiError ? e.message : "Could not turn pairing on.");
    } finally {
      setGenerating(false);
    }
  };

  const generateCode = async () => {
    setGenerating(true);
    setGenError(null);
    try {
      const d = await api.pairing.createCode(grantAdmin);
      setPairingCode(d);
    } catch (e) {
      setGenError(
        e instanceof ApiError
          ? e.message
          : "Could not generate a pairing code — is pairing.enabled on in agento.yaml?"
      );
    } finally {
      setGenerating(false);
    }
  };

  const revoke = async (deviceId: string) => {
    setRevoking(prev => ({ ...prev, [deviceId]: true }));
    try {
      await api.pairing.revokeDevice(deviceId);
      await loadDevices();
    } catch (e) {
      setDevicesError(e instanceof ApiError ? e.message : "Failed to revoke device.");
    } finally {
      setRevoking(prev => ({ ...prev, [deviceId]: false }));
    }
  };

  const effectiveBaseUrl = useNgrok && publicUrl ? publicUrl : apiBaseUrl;
  const expired = pairingCode ? timeLeft(pairingCode.expires_at, now) === "expired" : false;
  const qrValue = pairingCode && !expired
    ? JSON.stringify({ baseUrl: effectiveBaseUrl, code: pairingCode.code })
    : "";

  return (
    <div style={{ maxWidth: 520, display: "flex", flexDirection: "column", gap: 4 }}>
      <ModalSection
        label="Sign in a Phone or Browser"
        note="Scan this with the phone app, open the link in another browser, or enter the address and the code by hand. The code works once and expires quickly. The device gets access of its own, which you can end below; it never sees your admin token."
      >
        {off ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12, color: "var(--text-secondary)" }}>
            Pairing is off. Turning it on also lets devices sign in again that were paired before and not revoked.
            <button className="btn btn-primary" style={{ fontSize: 12, alignSelf: "flex-start" }} onClick={turnOn} disabled={generating}>
              {generating ? <Spinner /> : null} Turn pairing on
            </button>
          </div>
        ) : <>
        {publicUrl && (
          <label style={{ fontSize: 12, color: "var(--text-secondary)", display: "flex", alignItems: "center", gap: 10 }}>
            <label className="toggle">
              <input type="checkbox" checked={useNgrok} onChange={e => setUseNgrok(e.target.checked)} />
              <span className="toggle-track" />
            </label>
            Use ngrok public URL (pair from off this network)
          </label>
        )}

        <label style={{ fontSize: 12, color: "var(--text-secondary)", display: "flex", alignItems: "center", gap: 10 }}>
          <label className="toggle">
            <input type="checkbox" checked={grantAdmin} onChange={e => setGrantAdmin(e.target.checked)} />
            <span className="toggle-track" />
          </label>
          Grant admin access to this device
        </label>
        {grantAdmin && (
          <div style={{ fontSize: 11, color: "var(--warning)", marginTop: -4 }}>
            This device will also be able to change Environment Variables, Models, MCP/Workers,
            Memory, and other admin settings — not just chat. A lost or leaked phone paired this
            way is a full admin compromise; revoke it from Paired Devices below if that happens.
          </div>
        )}

        {!pairingCode || expired ? (
          <button className="btn btn-primary" style={{ fontSize: 12, alignSelf: "flex-start" }} onClick={generateCode} disabled={generating}>
            {generating ? <Spinner /> : null}
            {pairingCode && expired ? "Generate new code" : "Generate pairing code"}
          </button>
        ) : (
          <div style={{ display: "flex", gap: 20, alignItems: "flex-start", flexWrap: "wrap" }}>
            <div style={{ background: "#fff", padding: 12, borderRadius: 8, flexShrink: 0, lineHeight: 0 }}>
              <QRCodeSVG value={qrValue} size={180} />
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 12, minWidth: 200 }}>
              <div style={{ color: "var(--text-secondary)" }}>
                Server URL
                <div style={{ color: "var(--text-primary)", fontFamily: "monospace", wordBreak: "break-all" }}>{effectiveBaseUrl}</div>
              </div>
              <div style={{ color: "var(--text-secondary)" }}>
                Code
                <div style={{ color: "var(--text-primary)", fontFamily: "monospace", fontSize: 16, letterSpacing: "0.05em" }}>{pairingCode.code}</div>
              </div>
              {OWN_SERVER && (
                <div style={{ color: "var(--text-secondary)" }}>
                  Link for a browser
                  <div style={{ color: "var(--text-primary)", fontFamily: "monospace", wordBreak: "break-all" }}>{`${apiBaseUrl}${window.location.pathname}#/pair/${pairingCode.code}`}</div>
                </div>
              )}
              <div style={{ color: "var(--warning)" }}>Expires in {timeLeft(pairingCode.expires_at, now)}</div>
              {pairingCode.grant_admin && <span className="badge badge-yellow" style={{ alignSelf: "flex-start" }}>grants admin access</span>}
              <button className="btn btn-ghost" style={{ fontSize: 12, alignSelf: "flex-start" }} onClick={generateCode} disabled={generating}>
                {generating ? <Spinner /> : null}
                Regenerate
              </button>
            </div>
          </div>
        )}

        </>}

        {genError && <div style={{ fontSize: 12, color: "var(--error)" }}>{genError}</div>}
      </ModalSection>

      {!off && <ModalSection label="Paired Devices">
        {devicesLoading ? (
          <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 13 }}>
            <Spinner /> Loading…
          </div>
        ) : devices.length === 0 ? (
          <div style={{ color: "var(--text-muted)", fontSize: 13 }}>No devices paired yet.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {devices.map(d => (
              <div key={d.device_id} style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12, flexWrap: "wrap" }}>
                <span style={{ color: "var(--text-primary)", fontWeight: 600 }}>{d.device_name}</span>
                <span className={`badge ${d.revoked ? "badge-gray" : "badge-green"}`}>{d.revoked ? "revoked" : "active"}</span>
                {d.is_admin && <span className="badge badge-yellow">admin</span>}
                <span style={{ color: "var(--text-muted)", marginLeft: "auto" }}>
                  {d.last_seen_at ? `last seen ${new Date(d.last_seen_at).toLocaleString()}` : "never connected"}
                </span>
                {!d.revoked && (
                  <button className="btn btn-danger" style={{ fontSize: 11 }} onClick={() => revoke(d.device_id)} disabled={!!revoking[d.device_id]}>
                    {revoking[d.device_id] ? <Spinner /> : "Revoke"}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {devicesError && <div style={{ fontSize: 12, color: "var(--error)" }}>{devicesError}</div>}
      </ModalSection>}
    </div>
  );
};
