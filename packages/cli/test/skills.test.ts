/** The skills for coding assistants: every configuration they hand out is valid for this version, and their links work. */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/index.ts';

const SKILLS = fileURLToPath(new URL('../../../skills/', import.meta.url));
const CONFIG = join(SKILLS, 'oneagento-config');
const AGENTS = readdirSync(join(CONFIG, 'references/agents')).sort();
const RECIPES = [...readFileSync(join(CONFIG, 'references/recipes.md'), 'utf8').matchAll(/```yaml\r?\n([\s\S]*?)```/g)].map((m) => m[1] ?? '');
const KEYS = { OPENROUTER_API_KEY: 'example-key', TELEGRAM_BOT_TOKEN: '123456:example-token' };

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function instance(yaml: string): string {
  const home = mkdtempSync(join(tmpdir(), 'agento-skill-'));
  homes.push(home);
  writeFileSync(join(home, 'agento.yaml'), yaml);
  return home;
}

async function agento(home: string, ...command: string[]): Promise<string> {
  let out = '';
  const print = (s: string) => void (out += `${s}\n`);
  const code = await main([...command, '--home', home], { env: KEYS, cwd: home, out: print, err: print });
  return `${code}\n${out}`;
}

describe('the skill oneagento-config', () => {
  it.each(AGENTS)('%s is a complete agent', async (file) => {
    const home = instance(readFileSync(join(CONFIG, 'references/agents', file), 'utf8'));
    expect(await agento(home, 'validate', '--strict')).toMatch(/^0\n/);
    expect(await agento(home, 'doctor')).toMatch(/^0\n[\s\S]*All systems ready\./);
  });

  it('names every ready-made agent in its table', () => {
    const table = readFileSync(join(CONFIG, 'references/agents.md'), 'utf8');
    for (const file of AGENTS) expect(table).toContain(`(agents/${file})`);
  });

  it.each(RECIPES.map((yaml, i) => [`${i + 1} (${/^\w+/.exec(yaml)?.[0]})`, yaml]))('recipe %s has only settings that exist', async (_name, yaml) => {
    const profile = /^profile:/m.test(yaml) ? '' : 'profile: personal\n';
    const home = instance(`apiVersion: agento/v1\nkind: Instance\n${profile}${yaml}`);
    expect(await agento(home, 'validate', '--strict')).toMatch(/^0\n/);
  });

  it('finds the recipes', () => {
    expect(RECIPES.length).toBeGreaterThan(10);
  });
});

it('links in the skills lead to files that exist', () => {
  const pages = readdirSync(SKILLS, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.md'));
  expect(pages.length).toBeGreaterThan(3);
  for (const page of pages) {
    const path = join(SKILLS, page);
    for (const [, target = ''] of readFileSync(path, 'utf8').matchAll(/\]\((?!https?:|#)([^)#]+)/g)) {
      expect(existsSync(join(dirname(path), target)), `${page}: ${target}`).toBe(true);
    }
  }
});
