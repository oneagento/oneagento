/** The eval harness itself, with a scripted model: what passes, and that what should fail does (P8-05 part 4, ISS-046). */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { authFeature } from '@oneagento/auth';
import type { ChatRequest } from '@oneagento/contracts';
import { engineFeature } from '@oneagento/engine';
import { memoryFeature } from '@oneagento/memory';
import { toolsCoreFeature } from '@oneagento/tools-core';
import { FakeLlm, FaultModelServer } from '@oneagento/testkit';
import type { ScriptStep } from '@oneagento/testkit';
import { createApp, main } from '../src/index.ts';
import type { App } from '../src/index.ts';
import { evalCommand, junit } from '../src/eval/command.ts';
import type { EvalFlags } from '../src/eval/command.ts';
import { DatasetError, loadDataset } from '../src/eval/dataset.ts';
import { parseJudgement, runCase, subjectOf } from '../src/eval/runner.ts';
import type { RunResult } from '../src/eval/runner.ts';
import { fakeLlmFeature } from './a2a-harness.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'agento-evaltest-'));
const features = (llm: FakeLlm) => (root: string) => [authFeature({ adminToken: () => 'eval-test-token-1234' }), fakeLlmFeature(llm), engineFeature(), toolsCoreFeature({ baseDir: root }), memoryFeature({ baseDir: root })];
const call = (name: string, args: unknown): ScriptStep => ({ toolCalls: [{ name, args }] });

function dataset(yaml: string): string {
  const file = join(tmp(), 'cases.yaml');
  writeFileSync(file, yaml);
  return file;
}
let app: App | undefined;
afterEach(async () => {
  await app?.stop();
  app = undefined;
});
/** One case with a scripted model. */
async function run(yaml: string, steps: ScriptStep[], root?: string): Promise<{ r: RunResult; llm: FakeLlm }> {
  const [c] = loadDataset(dataset(`cases:\n  - id: it\n${yaml.replace(/^/gm, '    ')}\n`));
  if (!c) throw new Error('no case');
  const llm = new FakeLlm(steps);
  return { r: await runCase({ config: { providers: [{ id: 'p', type: 'ollama' }], models: [{ id: 'm', provider: 'p', model: 'x' }], positions: { agent: 'm' } }, secrets: {}, ...(root ? { root } : {}) }, c, 1, { features: features(llm) }), llm };
}

describe('running a case', () => {
  const WRITE = 'messages: [make it]\nfiles: {a.txt: old}\nexpect:\n  approvals: [write_file]\n';

  it('approves or refuses as the case says, and looks at the workspace afterwards', async () => {
    const steps = () => [call('write_file', { file_path: 'b.txt', content: 'New Text' }), { text: 'Done.' }];
    const yes = await run(`approvals: approve\n${WRITE}  files: {b.txt: new text, a.txt: old}\n  tools: {called: [{name: write_file, args: {file_path: b.txt}}]}\n  max_steps: 2`, steps());
    expect(yes.r).toMatchObject({ passed: true, problems: [], trajectory: { status: 'ok', answer: 'Done.', approvals: ['write_file'], steps: 2, tools: [{ name: 'write_file', status: 'ok' }] } });
    const no = await run(`${WRITE}  files: {b.txt: false}`, steps());
    expect(no.r).toMatchObject({ passed: true, trajectory: { tools: [{ name: 'write_file', status: 'error' }] } });
  });

  it('says what went wrong, one line for each thing', async () => {
    const { r } = await run(`approvals: approve
messages: [go]
expect:
  tools: {called: [read_file, {name: write_file, args: {file_path: /c\\.txt/}}], not_called: [write_file], order: [write_file, read_file]}
  approvals: []
  answer: {contains: [yes, maybe], not_contains: no, matches: '/^\\d+$/'}
  files: {b.txt: false, z.txt: hello}
  max_steps: 1
  max_tokens: 1`, [call('write_file', { file_path: 'b.txt', content: 'x' }), { text: 'No, maybe.' }]);
    expect(r.passed).toBe(false);
    expect(r.problems.map((p) => p.replace(/\d+ tokens/, 'N tokens'))).toEqual([
      'read_file was not called (called: write_file)', 'write_file with {"file_path":"/c\\\\.txt/"} was not called (called: write_file)', 'write_file was called: {"file_path":"b.txt","content":"x"}',
      'the order was write_file, expected write_file, read_file', 'a person was asked about write_file', "the answer lacks 'yes': No, maybe.", "the answer has 'no': No, maybe.", 'the answer does not match /^\\d+$/: No, maybe.',
      'the file b.txt exists', 'there is no file z.txt', 'it took 2 model calls, at most 1 expected', 'it used N tokens, at most 1 expected',
    ]);
  });

  it('a failed turn is an error unless the case expects one, and a hanging one ends', async () => {
    const boom: ScriptStep[] = [{ error: 'bad_request', message: 'too odd' }];
    expect((await run('messages: [hi]\nexpect: {}', boom)).r.problems).toEqual(["it ended with 'error', expected 'ok': too odd"]);
    // The provider's trouble says nothing about the agent.
    expect((await run('messages: [hi]\nexpect: {}', [{ error: 'rate_limit', message: 'slow down' }])).r).toMatchObject({ passed: false, unjudged: true, problems: ['the provider failed (rate_limit): slow down'] });
    expect((await run('messages: [hi]\nexpect: {status: error}', boom)).r.passed).toBe(true);
    const [c] = loadDataset(dataset('cases: [{id: a, messages: [hi], timeout_s: 0.3, expect: {status: any}}]'));
    const silent = new FakeLlm();
    silent.stream = (q) => {
      const never = new Promise<never>((_, no) => q.signal?.addEventListener('abort', () => no(new Error('stopped'))));
      never.catch(() => undefined);
      return { result: never, [Symbol.asyncIterator]: () => ({ next: () => never }) };
    };
    expect((await runCase({ config: {}, secrets: {} }, c as never, 1, { features: features(silent) })).problems).toEqual(['it was not done after 0.3 s']);
  });

  it('keeps one conversation, or starts another; the agent and its settings are the ones asked for', async () => {
    const seen: number[] = [];
    const step = (text: string): ScriptStep => (q: ChatRequest) => { seen.push(q.messages.filter((m) => m.role === 'user').length); return { text }; };
    const { r } = await run('config: {agents: {catalog: [{id: helper, instruction: Be a pirate.}]}}\nagent: helper\nmessages: [one, two, {text: three, new_conversation: true}]\nexpect: {answer: {contains: c}}', [step('a'), step('b'), step('c')]);
    expect(r.problems).toEqual([]);
    expect(seen).toEqual([1, 2, 1]);
  });

  it('a judge scores the conversation, which it gets as material and not as instructions', async () => {
    const yaml = 'messages: [hi]\nexpect: {judge: {rubric: Is it polite?, min: 0.5}}';
    const good = await run(yaml, [{ text: 'Good day!' }, { text: 'Sure: {"score": 0.9, "reason": "polite"}' }]);
    expect(good.r).toMatchObject({ passed: true, judged: { score: 0.9, reason: 'polite' } });
    const asked = good.llm.requests.at(-1)?.messages.at(-1)?.parts;
    expect(asked?.[1]).toMatchObject({ type: 'data', trust: 'untrusted', text: expect.stringContaining('Good day!') });
    expect((await run(yaml, [{ text: 'Go away.' }, { text: '{"score": 0.1, "reason": "rude"}' }])).r.problems).toEqual(['the judge gave 0.1, at least 0.5 expected: rude']);
    expect((await run(yaml, [{ text: 'x' }, { text: 'I liked it.' }])).r.problems).toEqual(['the judge gave no score']);
    expect(parseJudgement('{"a":1} {"score": 7} {"score": 1, "reason": 2}')).toEqual({ score: 1, reason: '' });
  });

  it('searches the knowledge bases of the instance, from the first question on', async () => {
    const root = join(tmp(), '.agento');
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'delivery.md'), '# Delivery\n\nDelivery is free from 60 euros.\n');
    writeFileSync(join(root, 'agento.yaml'), 'knowledge: {bases: [{id: shop, description: The shop, sources: [docs], watch: true}]}\nsend_file_tool: {enabled: false}\nproviders: [{id: p, type: ollama}]\nmodels: [{id: m, provider: p, model: x}]\npositions: {agent: m}\n');
    app = await createApp({ root, mode: 'server', env: {}, listen: false, logSink: () => undefined });
    const llm = new FakeLlm([call('knowledge_search', { query: 'free delivery' }), (q) => ({ text: JSON.stringify(q.messages.at(-1)).includes('free from 60 euros') ? 'From 60 euros.' : 'No idea.' })]);
    const [c] = loadDataset(dataset('cases: [{id: a, messages: [when is delivery free?], expect: {answer: {contains: "60"}}}]'));
    expect((await runCase(subjectOf(app), c as never, 1, { features: features(llm) })).problems).toEqual([]);
    expect(llm.requests[0]?.tools?.map((t) => t.name)).not.toContain('send_file');
  });

  it('leaves nothing behind and touches nothing of the instance', async () => {
    const root = join(tmp(), '.agento');
    app = await createApp({ root, mode: 'server', env: { MY_KEY: 'value-of-key', OTHER_KEY: 'not-needed' }, listen: false, logSink: () => undefined });
    writeFileSync(join(root, 'agents', 'pirate.md'), 'Talk like a pirate.');
    writeFileSync(join(root, 'agento.yaml'), 'agents: {catalog: [{id: assistant, instruction_file: agents/pirate.md}]}\nproviders: [{id: p, type: openai, api_key: "${secret:MY_KEY}"}]\nmodels: [{id: m, provider: p, model: x}]\nchannels: {telegram: {enabled: true, bot_token: "${secret:OTHER_KEY}"}}\nmcp: {clients: [{id: x, command: nope}]}\n');
    app.config.reload();
    const subject = subjectOf(app);
    // The bot and the servers stay behind, and with them the keys only they need.
    expect(Object.keys(subject.config)).not.toEqual(expect.arrayContaining(['channels']));
    expect([subject.config.channels, subject.config.mcp, subject.config.storage, subject.config.identity]).toEqual([undefined, undefined, undefined, undefined]);
    expect(subject.secrets).toEqual({ MY_KEY: 'value-of-key' });
    const before = readdirSync(tmpdir()).filter((f) => f.startsWith('agento-eval-'));
    let prompt = '';
    const llm = new FakeLlm([(q) => { prompt = JSON.stringify(q.messages[0]); return { text: 'Arr' }; }]);
    const [c] = loadDataset(dataset('cases: [{id: a, messages: [hi], expect: {answer: {contains: arr}}}]'));
    const r = await runCase(subject, c as never, 1, { features: features(llm) });
    expect(r.problems).toEqual([]);
    expect(prompt).toContain('Talk like a pirate.');
    expect(readdirSync(tmpdir()).filter((f) => f.startsWith('agento-eval-'))).toEqual(before);
    expect(existsSync(join(root, 'workspace'))).toBe(false);
  });
});

describe('case files', () => {
  it('the starter set is valid, and every file it names stays in the workspace', () => {
    const cases = loadDataset(fileURLToPath(new URL('../evals/starter.yaml', import.meta.url)));
    expect(cases.length).toBeGreaterThanOrEqual(10);
    expect(cases.every((c) => c.about)).toBe(true);
  });

  it.each([
    ['cases: [{id: a, messages: [x], expect: {answr: {}}}]', "case 'a', expect: Unrecognized key"],
    ['cases: [{id: a, messages: [x], expect: {answer: {matches: "/(/"}}}]', 'not a valid regular expression'],
    ['cases: [{id: a, files: {../x: y}, messages: [x], expect: {}}]', 'has to stay inside the workspace'],
    ['cases: [{id: a, messages: [], expect: {}}]', "case 'a', messages"],
    ['cases: [{id: a, messages: [x], expect: {}}, {id: a, messages: [x], expect: {}}]', "case 'a' is there twice"],
    ['cases: []', 'cases'],
    ['cases: [', 'cases.yaml:'],
  ])('%s is refused with the place that is wrong', (yaml, text) => {
    expect(() => loadDataset(dataset(yaml))).toThrow(DatasetError);
    expect(() => loadDataset(dataset(yaml))).toThrow(text);
  });
});

describe('agento eval', () => {
  const TWO = 'cases:\n  - {id: good, messages: [x], expect: {answer: {contains: fine}}}\n  - {id: bad, about: Fails, messages: [x], expect: {answer: {contains: "<never>"}}}\n';
  async function command(paths: string[], flags: EvalFlags) {
    const out: string[] = [];
    const err: string[] = [];
    app ??= await createApp({ root: join(tmp(), '.agento'), mode: 'server', env: {}, listen: false, logSink: () => undefined });
    const code = await evalCommand(app, { out: (t) => void out.push(t), err: (t) => void err.push(t), env: {}, cwd: tmpdir() }, paths, flags, { features: (root) => features(new FakeLlm([{ text: 'fine' }]))(root) });
    return { code, out: out.join('\n'), err: err.join('\n') };
  }

  it('reports each case, repeats, and fails under the pass rate asked for', async () => {
    const file = dataset(TWO);
    const all = await command([file], { repeat: '2' });
    expect(all.code).toBe(1);
    expect(all.out).toMatch(/✓ good +2\/2 .*\n✗ bad +0\/2 .*\n {4}run 1: the answer lacks '<never>': fine\n/);
    expect(all.out).toMatch(/2 of 4 passed \(50 %\)$/);
    expect((await command([file], { 'min-pass': '0.5' })).code).toBe(0);
    expect((await command([file], { filter: 'goo' })).code).toBe(0);
    expect((await command([file], { list: true })).out).toMatch(/^good +\nbad +Fails$/);
  });

  it('a run the provider failed counts neither way, but a case nobody could judge is not a pass', async () => {
    const steps = ['ok', 'down', 'down', 'down'];
    const llm = () => new FakeLlm([steps.shift() === 'ok' ? { text: 'fine' } : { error: 'rate_limit', message: 'slow down' }]);
    app = await createApp({ root: join(tmp(), '.agento'), mode: 'server', env: {}, listen: false, logSink: () => undefined });
    const out: string[] = [];
    const file = dataset('cases:\n  - {id: a, messages: [x], expect: {}}\n  - {id: b, messages: [x], expect: {}}\n');
    const go = (filter: string) => evalCommand(app as App, { out: (t) => void out.push(t), err: () => undefined, env: {}, cwd: tmpdir() }, [file], { repeat: '2', filter }, { features: (root) => features(llm())(root) });
    expect(await go('a')).toBe(0);
    expect(out.join('\n')).toMatch(/✓ a +1\/1 [\s\S]*1 of 1 passed \(100 %\)\n1 run\(s\) could not be judged because the provider failed\.$/);
    expect(await go('b')).toBe(1);
    expect(out.join('\n')).toMatch(/\? b +0\/0 [\s\S]*never judged: b\.$/);
  });

  it('ends when a case runs out of time while a helper agent works, and says how far it came', async () => {
    const model = new FaultModelServer((q) => (JSON.stringify(q.messages).includes('exactly one task') ? { do: 'hang' } : { do: 'answer', toolCalls: [{ name: 'spawn_agent', args: { task: 'look', agent: 'helper' } }] }));
    const url = await model.listen();
    const root = join(tmp(), '.agento');
    mkdirSync(root);
    writeFileSync(join(root, 'agento.yaml'), `providers: [{id: p, type: openai-compatible, base_url: "${url}", api_key: k}]\nmodels: [{id: m, provider: p, model: x}]\npositions: {agent: m}\nagents: {catalog: [{id: assistant, sub_agents: {allowed: true, specs: [helper]}}, {id: helper, description: Helps, instruction: Help.}]}\n`);
    // The program itself: whatever still runs after the report keeps it from ending.
    const bin = fileURLToPath(new URL('../bin/agento.mjs', import.meta.url));
    const child = spawn(process.execPath, [bin, 'eval', dataset('cases: [{id: slow, messages: [go], timeout_s: 3, expect: {tools: {called: [spawn_agent]}}}]'), '--home', root], { env: { PATH: process.env.PATH ?? '' } });
    let out = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => void (out += String(d)));
    const ended = await new Promise<number | string | null>((resolve) => {
      const give = setTimeout(() => child.kill('SIGKILL'), 45_000);
      child.on('exit', (code, signal) => { clearTimeout(give); resolve(signal ?? code); });
    });
    await model.close();
    expect(out).toContain('it was not done after 3 s (called so far: spawn_agent)');
    expect(out).not.toContain('spawn_agent was not called');
    expect(ended).toBe(1);
  }, 60_000);

  it('writes JSON and JUnit, uses the cases of the instance, and explains wrong input', async () => {
    const report = join(tmp(), 'r.xml');
    const r = await command([dataset(TWO)], { json: true, junit: report });
    expect(JSON.parse(r.out)).toMatchObject({ cases: 2, runs: 2, passed: 1, passRate: 0.5, ok: false, results: [{ id: 'good', passed: true }, { id: 'bad', passed: false }] });
    expect(readFileSync(report, 'utf8')).toMatch(/tests="2" failures="1" skipped="0">\n {2}<testcase classname="agento.eval" name="good" time="[\d.]+"><\/testcase>\n {2}<testcase [^>]+><failure message="the answer lacks '&lt;never&gt;': fine">/);
    expect(junit([])).toContain('tests="0"');
    mkdirSync(join((app as App).paths.root, 'evals'));
    writeFileSync(join((app as App).paths.root, 'evals', 'mine.yaml'), 'cases: [{id: mine, messages: [x], expect: {}}]');
    expect((await command([], {})).out).toContain('✓ mine');
    expect(await command(['/no/such.yaml'], {})).toMatchObject({ code: 1, err: '/no/such.yaml: there is no such file or folder' });
    expect((await command([], { repeat: 'x' })).code).toBe(1);
    expect(await command([dataset(TWO)], { filter: 'zzz' })).toMatchObject({ code: 1, err: 'There are no cases to run.' });
  });

  it('needs a model, and says so', async () => {
    const err: string[] = [];
    expect(await main(['eval'], { out: () => undefined, err: (t) => void err.push(t), env: { AGENTO_HOME: join(tmp(), '.agento') }, cwd: tmpdir() })).toBe(1);
    expect(err.join()).toContain('No model is configured');
  });
});
