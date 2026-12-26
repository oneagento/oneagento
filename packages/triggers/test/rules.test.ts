import { describe, expect, it } from 'vitest';
import { isoSeconds, localTime, nextFire, parseInstant, parseRule } from '../src/rules.ts';

const at = (iso: string) => Date.parse(iso);

describe('schedule rules (spec 15 NTF-090..093)', () => {
  it('validates every form and explains what is wrong', () => {
    expect(parseRule('')).toEqual({ kind: 'once' });
    expect(parseRule('interval:3600')).toEqual({ kind: 'interval', seconds: 3600 });
    expect(parseRule('daily:09:30')).toMatchObject({ kind: 'cron', expression: '30 9 * * *' });
    expect(parseRule('weekly:0:08:00')).toMatchObject({ kind: 'cron', expression: '0 8 * * 1' }); // Monday
    expect(parseRule('weekly:6:08:00')).toMatchObject({ kind: 'cron', expression: '0 8 * * 0' }); // Sunday
    expect(parseRule('cron:*/15 9-17 * * 1-5')).toMatchObject({ kind: 'cron', expression: '*/15 9-17 * * 1-5' });
    expect(() => parseRule('interval:30')).toThrow(/at least 60 seconds/);
    expect(() => parseRule('daily:24:00')).toThrow(/between 00:00 and 23:59/);
    expect(() => parseRule('weekly:7:08:00')).toThrow(/0 \(Monday\) to 6 \(Sunday\)/);
    expect(() => parseRule('cron:61 * * * *')).toThrow(/not a valid cron expression/);
    expect(() => parseRule('hourly')).toThrow(/unknown recurrence 'hourly'; use/);
  });

  it('keeps intervals on their own grid, skipping whole periods after downtime', () => {
    const rule = parseRule('interval:3600');
    const anchor = at('2026-12-01T10:00:00Z');
    expect(nextFire(rule, anchor, anchor)).toBe(at('2026-12-01T11:00:00Z'));
    // Down for 5 h 20 min: the next fire is on the grid, not "now + 1 h".
    expect(nextFire(rule, anchor, at('2026-12-01T15:20:00Z'))).toBe(at('2026-12-01T16:00:00Z'));
    expect(nextFire(parseRule(''), anchor, anchor)).toBeUndefined();
  });

  it('reads times of day in the schedule\'s timezone, daylight saving included', () => {
    const daily = parseRule('daily:09:00');
    expect(nextFire(daily, at('2026-12-02T00:00:00Z'), at('2026-12-02T00:00:00Z'), 'UTC')).toBe(at('2026-12-02T09:00:00Z'));
    // 09:00 in Colombo (UTC+05:30) is 03:30 UTC.
    expect(nextFire(daily, at('2026-12-02T00:00:00Z'), at('2026-12-02T00:00:00Z'), 'Asia/Colombo')).toBe(at('2026-12-02T03:30:00Z'));
    // 09:00 in New York: UTC-5 in winter, UTC-4 in summer.
    expect(nextFire(daily, at('2026-12-02T00:00:00Z'), at('2026-12-02T00:00:00Z'), 'America/New_York')).toBe(at('2026-12-02T14:00:00Z'));
    expect(nextFire(daily, at('2026-07-01T00:00:00Z'), at('2026-07-01T00:00:00Z'), 'America/New_York')).toBe(at('2026-07-01T13:00:00Z'));
    // weekly:0 = Monday. 2026-12-02 is a Wednesday: next Monday is 2026-12-07.
    expect(nextFire(parseRule('weekly:0:08:00'), at('2026-12-02T12:00:00Z'), at('2026-12-02T12:00:00Z'), 'UTC')).toBe(at('2026-12-07T08:00:00Z'));
  });

  it('needs a zone on instants and drops sub-seconds', () => {
    expect(parseInstant('2026-12-03T09:00:00Z')).toBe(at('2026-12-03T09:00:00Z'));
    expect(parseInstant('2026-12-03T14:30:00+05:30')).toBe(at('2026-12-03T09:00:00Z'));
    expect(() => parseInstant('2026-12-03T09:00:00')).toThrow(/has no timezone/);
    expect(() => parseInstant('tomorrow Z')).toThrow(/not an ISO-8601/);
    expect(isoSeconds(at('2026-12-03T09:00:00.789Z'))).toBe('2026-12-03T09:00:00Z');
  });
});

describe('localTime', () => {
  it('reads a time in the schedule\'s zone', () => {
    expect(localTime(Date.parse('2026-12-03T03:30:00Z'), 'Asia/Colombo')).toMatch(/Thu.*3 Dec 2026.*09:00.*GMT\+5:30/);
  });
});
