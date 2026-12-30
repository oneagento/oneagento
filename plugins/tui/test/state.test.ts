import { describe, expect, it } from 'vitest';
import type { EngineEvent, EventPayload, EventType } from '@oneagento/contracts';
import { applyEvent, clip, emptyStatus, menuFor, preview, replay } from '../src/index.ts';
import type { ChatState } from '../src/index.ts';

let seq = 0;
const ev = <T extends EventType>(type: T, payload: EventPayload<T>, sessionId = 's1'): EngineEvent => ({ v: 1, id: `e${++seq}`, seq, sessionId, ts: 0, type, payload }) as unknown as EngineEvent;
const run = (events: EngineEvent[], start: ChatState = { items: [], status: emptyStatus() }) => events.reduce(applyEvent, start);
const usage = { inputTokens: 10, outputTokens: 5 };

describe('rendering engine events (CLI-206, CH-070)', () => {
  it('streams an answer once, and shows the final text only when nothing streamed', () => {
    const streamed = run([ev('turn.started', { trigger: 'user', trust: 'trusted' }), ev('text.delta', { messageId: 'm', text: 'Hel' }), ev('text.delta', { messageId: 'm', text: 'lo' }), ev('turn.completed', { messageId: 'm', text: 'Hello', usage, steps: 1, ledger: [], suspended: false })]);
    expect(streamed.items).toEqual([{ k: 'assistant', text: 'Hello' }]);
    expect(streamed.status).toMatchObject({ running: false, turns: 1 });
    const whole = run([ev('turn.completed', { messageId: 'm', text: 'All at once', usage, steps: 1, ledger: [], suspended: false })]);
    expect(whole.items).toEqual([{ k: 'assistant', text: 'All at once' }]);
  });

  it('shows tool calls with Python\'s preview, results clipped, and files', () => {
    const s = run([
      ev('tool.call', { callId: 'c', name: 'spawn', args: { instruction: 'count the r', other: 1 } }),
      ev('tool.call', { callId: 'd', name: 'read_file', args: { path: 'a.txt' } }),
      ev('tool.result', { callId: 'd', name: 'read_file', status: 'ok', content: [{ type: 'text', text: Array.from({ length: 40 }, (_v, i) => `line ${i}`).join('\n') }, { type: 'media', mediaId: 'med_1', mime: 'image/png', kind: 'image', filename: 'chart.png', size: 12 }] }),
      ev('tool.result', { callId: 'e', name: 'deploy', status: 'error', content: [{ type: 'text', text: 'refused' }] }),
    ]);
    expect(s.items[0]).toEqual({ k: 'tool_call', name: 'spawn', preview: 'count the r' });
    expect(s.items[1]).toEqual({ k: 'tool_call', name: 'read_file', preview: '{"path":"a.txt"}' });
    expect(s.items[2]).toMatchObject({ k: 'tool_result', ok: true, files: ['🖼 Image: chart.png (image/png, 12 bytes)'] });
    expect((s.items[2] as { text: string }).text.endsWith('… (10 more lines)')).toBe(true);
    expect(s.items[3]).toMatchObject({ k: 'tool_result', ok: false, text: 'refused' });
  });

  it('asks for approvals, counts tokens per model, and reports compaction, errors and model switches', () => {
    const s = run([
      ev('model.call', { model: 'main', roles: [], contentChars: 1, tools: 0, durationMs: 1, usage }),
      ev('model.call', { model: 'main', roles: [], contentChars: 1, tools: 0, durationMs: 1, usage }),
      ev('model.call', { model: 'fast', roles: [], contentChars: 1, tools: 0, durationMs: 1, usage: { inputTokens: 1, outputTokens: 1 } }),
      ev('approval.requested', { approvalId: 'ap_1', callId: 'c', tool: 'deploy', preview: { target: 'prod' } }),
      ev('compaction.completed', { trigger: 'auto', tokensBefore: 9000.4, tokensAfter: 1200, summaryMessageId: 'x' }),
      ev('compaction.skipped', { reason: 'too short', trigger: 'auto' }),
      ev('compaction.skipped', { reason: 'too short', trigger: 'manual' }),
      ev('turn.failed', { kind: 'rate_limit', message: 'slow down', transient: true, attempts: 3 }),
      ev('session.model_changed', { modelId: 'fast' }),
    ]);
    expect(s.status.usage).toEqual({ main: { in: 20, out: 10 }, fast: { in: 1, out: 1 } });
    expect(s.status.tokens).toBe(32);
    expect(s.status.modelOverride).toBe('fast');
    expect(s.items).toEqual([
      { k: 'approval', id: 'ap_1', tool: 'deploy', preview: '{"target":"prod"}' },
      { k: 'system', text: '[context compacted ~9000 → ~1200 tokens (auto)]' },
      { k: 'system', text: '[context compaction skipped: too short]' },
      { k: 'error', text: 'slow down' },
      { k: 'info', tone: 'ok', text: '✓ This conversation now uses model fast.' },
    ]);
  });

  it('replays stored people and agent messages only', () => {
    const m = (role: string, text: string) => ({ id: text, sessionId: 's', seq: 0, role, parts: [{ type: 'text', text }], createdAt: 0 });
    expect(replay([m('system_prompt', 'sys'), m('user', 'hi'), m('tool', 'x'), m('assistant', 'hello')] as never)).toEqual([{ k: 'user', text: 'hi' }, { k: 'assistant', text: 'hello' }]);
  });

  it('previews and clips', () => {
    expect(preview('x'.repeat(400))).toHaveLength(301);
    expect(clip('a'.repeat(1300))).toHaveLength(1201);
  });
});

describe('the slash menu (CLI-204)', () => {
  it('says which account a step needs, instead of asking for a yes that would not help', () => {
    const st = run([ev('approval.requested', { approvalId: 'ap_9', callId: 'c', tool: 'list_events', preview: {}, own: true, connect: { service: 'calendar', title: 'Google Calendar' } })]);
    expect(st.items.at(-1)).toMatchObject({ k: 'approval', id: 'ap_9', connect: 'Google Calendar' });
  });

  it('lists commands by prefix while the input is /word, and approvals for /approve <prefix>', () => {
    expect(menuFor('/mo').map((m) => m.label.split(' ')[0])).toEqual(['/model', '/models']);
    expect(menuFor('/model x')).toEqual([]);
    expect(menuFor('hello')).toEqual([]);
    expect(menuFor('/mod')[0]).toMatchObject({ fill: '/model ' });
    expect(menuFor('/help')[0]).toMatchObject({ run: '/help' });
    expect(menuFor('/zz')).toEqual([]);
    expect(menuFor('/approve ap_1', [{ approvalId: 'ap_12', tool: 'deploy' }, { approvalId: 'ap_2', tool: 'x' }])).toEqual([{ label: 'ap_12 · deploy', fill: '/approve ap_12 ' }]);
  });
});
