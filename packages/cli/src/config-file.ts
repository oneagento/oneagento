import { parse, parseDocument } from 'yaml';
import type { Document } from 'yaml';

const without = (v: unknown, key: string): string => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return '{}';
  return JSON.stringify(Object.fromEntries(Object.entries(v).filter(([k]) => k !== key)));
};

/**
 * Changes one top-level section of agento.yaml. The lines of all other sections stay byte for byte,
 * and comments inside the section are kept. Throws when the file cannot be read as YAML.
 */
export function editSection(text: string, key: string, change: (doc: Document) => void): string {
  const whole = parseDocument(text);
  if (whole.errors.length) throw new Error(`agento.yaml is not valid YAML: ${whole.errors[0]?.message ?? ''}`);
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`${key}:`));
  let end = start + 1;
  if (start >= 0) while (end < lines.length && /^(\s+\S|-|\s*$)/.test(lines[end] ?? '')) end += 1;
  // Blank lines after the section separate it from the next one.
  while (start >= 0 && end > start + 1 && !(lines[end - 1] ?? '').trim()) end -= 1;

  try {
    const block = parseDocument(start < 0 ? '' : lines.slice(start, end).join('\n'));
    change(block as unknown as Document);
    const printed = block.toString({ lineWidth: 0, flowCollectionPadding: true }).replace(/\n+$/, '');
    const head = text.replace(/\n*$/, '');
    const out = start < 0 ? `${head}${head ? '\n\n' : ''}${printed}\n` : [...lines.slice(0, start), printed, ...lines.slice(end)].join('\n');
    const now = parse(out) as Record<string, unknown> | null;
    if (without(now, key) === without(whole.toJS(), key) && JSON.stringify(now?.[key]) === JSON.stringify((block.toJS() as Record<string, unknown> | null)?.[key])) return out;
  } catch {
    // The section cannot stand alone (anchors, unusual layout): print the whole document instead.
  }
  change(whole as unknown as Document);
  return whole.toString({ lineWidth: 0, flowCollectionPadding: true });
}

/** Adds an entry with an `id` to a list section, or replaces the one with that id. Written on one line. */
export function putEntry(text: string, section: string, entry: { id: string } & Record<string, unknown>): string {
  return editSection(text, section, (doc) => {
    const list = ((doc.toJS() as Record<string, unknown> | null)?.[section] ?? []) as { id?: unknown }[];
    const node = doc.createNode(entry, { flow: true });
    const at = Array.isArray(list) ? list.findIndex((e) => e?.id === entry.id) : -1;
    if (at >= 0) doc.setIn([section, at], node);
    else if (Array.isArray(list) && list.length) doc.addIn([section], node);
    else {
      const seq = doc.createNode([]);
      (seq as unknown as { add(n: unknown): void }).add(node);
      doc.setIn([section], seq);
    }
  });
}
