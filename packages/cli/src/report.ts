import type { DiagnosticsSnapshot } from '@oneagento/kernel';

const ICON: Record<string, string> = { ok: '✓', notice: 'i', degraded: '!', failed: '✗', disabled: '-' };

/** The startup report: one line per component, problems with a "how to fix" line. */
export function formatReport(snapshot: DiagnosticsSnapshot, opts: { verbose?: boolean } = {}): string {
  const lines: string[] = [];
  for (const c of snapshot.components) {
    if (c.status === 'ok' && !opts.verbose && c.summary === 'ok') continue;
    lines.push(`  ${ICON[c.status] ?? '?'} ${c.component.padEnd(18)} ${c.summary}`);
    // A detail that only repeats the summary is left out.
    if (c.status !== 'ok' && c.detail && c.detail.trim() !== c.summary.trim()) for (const d of c.detail.split('\n')) lines.push(`      ${d}`);
    if (c.status !== 'ok' && c.fix) lines.push(`      fix: ${c.fix.hint}${c.fix.path ? ` (${c.fix.path})` : ''}`);
  }
  const head =
    snapshot.status === 'ok' ? (snapshot.components.some((c) => c.status === 'notice') ? 'Ready. Something is left to set up (i).' : 'All systems ready.') : snapshot.ready ? 'Running with problems (degraded).' : 'Not ready: a required component failed.';
  return [head, ...lines].join('\n');
}
