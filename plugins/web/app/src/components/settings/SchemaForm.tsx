// Generic, schema-driven form renderer for the Full Config editor. Every
// other Settings panel hand-codes its fields one by one; this instead walks
// whatever GET /config/schema returns and
// renders inputs for it, so newly-added or previously-uncovered agento.yaml
// sections (security, identity, node, engine, pairing, chat_history, the
// tool-config sections, scheduler, media, heartbeat, notifications.sources,
// ...) get a working editor without any new hand-written component.
import React from "react";

export interface SchemaNode {
  type: "string" | "integer" | "number" | "boolean" | "object" | "array";
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  freeform?: boolean;
  enum?: string[];
  default?: any;
  title?: string;
  description?: string;
  secret?: boolean;
  readonly?: boolean;
  protected?: boolean;
  widget?: string;
  required?: string[];
}

const labelStyle: React.CSSProperties = { fontSize: 12, color: "var(--text-secondary)", display: "flex", flexDirection: "column", gap: 4 };
const rowStyle: React.CSSProperties = { display: "flex", alignItems: "center", gap: 6 };

function emptyValueFor(node: SchemaNode): any {
  if (node.type === "object" && node.properties) {
    const obj: Record<string, any> = {};
    for (const [k, sub] of Object.entries(node.properties)) obj[k] = emptyValueFor(sub);
    return obj;
  }
  if (node.type === "array") return [];
  if (node.default !== undefined) return node.default;
  if (node.type === "boolean") return false;
  if (node.type === "integer" || node.type === "number") return 0;
  return "";
}

const FieldLabel: React.FC<{ node: SchemaNode; children?: React.ReactNode }> = ({ node, children }) => (
  <span style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
    {node.title}
    {node.secret && <span className="badge badge-yellow" style={{ fontSize: 10 }}>secret</span>}
    {node.protected && <span className="badge badge-gray" style={{ fontSize: 10 }}>managed elsewhere</span>}
    {children}
  </span>
);

const FieldNote: React.FC<{ node: SchemaNode }> = ({ node }) =>
  node.description ? <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{node.description}</span> : null;

// A field this form never sends to the server: secret-only (edit via the
// Environment Variables page instead) or backed by its own dedicated
// add/remove endpoint (models/embedding/image-gen registries).
const ReadonlyField: React.FC<{ node: SchemaNode; value: any }> = ({ node, value }) => (
  <label style={labelStyle}>
    <FieldLabel node={node} />
    <input className="inp" value={node.secret ? "•••••••• (set via Environment Variables)" : JSON.stringify(value)} disabled style={{ opacity: 0.6 }} />
    <FieldNote node={node} />
  </label>
);

const ChipListField: React.FC<{ node: SchemaNode; value: any[]; onChange: (v: any[]) => void }> = ({ node, value, onChange }) => {
  const [input, setInput] = React.useState("");
  const isNumeric = node.items?.type === "integer" || node.items?.type === "number";
  const commit = () => {
    const raw = input.trim();
    if (!raw) return;
    const v = isNumeric ? Number(raw) : raw;
    if (!Number.isNaN(v) && !value.includes(v)) onChange([...value, v]);
    setInput("");
  };
  return (
    <label style={labelStyle}>
      <FieldLabel node={node} />
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {value.length === 0 && <span style={{ fontSize: 11, color: "var(--text-muted)", fontStyle: "italic" }}>None</span>}
        {value.map((v, i) => (
          <span key={i} className="badge badge-gray" style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {String(v)}
            <button type="button" onClick={() => onChange(value.filter((_, j) => j !== i))} style={{ background: "none", border: "none", cursor: "pointer", color: "inherit", padding: 0, lineHeight: 1 }}>×</button>
          </span>
        ))}
      </div>
      <div style={rowStyle}>
        <input
          className="inp" value={input} onChange={e => setInput(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); commit(); } }}
          placeholder={isNumeric ? "number, then Enter" : "value, then Enter"} style={{ flex: 1, fontSize: 12 }}
        />
        <button type="button" className="btn btn-ghost" style={{ fontSize: 11 }} onClick={commit}>Add</button>
      </div>
      <FieldNote node={node} />
    </label>
  );
};

const KVObjectField: React.FC<{ node: SchemaNode; value: Record<string, string>; onChange: (v: Record<string, string>) => void }> = ({ node, value, onChange }) => {
  const pairs = Object.entries(value || {});
  const setPair = (i: number, key: string, val: string) => {
    const next = [...pairs]; next[i] = [key, val];
    onChange(Object.fromEntries(next.filter(([k]) => k.trim())));
  };
  return (
    <div style={labelStyle}>
      <FieldLabel node={node} />
      {pairs.map(([k, v], i) => (
        <div key={i} style={rowStyle}>
          <input className="inp" placeholder="key" value={k} style={{ flex: 1, fontSize: 12 }} onChange={e => setPair(i, e.target.value, v)} />
          <input className="inp" placeholder="value" value={v} style={{ flex: 1, fontSize: 12 }} onChange={e => setPair(i, k, e.target.value)} />
          <button type="button" onClick={() => onChange(Object.fromEntries(pairs.filter((_, j) => j !== i)))} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)" }}>×</button>
        </div>
      ))}
      <button type="button" className="btn btn-ghost" style={{ fontSize: 11, alignSelf: "flex-start" }} onClick={() => onChange({ ...value, "": "" })}>+ Add</button>
      <FieldNote node={node} />
    </div>
  );
};

const ArrayOfObjectsField: React.FC<{ node: SchemaNode; value: any[]; onChange: (v: any[]) => void }> = ({ node, value, onChange }) => {
  const [openIdx, setOpenIdx] = React.useState<number | null>(null);
  const itemSchema = node.items!;
  const cardTitle = (item: any, i: number) => item?.name ?? item?.id ?? `Entry ${i + 1}`;

  return (
    <div style={labelStyle}>
      <FieldLabel node={node} />
      <FieldNote node={node} />
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {value.map((item, i) => (
          <div key={i} className="card" style={{ padding: 10 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", cursor: "pointer" }} onClick={() => setOpenIdx(openIdx === i ? null : i)}>
              <span style={{ fontSize: 12, fontWeight: 600 }}>{cardTitle(item, i)}</span>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <button
                  type="button"
                  onClick={e => { e.stopPropagation(); onChange(value.filter((_, j) => j !== i)); }}
                  className="btn btn-ghost" style={{ fontSize: 11, padding: "2px 8px" }}
                >
                  Remove
                </button>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{openIdx === i ? "▲" : "▼"}</span>
              </div>
            </div>
            {openIdx === i && (
              <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 10 }}>
                <SchemaObjectFields
                  schema={itemSchema}
                  value={item}
                  onChange={next => onChange(value.map((v, j) => (j === i ? next : v)))}
                />
              </div>
            )}
          </div>
        ))}
      </div>
      <button
        type="button" className="btn btn-ghost" style={{ fontSize: 11, alignSelf: "flex-start" }}
        onClick={() => { onChange([...value, emptyValueFor(itemSchema)]); setOpenIdx(value.length); }}
      >
        + Add entry
      </button>
    </div>
  );
};

const SchemaLeafField: React.FC<{ node: SchemaNode; value: any; onChange: (v: any) => void }> = ({ node, value, onChange }) => {
  if (node.type === "boolean") {
    return (
      <label style={{ ...labelStyle, flexDirection: "row", alignItems: "center", gap: 10 }}>
        <label className="toggle">
          <input type="checkbox" checked={!!value} onChange={e => onChange(e.target.checked)} />
          <span className="toggle-track" />
        </label>
        <FieldLabel node={node} />
        <FieldNote node={node} />
      </label>
    );
  }
  if (node.enum) {
    return (
      <label style={labelStyle}>
        <FieldLabel node={node} />
        <select className="inp" value={value ?? ""} onChange={e => onChange(e.target.value)}>
          {node.enum.map(o => <option key={o} value={o}>{o}</option>)}
        </select>
        <FieldNote node={node} />
      </label>
    );
  }
  if (node.type === "integer" || node.type === "number") {
    return (
      <label style={labelStyle}>
        <FieldLabel node={node} />
        <input
          className="inp" type="number" value={value ?? 0}
          onChange={e => onChange(node.type === "integer" ? parseInt(e.target.value || "0", 10) : parseFloat(e.target.value || "0"))}
        />
        <FieldNote node={node} />
      </label>
    );
  }
  const isTextarea = node.widget === "textarea" || (typeof value === "string" && value.length > 80);
  return (
    <label style={labelStyle}>
      <FieldLabel node={node} />
      {isTextarea ? (
        <textarea className="inp" rows={4} value={value ?? ""} onChange={e => onChange(e.target.value)} style={{ resize: "vertical", fontFamily: "var(--font-geist-mono)", fontSize: 11 }} />
      ) : (
        <input className="inp" value={value ?? ""} onChange={e => onChange(e.target.value)} />
      )}
      <FieldNote node={node} />
    </label>
  );
};

/** True if this node (or something inside it) is ever actually editable through this form — used to hide sections whose only field(s) are secret/protected. */
export function isEditable(node: SchemaNode): boolean {
  if (node.secret || node.protected) return false;
  if (node.type !== "object" || !node.properties) return true;
  return Object.values(node.properties).some(isEditable);
}

/** Rebuilds `value` keeping only the fields this form can legally send back — drops secret and protected (dedicated-endpoint) fields at any depth, recursing into nested non-freeform objects. Mirrors SchemaObjectFields' own render rules so nothing gets sent that the backend would reject. */
export function stripUnpatchable(schema: SchemaNode, value: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [key, node] of Object.entries(schema.properties || {})) {
    if (node.secret || node.protected) continue;
    const v = value?.[key];
    out[key] = (node.type === "object" && node.properties && !node.freeform) ? stripUnpatchable(node, v || {}) : v;
  }
  return out;
}

/** Renders every property of an object-type schema node against `value`, calling `onChange` with the whole updated object on any edit. */
export const SchemaObjectFields: React.FC<{ schema: SchemaNode; value: Record<string, any>; onChange: (v: Record<string, any>) => void }> = ({ schema, value, onChange }) => {
  const set = (key: string, v: any) => onChange({ ...value, [key]: v });

  return (
    <>
      {Object.entries(schema.properties || {}).map(([key, node]) => {
        const fieldValue = value?.[key];
        if (node.secret || node.protected) {
          return <ReadonlyField key={key} node={node} value={fieldValue} />;
        }
        if (node.type === "array" && node.items?.type === "object") {
          return <ArrayOfObjectsField key={key} node={node} value={fieldValue || []} onChange={v => set(key, v)} />;
        }
        if (node.type === "array") {
          return <ChipListField key={key} node={node} value={fieldValue || []} onChange={v => set(key, v)} />;
        }
        if (node.type === "object" && node.freeform) {
          return <KVObjectField key={key} node={node} value={fieldValue || {}} onChange={v => set(key, v)} />;
        }
        if (node.type === "object" && node.properties) {
          return (
            <div key={key} style={{ display: "flex", flexDirection: "column", gap: 10, paddingLeft: 12, borderLeft: "2px solid var(--bg-border)" }}>
              <FieldLabel node={node} />
              <FieldNote node={node} />
              <SchemaObjectFields schema={node} value={fieldValue || {}} onChange={v => set(key, v)} />
            </div>
          );
        }
        return <SchemaLeafField key={key} node={node} value={fieldValue} onChange={v => set(key, v)} />;
      })}
    </>
  );
};
