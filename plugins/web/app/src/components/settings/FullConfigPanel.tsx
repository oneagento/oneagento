// Full Config — a schema-driven editor covering every AppConfig section,
// including ones no curated panel exposes today (Security, Identity, Node,
// Engine, Pairing, Chat History, Image/Audio/File-Ops/Image-Gen Tools,
// Scheduler, Media, Heartbeat, Notifications' sources list, ...). Additive:
// it sits alongside the curated panels rather than replacing them, driven
// entirely by GET /config/schema + GET /config instead of hand-coded fields.
import React, { useCallback, useEffect, useState } from "react";
import { createApiClient } from "../../lib/apiClient";
import { ModalSection } from "../ui/Modal";
import { Spinner, SaveResultRow, useSaveResult } from "./common";
import { SchemaNode, SchemaObjectFields, isEditable, stripUnpatchable } from "./SchemaForm";
import { useIsMobile } from "../../lib/useIsMobile";

interface SectionEntry { path: string; label: string; node: SchemaNode }

function getAtPath(obj: any, path: string): any {
  return path.split(".").reduce((cur, k) => (cur == null ? undefined : cur[k]), obj);
}

function buildSectionList(schema: Record<string, SchemaNode>): SectionEntry[] {
  const out: SectionEntry[] = [];
  for (const [key, node] of Object.entries(schema)) {
    if (node.type !== "object" || !node.properties) continue; // skip worker_agents/mcp_clients (array roots)
    if (key === "channels") {
      for (const [ck, cnode] of Object.entries(node.properties)) {
        if (isEditable(cnode)) out.push({ path: `channels.${ck}`, label: `Channels — ${cnode.title || ck}`, node: cnode });
      }
      continue;
    }
    if (isEditable(node)) out.push({ path: key, label: node.title || key, node });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

interface FullConfigPanelProps { apiBaseUrl: string; adminToken: string }

export const FullConfigPanel: React.FC<FullConfigPanelProps> = ({ apiBaseUrl, adminToken }) => {
  const [loading, setLoading] = useState(true);
  const [sections, setSections] = useState<SectionEntry[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [form, setForm] = useState<Record<string, any>>({});
  const { saving, result, run } = useSaveResult();
  const isMobile = useIsMobile();
  const api = createApiClient(apiBaseUrl, adminToken);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [schema, all] = await Promise.all([api.config.getSchema(), api.config.getAll()]);
      const list = buildSectionList(schema);
      setSections(list);
      const first = list[0]?.path || "";
      setSelected(prev => (list.some(s => s.path === prev) ? prev : first));
      const path = list.some(s => s.path === selected) ? selected : first;
      setForm(getAtPath(all, path) || {});
    } catch { /* silent */ }
    finally { setLoading(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiBaseUrl, adminToken]);

  useEffect(() => { load(); }, [load]);

  const selectSection = useCallback(async (path: string) => {
    setSelected(path);
    try {
      const all = await api.config.getAll();
      setForm(getAtPath(all, path) || {});
    } catch { /* silent */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiBaseUrl, adminToken]);

  if (loading) return <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 13 }}><Spinner /> Loading…</div>;

  const current = sections.find(s => s.path === selected);

  const picker = isMobile ? (
    <div style={{ display: "flex", gap: 6, overflowX: "auto", paddingBottom: 4, WebkitOverflowScrolling: "touch" }}>
      {sections.map(s => (
        <button
          key={s.path} onClick={() => selectSection(s.path)}
          style={{
            flexShrink: 0, whiteSpace: "nowrap", padding: "6px 10px", borderRadius: 999, fontSize: 11, fontWeight: 500, cursor: "pointer",
            border: `1px solid ${selected === s.path ? "var(--bg-border)" : "transparent"}`,
            background: selected === s.path ? "var(--bg-elevated)" : "var(--bg-surface)",
            color: selected === s.path ? "var(--text-primary)" : "var(--text-secondary)",
          }}
        >
          {s.label}
        </button>
      ))}
    </div>
  ) : (
    <div style={{ width: 170, flexShrink: 0, display: "flex", flexDirection: "column", gap: 2, maxHeight: 480, overflowY: "auto" }}>
      {sections.map(s => (
        <button key={s.path} className={`nav-item ${selected === s.path ? "active" : ""}`} style={{ fontSize: 12 }} onClick={() => selectSection(s.path)}>
          {s.label}
        </button>
      ))}
    </div>
  );

  return (
    <div style={{ display: "flex", flexDirection: isMobile ? "column" : "row", gap: isMobile ? 12 : 20 }}>
      {picker}
      <div style={{ flex: 1, minWidth: 0, maxWidth: 640 }}>
        {current && (
          <ModalSection label={current.label} note={current.node.description}>
            <SchemaObjectFields schema={current.node} value={form} onChange={setForm} />
            <SaveResultRow
              saving={saving} result={result} label={`Save ${current.label}`}
              onClick={() => run(() => api.config.patchRaw(current.path, stripUnpatchable(current.node, form)))}
            />
          </ModalSection>
        )}
      </div>
    </div>
  );
};
