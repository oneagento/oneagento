import { beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '@oneagento/kernel';
import type { EngineEvent } from '@oneagento/contracts';
import { ScheduleAlerts } from '../src/schedule-alerts.ts';

let emit: (type: string, payload?: unknown, sessionId?: string) => void;
let watching: Set<string>;
let raised: { level: string; text: string; userId: string; source: string; originSessionId: string }[];
let enabled: boolean;
const settle = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  watching = new Set();
  raised = [];
  enabled = true;
  let listener: (e: EngineEvent) => void = () => undefined;
  new ScheduleAlerts({
    subscribeAll: (l) => { listener = l; return () => undefined; }, hasAudience: (id) => watching.has(id), ownerOf: async (id) => (id === 'gone' ? undefined : 'u1'),
    notify: async (n) => void raised.push(n), enabled: () => enabled, logger: silentLogger,
  }).start();
  emit = (type, payload = {}, sessionId = 's1') => listener({ type, payload, sessionId } as unknown as EngineEvent);
});

const started = (trigger = 'schedule', trust = 'trusted', id = 's1') => emit('turn.started', { trigger, trust }, id);
const completed = (text: string, suspended = false, id = 's1') => emit('turn.completed', { text, suspended }, id);

describe('the answer of a scheduled task', () => {
  it('is raised as an alert when nobody sees the conversation', async () => {
    started();
    completed('Time to drink water.');
    await settle();
    expect(raised).toEqual([{ userId: 'u1', source: 'schedule', level: 'info', text: 'Time to drink water.', originSessionId: 's1' }]);
  });

  it('is not raised when someone is looking when it ends, when it is empty, or when that is turned off', async () => {
    started();
    watching.add('s1');
    completed('Seen.');
    watching.clear();
    started();
    completed('   ');
    enabled = false;
    started();
    completed('Off.');
    await settle();
    expect(raised).toEqual([]);
  });

  it('is not raised twice when the agent alerted the person itself', async () => {
    started();
    emit('tool.result', { name: 'notify_user', status: 'ok' });
    completed('I told you.');
    await settle();
    expect(raised).toEqual([]);
  });

  it('other turns, and tasks of outside text, raise nothing', async () => {
    started('user');
    completed('An answer.');
    started('schedule', 'untrusted');
    completed('Buy now!');
    started('schedule', 'trusted', 'gone');
    completed('Nobody owns this.', false, 'gone');
    await settle();
    expect(raised).toEqual([]);
  });

  it('asks once for an approval, then reports the end of the run', async () => {
    started();
    emit('approval.requested', { tool: 'run_command', summary: 'run_command: make' });
    emit('approval.requested', { tool: 'write_file' });
    completed('', true);
    started('approval');
    completed('Built.');
    completed('A later answer.');
    await settle();
    expect(raised.map((r) => [r.level, r.text])).toEqual([['warning', 'A scheduled task is waiting for your approval: run_command: make'], ['info', 'Built.']]);
  });

  it('says when a run failed, and forgets one that was cancelled', async () => {
    started();
    emit('turn.failed', { message: 'the provider is rate limiting requests' });
    started();
    emit('turn.cancelled');
    completed('x');
    await settle();
    expect(raised.map((r) => [r.level, r.text])).toEqual([['warning', 'A scheduled task failed: the provider is rate limiting requests']]);
  });

  it('cuts a long answer', async () => {
    started();
    completed('x'.repeat(5000));
    await settle();
    expect(raised[0]?.text).toHaveLength(1000);
  });
});
