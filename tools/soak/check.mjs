// Checks the soak's database and logs: nothing lost, nothing run twice, nothing left behind.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const S = process.env.SOAK_DIR;
if (!S) throw new Error('set SOAK_DIR to the soak folder (see tools/soak/README.md)');
const db = new DatabaseSync(join(S, '.agento/data/agento.db'), { readOnly: true });
const driver = JSON.parse(readFileSync(join(S, 'driver.json'), 'utf8'));
// Times the machine slept (every process frozen): recorded by the driver, or given as a JSON file
// of {from, to} in ms (SOAK_PAUSES), e.g. built from `pmset -g log` for a run made before that.
const pauses = [...(driver.pauses ?? []), ...(process.env.SOAK_PAUSES ? JSON.parse(readFileSync(process.env.SOAK_PAUSES, 'utf8')) : [])]
  .filter((p) => p.to > driver.startedAt && p.from < driver.endedAt).sort((a, b) => a.from - b.from);
const SLACK = 30_000; // a due run is claimed within a few polls
const overlaps = (a, b) => pauses.filter((p) => p.from <= b && p.to >= a);
// Anything due before this should have run; if the run ended asleep, only what was due before that sleep.
const endPause = overlaps(driver.endedAt - SLACK, driver.endedAt).at(0);
const cutoff = (endPause ? endPause.from : driver.endedAt) - SLACK;
const problems = [];
const asleepMs = pauses.reduce((n, p) => n + Math.min(p.to, driver.endedAt) - Math.max(p.from, driver.startedAt), 0);
const report = {
  minutes: Math.round((driver.endedAt - driver.startedAt) / 60_000), awakeMinutes: Math.round((driver.endedAt - driver.startedAt - asleepMs) / 60_000), sleeps: pauses.length,
  kills: driver.kills, starts: driver.starts, oneOffs: driver.oneOffs.length, notes: driver.notes, apiErrors: driver.apiErrors,
};

// Occurrences delivered: inbox rows keyed sched:<id>:<fireAt>.
const delivered = new Map();
for (const r of db.prepare("select idempotency_key k from inbox where idempotency_key like 'sched:%'").all()) delivered.set(r.k, (delivered.get(r.k) ?? 0) + 1);
// Runs as the conversations saw them: one trigger message per occurrence.
const shown = new Map();
for (const m of db.prepare("select parts from messages where role = 'system_event' and parts like '%Scheduled task sch_%is due%'").all()) {
  const line = /\[Scheduled task (sch_[a-z0-9]+) is due — ([^\]]+)\]/.exec(m.parts);
  if (line) shown.set(`${line[1]} ${line[2]}`, (shown.get(`${line[1]} ${line[2]}`) ?? 0) + 1);
}
const twice = [...shown].filter(([, n]) => n > 1);
if (twice.length) problems.push(`runs shown twice: ${JSON.stringify(twice)}`);
if ([...delivered.values()].some((n) => n > 1)) problems.push('an inbox key stored twice');

const schedules = db.prepare('select id, rule, first_fire_at, status from schedules').all();
let expectedCount = 0;
let foldedCount = 0;
for (const s of schedules) {
  const points = [];
  if (!s.rule) points.push(s.first_fire_at);
  else if (s.rule.startsWith('interval:')) {
    const step = Number(s.rule.slice(9)) * 1000;
    for (let t = s.first_fire_at; t <= cutoff; t += step) points.push(t);
  } else if (s.rule === 'cron:*/3 * * * *') {
    for (let t = s.first_fire_at; t <= cutoff; t += 180_000) points.push(t);
  }
  const has = (t) => delivered.has(`sched:${s.id}:${t}`);
  // Due while awake: must have run. A one-time task always runs, even after a sleep.
  // Due while asleep: `catch_up: latest` folds a repeating schedule's missed runs into one per
  // wake, so each stretch of asleep occurrences has at least one run, and at most one per wake.
  let group = [];
  const closeGroup = () => {
    if (!group.length) return;
    const ran = group.filter(has).length;
    const wakes = overlaps(group[0], group.at(-1) + SLACK).length;
    if (ran === 0) problems.push(`lost: ${s.id} (${s.rule}) — none of the ${group.length} run(s) due while asleep from ${new Date(group[0]).toISOString()} ran`);
    if (ran > wakes) problems.push(`${s.id}: ${ran} runs for ${group.length} due while asleep, but only ${wakes} wake(s)`);
    foldedCount += group.length - ran;
    group = [];
  };
  for (const t of points.filter((p) => p <= cutoff)) {
    expectedCount++;
    if (s.rule && overlaps(t, t + SLACK).length) { group.push(t); continue; }
    closeGroup();
    if (!has(t)) problems.push(`lost: ${s.id} (${s.rule || 'once'}) due ${new Date(t).toISOString()}`);
  }
  closeGroup();
  const extra = [...delivered.keys()].filter((k) => k.startsWith(`sched:${s.id}:`) && !points.includes(Number(k.split(':').at(-1))) && Number(k.split(':').at(-1)) <= cutoff);
  if (extra.length) problems.push(`off-schedule runs for ${s.id}: ${extra.join(', ')}`);
}
report.scheduledRunsExpected = expectedCount;
report.foldedWhileAsleep = foldedCount;
report.scheduledRunsDelivered = [...delivered.keys()].filter((k) => Number(k.split(':').at(-1)) <= cutoff).length;

// Jobs: nothing pending, leased or dead at the end.
const jobs = db.prepare("select kind, status, count(*) n from jobs group by kind, status").all();
report.jobs = jobs.map((j) => `${j.kind}:${j.status}=${j.n}`);
for (const j of jobs) if (['leased', 'dead'].includes(j.status) || j.status === 'pending') problems.push(`jobs ${j.kind} ${j.status}: ${j.n}`);

// Turns cut off by kills: marked crashed, reported in their conversation, not repeated.
report.turns = db.prepare('select status, count(*) n from turns group by status').all().map((t) => `${t.status}=${t.n}`);

// Heartbeat: from the server log, each cycle finishes at most once; cut-off cycles never also finish.
const finished = new Map();
const cutOff = new Set();
for (const line of readFileSync(join(S, 'server.log'), 'utf8').split('\n')) {
  if (!line.startsWith('{')) continue;
  let e;
  try { e = JSON.parse(line); } catch { continue; }
  if (e.msg === 'heartbeat check done' || e.msg === 'heartbeat check did not complete') finished.set(e.cycle, (finished.get(e.cycle) ?? 0) + 1);
  if (e.msg === 'heartbeat check cut off by a restart; archived') cutOff.add(e.cycle);
}
const hbTwice = [...finished].filter(([, n]) => n > 1);
if (hbTwice.length) problems.push(`check-ins finished twice: ${JSON.stringify(hbTwice)}`);
const both = [...cutOff].filter((c) => finished.has(c));
if (both.length) problems.push(`cut-off check-ins also finished: ${both.join(', ')}`);
report.checkIns = { finished: finished.size, cutOffByRestart: cutOff.size, recorded: db.prepare('select cycles, last_status from heartbeat_state').get() };
const orphans = db.prepare("select id from sessions where kind = 'heartbeat' and id != 'heartbeat-history'").all();
if (orphans.length) problems.push(`check-in conversations left behind: ${orphans.map((o) => o.id).join(', ')}`);
const unread = db.prepare('select count(*) n from heartbeat_notes where read_at is null').get().n;
if (unread) problems.push(`${unread} heartbeat note(s) never seen by a finished check-in`);
report.notesRead = db.prepare('select count(*) n from heartbeat_notes where read_at is not null').get().n;

// Warnings and errors in the log, by message.
const levels = new Map();
for (const line of readFileSync(join(S, 'server.log'), 'utf8').split('\n')) {
  if (!line.startsWith('{')) continue;
  try {
    const e = JSON.parse(line);
    if (e.level === 'warn' || e.level === 'error' || e.level === 40 || e.level === 50) levels.set(`${e.level} ${e.msg}`, (levels.get(`${e.level} ${e.msg}`) ?? 0) + 1);
  } catch { /* not json */ }
}
report.logWarnings = Object.fromEntries(levels);
console.log(JSON.stringify({ report, problems }, null, 2));
process.exit(problems.length ? 1 : 0);
