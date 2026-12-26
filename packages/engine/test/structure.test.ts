import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const files = readdirSync(SRC).filter((f) => f.endsWith('.ts')).map((name) => ({ name, text: readFileSync(join(SRC, name), 'utf8') }));
/** The code only: comments may name what they warn about. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('engine structure (P8-04)', () => {
  // 04 D-19: live settings come in through TurnDeps/HubDeps callbacks, never from process or engine globals.
  it('engine source reads no process.env, process.argv or globalThis', () => {
    const offenders = files.filter((f) => /\bprocess\.(env|argv|cwd)\b|\bglobalThis\b/.test(code(f.text))).map((f) => f.name);
    expect(offenders).toEqual([]);
  });

  // 04 D-01: Python's AgentSession did everything in one class; here the turn, the actor, context,
  // prompt, tools, sub-agents and ingress are separate modules, and the turn loop never reaches the actor.
  it('the session is split into modules, and the turn loop does not depend on the hub', () => {
    for (const m of ['loop.ts', 'hub.ts', 'context.ts', 'prompt.ts', 'tools.ts', 'pipeline.ts', 'subagents.ts', 'ingress.ts']) expect(files.map((f) => f.name)).toContain(m);
    const loop = files.find((f) => f.name === 'loop.ts')?.text ?? '';
    expect(loop).not.toMatch(/from '\.\/(hub|ingress|subagents|feature)\.ts'/);
    for (const f of files) expect(f.text.split('\n').length, f.name).toBeLessThan(1000);
  });
});
