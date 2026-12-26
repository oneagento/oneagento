#!/usr/bin/env node
/* global fetch */
// Publishes a release build (`release:build --publishable`) to npm: a package after the ones it
// needs, and the command last, so nobody can install half a release. What is there already in the
// same content is skipped, so a run that broke off is simply started again.
//
//   node tools/release/publish.mjs [--dir DIR] [--tag latest] [--registry URL] [--provenance] [--dry-run]
//
// npm signs in as it always does: trusted publishing in GitHub Actions, or a token.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const { values: opts } = parseArgs({
  options: {
    dir: { type: 'string', default: join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist') },
    registry: { type: 'string', default: 'https://registry.npmjs.org' },
    tag: { type: 'string', default: 'latest' },
    provenance: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
  },
});
const fail = (text) => {
  console.error(`release publish: ${text}`);
  process.exit(1);
};
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const dir = resolve(opts.dir);
const registry = opts.registry.replace(/\/$/, '');
const release = readJson(join(dir, 'release.json'));
if (release.version.includes('-') && opts.tag === 'latest') fail(`${release.version} is a trial release; publish it with --tag next`);

const byName = new Map(release.packages.map((p) => [p.name, { ...p, manifest: readJson(join(dir, p.dir, 'package.json')) }]));
const closed = [...byName.values()].filter((p) => p.manifest.private).map((p) => p.name);
if (closed.length) fail(`this build is not for publishing (private: ${closed.length} packages); build it with --publishable`);

const order = [];
const visit = (p) => {
  if (order.includes(p) || p.seen) return;
  p.seen = true;
  for (const n of Object.keys({ ...p.manifest.dependencies, ...p.manifest.optionalDependencies, ...p.manifest.peerDependencies })) if (byName.has(n)) visit(byName.get(n));
  order.push(p);
};
for (const p of byName.values()) if (p.name !== release.command) visit(p);
visit(byName.get(release.command) ?? fail(`the build has no package ${release.command}`));

/** Asked for every package before the first is published: a conflict must stop all of them. */
const state = await Promise.all(order.map(async (p) => {
  const res = await fetch(`${registry}/${p.name.replace('/', '%2f')}`, { headers: { accept: 'application/json' } });
  if (res.status === 404) return 'new';
  if (!res.ok) fail(`${registry} answered ${res.status} for ${p.name}`);
  const there = (await res.json()).versions?.[p.version];
  return !there ? 'new' : there.dist?.integrity === p.integrity ? 'there' : 'other';
}));
const other = order.filter((_, i) => state[i] === 'other').map((p) => p.name);
if (other.length) fail(`version ${release.version} is there already with other content: ${other.join(', ')}. A version on npm never changes; release the next one`);

const run = promisify(execFile);
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
let done = 0;
for (const [i, p] of order.entries()) {
  if (state[i] === 'there') {
    console.log(`there  ${p.name}@${p.version}`);
    continue;
  }
  if (!opts['dry-run']) {
    try {
      await run(npm, ['publish', join(dir, 'tarballs', p.file), '--access', 'public', '--tag', opts.tag, '--registry', `${registry}/`, '--ignore-scripts', ...(opts.provenance ? ['--provenance'] : [])], { cwd: dir, maxBuffer: 20_000_000 });
    } catch (err) {
      fail(`${p.name} was not published, ${done} before it were. Start the same run again to go on.\n${err.stderr ?? err.message}`);
    }
  }
  done += 1;
  console.log(`${opts['dry-run'] ? 'would publish' : 'published'}  ${p.name}@${p.version}`);
}
console.log(`release publish: ${done} ${opts['dry-run'] ? 'to publish' : 'published'}, ${order.length - done} there already, tag ${opts.tag}`);
