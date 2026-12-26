/**
 * NET-408: JSON exactly as Python's `json.dumps(obj, sort_keys=True, separators=(",", ":"))`
 * writes it, so a roster signed by either side verifies on the other. It differs from
 * `JSON.stringify` in three ways: keys sorted (by code point, recursively), every non-ASCII
 * character escaped as `\uXXXX` (astral ones as surrogate pairs), and Python's float format.
 */
export function pythonJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return pythonNumber(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return pythonString(value);
  if (Array.isArray(value)) return `[${value.map(pythonJson).join(',')}]`;
  if (value instanceof Date) return pythonString(value.toISOString());
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    entries.sort(([a], [b]) => byCodePoint(a, b));
    return `{${entries.map(([k, v]) => `${pythonString(k)}:${pythonJson(v)}`).join(',')}}`;
  }
  throw new Error(`cannot write ${typeof value} as JSON`);
}

/** Python compares strings by code point; JavaScript's `<` compares UTF-16 units. */
function byCodePoint(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = (x[i]?.codePointAt(0) ?? 0) - (y[i]?.codePointAt(0) ?? 0);
    if (d) return d;
  }
  return x.length - y.length;
}

/** JSON.stringify escapes quotes, backslashes and control characters as Python does; the rest is ASCII-only here. */
function pythonString(s: string): string {
  return JSON.stringify(s).replace(/[\u007f-￿]/g, (c) => (c === '\u007f' ? c : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));
}

/**
 * Integers as integers. Other numbers as Python's `repr(float)`: the shortest digits that read
 * back, in exponent form below 1e-4 or from 1e16 (`1e-05`, `1.5e+16`). A number read from YAML
 * or JSON as `1.0` is an integer here, so write versions and counts as integers.
 */
function pythonNumber(n: number): string {
  if (!Number.isFinite(n)) throw new Error('NaN and infinity have no JSON form');
  if (Number.isInteger(n) && Math.abs(n) < 1e16) return String(n);
  const [mantissa = '0', exp = '0'] = n.toExponential().split('e');
  const e = Number(exp);
  if (e < -4 || e >= 16) return `${mantissa}e${e < 0 ? '-' : '+'}${String(Math.abs(e)).padStart(2, '0')}`;
  // Between 1e-4 and 1e16 JavaScript writes the same digits without an exponent.
  return String(n);
}
