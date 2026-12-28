/** The parts of the release tools that decide something: licences, the SBOM, what may be released, and in which order. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

interface Component { 'bom-ref': string; type?: string; name?: string; version?: string; purl: string; licenses?: { license?: { id?: string }; expression?: string }[] }
interface Sbom { metadata: { component?: Component }; components: Component[]; dependencies: { ref: string; dependsOn: string[] }[] }
type Release = (sbom: Sbom, options: { version: string; command: string; rename: (name: string) => string | undefined; bundled?: { into: string; name: string; version: string; identifier?: string }[] }) => { sbom: Sbom; problems: string[] };
const { releaseSbom } = (await import(new URL('../../../tools/release/sbom.mjs', import.meta.url).href)) as { releaseSbom: Release };

const part = (name: string, licence?: string): Component => ({
  'bom-ref': `${name}@1.0.0`, purl: `pkg:npm/${name.replace('@', '%40')}@1.0.0`, ...(licence ? { licenses: [licence.includes(' ') ? { expression: licence } : { license: { id: licence } }] } : {}),
});
const ours = (name: string) => ({ 'bom-ref': `${name}@0.0.0`, purl: `pkg:npm/${name.replace('@', '%40')}@0.0.0` });
const release = (components: Component[], dependencies: Sbom['dependencies'] = []) =>
  releaseSbom({ metadata: {}, components: [ours('@oneagento/cli'), ...components], dependencies }, {
    version: '1.2.0', command: '@acme/agento', rename: (n) => (n === '@oneagento/testkit' ? undefined : n === '@oneagento/cli' ? '@acme/agento' : n.replace('@oneagento/', '@acme/')),
  });

it('stops at a licence nobody looked at', () => {
  expect(release([part('a', 'MIT'), part('b', '(GPL-3.0 OR MIT)'), part('@node-datachannel/linux-x64-gnu')]).problems).toEqual([]);
  expect(release([part('c', 'GPL-3.0')]).problems).toEqual(['c@1.0.0 has the licence GPL-3.0, which is not on the accepted list']);
  expect(release([part('d', '(MIT AND GPL-3.0)')]).problems).toHaveLength(1);
  expect(release([part('e')]).problems).toEqual(['e@1.0.0 names no licence']);
});

it('lists what is built into a package, and checks its licence too', () => {
  const web = { metadata: {}, components: [ours('@oneagento/cli'), ours('@oneagento/web'), part('react', 'MIT')], dependencies: [{ ref: '@oneagento/web@0.0.0', dependsOn: [] }] };
  const into = '@oneagento/web';
  const { sbom, problems } = releaseSbom(web, {
    version: '1.2.0', command: '@acme/agento', rename: (n) => (n === '@oneagento/cli' ? '@acme/agento' : n.replace('@oneagento/', '@acme/')),
    bundled: [{ into, name: 'react', version: '1.0.0', identifier: 'MIT' }, { into, name: '@fonts/one', version: '2.0.0', identifier: 'OFL-1.1' }, { into, name: 'bad', version: '1.0.0', identifier: 'GPL-3.0' }, { into, name: 'mute', version: '1.0.0' }],
  });
  expect(problems).toEqual(['bad@1.0.0 has the licence GPL-3.0, which is not on the accepted list', 'mute@1.0.0 names no licence']);
  expect(sbom.components.filter((c) => c['bom-ref'] === 'react@1.0.0')).toHaveLength(1);
  expect(sbom.dependencies.find((d) => d.ref === '@acme/web@1.2.0')?.dependsOn).toEqual(['react@1.0.0', '@fonts/one@2.0.0', 'bad@1.0.0', 'mute@1.0.0']);
});

it('names our packages as they are published, and leaves out what is not', () => {
  const { sbom } = release([ours('@oneagento/kernel'), ours('@oneagento/testkit'), part('zod', 'MIT')], [
    { ref: '@oneagento/cli@0.0.0', dependsOn: ['@oneagento/kernel@0.0.0', '@oneagento/testkit@0.0.0', 'zod@1.0.0'] },
    { ref: '@oneagento/testkit@0.0.0', dependsOn: [] },
  ]);
  expect(sbom.metadata.component).toMatchObject({ 'bom-ref': '@acme/agento@1.2.0', type: 'application', purl: 'pkg:npm/%40acme/agento@1.2.0' });
  expect(sbom.components.map((c) => c['bom-ref'])).toEqual(['@acme/kernel@1.2.0', 'zod@1.0.0']);
  expect(sbom.dependencies).toEqual([{ ref: '@acme/agento@1.2.0', dependsOn: ['@acme/kernel@1.2.0', 'zod@1.0.0'] }]);
});

interface Plan { problems: string[]; notes?: string; outputs?: Record<string, string> }
const { releasePlan } = (await import(new URL('../../../tools/release/plan.mjs', import.meta.url).href)) as { releasePlan: (o: Record<string, unknown>) => Plan };
const ready = { tag: 'v1.2.3', repository: 'Acme/agento', name: '@acme/agento', scope: '@acme', files: ['LICENSE', 'SECURITY.md'], changelog: '# Changelog\n\n## Unreleased\n\nsoon\n\n## 1.2.3 (2027-01-05)\n\n- it works\n\n## 1.2.30\n\nother\n' };

describe('what may be released', () => {
  it('names everything that is missing at once', () => {
    const { problems, outputs } = releasePlan({ tag: 'v1.2', isPrivate: true });
    expect(outputs).toBeUndefined();
    for (const p of ["'v1.2' is not a version", 'no LICENSE', 'no SECURITY.md', 'OWNER/NAME', 'private', 'RELEASE_NAME', 'RELEASE_SCOPE']) expect(problems.join('\n')).toContain(p);
    expect(releasePlan({ ...ready, tag: 'v1.2.4' }).problems).toEqual(["CHANGELOG.md has no text under '## 1.2.4'"]);
    expect(releasePlan({ ...ready, tag: 'v1.2.3; rm -rf /' }).problems).toHaveLength(1);
  });

  it('gives a release its notes, its tags and its image names', () => {
    const plan = releasePlan(ready);
    expect(plan.notes).toBe('- it works');
    expect(plan.outputs).toEqual({
      version: '1.2.3', prerelease: 'false', npm_tag: 'latest', image: 'ghcr.io/acme/agento',
      tags_slim: 'ghcr.io/acme/agento:1.2.3 ghcr.io/acme/agento:1.2 ghcr.io/acme/agento:latest',
      tags_full: 'ghcr.io/acme/agento:1.2.3-full ghcr.io/acme/agento:1.2-full ghcr.io/acme/agento:full',
    });
  });

  it('keeps a trial release away from people who take the latest', () => {
    const plan = releasePlan({ ...ready, tag: 'v2.0.0-rc.1' });
    expect(plan.notes).toBe('soon');
    expect(plan.outputs).toMatchObject({ npm_tag: 'next', tags_slim: 'ghcr.io/acme/agento:2.0.0-rc.1', tags_full: 'ghcr.io/acme/agento:2.0.0-rc.1-full' });
  });
});

describe('publishing to a registry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agento-publish-'));
  const run = promisify(execFile);
  /** What the registry holds: name → version → integrity, in the order it came. */
  const held: { name: string; version: string; integrity: string; tag: string }[] = [];
  let refuse = '';
  const server = createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? '').slice(1));
    const answer = (code: number, body: unknown) => void res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.method !== 'PUT') {
      const mine = held.filter((p) => p.name === name);
      return mine.length ? answer(200, { name, 'dist-tags': {}, versions: Object.fromEntries(mine.map((p) => [p.version, { name, version: p.version, dist: { integrity: p.integrity } }])) }) : answer(404, { error: 'not found' });
    }
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString())).on('end', () => {
      if (name === refuse) return answer(403, { error: 'not yours' });
      const doc = JSON.parse(body) as { versions: Record<string, { dist: { integrity: string } }>; 'dist-tags': Record<string, string> };
      for (const [version, m] of Object.entries(doc.versions)) held.push({ name, version, integrity: m.dist.integrity, tag: Object.keys(doc['dist-tags']).join() });
      answer(201, { ok: true });
    });
  });
  let url = '';
  const publish = (...args: string[]) =>
    run(process.execPath, [fileURLToPath(new URL('../../../tools/release/publish.mjs', import.meta.url)), '--dir', dir, '--registry', url, ...args], {
      env: { PATH: process.env.PATH, HOME: dir, npm_config_userconfig: join(dir, 'npmrc'), npm_config_cache: join(dir, 'cache') },
    }).then((r) => ({ code: 0, text: r.stdout }), (e: { code: number; stderr: string }) => ({ code: e.code, text: e.stderr }));

  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    writeFileSync(join(dir, 'npmrc'), `${url.slice(5)}/:_authToken=made-up\nupdate-notifier=false\n`);
    mkdirSync(join(dir, 'tarballs'));
    // The command first and the dependency last, as a build may list them.
    const wanted: [string, string, string[]][] = [
      ['agento-x', 'cli', ['@acme/engine', '@acme/kernel']], ['@acme/plugin', 'plugin', ['@acme/engine']],
      ['@acme/engine', 'engine', ['@acme/kernel']], ['@acme/kernel', 'kernel', []],
    ];
    const packages = await Promise.all(wanted.map(async ([name, folder, deps]) => {
      const at = join('packages', folder);
      mkdirSync(join(dir, at), { recursive: true });
      writeFileSync(join(dir, at, 'package.json'), JSON.stringify({ name, version: '1.0.0-rc.1', dependencies: Object.fromEntries(deps.map((d) => [d, '1.0.0-rc.1'])) }));
      const { stdout } = await run('npm', ['pack', '--json', '--pack-destination', join(dir, 'tarballs'), '--cache', join(dir, 'cache')], { cwd: join(dir, at) });
      const file = Object.values(JSON.parse(stdout) as Record<string, { filename: string }>)[0]?.filename ?? '';
      const integrity = `sha512-${createHash('sha512').update(readFileSync(join(dir, 'tarballs', file))).digest('base64')}`;
      return { name, version: '1.0.0-rc.1', file, integrity, dir: at };
    }));
    writeFileSync(join(dir, 'release.json'), JSON.stringify({ version: '1.0.0-rc.1', command: 'agento-x', packages }));
  }, 60_000);
  afterAll(() => void server.close());

  it('puts the command last, goes on after a failure, and never replaces a version', { timeout: 60_000 }, async () => {
    expect((await publish()).text).toContain('is a trial release; publish it with --tag next');
    expect((await publish('--tag', 'next', '--dry-run')).text).toContain('4 to publish, 0 there already');
    expect(held).toEqual([]);

    refuse = '@acme/plugin';
    const broken = await publish('--tag', 'next');
    expect(broken).toMatchObject({ code: 1, text: expect.stringContaining('@acme/plugin was not published, 2 before it were') as string });
    expect(held.map((p) => p.name)).toEqual(['@acme/kernel', '@acme/engine']);

    refuse = '';
    expect((await publish('--tag', 'next')).text).toContain('2 published, 2 there already, tag next');
    expect(held.map((p) => p.name)).toEqual(['@acme/kernel', '@acme/engine', '@acme/plugin', 'agento-x']);
    expect(new Set(held.map((p) => p.tag))).toEqual(new Set(['next']));

    for (const p of held) if (p.name === '@acme/engine') p.integrity = 'sha512-other';
    expect((await publish('--tag', 'next')).text).toContain('there already with other content: @acme/engine');
    expect(held).toHaveLength(4);
  });
});

it('uses only GitHub’s own actions for a release, each at an exact commit', () => {
  const uses = readFileSync(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf8').match(/uses: .+/g) ?? [];
  expect(uses.length).toBeGreaterThan(5);
  expect(uses.filter((u) => !/^uses: actions\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(u))).toEqual([]);
});
