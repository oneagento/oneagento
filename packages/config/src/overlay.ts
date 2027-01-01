import { clone, deepEqual, getAt, setAt } from './paths.ts';
import type { Dict } from './paths.ts';

export interface Actor {
  kind: 'operator' | 'agent' | 'system';
  id: string;
  via?: 'api' | 'ui' | 'cli' | 'agent' | 'migration';
  /** Set when a human approved an agent-initiated change. */
  approved?: boolean;
}

/** One runtime change, stored as a delta on top of the file side. */
export interface OverlayEntry {
  path: string;
  value: unknown;
  /** File-side value when the change was made; `undefined` if the key was unset. */
  baseline: unknown;
  actor: Actor;
  reason?: string;
  createdAt: number;
}

/** Where runtime changes live. File-backed on desktop, database-backed on servers. */
export interface OverlayStore {
  list(): OverlayEntry[];
  put(entry: OverlayEntry): void;
  delete(path: string): boolean;
  clear(): void;
  /** Waits until every change so far is stored. */
  flush?(): Promise<void>;
  /** Takes over what other processes changed in a store they share; true when something is different now. */
  refresh?(): Promise<boolean>;
}

export class MemoryOverlayStore implements OverlayStore {
  private readonly entries = new Map<string, OverlayEntry>();

  constructor(initial: OverlayEntry[] = []) {
    for (const e of initial) this.entries.set(e.path, e);
  }
  list(): OverlayEntry[] {
    return [...this.entries.values()];
  }
  put(entry: OverlayEntry): void {
    // Changes apply in the order they were made, so one made again goes to the end.
    this.entries.delete(entry.path);
    this.entries.set(entry.path, clone(entry));
  }
  delete(path: string): boolean {
    return this.entries.delete(path);
  }
  clear(): void {
    this.entries.clear();
  }
}

export interface OverlayResult {
  merged: Dict;
  applied: OverlayEntry[];
  /** Entries skipped because the file side changed under them. */
  dropped: OverlayEntry[];
  /** Entries whose path no longer resolves (e.g. the list item was removed from the file). */
  orphaned: OverlayEntry[];
}

/**
 * Applies runtime changes on top of the file side.
 *
 * Drift rule: each entry remembers the file-side value it was made against. If the file
 * side has since changed that key, the image author's new value wins and the entry is
 * dropped (unless `resetOnChange` is false).
 */
export function applyOverlay(fileSide: Dict, entries: readonly OverlayEntry[], resetOnChange = true): OverlayResult {
  const merged = clone(fileSide);
  const applied: OverlayEntry[] = [];
  const dropped: OverlayEntry[] = [];
  const orphaned: OverlayEntry[] = [];
  for (const entry of entries) {
    const current = getAt(fileSide, entry.path);
    const unchanged = deepEqual(current, entry.baseline) || (current === undefined && (entry.baseline === undefined || entry.baseline === null));
    if (!unchanged && resetOnChange) {
      dropped.push(entry);
      continue;
    }
    if (setAt(merged, entry.path, clone(entry.value))) applied.push(entry);
    else orphaned.push(entry);
  }
  return { merged, applied, dropped, orphaned };
}
