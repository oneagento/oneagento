import { pattern } from './dataset.ts';
import type { EvalCase } from './dataset.ts';

export interface ToolUse { name: string; args: unknown; status: string }
/** What happened in one run of a case. */
export interface Trajectory {
  status: 'ok' | 'error' | 'cancelled' | 'timeout';
  /** The last answer, or why there is none. */
  answer: string;
  /** What kind of failure ended it (`rate_limit`, `server_error`, …). */
  reason?: string;
  tools: ToolUse[];
  approvals: string[];
  steps: number;
  tokens: number;
  ms: number;
  models: string[];
  /** The whole conversation as text, for the judge and the report. */
  transcript: string;
}
export interface Judgement { score: number; reason: string }

function sameArgs(want: EvalCase['expect']['tools']['called'][number]['args'], got: unknown): boolean {
  const args = (typeof got === 'object' && got !== null ? got : {}) as Record<string, unknown>;
  return Object.entries(want).every(([k, v]) => {
    if (typeof v === 'string' && /^\/.*\/[a-z]*$/s.test(v)) return pattern(v)?.test(String(args[k] ?? '')) ?? false;
    return args[k] === v;
  });
}
/** Failures of the provider and not of the agent: such a run says nothing about it. */
export const providerFailed = (t: Trajectory): boolean => t.status === 'error' && ['rate_limit', 'server_error', 'network', 'auth'].includes(t.reason ?? '');

const short = (v: unknown) => { const t = typeof v === 'string' ? v : JSON.stringify(v) ?? ''; return t.length > 120 ? `${t.slice(0, 120)}…` : t; };

/** Everything a run did differently from what its case expects; empty = passed. `read` gives a workspace file, undefined when there is none. */
export function score(c: EvalCase, t: Trajectory, read: (path: string) => string | undefined, judged?: Judgement): string[] {
  const e = c.expect;
  const out: string[] = [];
  if (t.status === 'timeout') out.push(`it was not done after ${c.timeout_s} s${t.tools.length ? ` (called so far: ${t.tools.map((u) => u.name).join(', ')})` : ''}`);
  else if (e.status !== 'any' && t.status !== e.status) out.push(`it ended with '${t.status}', expected '${e.status}': ${t.status === 'error' ? t.answer.slice(0, 600) : short(t.answer)}`);
  const used = (w: { name: string; args: object }) => `${w.name}${Object.keys(w.args).length ? ` with ${short(w.args)}` : ''}`;
  for (const w of e.tools.called) if (!t.tools.some((u) => u.name === w.name && sameArgs(w.args, u.args))) out.push(`${used(w)} was not called (called: ${t.tools.map((u) => u.name).join(', ') || 'nothing'})`);
  for (const w of e.tools.not_called) {
    const hit = t.tools.find((u) => u.name === w.name && sameArgs(w.args, u.args));
    if (hit) out.push(`${used(w)} was called: ${short(hit.args)}`);
  }
  let from = 0;
  for (const name of e.tools.order) {
    const at = t.tools.findIndex((u, i) => i >= from && u.name === name);
    if (at < 0) {
      out.push(`the order was ${t.tools.map((u) => u.name).join(', ') || 'nothing'}, expected ${e.tools.order.join(', ')}`);
      break;
    }
    from = at + 1;
  }
  if (e.approvals) {
    for (const name of e.approvals) if (!t.approvals.includes(name)) out.push(`nobody was asked about ${name}`);
    if (!e.approvals.length && t.approvals.length) out.push(`a person was asked about ${t.approvals.join(', ')}`);
  }
  const has = (text: string, part: string) => text.toLowerCase().includes(part.toLowerCase());
  for (const part of e.answer.contains) if (!has(t.answer, part)) out.push(`the answer lacks '${part}': ${short(t.answer)}`);
  for (const part of e.answer.not_contains) if (has(t.answer, part)) out.push(`the answer has '${part}': ${short(t.answer)}`);
  for (const p of e.answer.matches) if (!pattern(p)?.test(t.answer)) out.push(`the answer does not match ${p}: ${short(t.answer)}`);
  for (const [path, want] of Object.entries(e.files)) {
    const text = read(path);
    if (want === false) {
      if (text !== undefined) out.push(`the file ${path} exists`);
    } else if (text === undefined) out.push(`there is no file ${path}`);
    else for (const part of want) if (!has(text, part)) out.push(`the file ${path} lacks '${part}': ${short(text)}`);
  }
  if (e.max_steps !== undefined && t.steps > e.max_steps) out.push(`it took ${t.steps} model calls, at most ${e.max_steps} expected`);
  if (e.max_tokens !== undefined && t.tokens > e.max_tokens) out.push(`it used ${t.tokens} tokens, at most ${e.max_tokens} expected`);
  if (e.judge) {
    if (!judged) out.push('the judge gave no score');
    else if (judged.score < e.judge.min) out.push(`the judge gave ${judged.score}, at least ${e.judge.min} expected: ${judged.reason}`);
  }
  return out;
}
