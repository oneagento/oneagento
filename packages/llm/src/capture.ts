import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Model request capture files (`llm.debug_capture`, spec 12 SEC-V05): owner-only files in an
 * owner-only folder, named `<sessionId>_<stamp>_<n>.json`, capped by age and total size, and
 * removed with their conversation.
 */
export interface CaptureLimits {
  maxBytes: number;
  maxAgeMs: number;
  now: number;
}

export function writeCapture(dir: string, name: string, body: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, name), body, { mode: 0o600 });
}

function list(dir: string): { name: string; path: string; size: number; mtime: number }[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: { name: string; path: string; size: number; mtime: number }[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (st.isFile()) out.push({ name, path, size: st.size, mtime: st.mtimeMs });
    } catch {
      // gone in the meantime
    }
  }
  return out;
}

/** Removes files older than the age cap, then the oldest until the folder is under the size cap. Returns how many went. */
export function pruneCaptures(dir: string, limits: CaptureLimits): number {
  let removed = 0;
  const files = list(dir).sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
  let total = files.reduce((n, f) => n + f.size, 0);
  for (const f of files) {
    if (limits.now - f.mtime <= limits.maxAgeMs && total <= limits.maxBytes) break;
    rmSync(f.path, { force: true });
    total -= f.size;
    removed++;
  }
  return removed;
}

/** Removes the capture files of one conversation. */
export function eraseCaptures(dir: string, sessionId: string): number {
  let removed = 0;
  for (const f of list(dir)) {
    if (!f.name.startsWith(`${sessionId}_`)) continue;
    rmSync(f.path, { force: true });
    removed++;
  }
  return removed;
}
