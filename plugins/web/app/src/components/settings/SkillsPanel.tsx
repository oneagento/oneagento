import React, { useCallback, useEffect, useState } from "react";
import { createApiClient } from "../../lib/apiClient";
import { ModalSection } from "../ui/Modal";
import { Spinner, SaveResultRow, useSaveResult } from "./common";

const SELF_CONFIG_TOOLS = ["set_position_model", "add_model_reference", "toggle_tool", "add_mcp_client_live"];

const ChipList: React.FC<{
  items: string[]; onRemove: (v: string) => void; onAdd: (v: string) => void; placeholder: string; options?: string[];
}> = ({ items, onRemove, onAdd, placeholder, options }) => {
  const [input, setInput] = useState("");
  const commit = () => {
    const v = input.trim();
    if (v && !items.includes(v)) onAdd(v);
    setInput("");
  };
  return (
    <div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
        {items.length === 0 && <span style={{ fontSize: 12, color: "var(--text-muted)", fontStyle: "italic" }}>None</span>}
        {items.map(v => (
          <span key={v} className="badge badge-gray" style={{ display: "flex", alignItems: "center", gap: 6, fontFamily: "var(--font-geist-mono)" }}>
            {v}
            <button onClick={() => onRemove(v)} style={{ background: "none", border: "none", cursor: "pointer", color: "inherit", padding: 0, lineHeight: 1 }}>×</button>
          </span>
        ))}
      </div>
      <div style={{ display: "flex", gap: 6 }}>
        <input
          className="inp" list={options ? "self-config-tool-options" : undefined}
          value={input} onChange={e => setInput(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); commit(); } }}
          placeholder={placeholder} style={{ flex: 1 }}
        />
        {options && (
          <datalist id="self-config-tool-options">
            {options.map(o => <option key={o} value={o} />)}
          </datalist>
        )}
        <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={commit} disabled={!input.trim()}>Add</button>
      </div>
    </div>
  );
};

interface SkillsPanelProps {
  apiBaseUrl: string;
  adminToken: string;
}

export const SkillsPanel: React.FC<SkillsPanelProps> = ({ apiBaseUrl, adminToken }) => {
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<any>({ self_config_enabled: false, self_config_always_allow: [] });
  const { saving, result, run } = useSaveResult();
  const api = createApiClient(apiBaseUrl, adminToken);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await api.config.getSkills();
      setForm({
        self_config_enabled: d.self_config_enabled ?? false,
        self_config_always_allow: d.self_config_always_allow ?? [],
      });
    } catch { /* silent */ }
    finally { setLoading(false); }
  }, [apiBaseUrl, adminToken]);

  useEffect(() => { load(); }, [load]);

  if (loading) return <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 13 }}><Spinner /> Loading…</div>;

  return (
    <div style={{ maxWidth: 600 }}>
      <ModalSection
        label="Agent Self-Config"
        badge={<span className="badge badge-red">rebuild_required</span>}
        note="Lets the agent modify its own config at runtime (add a model by reference, switch a position's model, toggle an existing tool). Disabled by default. add_mcp_client_live always goes through the approval guardrail — resolve prompts from the chat page or the TUI's /approve command."
      >
        <label style={{ fontSize: 12, color: "var(--text-secondary)", display: "flex", alignItems: "center", gap: 10 }}>
          <label className="toggle">
            <input type="checkbox" checked={!!form.self_config_enabled} onChange={e => setForm((p: any) => ({ ...p, self_config_enabled: e.target.checked }))} />
            <span className="toggle-track" />
          </label>
          Self-config enabled
        </label>
        <div>
          <div style={{ fontSize: 12, color: "var(--text-secondary)", marginBottom: 8 }}>
            Always-allow list — tool names that skip the approval prompt entirely.
          </div>
          <ChipList
            items={form.self_config_always_allow || []}
            options={SELF_CONFIG_TOOLS}
            placeholder="tool name, e.g. add_mcp_client_live"
            onAdd={v => setForm((p: any) => ({ ...p, self_config_always_allow: [...(p.self_config_always_allow || []), v] }))}
            onRemove={v => setForm((p: any) => ({ ...p, self_config_always_allow: (p.self_config_always_allow || []).filter((x: string) => x !== v) }))}
          />
        </div>
        <SaveResultRow saving={saving} result={result} label="Save Skills Config" onClick={() => run(() => api.config.patchSkills(form))} />
      </ModalSection>
    </div>
  );
};
