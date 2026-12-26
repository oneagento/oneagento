import { afterEach, describe, expect, it } from 'vitest';
import { isValidTimezone, machineTimezone, ownerTimezone, wallClock } from '../src/index.ts';

const config = (timezone?: string) => ({ get: (path: string) => (path === 'identity.timezone' ? timezone : undefined) });

describe('the owner\'s timezone', () => {
  const before = process.env.TZ;
  afterEach(() => {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  });

  it('is the setting, else the computer\'s', () => {
    process.env.TZ = 'Asia/Tokyo';
    expect(ownerTimezone(config('Asia/Colombo'))).toBe('Asia/Colombo');
    expect(ownerTimezone(config(''))).toBe('Asia/Tokyo');
    expect(ownerTimezone(config())).toBe('Asia/Tokyo');
  });

  it.each(['UTC', 'Etc/UTC', 'GMT'])('a computer on %s is on UTC', (tz) => {
    process.env.TZ = tz;
    expect(machineTimezone()).toBe('UTC');
  });

  it('knows which names exist', () => {
    expect(isValidTimezone('Europe/London')).toBe(true);
    expect(isValidTimezone('Mars/Base')).toBe(false);
  });

  it('gives the wall clock on both sides of a clock change and at midnight', () => {
    expect(wallClock(Date.UTC(2026, 2, 29, 0, 59), 'Europe/London')).toMatchObject({ date: '2026-03-29', time: '00:59', offset: '+00:00' });
    expect(wallClock(Date.UTC(2026, 2, 29, 1, 0), 'Europe/London')).toMatchObject({ date: '2026-03-29', time: '02:00', offset: '+01:00' });
    expect(wallClock(Date.UTC(2026, 11, 26, 18, 30), 'Asia/Colombo')).toMatchObject({ date: '2026-12-27', time: '00:00', weekday: 'Sun', offset: '+05:30' });
  });
});
