import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { Message } from '@oneagento/contracts';
import { convertMessages, isoToMs, pythonKeptStart, splitTurnContext } from '../src/index.ts';
import type { PyArtifact, PyMessageRow, StoreFile } from '../src/index.ts';

// Real LangChain 1.5.6 envelopes, made by fixtures/make-envelopes.py with Python AgentO's venv.
const ENV = JSON.parse(readFileSync(new URL('./fixtures/envelopes.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const lc = (k: string) => JSON.stringify(ENV[k]);

let n = 0;
const row = (role: string, over: Partial<PyMessageRow> = {}): PyMessageRow => ({
  id: ++n, msg_id: `py-${n}`, session_id: 's1', role, content: '', metadata_json: '{}', created_at: '2026-11-17T02:43:52.272927+00:00', turn_id: 't1', lc_json: null, ...over,
});
const stored: PyArtifact[] = [];
const storeFile: StoreFile = (f) => {
  stored.push(f);
  return Promise.resolve({ type: 'media', mediaId: `med-${stored.length}`, mime: f.mime, kind: 'image', filename: f.filename, size: f.data.length });
};
/** Each converted message must be a valid Node message. */
const valid = (m: { role: string; parts: unknown; meta: unknown; createdAt: number; id: string }, i: number) => Message.parse({ ...m, sessionId: 's1', seq: i + 1 });

describe('Python lc_json → Node messages (P8-01, ADR 0028)', () => {
  // Row ids and media ids count from 1 in every test, whatever order the tests run in (ISS-091).
  beforeEach(() => {
    n = 0;
    stored.length = 0;
  });

  it('reads Python timestamps: aware, naive (UTC), the scheduler Z form, a space separator', () => {
    expect(isoToMs('2026-11-17T02:43:52.272927+00:00')).toBe(Date.UTC(2026, 10, 17, 2, 43, 52, 272));
    expect(isoToMs('2026-11-17T02:43:52')).toBe(Date.UTC(2026, 10, 17, 2, 43, 52));
    expect(isoToMs('2026-11-17T02:43:52Z')).toBe(Date.UTC(2026, 10, 17, 2, 43, 52));
    expect(isoToMs('2026-11-17 04:43:52+02:00')).toBe(Date.UTC(2026, 10, 17, 2, 43, 52));
    expect(isoToMs('not a time', 7)).toBe(7);
  });

  it('splits the turn context off a human message', () => {
    expect(splitTurnContext('<turn_context>\ntime: x\n</turn_context>\n\nhello')).toEqual({ turnContext: '<turn_context>\ntime: x\n</turn_context>', text: 'hello' });
    expect(splitTurnContext('plain')).toEqual({ text: 'plain' });
  });

  it('a whole turn: human, a reply calling a tool (and its text-only twin row), the result, the answer', async () => {
    const rows = [
      row('human', { content: 'hello', lc_json: lc('human') }),
      row('tool_call', { content: JSON.stringify(ENV.tool_call_content), lc_json: lc('tool_call') }),
      // Python wrote the same reply's text again, without lc_json, with Python repr in `content`.
      row('ai', { content: "Let me check.\n{'type': 'tool_use', 'id': 'toolu_1'}" }),
      row('tool_result', { content: 'file contents', lc_json: lc('tool') }),
      row('ai', { content: 'Hi there', lc_json: lc('ai') }),
    ];
    const { messages, skipped } = await convertMessages(rows, storeFile);
    expect(skipped).toBe(1);
    messages.forEach(valid);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(messages[0]).toMatchObject({ id: 'py-1', turnId: 't1', parts: [{ type: 'text', text: 'hello' }], author: { kind: 'human' }, meta: { turnContext: '<turn_context>\ntime: 2026-12-18 09:30 UTC\nchannel: web\n</turn_context>' } });
    expect(messages[1]).toMatchObject({
      parts: [{ type: 'text', text: 'Let me check.' }, { type: 'tool_call', callId: 'toolu_1', name: 'read_file', args: { path: 'a.txt' } }],
      meta: { model: { id: 'claude-x', provider: 'anthropic', providerMessageId: 'msg_02' }, usage: { inputTokens: 20, outputTokens: 7 } },
    });
    expect(messages[2]?.parts).toEqual([{ type: 'tool_result', callId: 'toolu_1', name: 'read_file', status: 'ok', content: [{ type: 'text', text: 'file contents' }] }]);
    expect(messages[3]).toMatchObject({ parts: [{ type: 'text', text: 'Hi there' }], meta: { model: { id: 'gpt-oss:120b', provider: 'ollama', providerMessageId: 'msg_01' }, usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 3 } } });
    expect(messages[0]?.createdAt).toBe(Date.UTC(2026, 10, 17, 2, 43, 52, 272));
  });

  it('a failed tool is an error result; a generated image becomes stored media, without the data: URL', async () => {
    const { messages } = await convertMessages([row('tool_result', { lc_json: lc('tool_error') }), row('tool_result', { lc_json: lc('tool_artifact') })], storeFile);
    messages.forEach(valid);
    expect(messages[0]?.parts[0]).toMatchObject({ status: 'error', content: [{ type: 'text', text: 'Error: no such file' }] });
    expect(messages[1]?.parts[0]).toEqual({
      type: 'tool_result', callId: 'toolu_3', name: 'generate_image', status: 'ok',
      content: [{ type: 'text', text: '[Generated image: a.png (image/png)]' }, { type: 'media', mediaId: 'med-1', mime: 'image/png', kind: 'image', filename: 'a.png', size: 8 }],
    });
    expect(stored[0]?.data.equals(Buffer.from('iVBORw0KGgo=', 'base64'))).toBe(true);
  });

  it('engine events, summaries (with the state snapshot) and the legacy summary form', async () => {
    const { messages } = await convertMessages([
      row('system', { content: 'Scheduled task: water the plants', lc_json: lc('system_event') }),
      row('system', { content: 'too long', lc_json: lc('context_overflow') }),
      row('summary', { content: 'x', lc_json: lc('summary'), metadata_json: JSON.stringify({ kept_count: 4, extra_lc_json: [lc('state_snapshot')] }) }),
      row('ai', { lc_json: lc('legacy_summary'), content: '[Session summary] Earlier we talked.' }),
    ], storeFile);
    messages.forEach(valid);
    expect(messages.map((m) => [m.role, m.meta.eventKind])).toEqual([['system_event', 'trigger'], ['system_event', 'error_note'], ['system_event', 'summary'], ['system_event', 'summary']]);
    expect(messages[2]?.parts).toEqual([{ type: 'text', text: '[Session summary] The user asked about a.txt.' }, { type: 'text', text: 'Open tasks: none.' }]);
  });

  it('rows without lc_json (the heartbeat archive): the reply keeps its calls and its text', async () => {
    const { messages, skipped } = await convertMessages([
      row('human', { content: 'check the inbox', turn_id: null }),
      row('tool_call', { content: JSON.stringify(ENV.tool_call_content), turn_id: null }),
      row('ai', { content: 'Let me check.', turn_id: null }),
      row('tool_result', { content: 'file contents', turn_id: null, metadata_json: JSON.stringify({ tool_name: 'read_file' }) }),
      row('ai', { content: 'Nothing new.', turn_id: null }),
      row('ai', { content: '   ', turn_id: null }),
    ], storeFile);
    messages.forEach(valid);
    expect(skipped).toBe(2);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(messages[1]?.parts).toEqual([{ type: 'text', text: 'Let me check.' }, { type: 'tool_call', callId: 'toolu_1', name: 'read_file', args: { path: 'a.txt' } }]);
    // The result row has no call id (older Python data): it answers the call just before it.
    expect(messages[2]?.parts[0]).toMatchObject({ callId: 'toolu_1', name: 'read_file', content: [{ type: 'text', text: 'file contents' }] });
    expect(messages[0]).not.toHaveProperty('turnId');
  });

  it('results without a call id pair with the open calls: same tool first, then the newest', async () => {
    const call = (id: string, name: string) => row('tool_call', { content: JSON.stringify([{ name, args: {}, id, type: 'tool_call' }]), turn_id: null });
    const result = (name: string) => row('tool_result', { content: 'ok', turn_id: null, metadata_json: JSON.stringify({ in_reply_to: 'x', tool_name: name }) });
    const both = row('tool_call', { content: JSON.stringify([{ name: 'a', args: {}, id: 'c-a', type: 'tool_call' }, { name: 'b', args: {}, id: 'c-b', type: 'tool_call' }]), turn_id: null });
    const { messages } = await convertMessages([call('c1', 'notify'), result('notify'), both, result('a'), result('b'), call('c2', 'x'), result('')], storeFile);
    messages.forEach(valid);
    const ids = messages.flatMap((m) => m.parts).filter((p) => p.type === 'tool_result').map((p) => (p.type === 'tool_result' ? p.callId : ''));
    expect(ids).toEqual(['c1', 'c-a', 'c-b', 'c2']);
  });

  it('the kept part of an old compaction (no kept_from_msg_id) follows Python: kept_count, else the setting, never starting on a tool result', () => {
    const toolEnv = lc('tool');
    const rs = [
      row('human', { lc_json: lc('human') }),
      row('summary', { lc_json: '{}' }),
      row('human', { lc_json: lc('human') }),
      row('tool_call', { lc_json: lc('tool_call') }),
      row('ai', {}), // text-only twin: no lc_json, not content
      row('tool_result', { lc_json: toolEnv }),
      row('ai', { lc_json: lc('ai') }),
      row('summary', { lc_json: '{}', metadata_json: JSON.stringify({ kept_count: 1 }) }),
    ];
    const id = (i: number) => rs[i]?.msg_id ?? '';
    // Content rows after the earlier summary: 2, 3, 5, 6 (row 4 has no lc_json).
    expect(pythonKeptStart(rs, id(7), 6)).toBe(id(6)); // the summary's kept_count (1) wins
    const plain = rs.map((r, i) => (i === 7 ? { ...r, metadata_json: '{}' } : r));
    expect(pythonKeptStart(plain, id(7), 2)).toBe(id(3)); // last 2 = [5, 6]; 5 is a tool result → back to 3
    expect(pythonKeptStart(plain, id(7), 10)).toBe(id(2)); // never before the earlier summary
    expect(pythonKeptStart(plain, id(7), 0)).toBeUndefined();
    expect(pythonKeptStart(plain, 'missing', 6)).toBeUndefined();
  });

  it('a broken lc_json falls back to the content column', async () => {
    const { messages } = await convertMessages([row('human', { content: 'hi', lc_json: '{not json' })], storeFile);
    expect(messages[0]?.parts).toEqual([{ type: 'text', text: 'hi' }]);
  });
});
