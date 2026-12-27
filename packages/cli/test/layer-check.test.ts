/** The layer check on a small made-up repository: what it lets through, and what it refuses. */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../../tools/layer-check/layer-check.mjs', import.meta.url));

function check(source: string, dependencies: Record<string, string> = {}, dockerfile?: string) {
  const root = mkdtempSync(join(tmpdir(), 'agento-layers-'));
  mkdirSync(join(root, 'tools/layer-check'), { recursive: true });
  cpSync(SCRIPT, join(root, 'tools/layer-check/layer-check.mjs'));
  mkdirSync(join(root, 'packages/store/src'), { recursive: true });
  writeFileSync(join(root, 'packages/store/package.json'), JSON.stringify({ name: '@oneagento/store', dependencies }));
  writeFileSync(join(root, 'packages/store/src/index.ts'), source);
  if (dockerfile) {
    writeFileSync(join(root, 'Dockerfile'), dockerfile);
    for (const name of ['otel', 'tools-desktop']) {
      mkdirSync(join(root, 'plugins', name), { recursive: true });
      writeFileSync(join(root, 'plugins', name, 'package.json'), JSON.stringify({ name: `@oneagento/${name}` }));
    }
  }
  const r = spawnSync(process.execPath, [join(root, 'tools/layer-check/layer-check.mjs')], { encoding: 'utf8' });
  return { code: r.status, err: r.stderr };
}

it('refuses plan and issue ids in the sources', () => {
  expect(check('// Kept in one table (ADR 0004, spec 05 D8).\n').code).toBe(0);
  for (const id of ['P8-06', 'ISS-105', 'ISS-AC-09', 'WP-AI-12']) expect(check(`// Added for ${id}.\n`)).toMatchObject({ code: 1, err: expect.stringContaining(`mentions ${id}`) });
});

it('refuses a package from a higher layer, and an import that is not declared', () => {
  expect(check('', { '@oneagento/contracts': '*' }).code).toBe(0);
  expect(check('', { '@oneagento/engine': '*' }).err).toContain('store (layer 1) must not depend on engine (layer 3)');
  expect(check("import { x } from '@oneagento/contracts';\n").err).toContain('which package.json does not declare');
});

// It works in the workspace, where every package sees the others' modules, and fails once installed from npm.
it('refuses an npm package that is used and not declared', () => {
  expect(check("import { z } from 'zod';\n").err).toContain('imports zod, which package.json does not declare');
  expect(check("import {\n  z,\n} from 'zod';\nexport type S = z.ZodType;\n").err).toContain('imports zod');
  expect(check("const m = await import('@scope/pkg/sub');\n").err).toContain('imports @scope/pkg,');
  expect(check("import { z } from 'zod';\nimport { join } from 'node:path';\n", { zod: '^4' }).code).toBe(0);
});

it('keeps optional plugins out of the slim image, has them in the full one, and wants a pinned base', () => {
  const file = (slim: string, full: string, base = `node:24-slim@sha256:${'a'.repeat(64)}`) =>
    `FROM ${base} AS base\nCOPY packages/store/package.json packages/store/\nFROM base AS full\n${full}\nFROM base AS slim\n${slim}\n`;
  const otel = 'COPY plugins/otel plugins/otel';
  expect(check('', {}, file('', otel))).toEqual({ code: 0, err: '' });
  expect(check('', {}, file(otel, otel)).err).toContain('plugins/otel: the slim image must not include');
  expect(check('', {}, file('COPY --from=full /app /app', otel)).err).toContain('plugins/otel: the slim image must not include');
  expect(check('', {}, file('', '')).err).toContain('plugins/otel: the full image must include');
  expect(check('', {}, file('', `${otel}\nCOPY plugins/tools-desktop plugins/tools-desktop`)).err).toContain('plugins/tools-desktop: the full image must include every optional plugin except');
  expect(check('', {}, file('', otel, 'node:24-slim')).err).toContain('node:24-slim is not pinned by digest');
});
