import type { ConfigImpact } from '@oneagento/contracts';
import { HttpProblem } from '../http.ts';

/** v1 named change effects differently; the apps show a "apply to live sessions" bar for the last two. */
export function impactV1(impact: ConfigImpact): 'safe' | 'rebuild_required' | 'breaking' {
  return impact === 'new_session' ? 'rebuild_required' : impact === 'restart' ? 'breaking' : 'safe';
}

const V1_REF = /^secret:([A-Za-z_][A-Za-z0-9_.-]*)$/;
const V2_REF = /^\$\{secret:([A-Za-z_][A-Za-z0-9_.-]*)\}$/;

/** v1 wrote secret references as `secret:NAME`; v2 as `${secret:NAME}`. */
export function toV2Secret(v: unknown): unknown {
  return typeof v === 'string' ? v.replace(V1_REF, (_m, n: string) => `\${secret:${n}}`) : v;
}

export function toV1Secret(v: unknown): unknown {
  return typeof v === 'string' ? v.replace(V2_REF, (_m, n: string) => `secret:${n}`) : v;
}

export function mapValues(m: Record<string, unknown> | undefined, f: (v: unknown) => unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(m ?? {}).map(([k, v]) => [k, String(f(v) ?? '')]));
}

/** A feature the web app has a page for, but that this server does not have yet. */
export function notYet(what: string): never {
  throw new HttpProblem(422, 'Unprocessable Content', `${what} is not available in this version of agento yet`, { code: 'not_available' });
}
