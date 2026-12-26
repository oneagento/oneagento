import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { App } from '../app.ts';
import { EXIT, usage } from '../cli-io.ts';
import type { Io } from '../cli-io.ts';
import { DatasetError, loadDataset } from './dataset.ts';
import type { EvalCase } from './dataset.ts';
import { runCase, subjectOf } from './runner.ts';
import type { RunOptions, RunResult } from './runner.ts';

/** The cases that come with OneAgento. */
const STARTER = fileURLToPath(new URL('../../evals', import.meta.url));

export interface EvalFlags { model?: string; filter?: string; repeat?: string; 'min-pass'?: string; junit?: string; json?: boolean; list?: boolean }

const yamlIn = (dir: string) => readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => join(dir, f));

/** `agento eval [file or folder …]`: does the agent do what the cases expect? */
export async function evalCommand(app: App, io: Io, paths: string[], flags: EvalFlags, opts: Pick<RunOptions, 'features'> = {}): Promise<number> {
  const repeat = Number(flags.repeat ?? 1);
  const least = Number(flags['min-pass'] ?? 1);
  if (!Number.isInteger(repeat) || repeat < 1 || !(least >= 0 && least <= 1)) return usage(io, 'eval [file or folder …] [--model ID] [--filter TEXT] [--repeat N] [--min-pass 0..1] [--junit FILE] [--json] [--list]');
  const own = join(app.paths.root, 'evals');
  const from = paths.length ? paths.map((p) => resolve(io.cwd, p)) : [existsSync(own) && yamlIn(own).length ? own : STARTER];
  let cases: EvalCase[];
  try {
    const files = from.flatMap((p) => {
      if (!existsSync(p)) throw new DatasetError(`${p}: there is no such file or folder`);
      return statSync(p).isDirectory() ? yamlIn(p) : [p];
    });
    cases = files.flatMap(loadDataset).filter((c) => !flags.filter || c.id.includes(flags.filter));
  } catch (err) {
    if (!(err instanceof DatasetError)) throw err;
    io.err(err.message);
    return EXIT.usage;
  }
  if (!cases.length) {
    io.err('There are no cases to run.');
    return EXIT.usage;
  }
  if (flags.list) {
    for (const c of cases) io.out(`${c.id.padEnd(28)} ${c.about ?? ''}`);
    return EXIT.ok;
  }
  const models = app.config.get<{ id: string; model?: string }[] | undefined>('models') ?? [];
  const model = flags.model ?? app.config.get<Record<string, string> | undefined>('positions')?.agent ?? models[0]?.id;
  if (!opts.features && (!model || !models.some((m) => m.id === model))) {
    io.err(model ? `No model '${model}' is configured; models: ${models.map((m) => m.id).join(', ') || 'none'}.` : 'No model is configured. Add one under providers: and models: first.');
    return EXIT.usage;
  }
  const total = cases.length * repeat;
  if (!flags.json) io.out(`${cases.length} case(s)${repeat > 1 ? `, ${repeat} times each` : ''}, from ${from.map((p) => (p === STARTER ? 'the starter set' : basename(p))).join(', ')}, model ${model ?? '(scripted)'}`);
  const subject = subjectOf(app);
  const results: RunResult[] = [];
  for (const c of cases) {
    const runs: RunResult[] = [];
    // One after the other: free and small models limit how fast they may be asked.
    for (let run = 1; run <= repeat; run++) runs.push(await runCase(subject, c, run, { ...opts, ...(flags.model ? { model: flags.model } : {}) }));
    results.push(...runs);
    if (!flags.json) {
      const good = runs.filter((r) => r.passed).length;
      const judged = runs.filter((r) => !r.unjudged).length;
      const mean = (f: (r: RunResult) => number) => Math.round(runs.reduce((n, r) => n + f(r), 0) / runs.length);
      io.out(`${!judged ? '?' : good === judged ? '✓' : good ? '~' : '✗'} ${c.id.padEnd(28)} ${repeat > 1 ? `${good}/${judged}  ` : ''}${(mean((r) => r.trajectory.ms) / 1000).toFixed(1)} s, ${mean((r) => r.trajectory.tokens)} tokens, ${mean((r) => r.trajectory.steps)} model calls`);
      for (const r of runs) for (const p of r.problems) io.out(`    ${repeat > 1 ? `run ${r.run}: ` : ''}${p}`);
    }
  }
  const passed = results.filter((r) => r.passed).length;
  const judged = results.filter((r) => !r.unjudged).length;
  const rate = judged ? passed / judged : 0;
  // A case nobody could judge is an open question, not a pass.
  const open = cases.filter((c) => !results.some((r) => r.id === c.id && !r.unjudged)).map((c) => c.id);
  const ok = rate >= least && !open.length;
  if (flags.junit) writeFileSync(resolve(io.cwd, flags.junit), junit(results));
  if (flags.json) io.out(JSON.stringify({ model: model ?? null, cases: cases.length, runs: total, judged, passed, passRate: rate, open, minPass: least, ok, results }, null, 2));
  else {
    io.out(`${passed} of ${judged} passed (${Math.round(rate * 100)} %)${least < 1 ? `, ${Math.round(least * 100)} % needed` : ''}`);
    if (judged < total) io.out(`${total - judged} run(s) could not be judged because the provider failed${open.length ? `; never judged: ${open.join(', ')}` : ''}.`);
  }
  return ok ? EXIT.ok : EXIT.usage;
}

const xml = (t: string) => t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'); // eslint-disable-line no-control-regex

/** JUnit XML, which CI systems show as test results. */
export function junit(results: RunResult[]): string {
  const cases = results.map((r) => `  <testcase classname="agento.eval" name="${xml(r.id)}${r.run > 1 ? ` (run ${r.run})` : ''}" time="${(r.trajectory.ms / 1000).toFixed(3)}">${r.passed ? '' : r.unjudged ? `<skipped message="${xml(r.problems[0] ?? '')}"/>` : `<failure message="${xml(r.problems[0] ?? 'failed')}">${xml([...r.problems, '', r.trajectory.transcript].join('\n'))}</failure>`}</testcase>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="agento eval" tests="${results.length}" failures="${results.filter((r) => !r.passed && !r.unjudged).length}" skipped="${results.filter((r) => r.unjudged).length}">\n${cases.join('\n')}\n</testsuite>\n`;
}
