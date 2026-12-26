import { createHash } from 'node:crypto';

/**
 * Python's `json.dumps(value, sort_keys=True, default=str)` byte for byte: `", "` and `": "`
 * separators and non-ASCII escaped as \uXXXX. Chunk ids hash this, so ids computed here
 * match those of the Python version and re-ingesting the same content never duplicates it.
 */
export function pythonJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  // Whole numbers below 1e16 are ints; larger ones are not exact in JS anyway and print as floats, as in Python.
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) < 1e16 ? String(value) : pyFloat(value);
  if (typeof value === 'string') return pyString(value);
  if (Array.isArray(value)) return `[${value.map(pythonJson).join(', ')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${pyString(k)}: ${pythonJson(v)}`).join(', ')}}`;
  }
  return pyString(String(value));
}

/** Python's float repr: shortest digits; scientific below 1e-4 or from 1e16, exponent with two digits at least. */
function pyFloat(n: number): string {
  if (!Number.isFinite(n)) return Number.isNaN(n) ? 'NaN' : n > 0 ? 'Infinity' : '-Infinity';
  const [mantissa, e] = n.toExponential().split('e') as [string, string];
  const exp = Number(e);
  if (exp < -4 || exp >= 16) return `${mantissa}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`;
  const s = String(n);
  return s.includes('.') ? s : `${s}.0`;
}

function pyString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0) as number;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (code < 0x20 || (code >= 0x7f && code <= 0xffff)) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else if (code > 0xffff) {
      const v = code - 0x10000;
      out += `\\u${(0xd800 + (v >> 10)).toString(16)}\\u${(0xdc00 + (v & 0x3ff)).toString(16)}`;
    } else out += ch;
  }
  return `${out}"`;
}

/**
 * Content-addressed chunk id (spec 13 MEM-076): the same text from the same source, for the
 * same owner, in the same collection is the same record. Timestamps are not part of it.
 */
export function chunkId(collection: string, chunk: { text: string; source?: string; index?: number }, owner: Record<string, unknown> = {}): string {
  const { created_at: _c, updated_at: _u, ...ownerMeta } = owner;
  return createHash('sha256').update(pythonJson([collection, chunk.source ?? '', chunk.index ?? 0, chunk.text, ownerMeta])).digest('hex').slice(0, 32);
}
