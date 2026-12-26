import { Cron } from 'croner';

/**
 * A schedule's recurrence (spec 15 NTF-091, D-25):
 * - `""` — once;
 * - `interval:N` — every N seconds (N ≥ 60), on a grid anchored at the first fire time;
 * - `daily:HH:MM`, `weekly:D:HH:MM` (D 0 = Monday … 6 = Sunday) — kept from Python;
 * - `cron:<5 or 6 fields>` — any cron expression.
 * Times of day and cron fields are read in the schedule's IANA timezone (Python: UTC only).
 */
export type Rule =
  | { kind: 'once' }
  | { kind: 'interval'; seconds: number }
  | { kind: 'cron'; expression: string; source: string };

const VALID_FORMS = '"" (once), "interval:<seconds ≥ 60>", "daily:HH:MM", "weekly:D:HH:MM" (D 0=Mon … 6=Sun), or "cron:<expression>"';

/** Parses a rule; throws with a message a person (or the agent) can act on. */
export function parseRule(raw: string): Rule {
  const rule = raw.trim();
  if (!rule) return { kind: 'once' };
  let m = /^interval:(\d+)$/.exec(rule);
  if (m) {
    const seconds = Number(m[1]);
    if (seconds < 60) throw new Error(`interval must be at least 60 seconds, not ${seconds}`);
    return { kind: 'interval', seconds };
  }
  m = /^daily:(\d{1,2}):(\d{2})$/.exec(rule);
  if (m) {
    const [h, min] = [Number(m[1]), Number(m[2])];
    if (h > 23 || min > 59) throw new Error(`daily time must be HH:MM between 00:00 and 23:59, not ${m[1]}:${m[2]}`);
    return { kind: 'cron', expression: `${min} ${h} * * *`, source: rule };
  }
  m = /^weekly:(\d):(\d{1,2}):(\d{2})$/.exec(rule);
  if (m) {
    const [d, h, min] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (d > 6) throw new Error(`weekly day must be 0 (Monday) to 6 (Sunday), not ${d}`);
    if (h > 23 || min > 59) throw new Error(`weekly time must be HH:MM between 00:00 and 23:59, not ${m[2]}:${m[3]}`);
    // Python counted from Monday = 0; cron counts from Sunday = 0.
    return { kind: 'cron', expression: `${min} ${h} * * ${(d + 1) % 7}`, source: rule };
  }
  m = /^cron:(.+)$/.exec(rule);
  if (m) {
    const expression = (m[1] as string).trim();
    try {
      new Cron(expression, { paused: true });
    } catch (err) {
      throw new Error(`not a valid cron expression '${expression}': ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    return { kind: 'cron', expression, source: rule };
  }
  throw new Error(`unknown recurrence '${rule}'; use ${VALID_FORMS}`);
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * The next fire time strictly after `now` (spec 15 NTF-093), drift-free: an interval stays on
 * the grid of its first fire time (whole periods are skipped, never shifted), cron rules are
 * evaluated in `timezone`. Undefined for a one-time rule.
 */
export function nextFire(rule: Rule, anchor: number, now: number, timezone = 'UTC'): number | undefined {
  if (rule.kind === 'once') return undefined;
  if (rule.kind === 'interval') {
    const period = rule.seconds * 1000;
    const after = Math.max(anchor, now);
    return anchor + (Math.floor((after - anchor) / period) + 1) * period;
  }
  const cron = new Cron(rule.expression, { timezone, paused: true });
  const next = cron.nextRun(new Date(Math.max(anchor, now)));
  return next ? next.getTime() : undefined;
}

/**
 * An ISO-8601 time with a zone (spec 15 NTF-090): `Z` or an offset is required, because a
 * time without one means different moments in different places.
 */
export function parseInstant(text: string): number {
  const t = text.trim();
  if (!/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(t)) throw new Error(`'${text}' has no timezone: give it in UTC with a Z (e.g. 2026-12-03T09:00:00Z) or with an offset (+05:30)`);
  const ms = Date.parse(t);
  if (!Number.isFinite(ms)) throw new Error(`'${text}' is not an ISO-8601 date and time`);
  return Math.floor(ms / 1000) * 1000;
}

/** `YYYY-MM-DDTHH:MM:SSZ` (spec 15 NTF-090: sub-seconds dropped). */
export function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/** A time as people in `timezone` read it, for messages. */
export function localTime(ms: number, timezone: string): string {
  // `dateStyle` cannot be combined with `timeZoneName`, so the parts are spelled out.
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
  }).format(new Date(ms));
}
