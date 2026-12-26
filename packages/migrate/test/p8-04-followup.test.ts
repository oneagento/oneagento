import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { convertPythonConfig } from '../src/index.ts';

const convert = (configYaml: string) => {
  const root = mkdtempSync(join(tmpdir(), 'agento-pycfg-h2-'));
  writeFileSync(join(root, 'config.yaml'), configYaml);
  const conv = convertPythonConfig(root);
  return { doc: parse(conv.yaml) as Record<string, any>, notes: conv.notes.map((n) => `${n.level} ${n.key}: ${n.text}`) }; // eslint-disable-line @typescript-eslint/no-explicit-any
};

describe('resilience.request_timeout_seconds (#91)', () => {
  it('becomes llm.timeout_seconds, the wait Python handed to the provider client', () => {
    const { doc, notes } = convert('resilience:\n  request_timeout_seconds: 45\n  provider_max_retries: 2\n');
    expect(doc.llm.timeout_seconds).toBe(45);
    expect(notes.join('\n')).not.toContain('resilience.request_timeout_seconds');
    expect(notes).toContain('info resilience.provider_max_retries: no Node equivalent; not carried over');
  });

  it('a value that is not a positive number keeps the default and says so', () => {
    const { doc, notes } = convert('resilience:\n  request_timeout_seconds: 0\n');
    expect(doc.llm?.timeout_seconds).toBeUndefined();
    expect(notes.find((n) => n.startsWith('warn resilience.request_timeout_seconds'))).toContain('llm.timeout_seconds keeps its default');
  });
});
