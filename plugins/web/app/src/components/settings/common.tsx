import React, { useState } from "react";
import { ApiError } from "../../lib/apiClient";
import { recordImpact } from "../../lib/pendingApply";

export const Spinner: React.FC = () => (
  <svg className="animate-spin" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
    <circle cx="12" cy="12" r="10" style={{ opacity: .25 }} />
    <path style={{ opacity: .75 }} fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
  </svg>
);

export const ImpactBadge: React.FC<{ impact: string }> = ({ impact }) => {
  const map: Record<string, [string, string]> = {
    safe: ["badge-green", "Safe"],
    breaking: ["badge-yellow", "Breaking"],
    rebuild_required: ["badge-red", "Rebuild Required"],
  };
  const [cls, label] = map[impact] || ["badge-gray", impact];
  return <span className={`badge ${cls}`}>{label}</span>;
};

export const ImpactNote: React.FC<{ impact: string | null }> = ({ impact }) => {
  if (!impact) return null;
  const msgs: Record<string, string> = {
    safe: "Applied to every session right away.",
    breaking: "New sessions use this now. Live sessions pick it up when you apply changes from the bar below.",
    rebuild_required: "Live sessions pick this up after a rebuild. Use “Apply to live sessions” in the bar below.",
  };
  return (
    <div style={{ fontSize: 12.5, color: "var(--text-secondary)", padding: "8px 12px", background: "var(--glass)", borderRadius: 10, marginTop: 8 }}>
      {msgs[impact] || impact}
    </div>
  );
};

// Generic save-and-report-result helper — every settings panel's "Save"
// button follows this same shape (call an apiClient method, surface the
// backend's change_impact + any error detail, let the caller decide what
// to reload).
export function useSaveResult(label = "Settings change") {
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; impact?: string; msg?: string } | null>(null);

  const run = async (fn: () => Promise<any>) => {
    setSaving(true);
    setResult(null);
    try {
      const d = await fn();
      setResult({ ok: true, impact: d?.change_impact });
      recordImpact(d?.change_impact, label);
      return true;
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : e instanceof Error ? e.message : "Request failed";
      setResult({ ok: false, msg });
      return false;
    } finally {
      setSaving(false);
    }
  };
  return { saving, result, run };
}

export const SaveResultRow: React.FC<{ saving: boolean; result: { ok: boolean; impact?: string; msg?: string } | null; label: string; onClick: () => void }> = ({
  saving, result, label, onClick,
}) => (
  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
    <button className="btn btn-primary" style={{ fontSize: 12 }} disabled={saving} onClick={onClick}>
      {saving ? <Spinner /> : label}
    </button>
    {result?.impact && <ImpactBadge impact={result.impact} />}
    {result?.msg && <span style={{ fontSize: 11, color: result.ok ? "var(--success)" : "var(--error)" }}>{result.msg}</span>}
  </div>
);
