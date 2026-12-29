import { createElement as h } from 'react';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';
import { App, functionKey } from '../src/index.ts';
import { FakeClient, tick, until } from './fake-client.ts';

let ui: ReturnType<typeof render> | undefined;
afterEach(() => {
  ui?.unmount();
  ui = undefined;
});

async function start() {
  const client = new FakeClient();
  ui = render(h(App, { client, info: { version: '9.9.9', where: 'port 1' }, refreshSeconds: 0 }));
  const frame = () => ui?.lastFrame() ?? '';
  await until(() => frame().includes('Type your goal'));
  const type = async (text: string) => {
    for (const ch of text) ui?.stdin.write(ch);
    await tick();
  };
  const enter = async () => {
    ui?.stdin.write('\r');
    await tick(60);
  };
  return { client, frame, type, enter };
}

describe('agento tui', () => {
  it('shows the banner and sidebar, sends a message without waiting, and renders the answer', async () => {
    const { client, frame, type, enter } = await start();
    expect(frame()).toContain('OneAgento 9.9.9 · agent assistant');
    expect(frame()).toContain('Model   : main (openrouter/free-model)');
    expect(frame()).toContain('Tools   : 3');
    expect(frame()).toContain('● IDLE');
    await until(() => frame().includes('mcp server slow') || frame().includes('⚠ 1 warning'));
    await type('hello there');
    await enter();
    expect(client.sent).toEqual([{ text: 'hello there' }]);
    expect(frame()).toContain('▶ You');
    client.emit('turn.started', { trigger: 'user', trust: 'trusted' });
    client.emit('tool.call', { callId: 'c', name: 'read_file', args: { path: 'notes.md' } });
    client.emit('text.delta', { messageId: 'm', text: 'General ' });
    client.emit('text.delta', { messageId: 'm', text: 'Kenobi' });
    client.emit('text.delta', { messageId: 'x', text: 'not mine' }, 'ses_other');
    client.emit('turn.completed', { messageId: 'm', text: 'General Kenobi', usage: { inputTokens: 1, outputTokens: 1 }, steps: 1, ledger: [], suspended: false });
    await tick(60);
    expect(frame()).toContain('⚙ Tool Call read_file');
    expect(frame()).toContain('General Kenobi');
    expect(frame()).not.toContain('not mine');
    expect(frame()).toMatch(/Turns\s+1/);
    // The next message goes to the same conversation.
    await type('and again');
    await enter();
    expect(client.sent[1]).toEqual({ text: 'and again', sessionId: 'ses_new' });
  });

  it('opens the slash menu, accepts with Enter, and runs commands', async () => {
    const { client, frame, type, enter } = await start();
    await type('/hea');
    expect(frame()).toContain('/heartbeat <note> — Leave a note');
    await enter();
    await type('check the backups');
    await enter();
    expect(client.calls).toContainEqual({ method: 'POST', path: '/api/v2/heartbeat/notes', body: { text: 'check the backups' } });
    expect(frame()).toContain('✓ Noted — heartbeat will see this on its next check-in.');
    await type('/nope');
    ui?.stdin.write('\u001B');
    await tick();
    await enter();
    expect(frame()).toContain('Unknown command: /nope. Try /help.');
    await type('/mcp');
    await enter();
    expect(frame()).toContain('[MCP] files  connected  1 tool(s)');
  });

  it('answers approvals with /approve, and switches the model', async () => {
    const { client, frame, type, enter } = await start();
    await type('deploy');
    await enter();
    client.emit('approval.requested', { approvalId: 'ap_77', callId: 'c', tool: 'deploy', preview: { target: 'prod' } });
    await tick(60);
    expect(frame()).toContain('⚠ Approval needed  tool=deploy');
    expect(frame()).toContain('/approve ap_77 once');
    await type('/approve ap');
    await until(() => frame().includes('ap_77 · deploy'));
    ui?.stdin.write('\t');
    await tick();
    await type('session');
    await enter();
    expect(client.approved).toEqual([['ap_77', 'approve_session']]);
    expect(frame()).toContain('✓ Approval ap_77 resolved: approve session');
    await type('/approve ap_77 use staging instead');
    await enter();
    expect(client.approved[1]).toEqual(['ap_77', 'deny']);
    expect(client.sent.at(-1)).toEqual({ text: 'use staging instead', sessionId: 'ses_new' });
    await type('/model fast');
    await enter();
    expect(client.calls).toContainEqual({ method: 'PUT', path: '/api/v2/sessions/ses_new/model', body: { modelId: 'fast' } });
  });

  it('Escape closes the menu first, stops an answer after that, and does nothing when none is running', async () => {
    const { client, frame, type, enter } = await start();
    const stops: string[] = [];
    client.cancel = async (id?: string) => Boolean(stops.push(id ?? ''));
    const escape = async () => { ui?.stdin.write('\u001b'); await tick(80); };
    await escape();
    await type('hello');
    await enter();
    client.emit('turn.started', { trigger: 'user', trust: 'trusted' });
    client.emit('text.delta', { messageId: 'm', text: 'A long ans' });
    await type('/mo');
    await escape();
    expect(stops).toEqual([]);
    await escape();
    expect(stops).toEqual(['ses_new']);
    client.emit('turn.cancelled', { text: 'A long ans', messageId: 'm' });
    await tick(60);
    expect(frame()).toContain('A long ans');
    expect(frame()).toContain('[stopped]');
    await escape();
    expect(stops).toHaveLength(1);
  });

  it('F3 shows help, F5 lists conversations and switching replays one', async () => {
    const { client, frame, enter } = await start();
    ui?.stdin.write('\u001BOR');
    await until(() => frame().includes('Esc, F3 or q closes'));
    // A modal starts reading keys just after it first shows.
    await tick(300);
    ui?.stdin.write('q');
    await until(() => !frame().includes('Esc, F3 or q closes'));
    ui?.stdin.write('\u001B[15~');
    await until(() => frame().includes('Older chat'));
    await enter();
    await until(() => frame().includes('It is 4.'));
    expect(frame()).toContain('what is 2+2');
    expect(client.subscribed).toEqual(['ses_old']);
  });

  // TST-0215
  it('/compact <focus> passes the focus to the conversation and prints what was compacted', async () => {
    const { client, frame, type, enter } = await start();
    await type('/compact');
    await enter(); // the menu fills `/compact ` (it takes a focus)
    await enter();
    expect(frame()).toContain('No conversation yet.');
    await type('hello');
    await enter();
    await type('/compact keep the invoice numbers');
    await enter();
    expect(client.calls).toContainEqual({ method: 'POST', path: '/api/v2/sessions/ses_new/compact', body: { instructions: 'keep the invoice numbers' } });
    expect(frame()).toContain('Compaction queued — it runs when the current turn finishes.');
    expect(frame()).toContain('✓ Compacted 3 message(s); ~900 → ~200 tokens.');
  });

  it('reads function keys in the forms terminals send', () => {
    expect([functionKey('\u001BOQ'), functionKey('\u001B[12~'), functionKey('\u001B[[C'), functionKey('\u001B[1;2S'), functionKey('\u001B[15~'), functionKey('a')]).toEqual([2, 2, 3, 4, 5, undefined]);
  });

  it('takes text typed or pasted as one chunk, then Enter', async () => {
    const { client, frame } = await start();
    ui?.stdin.write('In one short sentence: what is the capital of France?');
    await tick(50);
    ui?.stdin.write('\r');
    await tick(80);
    expect(client.sent).toEqual([{ text: 'In one short sentence: what is the capital of France?' }]);
    expect(frame()).toContain('▶ You');
    // A real terminal may hand over the text and Enter together; a pasted block is not sent.
    ui?.stdin.write('second question\r');
    await tick(80);
    expect(client.sent[1]).toEqual({ text: 'second question', sessionId: 'ses_new' });
    ui?.stdin.write('line one\rline two');
    await tick(50);
    expect(client.sent).toHaveLength(2);
    expect(frame()).toContain('line two');
  });
});


// P8-04 (fixer g5): spec 01 #17, #19.
describe('agento tui: secrets modal and session row', () => {
  // spec 01 #17: the Secrets modal goes through the API and never touches this process's environment.
  it('the secrets modal saves and deletes through the API and leaves process.env alone', async () => {
    const { client, frame, type, enter } = await start();
    client.routes['/api/v2/secrets'] = { secrets: [{ name: 'OLD_TOKEN', store: 'file' }], missing: [{ path: 'models[p].api_key', name: 'NEW_KEY' }] };
    const envBefore = { ...process.env };
    await type('/env');
    await enter();
    await until(() => frame().includes('NEW_KEY'));
    await tick(300);
    ui?.stdin.write('s');
    await tick();
    ui?.stdin.write('v4lue');
    await tick();
    await enter();
    expect(client.calls).toContainEqual({ method: 'PUT', path: '/api/v2/secrets/NEW_KEY', body: { value: 'v4lue' } });
    ui?.stdin.write('\u001B[B');
    await tick();
    ui?.stdin.write('d');
    await tick();
    ui?.stdin.write('y');
    await tick(60);
    expect(client.calls).toContainEqual({ method: 'DELETE', path: '/api/v2/secrets/OLD_TOKEN' });
    expect(frame()).not.toContain('v4lue');
    expect(process.env).toEqual(envBefore);
    expect(process.env.NEW_KEY).toBeUndefined();
  });

  // spec 01 #19: the sidebar's session id comes from app state, set by the first reply.
  it('the sidebar shows the new conversation id once the first message is sent', async () => {
    const { frame, type, enter } = await start();
    expect(frame()).toMatch(/Session {3}new/);
    await type('hello');
    await enter();
    await until(() => /Session {3}ses_new/.test(frame()));
  });
});

describe('the one-key approval bar (ISS-130)', () => {
  it('shows the waiting request under the input, and y answers it at once while the input is empty', async () => {
    const { client, frame, type, enter } = await start();
    await type('deploy');
    await enter();
    client.emit('approval.requested', { approvalId: 'apr_000000ab12cd', callId: 'c', tool: 'deploy', preview: { target: 'prod' }, shortId: 'ab12cd', summary: 'deploy: prod', risk: 'high' });
    await until(() => frame().includes('waits for approval'));
    expect(frame()).toContain('y once · s session · n deny');
    expect(frame()).toContain('/approve ab12cd once');
    expect(frame()).toContain('risk=high');
    // The keys answer only while the input is empty; once typing has started they are text.
    await type('ok, yes');
    expect(client.approved).toEqual([]);
    ui?.stdin.write('\u0015'); // Ctrl+U clears the input
    await tick();
    await type('y');
    await until(() => client.approved.length > 0);
    expect(client.approved).toEqual([['ap_77', 'approve_once']]);
  });
});
