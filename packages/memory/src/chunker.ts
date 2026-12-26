/** One piece of a source text, as stored and searched. */
export interface Chunk {
  text: string;
  source: string;
  index: number;
  /** Where in the document, e.g. "Install > Linux" (Markdown headings). */
  section?: string;
}

/**
 * Splits text into chunks of at most `size` characters (code points), on paragraph breaks
 * where possible, carrying the last `overlap` characters of a chunk into the next (spec 13
 * MEM-110). `overlap` must be smaller than `size` — the Python version looped forever
 * otherwise (D10); here it is refused.
 */
export function chunkText(text: string, opts: { size?: number; overlap?: number; source?: string } = {}): Chunk[] {
  const size = opts.size ?? 500;
  const overlap = opts.overlap ?? 50;
  if (!Number.isInteger(size) || size < 1) throw new Error(`chunk size must be a positive whole number, not ${size}`);
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= size) throw new Error(`chunk overlap must be at least 0 and smaller than the chunk size (${size}), not ${overlap}`);
  const source = opts.source ?? '<inline>';
  if (!text.trim()) return [];
  // Code points, not UTF-16 units, so lengths and cuts match the Python original.
  const len = (s: string) => [...s].length;
  const slice = (s: string, from: number, to?: number) => [...s].slice(from, to).join('');

  const chunks: string[] = [];
  let current = '';
  for (const raw of text.split('\n\n')) {
    let para = raw.trim();
    if (!para) continue;
    if (len(current) + len(para) + 2 <= size) {
      current = `${current}\n\n${para}`.trim();
      continue;
    }
    if (current) {
      chunks.push(current);
      current = overlap > 0 ? slice(current, Math.max(0, len(current) - overlap)).trim() : '';
    }
    while (len(para) > size) {
      chunks.push(slice(para, 0, size));
      para = slice(para, size - overlap);
    }
    current = current ? `${current}\n\n${para}` : para;
  }
  if (current) chunks.push(current);
  return chunks.map((t, index) => ({ text: t, source, index }));
}
