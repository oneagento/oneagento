import { describe, expect, it } from 'vitest';
import { LlmError, toolCallsOf } from '@oneagento/contracts';
import type { Message } from '@oneagento/contracts';
import { FakeClock, FakeLlm, assistantMessage, toolMessage, userMessage } from '../src/index.ts';

/** Smallest possible agent loop: proves the harness can drive a multi-step conversation. */
async function stubLoop(llm: FakeLlm, history: Message[], tools: Record<string, (args: unknown) => string>): Promise<string> {
  for (let step = 0; step < 5; step++) {
    const result = await llm.generate({ model: { position: 'agent' }, messages: history });
    const parts = [
      ...(result.text ? [{ type: 'text' as const, text: result.text }] : []),
      ...result.toolCalls,
    ];
    const reply = assistantMessage(parts);
    history.push(reply);
    const calls = toolCallsOf(reply);
    if (calls.length === 0) return result.text;
    for (const call of calls) history.push(toolMessage(call.callId, call.name, tools[call.name]?.(call.args) ?? 'unknown tool'));
  }
  throw new Error('step limit');
}

describe('test harness (gate G0)', () => {
  it('runs a scripted tool-using conversation', async () => {
    const llm = new FakeLlm([
      { toolCalls: [{ name: 'get_current_time', args: {} }] },
      { text: 'It is noon.' },
    ]);
    const history = [userMessage('what time is it?')];
    const answer = await stubLoop(llm, history, { get_current_time: () => '12:00' });

    expect(answer).toBe('It is noon.');
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(llm.requests).toHaveLength(2);
    expect(llm.requests[1]?.messages.at(-1)?.role).toBe('tool');
    expect(llm.remaining).toBe(0);
  });

  it('streams text in chunks and reports usage', async () => {
    const llm = new FakeLlm([{ text: 'hello world', chunkSize: 4 }]);
    const stream = llm.stream({ model: { id: 'm' }, messages: [userMessage('hi')] });
    const pieces: string[] = [];
    for await (const c of stream) if (c.type === 'text_delta') pieces.push(c.text);
    expect(pieces).toEqual(['hell', 'o wo', 'rld']);
    expect((await stream.result).usage.outputTokens).toBe(3);
  });

  it('raises typed errors, flagging output already produced', async () => {
    const llm = new FakeLlm([{ error: 'rate_limit', retryAfterMs: 250 }, { error: 'server_error', afterText: 'partial' }]);
    const first = await llm.generate({ model: { id: 'm' }, messages: [] }).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(LlmError);
    expect((first as LlmError).retryAfterMs).toBe(250);
    expect((first as LlmError).producedOutput).toBe(false);
    const second = await llm.generate({ model: { id: 'm' }, messages: [] }).catch((e: unknown) => e);
    expect((second as LlmError).producedOutput).toBe(true);
  });

  it('honours cancellation', async () => {
    const controller = new AbortController();
    controller.abort();
    const llm = new FakeLlm([{ text: 'never' }]);
    const err = await llm.generate({ model: { id: 'm' }, messages: [], signal: controller.signal }).catch((e: unknown) => e);
    expect((err as LlmError).kind).toBe('cancelled');
  });

  it('fake clock wakes sleepers in order', async () => {
    const clock = new FakeClock(0);
    const woke: string[] = [];
    void clock.sleep(200).then(() => woke.push('b'));
    void clock.sleep(100).then(() => woke.push('a'));
    await clock.advance(150);
    expect(woke).toEqual(['a']);
    await clock.advance(100);
    expect(woke).toEqual(['a', 'b']);
    expect(clock.now()).toBe(250);
  });
});

describe('clocks and cancellation', () => {
  it('a sleep started with an already-aborted signal rejects at once', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(new FakeClock(0).sleep(1000, controller.signal)).rejects.toThrow('stop');
    const { systemClock } = await import('@oneagento/contracts');
    await expect(systemClock.sleep(60_000, controller.signal)).rejects.toThrow('stop');
  });
});
