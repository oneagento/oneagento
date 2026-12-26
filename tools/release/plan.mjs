#!/usr/bin/env node
// Says whether a tag may be released, and under which names. The release workflow asks this first.
//
//   node tools/release/plan.mjs v1.0.0 --repository OWNER/NAME --name N --scope S [--private] [--notes FILE]
//
// Prints `key=value` lines for the workflow. Everything that is missing is listed at once.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** The text under `## <version>` in the changelog; a date may follow the version. */
export function releaseNotes(changelog, version) {
  const parts = changelog.split(/^## /m).slice(1);
  const part = parts.find((p) => p.split('\n', 1)[0].trim().split(/[\s(]/)[0].replace(/^\[|\]$/g, '') === version);
  return part?.slice(part.indexOf('\n') + 1).trim() ?? '';
}

export function releasePlan({ tag, repository = '', name = '', scope = '', isPrivate = false, changelog = '', files = [] }) {
  const problems = [];
  const [, version, core, pre] = /^v((\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?)$/.exec(tag ?? '') ?? [];
  if (!version || version === '0.0.0') problems.push(`the tag '${tag}' is not a version such as v1.0.0 or v1.0.0-rc.1`);
  for (const f of ['LICENSE', 'SECURITY.md']) if (!files.includes(f)) problems.push(`there is no ${f} file`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) problems.push('the repository is not given as OWNER/NAME');
  if (isPrivate) problems.push('the repository is private; npm gives provenance only to public ones');
  if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) problems.push('the npm name of the command is not set (repository variable RELEASE_NAME)');
  if (!/^@[a-z0-9][a-z0-9._-]*$/.test(scope)) problems.push('the npm scope of the packages is not set (repository variable RELEASE_SCOPE)');
  // A trial release may still have its text under "Unreleased".
  const notes = version ? releaseNotes(changelog, version) || (pre ? releaseNotes(changelog, 'Unreleased') : '') : '';
  if (version && !notes) problems.push(`CHANGELOG.md has no text under '## ${version}'`);
  if (problems.length) return { problems };
  const image = `ghcr.io/${repository.split('/')[0].toLowerCase()}/agento`;
  const names = pre ? [version] : [version, core.split('.').slice(0, 2).join('.'), 'latest'];
  return {
    problems,
    notes,
    outputs: {
      version,
      prerelease: String(Boolean(pre)),
      npm_tag: pre ? 'next' : 'latest',
      image,
      tags_slim: names.map((n) => `${image}:${n}`).join(' '),
      tags_full: names.map((n) => `${image}:${n === 'latest' ? 'full' : `${n}-full`}`).join(' '),
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const { values: o, positionals: [tag] } = parseArgs({ allowPositionals: true, options: { repository: { type: 'string' }, name: { type: 'string' }, scope: { type: 'string' }, private: { type: 'boolean', default: false }, notes: { type: 'string' } } });
  const plan = releasePlan({ tag, repository: o.repository, name: o.name, scope: o.scope, isPrivate: o.private, changelog: readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), files: ['LICENSE', 'SECURITY.md'].filter((f) => existsSync(join(root, f))) });
  if (plan.problems.length) {
    console.error(`release: not ready\n${plan.problems.map((p) => `- ${p}`).join('\n')}`);
    process.exit(1);
  }
  if (o.notes) writeFileSync(o.notes, `${plan.notes}\n`);
  for (const [k, v] of Object.entries(plan.outputs)) console.log(`${k}=${v}`);
}
