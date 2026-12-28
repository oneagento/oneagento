#!/usr/bin/env node
// Builds the npm packages: compiles packages/* and plugins/* to JavaScript with type
// declarations, writes a manifest for publishing next to each, and packs them as .tgz files. The
// SBOM (sbom.cdx.json) lists what they are made of; a licence nobody looked at stops the build.
//
//   npm run release:build -- [--out DIR] [--version X] [--name N] [--scope S] [--repository OWNER/NAME]
//                            [--publishable]
//
// In the workspace every package runs from its TypeScript sources; Node does not strip types
// inside node_modules, so an installed package has to be JavaScript.
//
// --name and --scope are the names on npm of the `agento` command and of the other packages.
// --repository says where the sources are; npm compares it with the place a release came from.
// Without --publishable every manifest says "private": true, so a stray `npm publish` is refused.
import { execFile, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { releaseSbom, workspaceSbom } from './sbom.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const { values: opts } = parseArgs({
  options: {
    out: { type: 'string', default: join(root, 'dist') },
    version: { type: 'string', default: readJson(join(root, 'packages/cli/package.json')).version },
    name: { type: 'string', default: 'agento' },
    scope: { type: 'string', default: '@oneagento' },
    repository: { type: 'string' },
    publishable: { type: 'boolean', default: false },
  },
});
const fail = (text) => {
  console.error(`release build: ${text}`);
  process.exit(1);
};
const licence = join(root, 'LICENSE');
if (opts.publishable && !existsSync(licence)) fail('no LICENSE file; a package that is published needs one');
if (opts.publishable && opts.version === '0.0.0') fail('give the release its version (--version 1.0.0)');
if (opts.publishable && !opts.repository) fail('say where the sources are (--repository OWNER/NAME)');
if (!/^@[a-z0-9][a-z0-9._-]*$/.test(opts.scope)) fail(`'${opts.scope}' is not an npm scope`);

const out = resolve(opts.out);
const marker = join(out, '.agento-release');
if (existsSync(out)) {
  // Only a folder this script made is cleared.
  if (!existsSync(marker) && readdirSync(out).length) fail(`${out} exists and was not made by this script; choose another --out`);
  rmSync(out, { recursive: true });
}
mkdirSync(out, { recursive: true });
writeFileSync(marker, '');

const COMMAND = '@oneagento/cli';
const NOT_PUBLISHED = new Set(['@oneagento/testkit']);
const nameOf = (n) => (n === COMMAND ? opts.name : n.replace(/^@oneagento\//, `${opts.scope}/`));
/** The names of our packages in code, texts and declarations, when they are published under another scope. */
const rename = (text) => (opts.scope === '@oneagento' ? text : text.replaceAll('@oneagento/', `${opts.scope}/`));

// The web app is built first: its package carries the pages, not the parts they are made of.
const webApp = '@oneagento/web';
const pages = join(root, 'plugins/web/pages');
const vite = spawnSync(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', join(root, 'plugins/web/app'), '--logLevel', 'warn'], { cwd: root, encoding: 'utf8' });
if (vite.status !== 0) fail(`the web app does not build:\n${vite.stdout}${vite.stderr}`);
const bundled = readJson(join(pages, 'licenses.json')).map(({ name, version, identifier }) => ({ into: webApp, name, version, identifier }));

const { sbom, problems } = releaseSbom(workspaceSbom(root), { bundled, version: opts.version, command: opts.name, rename: (n) => (NOT_PUBLISHED.has(n) ? undefined : nameOf(n)) });
if (problems.length) fail(`look at these licences, then add them to tools/release/sbom.mjs or drop the package:\n${problems.join('\n')}`);
writeFileSync(join(out, 'sbom.cdx.json'), `${JSON.stringify(sbom, null, 2)}\n`);

const emit = join(out, 'emit');
const tsc = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tools/release/tsconfig.json'), '--outDir', emit], { cwd: root, encoding: 'utf8' });
if (tsc.status !== 0) fail(`the sources do not compile:\n${tsc.stdout}${tsc.stderr}`);

const sources = ['packages', 'plugins'].flatMap((g) => readdirSync(join(root, g)).map((d) => join(g, d))).filter((d) => existsSync(join(root, d, 'package.json')));
const staged = [];
for (const dir of sources) {
  const pkg = readJson(join(root, dir, 'package.json'));
  if (NOT_PUBLISHED.has(pkg.name)) continue;
  const target = join(out, 'packages', dir.split(/[\\/]/).at(-1));
  mkdirSync(target, { recursive: true });
  cpSync(join(emit, dir, 'src'), join(target, 'dist'), { recursive: true });
  for (const extra of (pkg.files ?? []).filter((f) => f !== 'dist')) cpSync(join(root, dir, extra), join(target, extra), { recursive: true });
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  for (const file of walk(target)) {
    const before = readFileSync(file, 'utf8');
    // The launcher is plain JavaScript that starts the sources in the workspace, and the build here.
    const after = rename(file.endsWith('.mjs') ? before.replace(/'\.\.\/src\/([\w/-]+)\.ts'/g, "'../dist/$1.js'") : before);
    if (after !== before) writeFileSync(file, after);
  }
  const pinned = (deps) => Object.fromEntries(Object.entries(deps ?? {}).map(([n, v]) => (n.startsWith('@oneagento/') ? [nameOf(n), opts.version] : [n, v])));
  const manifest = {
    name: nameOf(pkg.name),
    version: opts.version,
    ...(opts.publishable ? {} : { private: true }),
    description: pkg.description ?? (pkg.name === COMMAND ? 'Run your own AI agents: chat, tools, memory, channels and schedules, on a laptop or a server.' : `Part of OneAgento (${pkg.name.slice('@oneagento/'.length)}).`),
    ...(existsSync(licence) ? { license: pkg.license ?? readJson(join(root, 'package.json')).license ?? 'SEE LICENSE IN LICENSE' } : {}),
    ...(opts.repository ? {
      homepage: `https://github.com/${opts.repository}#readme`,
      bugs: `https://github.com/${opts.repository}/issues`,
      repository: { type: 'git', url: `git+https://github.com/${opts.repository}.git`, directory: dir.replaceAll('\\', '/') },
    } : {}),
    type: 'module',
    engines: readJson(join(root, 'package.json')).engines,
    ...(pkg.bin ? { bin: pkg.bin } : {}),
    exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' }, './package.json': './package.json' },
    files: [...new Set(['dist', ...(pkg.files ?? [])])],
    dependencies: pinned(pkg.dependencies),
    ...(pkg.peerDependencies ? { peerDependencies: pinned(pkg.peerDependencies) } : {}),
    ...(pkg.optionalDependencies ? { optionalDependencies: pinned(pkg.optionalDependencies) } : {}),
    ...(opts.publishable ? { publishConfig: { access: 'public' } } : {}),
  };
  writeFileSync(join(target, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  if (existsSync(licence)) cpSync(licence, join(target, 'LICENSE'));
  if (pkg.name === COMMAND) for (const f of ['README.md', 'CHANGELOG.md']) if (existsSync(join(root, f))) cpSync(join(root, f), join(target, f));
  // Nothing may still point at a TypeScript source: it would only work in this workspace.
  for (const file of walk(target).filter((f) => /\.m?js$/.test(f))) {
    const left = /(?:from|import\()\s*'(\.[^']*\.ts)'/.exec(readFileSync(file, 'utf8'));
    if (left) fail(`${relative(out, file)} still imports ${left[1]}`);
  }
  staged.push({ dir: target, name: manifest.name, version: manifest.version });
}
rmSync(emit, { recursive: true });

const tarballs = join(out, 'tarballs');
mkdirSync(tarballs);
const run = promisify(execFile);
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const queue = [...staged];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let p = queue.shift(); p; p = queue.shift()) {
    const { stdout } = await run(npm, ['pack', '--json', '--ignore-scripts', '--pack-destination', tarballs, '--cache', join(out, 'npm-cache')], { cwd: p.dir });
    const [info] = Object.values(JSON.parse(stdout));
    Object.assign(p, { file: info.filename, integrity: info.integrity, shasum: info.shasum, size: info.size });
  }
}));
rmSync(join(out, 'npm-cache'), { recursive: true, force: true });
writeFileSync(join(out, 'release.json'), `${JSON.stringify({ version: opts.version, command: opts.name, packages: staged.map(({ dir, ...p }) => ({ ...p, dir: relative(out, dir) })) }, null, 2)}\n`);
console.log(`release build: ${staged.length} packages, version ${opts.version}, ${Math.round(staged.reduce((n, p) => n + p.size, 0) / 1024)} KB packed, SBOM of ${sbom.components.length} parts, in ${relative(process.cwd(), out) || '.'}`);
