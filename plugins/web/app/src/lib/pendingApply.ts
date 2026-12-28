import { useSyncExternalStore } from "react";

// Config saves report a change_impact; "breaking" and "rebuild_required" only
// reach a live session after it is rebuilt. Saves anywhere in the app record
// themselves here so one shell-level bar can offer to apply them.
export type ChangeImpact = "safe" | "breaking" | "rebuild_required";

export interface PendingChange {
  id: number;
  label: string;
  impact: Exclude<ChangeImpact, "safe">;
  at: number;
}

let changes: PendingChange[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function recordImpact(impact: string | undefined | null, label: string) {
  if (impact !== "breaking" && impact !== "rebuild_required") return;
  changes = [...changes.filter(c => c.label !== label), { id: nextId++, label, impact, at: Date.now() }];
  emit();
}

export function clearPendingChanges() {
  changes = [];
  emit();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

export function usePendingChanges(): PendingChange[] {
  return useSyncExternalStore(subscribe, () => changes);
}
