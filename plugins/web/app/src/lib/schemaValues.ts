// The values behind the schema-driven settings form, without the page.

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

/** May be left out, and has no default to show: an empty input then means "not set", which is not the same as an empty text. */
const leftOut = (schema: SchemaNode, key: string): boolean =>
  !schema.required?.includes(key) && schema.properties?.[key]?.default === undefined;

/** What a new entry of a list starts with. */
export function emptyValueFor(node: SchemaNode): any {
  if (node.type === "object" && node.properties) {
    const obj: Record<string, any> = {};
    for (const [k, sub] of Object.entries(node.properties)) if (!leftOut(node, k)) obj[k] = emptyValueFor(sub);
    return obj;
  }
  if (node.type === "array") return [];
  if (node.default !== undefined) return node.default;
  if (node.enum) return node.enum[0];
  if (node.type === "boolean") return false;
  if (node.type === "integer" || node.type === "number") return 0;
  return "";
}

/** An entry of a list without the inputs that were emptied again. Lists are sent whole, so what is missing is not set. */
export function withoutUnset(schema: SchemaNode, value: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(value)) {
    const node = schema.properties?.[k];
    if (v === "" && node && leftOut(schema, k)) continue;
    out[k] = node?.type === "object" && node.properties && !node.freeform && v ? withoutUnset(node, v) : v;
  }
  return out;
}
