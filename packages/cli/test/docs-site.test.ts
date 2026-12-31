/** The written documentation against the program: its settings load, its commands, options, routes and events exist. */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { EVENT_DESCRIPTIONS } from '@oneagento/contracts';
import { COMMANDS, OPTIONS } from '../src/help.ts';
import { main } from '../src/index.ts';
import { loadDataset } from '../src/eval/dataset.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const written = readdirSync(join(REPO, 'site'), { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.md') && !/^(reference|node_modules|\.vitepress)\b/.test(f)).map((f) => join('site', f));
const PAGES = [...written, 'README.md', 'examples/README.md'].map((path) => ({ path, text: readFileSync(join(REPO, path), 'utf8') }));

const undent = (text: string, by: string) => text.split('\n').map((l) => (l.startsWith(by) ? l.slice(by.length) : l)).join('\n');
const blocks = (text: string) => [...text.matchAll(/^( *)```(\w*)(?: \[([^\]]+)\])?\n([\s\S]*?)^\1```$/gm)].map((m) => ({ lang: m[2] ?? '', name: m[3], body: undent(m[4] ?? '', m[1] ?? '') }));
/** Every `agento …` line of the shell examples, and every one in running text. */
const commandsIn = (text: string) => [
  ...blocks(text).filter((b) => b.lang === 'bash').flatMap((b) => b.body.replace(/\\\n\s*/g, ' ').split('\n')).filter((l) => /^agento /.test(l)),
  ...[...text.replace(/```[\s\S]*?```/g, '').matchAll(/`(agento [^`]+)`/g)].map((m) => m[1] ?? ''),
].map((l) => l.replace(/\s+#.*$/, ''));

const FLAGS = new Set([...COMMANDS, ...OPTIONS].flat().join(' ').match(/--[a-z-]+/g));
/** The fixed words of each command: "a2a token issue <name>" is a2a, token, issue. */
const KNOWN = COMMANDS.map(([usage]) => usage.replace(/\[[^\]]*\]/g, '').split(' ').filter((w) => /^[a-z0-9|-]+$/.test(w) && !w.startsWith('--')).map((w) => w.split('|')));
const isCommand = (words: string[]) => KNOWN.some((k) => k.length > 0 && k.every((w, i) => w.includes(words[i] ?? '')));

describe.each(PAGES)('$path', ({ text }) => {
  it('shows commands and options that exist', () => {
    for (const line of commandsIn(text)) {
      const words = line.split(/\s+/).slice(1);
      const at = words.findIndex((w) => !w.startsWith('-'));
      if (at >= 0) expect(isCommand(words.slice(at)), line).toBe(true);
      for (const flag of words.filter((w) => w.startsWith('--'))) expect(FLAGS, line).toContain(flag);
    }
  });

  it('names routes and events that exist', () => {
    const routes = readFileSync(join(REPO, 'docs/openapi.yaml'), 'utf8').match(/^ {2}\/\S+(?=:$)/gm)?.map((r) => new RegExp(`^${r.trim().replace(/\{[^}]+\}/g, '[^/]+')}$`)) ?? [];
    for (const [, route = ''] of text.matchAll(/(\/api\/v2\/[\w/<>{}.-]*[\w>}])/g)) {
      if (['/api/v2/ws', '/api/v2/openapi.json'].includes(route)) continue;
      expect(routes.some((r) => r.test(route)), route).toBe(true);
    }
    for (const [, event = ''] of text.matchAll(/`((?:text|tool|turn|message|session|approval|subagent|compaction)\.\w+)`/g)) expect(Object.keys(EVENT_DESCRIPTIONS)).toContain(event);
  });

  it('shows settings that load without a problem', async () => {
    for (const { lang, name, body } of blocks(text)) {
      if (lang !== 'yaml') continue;
      const root = mkdtempSync(join(tmpdir(), 'agento-docs-'));
      const file = join(root, name ?? 'agento.yaml');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body);
      if (name?.startsWith('evals/')) {
        expect(loadDataset(file).length).toBeGreaterThan(0);
        continue;
      }
      // Files of Docker and Kubernetes: only that they are YAML can be said here.
      if (name === 'compose.yaml' || name === 'deployment.yaml') {
        expect(parse(body)).toBeTypeOf('object');
        continue;
      }
      expect(name ?? 'agento.yaml', 'every YAML example says which file it belongs in').toBe('agento.yaml');
      for (const [, prompt = ''] of body.matchAll(/instruction_file: ([\w/.-]+)/g)) {
        mkdirSync(dirname(join(root, prompt)), { recursive: true });
        writeFileSync(join(root, prompt), 'A prompt.');
      }
      const env = Object.fromEntries([...body.matchAll(/\$\{secret:(\w+)\}/g)].map((m) => [m[1] ?? '', 'x']));
      let out = '';
      const print = (s: string) => void (out += `${s}\n`);
      const code = await main(['validate', '--strict', '--home', root], { env, cwd: root, out: print, err: print });
      expect(`${code} ${out}`, body).toMatch(/^0 /);
    }
  });
});

it('the help names every option the program takes', () => {
  const taken = [...readFileSync(join(REPO, 'packages/cli/src/main.ts'), 'utf8').matchAll(/^ {8}'?([a-z-]+)'?: \{ type: '/gm)].map((m) => `--${m[1]}`);
  expect(taken.length).toBeGreaterThan(20);
  expect(taken.filter((f) => !FLAGS.has(f))).toEqual([]);
});

it('every page is in the sidebar, and every entry of the sidebar has a page', () => {
  const config = readFileSync(join(REPO, 'site/.vitepress/config.ts'), 'utf8');
  const links = new Set([...config.matchAll(/link: '\/([^']+)'/g)].map((m) => `site/${(m[1] ?? '').replace(/\/$/, '/index')}.md`));
  const pages = readdirSync(join(REPO, 'site'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.md') && !/^(node_modules|\.vitepress)\b/.test(f) && f !== 'index.md').map((f) => `site/${f}`);
  expect([...links].sort()).toEqual(pages.sort());
});
