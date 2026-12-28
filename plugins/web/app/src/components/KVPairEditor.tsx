import React from "react";
import { KVPair } from "../lib/kvPairs";

// Repeatable key/value rows — used for both env vars (stdio MCP clients)
// and HTTP headers (sse/http). "secret:ENV_VAR_NAME" is a legal value for
// either — never
// enter a literal secret directly. Shared by SessionToolsPanel (live,
// per-session connect) and the Settings hub's MCP/worker-agent add forms
// (persisted, config-level add).
export const KVPairEditor: React.FC<{
  label: string; placeholderKey: string; placeholderValue: string;
  pairs: KVPair[]; onChange: (pairs: KVPair[]) => void;
}> = ({ label, placeholderKey, placeholderValue, pairs, onChange }) => (
  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
    <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{label}</div>
    {pairs.map((p, i) => (
      <div key={i} style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <input
          className="inp" placeholder={placeholderKey} value={p.key} style={{ fontSize: 12, flex: 1 }}
          onChange={e => onChange(pairs.map((pp, j) => j === i ? { ...pp, key: e.target.value } : pp))}
        />
        <input
          className="inp" placeholder={placeholderValue} value={p.value} style={{ fontSize: 12, flex: 1 }}
          onChange={e => onChange(pairs.map((pp, j) => j === i ? { ...pp, value: e.target.value } : pp))}
        />
        <button
          type="button" onClick={() => onChange(pairs.filter((_, j) => j !== i))}
          title="Remove" style={{
            background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)",
            padding: 4, flexShrink: 0, display: "flex",
          }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>
    ))}
    <button
      type="button" className="btn btn-ghost" style={{ fontSize: 11, alignSelf: "flex-start", padding: "4px 10px" }}
      onClick={() => onChange([...pairs, { key: "", value: "" }])}
    >
      + Add {label.toLowerCase()}
    </button>
  </div>
);
