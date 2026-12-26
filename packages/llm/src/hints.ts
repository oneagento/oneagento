/** Edit distance between two short strings (insert, delete, substitute; each costs 1). */
function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min((prev[j] as number) + 1, (row[j - 1] as number) + 1, (prev[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length] as number;
}

/**
 * The known name closest to a misspelt one, when it is close enough to be a typo
 * (`antrhopic` → "did you mean 'anthropic'?").
 */
export function didYouMean(word: string, known: readonly string[]): string | undefined {
  const w = word.toLowerCase();
  let best: { name: string; d: number } | undefined;
  for (const name of known) {
    const d = distance(w, name.toLowerCase());
    if (!best || d < best.d) best = { name, d };
  }
  if (!best) return undefined;
  // A third of the length, at least 1 and at most 3 edits; a prefix like "open" → "openai" counts too.
  const limit = Math.min(3, Math.max(1, Math.floor(best.name.length / 3)));
  return best.d <= limit || (w.length >= 3 && best.name.toLowerCase().startsWith(w)) ? best.name : undefined;
}

/** The environment variable name suggested for a provider type's key, e.g. `OPENROUTER_API_KEY`. */
export function keyEnvName(type: string): string {
  return `${type.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
}
