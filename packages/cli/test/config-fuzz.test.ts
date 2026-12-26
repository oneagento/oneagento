import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { stringify } from 'yaml';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.ts';

// Config fuzz through the real boot path (spec 17 ISS-AC-05): whatever agento.yaml says, building
// the app and running its checks never throws. Bad values become config diagnostics instead
// (the instance starts degraded, spec 03).

const root = join(mkdtempSync(join(tmpdir(), 'agento-fuzz-')), '.agento');
let sections: string[] = [];
let props: Record<string, string[]> = {};

/** Builds the app over this config and runs the checks; returns the config component's state. */
async function boot(doc: unknown): Promise<string> {
  writeFileSync(join(root, 'agento.yaml'), typeof doc === 'string' ? doc : stringify(doc));
  const app = await createApp({ root, mode: 'server', env: {}, listen: false, logSink: () => undefined });
  try {
    await app.check();
    return app.kernel.diagnostics.snapshot().components.find((c) => c.component === 'config')?.status ?? 'missing';
  } finally {
    await app.stop();
  }
}

const WEIRD: unknown[] = [null, [], 'x', 42, {}, true, -1, 'a'.repeat(5000), [null, {}], { '': { '': [] } }];

beforeAll(async () => {
  const app = await createApp({ root, mode: 'server', env: {}, listen: false, logSink: () => undefined });
  const schema = app.config.schema() as Record<string, { properties?: Record<string, unknown> }>;
  await app.stop();
  sections = Object.keys(schema).sort();
  props = Object.fromEntries(sections.map((s) => [s, Object.keys(schema[s]?.properties ?? {})]));
});

describe('config fuzz through createApp().check() (ISS-AC-05)', () => {
  it('knows the sections it fuzzes', () => {
    expect(sections.length).toBeGreaterThan(30);
    for (const s of ['server', 'storage', 'agents', 'models', 'heartbeat', 'network', 'plugins']) expect(sections).toContain(s);
  });

  it('every section set to null, [], "x", 42, {} (and a few more) boots, with a diagnostic instead of a crash', async () => {
    const failures: string[] = [];
    for (const section of sections) {
      for (const value of WEIRD) {
        try {
          await boot({ [section]: value });
        } catch (err) {
          failures.push(`${section} = ${JSON.stringify(value)?.slice(0, 20)}: ${String(err)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  }, 300_000);

  it('a key one level down set to anything, in random documents, never throws', async () => {
    const entry = fc.constantFrom(...sections).chain((s) =>
      fc.tuple(fc.constant(s), (props[s]?.length ? fc.constantFrom(...(props[s] as string[])) : fc.constant('x')), fc.oneof(fc.constantFrom(...WEIRD), fc.jsonValue({ maxDepth: 3 }))));
    await fc.assert(
      fc.asyncProperty(fc.array(entry, { minLength: 1, maxLength: 6 }), async (entries) => {
        const doc: Record<string, Record<string, unknown>> = {};
        for (const [s, k, v] of entries) (doc[s] ??= {})[k] = v;
        await boot(doc);
      }),
      { numRuns: 150 },
    );
  }, 300_000);

  // #100: found by the property above with a random seed.
  it('keys named like JavaScript object members are ordinary unknown settings; __proto__ is refused', async () => {
    for (const text of ['a2a: {server: {__proto__: null}}', 'a2a: {server: {constructor: 1}}', 'agents: {toString: {a: 1}}', 'constructor: {prototype: {polluted: 1}}', 'server: {__proto__: {port: 1}}', '__proto__: {x: 1}', 'mcp: {policy_packs: {__proto__: {description: x}}}']) {
      expect([text, await boot(text)]).toEqual([text, 'degraded']);
      expect(Object.keys(Object.prototype)).toEqual([]);
    }
  });

  // TST-0008
  it('a file that is not a mapping, not YAML at all, or an alias inside itself, boots too', async () => {
    for (const text of ['', '42', '- a\n- b', 'x: [', '{{{', '\u0000', 'server: !!binary AAAA', '&a [*a]', 'a: &x {b: *x}']) {
      expect(['ok', 'degraded']).toContain(await boot(text));
    }
  }, 120_000);
});
