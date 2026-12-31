#!/usr/bin/env node
// Enforces the layer rule from docs/architecture/01-overview.md §4: a package may depend
// only on packages in a lower layer (or the same layer when listed in SAME_LAYER_OK).
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAYERS = {
  client: 0,
  contracts: 0,
  kernel: 1, config: 1, store: 1,
  llm: 2, auth: 2, memory: 2, network: 2,
  // The one-time Python importer (ADR 0028) reads Python files and writes through the store only.
  migrate: 2,
  engine: 3,
  'tools-core': 4,
  // MCP brings tools into the engine and serves the engine over MCP, so it sits beside tools-core.
  mcp: 4,
  // A2A serves the engine to other agents and gives it tools to call them (ADR 0018), like mcp.
  a2a: 4,
  // P2P links agents over WebSocket (ADR 0019): routes on the public surface and tools, like a2a.
  p2p: 4,
  // Triggers start turns through the engine's hub and offer scheduling tools, so they sit beside tools-core (ADR 0008).
  triggers: 4,
  server: 4, 'channel-cli': 4, 'channel-telegram': 4, 'channel-discord': 4,
  // The shared chat-channel core reads alerts and the heartbeat (/continue, /heartbeat) and adds routes (ADR 0015).
  channels: 4,
  cli: 5,
  testkit: 9,
};
// mcp adds HTTP routes (client status now, the /mcp endpoint next) through the server's extension point.
// llm signs in at providers with the same `auth` block every configured address takes.
// memory embeds through the LLM gateway (and later asks the summarizer model to reconcile facts).
const SAME_LAYER_OK = new Set(['config>kernel', 'store>kernel', 'store>config', 'mcp>server', 'a2a>server', 'a2a>tools-core', 'p2p>server', 'p2p>tools-core', 'p2p>triggers', 'memory>llm', 'llm>auth', 'triggers>server', 'tools-core>server',
  'channels>server', 'channels>triggers', 'channel-telegram>channels', 'channel-telegram>triggers', 'channel-telegram>server', 'channel-discord>channels', 'channel-discord>triggers']);

const errors = [];
/**
 * Packages from npm that a source file imports but its package.json does not declare. In this
 * workspace such an import still resolves; installed from npm it would not.
 */
const undeclared = (text, pkg) => {
  // The testkit is never published, so what it needs may be a development dependency.
  const declared = new Set(Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...(pkg.name === '@oneagento/testkit' ? pkg.devDependencies : {}) }));
  const names = [/^(?:import|export|\})(?: [^'\n;=(]*)? from '([^'\n]+)'/gm, /^import '([^'\n]+)'/gm, /\bimport\('([^'\n]+)'\)/g].flatMap((re) => [...text.matchAll(re)].map((m) => m[1]));
  return [...new Set(names.filter((n) => !/^(?:\.|node:|@oneagento\/)/.test(n)).map((n) => n.split('/').slice(0, n.startsWith('@') ? 2 : 1).join('/')))].filter((n) => !declared.has(n));
};
// The image installs each workspace's dependencies from its package.json, copied one by one (#54).
const dockerfile = existsSync(join(root, 'Dockerfile')) ? readFileSync(join(root, 'Dockerfile'), 'utf8') : '';
// The slim image is the last stage; what is built into it is that stage and those it takes from.
const slimStages = (() => {
  const stages = new Map();
  let name;
  for (const line of dockerfile.split('\n')) {
    const from = /^FROM (\S+)(?: AS (\S+))?/i.exec(line);
    if (from) stages.set((name = from[2] ?? String(stages.size)), { base: from[1], text: '' });
    else if (name && !line.startsWith('#')) stages.get(name).text += `${line}\n`;
  }
  const seen = new Set();
  const visit = (n) => {
    if (seen.has(n) || !stages.has(n)) return;
    seen.add(n);
    visit(stages.get(n).base);
    for (const m of stages.get(n).text.matchAll(/--from=(\S+)/g)) visit(m[1]);
  };
  if (name) visit(name);
  return [...seen].map((n) => stages.get(n).text).join('');
})();
if (dockerfile) for (const m of dockerfile.matchAll(/^FROM (\S+)/gm)) if (/[:/]/.test(m[1]) && !/@sha256:[0-9a-f]{64}$/.test(m[1])) errors.push(`Dockerfile: ${m[1]} is not pinned by digest`);
for (const dir of readdirSync(join(root, 'packages'))) {
  const file = join(root, 'packages', dir, 'package.json');
  if (!existsSync(file)) continue;
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  if (!(dir in LAYERS)) { errors.push(`${dir}: not assigned to a layer in tools/layer-check`); continue; }
  if (dockerfile && !dockerfile.includes(`COPY packages/${dir}/package.json packages/${dir}/`)) errors.push(`${dir}: no 'COPY packages/${dir}/package.json packages/${dir}/' line in the Dockerfile`);
  // Every @oneagento import in the sources must be a declared dependency, so the layer rule sees it.
  const declared = new Set(Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.devDependencies }));
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.ts') ? [join(d, e.name)] : []));
  const src = join(root, 'packages', dir, 'src');
  if (existsSync(src)) {
    for (const f of walk(src)) {
      // Plan and issue ids belong in commits; a comment names the ADR or spec section instead.
      const planId = /\b(?:P\d-\d{2}|ISS-(?:AC-)?\d+|WP-[A-Z]+-\d+)\b/.exec(readFileSync(f, 'utf8'));
      if (planId) errors.push(`${f.slice(root.length + 1)} mentions ${planId[0]}: say what it means instead`);
      for (const m of readFileSync(f, 'utf8').matchAll(/from '(@oneagento\/[a-z-]+)'/g)) {
        if (m[1] !== pkg.name && !declared.has(m[1])) errors.push(`${dir}: ${f.slice(root.length + 1)} imports ${m[1]}, which package.json does not declare`);
      }
      for (const n of undeclared(readFileSync(f, 'utf8'), pkg)) errors.push(`${dir}: ${f.slice(root.length + 1)} imports ${n}, which package.json does not declare`);
    }
  }
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies })) {
    if (!dep.startsWith('@oneagento/')) continue;
    const name = dep.slice('@oneagento/'.length);
    if (!(name in LAYERS)) { errors.push(`${dir} → ${name}: unknown package`); continue; }
    const ok = LAYERS[name] < LAYERS[dir] || SAME_LAYER_OK.has(`${dir}>${name}`);
    if (!ok) errors.push(`${dir} (layer ${LAYERS[dir]}) must not depend on ${name} (layer ${LAYERS[name]})`);
  }
}
// Optional plugins (ADR 0020) live in plugins/: they may use any core package, no core package may
// depend on one (the CLI finds them at run time), and the slim image never installs them.
const PLUGINS = existsSync(join(root, 'plugins')) ? readdirSync(join(root, 'plugins')).filter((d) => existsSync(join(root, 'plugins', d, 'package.json'))) : [];
const pluginNames = new Set(PLUGINS.map((d) => JSON.parse(readFileSync(join(root, 'plugins', d, 'package.json'), 'utf8')).name));
for (const dir of readdirSync(join(root, 'packages'))) {
  const file = join(root, 'packages', dir, 'package.json');
  if (!existsSync(file)) continue;
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies })) if (pluginNames.has(dep)) errors.push(`${dir} must not depend on the optional plugin ${dep}`);
}
for (const dir of PLUGINS) {
  const pkg = JSON.parse(readFileSync(join(root, 'plugins', dir, 'package.json'), 'utf8'));
  if (!pkg.name?.startsWith('@oneagento/')) errors.push(`plugins/${dir}: its name must start with @oneagento/`);
  if (slimStages.includes(`plugins/${dir}`)) errors.push(`plugins/${dir}: the slim image must not include an optional plugin`);
  // The desktop tools are for the computer somebody sits at (ADR 0020).
  if (dockerfile && (dir === 'tools-desktop') === dockerfile.includes(`COPY plugins/${dir} plugins/${dir}`)) errors.push(`plugins/${dir}: the full image must include every optional plugin except tools-desktop`);
  const declared = new Set(Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.devDependencies }));
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.ts') ? [join(d, e.name)] : []));
  const src = join(root, 'plugins', dir, 'src');
  if (existsSync(src)) {
    for (const f of walk(src)) {
      // Plan and issue ids belong in commits; a comment names the ADR or spec section instead.
      const planId = /\b(?:P\d-\d{2}|ISS-(?:AC-)?\d+|WP-[A-Z]+-\d+)\b/.exec(readFileSync(f, 'utf8'));
      if (planId) errors.push(`${f.slice(root.length + 1)} mentions ${planId[0]}: say what it means instead`);
      for (const m of readFileSync(f, 'utf8').matchAll(/from '(@oneagento\/[a-z-]+)'/g)) {
        if (m[1] !== pkg.name && !declared.has(m[1])) errors.push(`plugins/${dir}: ${f.slice(root.length + 1)} imports ${m[1]}, which package.json does not declare`);
      }
      for (const n of undeclared(readFileSync(f, 'utf8'), pkg)) errors.push(`plugins/${dir}: ${f.slice(root.length + 1)} imports ${n}, which package.json does not declare`);
    }
  }
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies })) {
    if (!dep.startsWith('@oneagento/')) continue;
    const name = dep.slice('@oneagento/'.length);
    if (pluginNames.has(dep)) continue; // a plugin may build on another plugin
    if (!(name in LAYERS) || name === 'cli' || name === 'testkit') errors.push(`plugins/${dir} → ${name}: plugins may depend on core packages (not the CLI or testkit) and other plugins`);
  }
}
for (const e of errors) console.error(`error: ${e}`);
console.log(`layer-check: ${errors.length} errors`);
process.exit(errors.length ? 1 : 0);
