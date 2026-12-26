import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { colorWanted, fileSink, jsonSink, prettySink, sweepLogs } from '../src/index.ts';

const DAY = 86_400_000;
const tmp = () => mkdtempSync(join(tmpdir(), 'agento-logs-'));
const age = (path: string, days: number, now = Date.now()) => utimesSync(path, (now - days * DAY) / 1000, (now - days * DAY) / 1000);

describe('log sinks (spec 01 #2, #3, #30; 03 D3)', () => {
  // spec 01 #3: the timestamp is true UTC, not local time labelled Z.
  it('json and file sinks write the record time as its UTC ISO string', () => {
    const epoch = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
    const lines: string[] = [];
    jsonSink((l) => void lines.push(l))({ time: epoch, level: 'info', msg: 'hi', subsystem: 'x' });
    expect(JSON.parse(lines[0] as string)).toEqual({ time: '2026-01-02T03:04:05.678Z', level: 'info', msg: 'hi', subsystem: 'x' });

    const path = join(tmp(), 'agento.jsonl');
    fileSink({ path })({ time: epoch, level: 'warn', msg: 'w' });
    expect(JSON.parse(readFileSync(path, 'utf8')).time).toBe('2026-01-02T03:04:05.678Z');
  });

  it('a rotation deletes rotated files older than retention_days', () => {
    const dir = tmp();
    const path = join(dir, 'agento.jsonl');
    writeFileSync(`${path}.2`, 'old\n');
    age(`${path}.2`, 40);
    writeFileSync(`${path}.3`, 'recent\n');
    age(`${path}.3`, 1);
    const sink = fileSink({ path, maxSizeBytes: 100, maxFiles: 5, retentionDays: 30 });
    // Two records of ~100 bytes: the second one rotates once.
    for (let i = 0; i < 2; i++) sink({ time: Date.now(), level: 'info', msg: 'x'.repeat(40) });
    expect(existsSync(`${path}.1`)).toBe(true);
    // The rotation moved .2 to .3 (keeping its old mtime), and retention removed it; the recent one is now .4.
    expect(readFileSync(`${path}.4`, 'utf8')).toBe('recent\n');
    expect(existsSync(`${path}.3`)).toBe(false);
  });

  it('the time-based sweep removes old rotated logs and debug captures, and keeps live files and session logs', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'llm'));
    mkdirSync(join(dir, 'sessions'));
    const files = {
      live: join(dir, 'agento.jsonl'),
      oldRotated: join(dir, 'agento.jsonl.4'),
      newRotated: join(dir, 'tui.log.1'),
      oldCapture: join(dir, 'llm', '20260101-req.json'),
      newCapture: join(dir, 'llm', '20261224-req.json'),
      oldSession: join(dir, 'sessions', 's1.jsonl'),
    };
    for (const f of Object.values(files)) writeFileSync(f, '{}\n');
    for (const f of [files.live, files.oldRotated, files.oldCapture, files.oldSession]) age(f, 31);
    expect(sweepLogs(dir, { retentionDays: 30, skip: ['sessions'] })).toBe(2);
    expect(existsSync(files.oldRotated)).toBe(false);
    expect(existsSync(files.oldCapture)).toBe(false);
    for (const f of [files.live, files.newRotated, files.newCapture, files.oldSession]) expect(existsSync(f)).toBe(true);
    expect(sweepLogs(join(dir, 'missing'), { retentionDays: 30 })).toBe(0);
  });

  it('pretty lines are coloured only on a terminal without NO_COLOR', () => {
    const plain: string[] = [];
    prettySink((l) => void plain.push(l), false)({ time: 0, level: 'warn', msg: 'careful', plugin: 'p', n: 1 });
    expect(plain[0]).toBe('00:00:00 WARN  [p] careful n=1\n');
    const coloured: string[] = [];
    prettySink((l) => void coloured.push(l), true)({ time: 0, level: 'warn', msg: 'careful' });
    expect(coloured[0]).toContain('\x1b[33m');

    expect(colorWanted({}, true)).toBe(true);
    expect(colorWanted({ NO_COLOR: '1' }, true)).toBe(false);
    expect(colorWanted({}, false)).toBe(false);
    expect(colorWanted({}, undefined)).toBe(false);
    expect(colorWanted({ TERM: 'dumb' }, true)).toBe(false);
    expect(colorWanted({ NO_COLOR: '1', FORCE_COLOR: '1' }, false)).toBe(true);
  });
});
