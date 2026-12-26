import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fileSink } from '../src/index.ts';

const mode = (p: string) => statSync(p).mode & 0o777;

describe('log file permissions (ISS-020)', () => {
  it('the file sink makes an owner-only folder and file, and tightens ones left at the default umask', () => {
    const base = mkdtempSync(join(tmpdir(), 'agento-logperm-'));
    const path = join(base, 'logs', 'agento.jsonl');
    const sink = fileSink({ path, maxSizeBytes: 200, maxFiles: 3 });
    sink({ time: 0, level: 'info', msg: 'hello' });
    expect(mode(join(base, 'logs'))).toBe(0o700);
    expect(mode(path)).toBe(0o600);
    for (let i = 0; i < 10; i++) sink({ time: 0, level: 'info', msg: `line ${i} ${'x'.repeat(40)}` });
    expect(mode(`${path}.1`)).toBe(0o600); // rotated files keep it

    const old = join(base, 'old');
    mkdirSync(old, { mode: 0o755 });
    writeFileSync(join(old, 'a.jsonl'), 'x\n', { mode: 0o644 });
    fileSink({ path: join(old, 'a.jsonl') });
    expect(mode(old)).toBe(0o700);
    expect(mode(join(old, 'a.jsonl'))).toBe(0o600);
  });
});
