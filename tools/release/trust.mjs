#!/usr/bin/env node
/* global setTimeout */
// Lets npm trust the release workflow, for every package, so that a release needs no token.
//
//   npm login && npm run release:trust [-- --dry-run]
//
// Run it just before a release: npm forgets a new setting that no release has used within 2 days.
// npm asks for your second factor once; choose to skip it for the next 5 minutes, and the rest goes by itself.
// It can be started again: what npm already trusts is reported as failed and stays as it is.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { values: opts } = parseArgs({
  options: {
    name: { type: 'string', default: 'oneagento' },
    scope: { type: 'string', default: '@oneagento' },
    repository: { type: 'string', default: 'oneagento/oneagento' },
    'dry-run': { type: 'boolean', default: false },
  },
});
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const [major, minor] = spawnSync(npm, ['--version'], { encoding: 'utf8' }).stdout.split('.').map(Number);
if (major < 11 || (major === 11 && minor < 15)) {
  console.error('release trust: this needs npm 11.15 or newer');
  process.exit(1);
}

/** The same packages, under the same names, as build.mjs publishes. */
const names = ['packages', 'plugins']
  .flatMap((g) => readdirSync(join(root, g)).map((d) => join(root, g, d, 'package.json')))
  .filter((f) => existsSync(f))
  .map((f) => JSON.parse(readFileSync(f, 'utf8')).name)
  .filter((n) => n !== '@oneagento/testkit')
  .map((n) => (n === '@oneagento/cli' ? opts.name : n.replace('@oneagento/', `${opts.scope}/`)))
  .sort();

const failed = [];
for (const [i, name] of names.entries()) {
  const args = ['trust', 'github', name, '--file', 'release.yml', '--repo', opts.repository, '--env', 'release', '--allow-publish', '--yes'];
  console.log(`${i + 1} of ${names.length}  ${name}`);
  if (opts['dry-run']) continue;
  if (spawnSync(npm, args, { stdio: 'inherit' }).status !== 0) failed.push(name);
  await new Promise((r) => setTimeout(r, 2000)); // npm asks for a pause between packages
}
if (failed.length) console.error(`release trust: npm refused ${failed.length}: ${failed.join(', ')}`);
else console.log(`release trust: ${names.length} packages${opts['dry-run'] ? ' would be set, nothing was changed' : ' are set. Release within 2 days'}`);
process.exitCode = failed.length ? 1 : 0;
