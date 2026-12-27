import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AgentSpec } from '@oneagento/contracts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** Every `.ts` file under the packages' and plugins' `src` folders. */
function sources(): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.ts')) out.push({ path: relative(ROOT, path), text: readFileSync(path, 'utf8') });
    }
  };
  for (const top of ['packages', 'plugins']) {
    for (const pkg of readdirSync(join(ROOT, top))) {
      const src = join(ROOT, top, pkg, 'src');
      try {
        if (statSync(src).isDirectory()) walk(src);
      } catch {
        // a package without src
      }
    }
  }
  return out;
}

type ZodLike = { def?: { type?: string; innerType?: ZodLike; shape?: Record<string, ZodLike> }; shape?: Record<string, ZodLike> };
function shapeOf(schema: ZodLike): Record<string, ZodLike> | undefined {
  let s: ZodLike | undefined = schema;
  for (let i = 0; s && i < 5; i++) {
    if (s.def?.type === 'object') return s.shape ?? s.def.shape;
    s = s.def?.innerType;
  }
  return undefined;
}

/** Leaf settings of AgentSpec as dotted paths; tool selectors count as one setting (they have their own reader, andSelectors). */
function leaves(shape: Record<string, ZodLike>, prefix: string[] = []): string[][] {
  return Object.entries(shape).flatMap(([key, child]) => {
    const inner = key === 'tools' || key === 'untrustedTools' ? undefined : shapeOf(child);
    return inner ? leaves(inner, [...prefix, key]) : [[...prefix, key]];
  });
}

/**
 * Settings with no reader on purpose, each with its reason. Anything else in AgentSpec must be
 * read somewhere outside its schema (spec 03 D6, 04 D-09, ISS-075: a setting nobody reads
 * looks like it restricts the agent and does nothing).
 */
const DECLARED_UNREAD: Record<string, string> = {
};

describe('AgentSpec fields (03 D6, 04 D-09, ISS-075)', () => {
  it('every AgentSpec field has a reader, apart from the declared exceptions', () => {
    const files = sources().filter((f) => !f.path.endsWith('contracts/src/agent-spec.ts'));
    const unread: string[] = [];
    for (const path of leaves(shapeOf(AgentSpec as unknown as ZodLike) ?? {})) {
      const dotted = path.join('.');
      if (DECLARED_UNREAD[dotted]) continue;
      const key = path.at(-1) as string;
      const parent = path.at(-2);
      // `budget.timeoutS` must be read as `budget.timeoutS` (or `budget?.timeoutS`); a top-level key as `.key`.
      const re = parent ? new RegExp(`\\b${parent}\\??\\.${key}\\b`) : new RegExp(`\\.${key}\\b`);
      if (!files.some((f) => re.test(f.text))) unread.push(dotted);
    }
    expect(unread).toEqual([]);
  });

  it('the declared exceptions are still in the schema (remove them here once they are read or dropped)', () => {
    const all = leaves(shapeOf(AgentSpec as unknown as ZodLike) ?? {}).map((p) => p.join('.'));
    for (const key of Object.keys(DECLARED_UNREAD)) expect(all).toContain(key);
  });
});
