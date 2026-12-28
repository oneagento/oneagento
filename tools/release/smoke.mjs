#!/usr/bin/env node
/* global fetch, setTimeout, clearTimeout */
// Installs a release build the way a person would, and uses it: `npm install -g`, `agento init`,
// a running agent that answers, every optional plugin through `agento plugin add`, and the types a
// plugin author compiles against. Nothing of this workspace is used, and nothing outside a
// temporary folder is written.
//
//   npm run release:smoke -- [--dir DIR] [--cache DIR] [--keep]
// --cache keeps npm's downloads for the next run (not where the user's own npm keeps them).
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startRegistry } from './registry.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { values: opts } = parseArgs({ options: { dir: { type: 'string', default: join(root, 'dist') }, cache: { type: 'string' }, keep: { type: 'boolean', default: false } } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const registry = await startRegistry(opts.dir);
const { version, command, packages } = registry.release;
const scope = packages.find((p) => p.name.startsWith('@')).name.split('/')[0];
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'agento-smoke-')));
const at = (...p) => join(tmp, ...p);
const instance = at('instance');
for (const d of ['home', 'prefix', 'consumer']) mkdirSync(at(d));
writeFileSync(at('npmrc'), `registry=${registry.url}/\nprefix=${at('prefix')}\ncache=${opts.cache ? resolve(opts.cache) : at('npm-cache')}\nfund=false\naudit=false\nupdate-notifier=false\n`);
const bin = process.platform === 'win32' ? at('prefix') : at('prefix', 'bin');
// Only what a fresh account would have: no keys, no settings and no home folder of this machine.
const env = { HOME: at('home'), USERPROFILE: at('home'), TMPDIR: tmp, LANG: 'C.UTF-8', npm_config_userconfig: at('npmrc'), PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) };

const run = (cmd, args, { cwd = at('home'), timeout = 240_000 } = {}) => new Promise((done) => {
  execFile(cmd, args, { cwd, env, timeout, maxBuffer: 20_000_000 }, (err, stdout, stderr) => done({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr, text: `${stdout}${stderr}` }));
});
const agento = (...args) => run('agento', [...args, '--home', instance]);

const results = [];
/** Runs one check; `fn` throws, or returns a short note. */
async function check(name, fn) {
  const t = Date.now();
  try {
    results.push({ name, ok: true, note: (await fn()) ?? '', ms: Date.now() - t });
  } catch (err) {
    results.push({ name, ok: false, note: err.message, ms: Date.now() - t });
  }
  const r = results.at(-1);
  console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name} (${(r.ms / 1000).toFixed(1)} s)${r.note ? `: ${r.note}` : ''}`);
  return r.ok;
}
const expect = (ok, text) => {
  if (!ok) throw new Error(text);
};
const passed = (r, what) => expect(r.code === 0, `${what} ended with ${r.code}:\n${r.text.slice(-3000)}`);

// A model on this machine, so the agent can answer without a key.
const model = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  if (!req.url.endsWith('/chat/completions')) return void res.writeHead(404).end('{}');
  const { model: name } = JSON.parse(body);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (o) => res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: name, ...o })}\n\n`);
  send({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Smoke answer.' }, finish_reason: null }] });
  send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
  res.end('data: [DONE]\n\n');
});
await new Promise((r) => model.listen(0, '127.0.0.1', r));

const freePort = () => new Promise((r) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => r(port));
  });
});

let server;
let log = '';
/** Starts `agento run`, waits until it is ready, runs `fn(url)`, then stops it and checks a clean end. */
async function whileRunning(fn) {
  log = '';
  server = spawn('agento', ['run', '--home', instance], { cwd: at('home'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [server.stdout, server.stderr]) s.on('data', (d) => (log += d));
  const ended = new Promise((r) => server.once('exit', (code, signal) => r({ code, signal })));
  let gone;
  void ended.then((e) => (gone = e));
  /** SIGTERM must end it by itself, with exit code 0. */
  const stop = async () => {
    if (!gone) server.kill('SIGTERM');
    const kill = setTimeout(() => server.kill('SIGKILL'), 20_000);
    await ended;
    clearTimeout(kill);
    server = undefined;
    expect(gone.signal !== 'SIGKILL', 'agento run did not stop within 20 s of SIGTERM');
    expect(gone.code === 0, `agento run ended with ${JSON.stringify(gone)}:\n${log.slice(-3000)}`);
  };
  let result;
  try {
    const info = at('instance', 'state', 'server.json');
    let url;
    for (const until = Date.now() + 60_000; ; await sleep(100)) {
      expect(!gone, `agento run ended early (${JSON.stringify(gone)}):\n${log.slice(-3000)}`);
      expect(Date.now() < until, `agento run was not ready in 60 s:\n${log.slice(-3000)}`);
      if (!url && existsSync(info)) url = `http://127.0.0.1:${JSON.parse(readFileSync(info, 'utf8')).port}`;
      if (url && (await fetch(`${url}/health/ready`).then((r) => r.ok, () => false))) break;
    }
    result = await fn(url);
  } catch (err) {
    await stop().catch(() => {}); // the first failure is the one to report
    throw err;
  }
  await stop();
  return result;
}
const health = async (url) => (await fetch(`${url}/health`, { headers: { authorization: `Bearer ${readFileSync(at('instance', 'state', 'admin-token'), 'utf8').trim()}` } })).json();
const stopAll = () => server?.kill('SIGKILL');
process.on('exit', stopAll);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(130));

const pluginNames = readdirSync(join(root, 'plugins')).filter((d) => packages.some((p) => p.name === `${scope}/${d}`)).map((d) => `${scope}/${d}`);
try {
  const installed = await check(`npm install -g ${command}`, async () => {
    passed(await run('npm', ['install', '-g', command]), 'npm install');
    expect(existsSync(join(bin, 'agento')) || existsSync(join(bin, 'agento.cmd')), 'there is no agento command');
    expect(!registry.asked.some((n) => pluginNames.includes(n)), 'an optional plugin was installed with the core');
  });
  if (installed) {
    // The types are for plugin authors: they must compile against the packages alone.
    const types = check('a plugin compiles against the published types', async () => {
      writeFileSync(at('consumer', 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
      passed(await run('npm', ['install', `${scope}/kernel`, `${scope}/engine`, `${scope}/config`, `${scope}/client`, 'zod@4'], { cwd: at('consumer') }), 'npm install');
      writeFileSync(at('consumer', 'index.ts'), `import type { Feature } from '${scope}/config';\nimport { TOOLS } from '${scope}/engine';\nimport type { ToolDefinition } from '${scope}/engine';\nimport type { AgentoPlugin } from '${scope}/kernel';\nimport { z } from 'zod';\nconst input = z.object({ who: z.string() });\nconst hello: ToolDefinition<typeof input> = { name: 'hello', description: 'Says hello', input, meta: { group: 'hello', modes: ['r'], criticality: 'low', permission: 'auto' }, execute: ({ who }) => \`Hello \${who.toUpperCase()}\` };\nconst plugin: AgentoPlugin = { name: 'hello', setup(ctx) { ctx.services.get(TOOLS).add(hello); } };\nexport const agentoFeature = (): Feature => ({ name: 'hello', plugin });\n// @ts-expect-error a wrong type must still be noticed, or the declarations are not being read\nexport const wrong: Feature = { name: 1 };\n`);
      writeFileSync(at('consumer', 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'NodeNext', strict: true, noEmit: true, skipLibCheck: true, types: ['node'], typeRoots: [join(root, 'node_modules/@types')] }, files: ['index.ts'] }));
      passed(await run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', at('consumer')]), 'tsc');
    });
    await check('agento --version', async () => {
      const r = await run('agento', ['--version']);
      passed(r, 'agento --version');
      expect(r.stdout.trim() === version, `it says ${r.stdout.trim()}, the release is ${version}`);
    });
    await check('agento init, validate', async () => {
      passed(await agento('init'), 'agento init');
      const config = at('instance', 'agento.yaml');
      writeFileSync(config, `${readFileSync(config, 'utf8')}\nproviders: [{ id: local, type: openai-compatible, base_url: "http://127.0.0.1:${model.address().port}/v1" }]\nmodels: [{ id: main, provider: local, model: smoke }]\nserver: { port: ${await freePort()} }\n`);
      passed(await agento('validate'), 'agento validate');
    });
    await check('agento eval --list finds its starter cases', async () => passed(await agento('eval', '--list'), 'agento eval --list'));
    await check('agento run is ready, answers and stops cleanly', () => whileRunning(async (url) => {
      const h = await health(url);
      expect(h.version === version && h.health === 'ok', `health: ${JSON.stringify(h).slice(0, 2000)}`);
      const r = await agento('task', 'Say something');
      passed(r, 'agento task');
      expect(r.stdout.includes('Smoke answer.'), `the answer was ${r.text}`);
    }));
    await types;
    await check(`agento plugin add, all ${pluginNames.length}`, async () => {
      for (const name of pluginNames) {
        const r = await agento('plugin', 'add', name);
        passed(r, `agento plugin add ${name}`);
        const got = JSON.parse(readFileSync(at('instance', 'plugins', 'node_modules', name, 'package.json'), 'utf8')).version;
        expect(got === version, `${name} was installed in version ${got}`);
      }
    });
    await check('agento run loads every plugin', () => whileRunning(async (url) => {
      const h = await health(url);
      const plugins = JSON.parse((await agento('plugin', 'list', '--json')).stdout).plugins;
      const off = plugins.filter((p) => p.status !== 'loaded');
      expect(plugins.length === pluginNames.length && !off.length, `not loaded: ${JSON.stringify(off)} of ${plugins.length}`);
      // Redis has no server here; everything else must at least start.
      const failed = h.components.filter((c) => c.status === 'failed' && !/redis/.test(c.component));
      expect(!failed.length, `failed: ${JSON.stringify(failed)}`);
      const page = await fetch(`${url}/`);
      const script = /src="\.\/(assets\/[^"]+\.js)"/.exec(await page.text())?.[1];
      expect(page.ok && script && (await fetch(`${url}/ui/${script}`)).ok, 'the web app is not served');
      return `${plugins.length} loaded`;
    }));
    await check('a plugin left behind by an upgrade is named, and updated', async () => {
      const [name] = pluginNames;
      const manifest = at('instance', 'plugins', 'node_modules', name, 'package.json');
      const edit = (file, change) => {
        const json = JSON.parse(readFileSync(file, 'utf8'));
        change(json);
        writeFileSync(file, JSON.stringify(json, null, 2));
      };
      // As if an older release had installed it: in the package, and in what npm wrote down about it.
      const old = '0.0.1-old';
      edit(manifest, (m) => (m.version = old));
      edit(at('instance', 'plugins', 'package.json'), (m) => (m.dependencies[name] = old));
      edit(at('instance', 'plugins', 'package-lock.json'), (l) => {
        l.packages[''].dependencies[name] = old;
        l.packages[`node_modules/${name}`].version = old;
      });
      rmSync(at('instance', 'plugins', 'node_modules', '.package-lock.json'));
      const r = await agento('doctor');
      expect(r.text.includes(`${name} is version ${old}, this agento is ${version}`), `agento doctor said:\n${r.text}`);
      passed(await agento('plugin', 'add', name), 'agento plugin add');
      const now = JSON.parse(readFileSync(manifest, 'utf8')).version;
      expect(now === version, `it is still ${now}`);
    });
    await check('agento plugin remove', async () => {
      passed(await agento('plugin', 'remove', pluginNames[0]), 'agento plugin remove');
      expect(!existsSync(at('instance', 'plugins', 'node_modules', pluginNames[0])), 'it is still installed');
    });
  }
} finally {
  model.closeAllConnections();
  model.close();
  await registry.close();
  if (opts.keep) console.log(`kept: ${tmp}`);
  else rmSync(tmp, { recursive: true, force: true });
}
const failures = results.filter((r) => !r.ok).length;
console.log(`release smoke: ${failures} errors`);
process.exit(failures ? 1 : 0);
