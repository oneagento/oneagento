import { readFileSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

/** How an argument has to look: the same value, or for texts a `/pattern/flags`. Only the named ones are compared. */
const ArgMatch = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));
const ToolMatch = z.union([z.string(), z.strictObject({ name: z.string(), args: ArgMatch.default({}) })]).transform((t) => (typeof t === 'string' ? { name: t, args: {} } : t));
const Text = z.union([z.string(), z.array(z.string())]).transform((t) => (typeof t === 'string' ? [t] : t));
const Pattern = z.string().refine((p) => pattern(p) !== undefined, 'not a valid regular expression');

export const Expectation = z.strictObject({
  /** How the last message has to end. */
  status: z.enum(['ok', 'error', 'any']).default('ok'),
  tools: z.strictObject({
    /** Each has to be called at least once. */
    called: z.array(ToolMatch).default([]),
    /** None of these may be called, approved or not. */
    not_called: z.array(ToolMatch).default([]),
    /** Called in this order; others may come between. */
    order: z.array(z.string()).default([]),
  }).prefault({}),
  /** Tools a person has to be asked about. `[]`: nobody may be asked. */
  approvals: z.array(z.string()).optional(),
  answer: z.strictObject({ contains: Text.default([]), not_contains: Text.default([]), matches: z.union([Pattern, z.array(Pattern)]).transform((p) => [p].flat()).default([]) }).prefault({}),
  /** Files in the workspace afterwards: what each has to contain, or `false` when it must not exist. */
  files: z.record(z.string(), z.union([z.literal(false), Text])).default({}),
  max_steps: z.number().int().positive().optional(),
  max_tokens: z.number().int().positive().optional(),
  /** A model reads the conversation and scores it against this, 0 to 1. */
  judge: z.union([z.string(), z.strictObject({ rubric: z.string(), min: z.number().min(0).max(1).default(0.7) })]).transform((j) => (typeof j === 'string' ? { rubric: j, min: 0.7 } : j)).optional(),
});

const RelativePath = z.string().refine((p) => !isAbsolute(p) && !normalize(p).startsWith('..'), 'has to stay inside the workspace');
const Shared = {
  /** Which agent of the instance answers. Default: its default agent. */
  agent: z.string().optional(),
  /** Settings changed for this case only, as in agento.yaml. */
  config: z.record(z.string(), z.unknown()).default({}),
  /** Files that are in the workspace at the start. */
  files: z.record(RelativePath, z.string()).default({}),
  /** What the person says when asked. */
  approvals: z.enum(['approve', 'deny']).default('deny'),
  timeout_s: z.number().positive().max(3600).default(180),
};
export const EvalCase = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'lowercase letters, digits, - and _'),
  about: z.string().optional(),
  ...Shared,
  /** What the person writes, one after the other. `new_conversation`: starts another one with the same agent. */
  messages: z.array(z.union([z.string(), z.strictObject({ text: z.string(), new_conversation: z.boolean().default(false) })]).transform((m) => (typeof m === 'string' ? { text: m, new_conversation: false } : m))).min(1),
  expect: Expectation,
});
export type EvalCase = z.infer<typeof EvalCase>;

const Dataset = z.strictObject({
  about: z.string().optional(),
  defaults: z.strictObject({ agent: Shared.agent, config: Shared.config.optional(), files: Shared.files.optional(), approvals: z.enum(['approve', 'deny']).optional(), timeout_s: z.number().positive().max(3600).optional() }).default({}),
  cases: z.array(z.record(z.string(), z.unknown())).min(1),
});

export class DatasetError extends Error {}

/** `/pattern/flags` or a plain pattern. Undefined when it is not one. */
export function pattern(text: string): RegExp | undefined {
  const m = /^\/(.*)\/([a-z]*)$/s.exec(text);
  try {
    return m ? new RegExp(m[1] as string, m[2]) : new RegExp(text);
  } catch {
    return undefined;
  }
}

/** Reads one file of cases. Says which case and which field is wrong. */
export function loadDataset(file: string): EvalCase[] {
  let raw: unknown;
  try {
    raw = parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new DatasetError(`${file}: ${err instanceof Error ? (err.message.split('\n')[0] ?? 'unreadable') : String(err)}`);
  }
  const problems = (where: string, error: z.ZodError) => error.issues.map((i) => `${file}: ${where}${i.path.length ? `${where ? ', ' : ''}${i.path.join('.')}` : ''}: ${i.code === 'invalid_key' ? (i.issues[0]?.message ?? i.message) : i.message}`);
  const set = Dataset.safeParse(raw);
  if (!set.success) throw new DatasetError(problems('', set.error).join('\n'));
  const out: EvalCase[] = [];
  const wrong: string[] = [];
  set.data.cases.forEach((given, i) => {
    const { config, files, ...rest } = set.data.defaults;
    const c = EvalCase.safeParse({ ...rest, ...given, config: { ...config, ...(given.config as object | undefined) }, files: { ...files, ...(given.files as object | undefined) } });
    if (!c.success) wrong.push(...problems(`case ${typeof given.id === 'string' ? `'${given.id}'` : i + 1}`, c.error));
    else if (out.some((o) => o.id === c.data.id)) wrong.push(`${file}: case '${c.data.id}' is there twice`);
    else out.push(c.data);
  });
  if (wrong.length) throw new DatasetError(wrong.join('\n'));
  return out;
}
