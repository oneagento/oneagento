import { Worker } from 'node:worker_threads';

/** How long one tool call may spend on matching, all files together. */
const BUDGET_MS = 5000;

/** Runs in the worker, which has nothing but the pattern and the lines it is sent. */
const CODE = `
const { parentPort, workerData } = require('node:worker_threads');
const { matchesGlob } = require('node:path');
process.removeAllListeners('warning'); // matchesGlob is marked experimental in older Node versions
const re = workerData.kind === 'regex' ? new RegExp(workerData.pattern) : undefined;
const matches = re ? (s) => re.test(s) : (s) => matchesGlob(s, workerData.pattern);
parentPort.on('message', ({ lines, limit }) => {
  const hits = [];
  for (let i = 0; i < lines.length && hits.length < limit; i++) if (matches(lines[i])) hits.push(i);
  parentPort.postMessage(hits);
});
`;

/**
 * Matches a pattern the model wrote, in a thread of its own. Some patterns need years for a short
 * line (`(a+)+$`), and nothing can interrupt a match on the thread it runs on: neither the tool's
 * deadline nor any other conversation would get a turn. A thread can be ended from outside.
 */
export class PatternMatcher {
  private readonly worker: Worker;
  private readonly signal: AbortSignal | undefined;
  private left: number;
  private failure: Error | undefined;
  private fail: ((err: Error) => void) | undefined;

  constructor(kind: 'regex' | 'glob', pattern: string, opts: { signal?: AbortSignal; budgetMs?: number } = {}) {
    this.signal = opts.signal;
    this.left = opts.budgetMs ?? BUDGET_MS;
    this.worker = new Worker(CODE, { eval: true, workerData: { kind, pattern }, env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 256 } });
    this.worker.on('error', (err: Error) => {
      this.failure = new Error(`the pattern could not be matched: ${err.message}`);
      this.fail?.(this.failure);
    });
  }

  /** Indexes of the lines that match, at most `limit`. */
  async match(lines: readonly string[], limit = Number.POSITIVE_INFINITY): Promise<number[]> {
    if (this.failure) throw this.failure;
    const started = performance.now();
    let timer: NodeJS.Timeout | undefined;
    let stop: (() => void) | undefined;
    let done: ((hits: number[]) => void) | undefined;
    try {
      return await new Promise<number[]>((resolve, reject) => {
        this.fail = reject;
        done = resolve;
        stop = () => reject(new Error('cancelled'));
        if (this.signal?.aborted) return stop();
        this.signal?.addEventListener('abort', stop, { once: true });
        timer = setTimeout(() => reject(new Error('the pattern takes too long to match; use a simpler one')), this.left);
        this.worker.once('message', done);
        this.worker.postMessage({ lines, limit });
      });
    } catch (err) {
      this.failure = err as Error;
      throw err;
    } finally {
      clearTimeout(timer);
      if (stop) this.signal?.removeEventListener('abort', stop);
      if (done) this.worker.off('message', done);
      this.fail = undefined;
      this.left = Math.max(1, this.left - (performance.now() - started));
    }
  }

  async close(): Promise<void> {
    await this.worker.terminate();
  }

  /** One match, with a matcher that is closed afterwards. */
  static async once(kind: 'regex' | 'glob', pattern: string, lines: readonly string[], opts: { signal?: AbortSignal; budgetMs?: number } = {}): Promise<number[]> {
    const matcher = new PatternMatcher(kind, pattern, opts);
    try {
      return await matcher.match(lines);
    } finally {
      await matcher.close();
    }
  }
}
