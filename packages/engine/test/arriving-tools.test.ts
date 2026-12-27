import { describe, expect, it } from 'vitest';
import { FakeClock } from '@oneagento/testkit';
import { ToolRegistry } from '../src/index.ts';

const pending = () => {
  let done!: () => void;
  let fail!: (e: Error) => void;
  const promise = new Promise<void>((resolve, reject) => { done = resolve; fail = reject; });
  return { promise, done, fail };
};
/** Whether a promise has settled once everything already due has run. */
const isDone = async (p: Promise<unknown>) => {
  let done = false;
  void p.then(() => (done = true));
  await new Promise((r) => setImmediate(r));
  return done;
};

describe('tools that are still arriving', () => {
  it('a turn waits until they are there', async () => {
    const clock = new FakeClock(0);
    const tools = new ToolRegistry();
    const a = pending();
    tools.expect(a.promise, 10_000);
    const wait = tools.settled(clock);
    expect(await isDone(wait)).toBe(false);
    a.done();
    expect(await isDone(wait)).toBe(true);
    expect(await isDone(tools.settled(clock))).toBe(true);
  });

  it('waits no longer than the limit, counted from the start and not from the message', async () => {
    const clock = new FakeClock(0);
    const tools = new ToolRegistry();
    tools.expect(pending().promise, 10_000);
    await clock.advance(9000);
    const wait = tools.settled(clock);
    expect(await isDone(wait)).toBe(false);
    await clock.advance(1000);
    expect(await isDone(wait)).toBe(true);
    // From then on nobody waits for it.
    expect(await isDone(tools.settled(clock))).toBe(true);
  });

  it('ends when the turn is cancelled, or when the tools fail to arrive', async () => {
    const clock = new FakeClock(0);
    const tools = new ToolRegistry();
    const a = pending();
    tools.expect(a.promise, 10_000);
    const cancel = new AbortController();
    const cancelled = tools.settled(clock, cancel.signal);
    const waiting = tools.settled(clock);
    cancel.abort();
    expect(await isDone(cancelled)).toBe(true);
    expect(await isDone(waiting)).toBe(false);
    a.fail(new Error('no such program'));
    expect(await isDone(waiting)).toBe(true);
  });
});
