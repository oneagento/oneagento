// What a release is made of: every package, its version, checksum and licence, as CycloneDX JSON.
// It comes from package-lock.json, the versions this release was built and tested with, and it is
// what the Docker images contain. npm may pick newer ones, within the ranges, when somebody installs.
import { execFileSync } from 'node:child_process';

/**
 * Licences that ask no more than to be named; MPL-2.0, which covers changes to its own files only; and
 * OFL-1.1, for fonts, which may be passed on with a program but not sold on their own.
 */
const ACCEPTED = new Set(['MIT', 'MIT-0', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'CC0-1.0', 'Unlicense', 'BlueOak-1.0.0', 'Python-2.0', 'MPL-2.0', 'OFL-1.1']);
/** Packages whose manifest names no licence npm can read, looked up by hand in their LICENSE file. */
const LOOKED_UP = [[/^(?:node-datachannel|@node-datachannel\/.+)$/, 'MPL-2.0']];

const nameOf = (c) => decodeURIComponent(c.purl.replace(/^pkg:npm\//, '').replace(/@[^@]*$/, ''));
/** `MIT OR X` is fine when one of them is; `AND` when all are. */
const accepted = (expression) => expression.replace(/[()]/g, '').split(' OR ').some((o) => o.split(' AND ').every((l) => ACCEPTED.has(l.trim())));

/**
 * @param sbom what `npm sbom` made of the workspace
 * @param options.version the version of this release
 * @param options.bundled what is built into a package instead of installed beside it: `{into, name, version, identifier}`
 * @param options.rename gives the name one of our packages has on npm, or undefined when it is not published
 */
export function releaseSbom(sbom, { version, command, rename, bundled = [] }) {
  const refs = new Map();
  const problems = [];
  const components = [];
  for (const c of sbom.components) {
    const name = nameOf(c);
    if (name.startsWith('@oneagento/')) {
      const published = rename(name);
      if (!published) {
        refs.set(c['bom-ref'], undefined);
        continue;
      }
      const ref = `${published}@${version}`;
      refs.set(c['bom-ref'], ref);
      const [group, short] = published.startsWith('@') ? published.split('/') : [undefined, published];
      components.push({ 'bom-ref': ref, type: published === command ? 'application' : 'library', ...(group ? { group } : {}), name: short, version, scope: 'required', purl: `pkg:npm/${published.replace('@', '%40')}@${version}` });
      continue;
    }
    refs.set(c['bom-ref'], c['bom-ref']);
    const found = LOOKED_UP.find(([re]) => re.test(name));
    const licenses = c.licenses?.length ? c.licenses : found ? [{ license: { id: found[1] } }] : [];
    const said = licenses.map((l) => l.expression ?? l.license?.id ?? l.license?.name);
    if (!said.length) problems.push(`${c['bom-ref']} names no licence`);
    for (const l of said) if (!accepted(l)) problems.push(`${c['bom-ref']} has the licence ${l}, which is not on the accepted list`);
    components.push({ ...c, licenses });
  }
  const dependencies = sbom.dependencies.filter((d) => refs.get(d.ref)).map((d) => ({ ref: refs.get(d.ref), dependsOn: d.dependsOn.map((r) => refs.get(r)).filter(Boolean) }));
  for (const { into, name, version: v, identifier } of bundled) {
    const ref = `${name}@${v}`;
    if (!identifier) problems.push(`${ref} names no licence`);
    else if (!accepted(identifier)) problems.push(`${ref} has the licence ${identifier}, which is not on the accepted list`);
    if (!components.some((c) => c['bom-ref'] === ref)) {
      const [group, short] = name.startsWith('@') ? name.split('/') : [undefined, name];
      components.push({ 'bom-ref': ref, type: 'library', ...(group ? { group } : {}), name: short, version: v, scope: 'required', purl: `pkg:npm/${name.replace('@', '%40')}@${v}`, licenses: identifier ? [/ (?:OR|AND) /.test(identifier) ? { expression: identifier } : { license: { id: identifier } }] : [] });
      dependencies.push({ ref, dependsOn: [] });
    }
    dependencies.find((d) => d.ref === `${rename(into)}@${version}`)?.dependsOn.push(ref);
  }
  const main = `${command}@${version}`;
  return {
    problems,
    sbom: { ...sbom, metadata: { ...sbom.metadata, component: components.find((c) => c['bom-ref'] === main) }, components: components.filter((c) => c['bom-ref'] !== main), dependencies },
  };
}

/** Asks npm for the workspace's packages, without what only development needs. */
export function workspaceSbom(root) {
  return JSON.parse(execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['sbom', '--sbom-format', 'cyclonedx', '--omit', 'dev', '--package-lock-only'], { cwd: root, encoding: 'utf8', maxBuffer: 50_000_000 }));
}
