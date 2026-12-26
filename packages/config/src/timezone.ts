/** Whether `tz` is a timezone this Node knows (IANA, e.g. Asia/Colombo). */
export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The computer's own timezone; `UTC` where it has none, as in most containers. */
export function machineTimezone(): string {
  const tz = new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone;
  return !tz || !isValidTimezone(tz) || /^(?:(?:Etc\/)?(?:UTC|UCT|GMT|Universal|Zulu)|[+-]00:00)$/.test(tz) ? 'UTC' : tz;
}

/** The timezone of the person this agent works for: `identity.timezone`, else the computer's. */
export function ownerTimezone(config: { get(path: string): unknown }): string {
  const set = config.get('identity.timezone');
  return typeof set === 'string' && set ? set : machineTimezone();
}

/** `2026-12-27 03:12` and `+05:30` for a moment in a timezone. */
export function wallClock(ms: number, timezone: string): { date: string; time: string; seconds: string; weekday: string; offset: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(new Date(ms)).map((p) => [p.type, p.value])) as Record<string, string>;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, seconds: parts.second ?? '00', weekday: parts.weekday ?? '',
    offset: (parts.timeZoneName ?? '').replace('GMT', '') || '+00:00',
  };
}
