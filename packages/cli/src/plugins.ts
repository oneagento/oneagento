import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse, parseDocument, stringify } from 'yaml';
import type { Feature } from '@oneagento/config';
import { ABILITIES } from '@oneagento/engine';
import type { RunMode } from './instance.ts';
import { VERSION } from './version.ts';

/**
 * Optional plugins (ADR 0020): packages that are not part of every instance. One is turned on by
 * naming it under `plugins:` in agento.yaml; `agento plugin add` installs it when this build does
 * not already include it. A plugin package exports `agentoFeature(context)`, which returns the
 * same `Feature` (config sections + kernel plugin) the built-in packages use.
 */
export interface PluginContext {
  /** The instance folder. */
  baseDir: string;
  mode: RunMode;
}

export interface PluginModule {
  agentoFeature(context: PluginContext): Feature;
}

/** The optional plugins this project ships, with the config sections each owns. */
export const OPTIONAL_PLUGINS: readonly { name: string; /** What it adds, in a few words. */ title: string; technical?: boolean; sections: readonly string[]; summary: string }[] = [
  { name: '@oneagento/tools-image', title: 'Pictures: read and save', sections: ['image_tools'], summary: 'read and save images, and read the text in them (OCR)' },
  { name: '@oneagento/tools-imagegen', title: 'Pictures: make new ones', sections: ['image_gen_tools'], summary: 'make images from a description with a model of kind image (costs money per image)' },
  { name: '@oneagento/tools-videogen', title: 'Videos', sections: ['video_gen_tools'], summary: 'make, continue, edit and upscale videos with a model of kind video, as background jobs (costs money per video; continue_video uses ffmpeg)' },
  { name: '@oneagento/tools-audio', title: 'Voice: speech to text and back', sections: ['audio_tools'], summary: 'speech to text and text to speech with models of kind transcription and speech; voice messages people send are transcribed for the agent (costs a little per minute; ffmpeg converts formats)' },
  { name: '@oneagento/tools-desktop', title: 'Screen, microphone and speaker', sections: ['desktop_tools'], summary: 'screenshot, record and play audio, and speak out loud on this computer (desktop mode only, never in a server image; screenshot and recording ask each time)' },
  { name: '@oneagento/triggers-social', title: 'Social media as a source', sections: [], summary: 'inbound sources (notifications.sources) for Reddit, YouTube, X, Instagram and Facebook pages, and Telegram or Discord chats read through the agent\'s own bot' },
  { name: '@oneagento/network-webrtc', title: 'Direct links through home networks (WebRTC)', technical: true, sections: ['webrtc'], summary: 'direct WebRTC links between agents (P2P over a data channel, through NAT with STUN/TURN), in the handshake and by connection codes people paste (node-datachannel, a native module with prebuilt binaries)' },
  { name: '@oneagento/bus-redis', title: 'Several copies of this agent at once (Redis)', technical: true, sections: ['redis'], summary: 'replicas of one instance share events, rate limits and locks through Redis (needs a Redis server; with Postgres as the database)' },
  { name: '@oneagento/otel', title: 'Traces for monitoring (OpenTelemetry)', technical: true, sections: ['otel'], summary: 'send a trace of every turn, with its model and tool calls, to an OpenTelemetry collector (no texts)' },
  { name: '@oneagento/tui', title: 'Full-screen terminal app', technical: true, sections: [], summary: 'the full-screen terminal app: `agento tui` (Ink; a client of the running agent, adds nothing to it)' },
];

/**
 * The plugins were called `@agento/…` in the first documentation and in the container images. That scope on npm is not
 * ours, so an old name always means our plugin and is never looked up or installed as it is.
 */
export function pluginName(name: string): string {
  const now = name.replace(/^@agento\//, '@oneagento/');
  return OPTIONAL_PLUGINS.some((o) => o.name === now) ? now : name;
}

/** Lets the agent tell which optional parts exist, whether each is on, and how to add it. */
export function optionalPluginAbilities(plugins: readonly LoadedPlugin[]): Feature {
  return {
    name: 'optional-plugins',
    plugin: {
      name: 'optional-plugins',
      setup(ctx) {
        for (const o of OPTIONAL_PLUGINS) {
          const found = plugins.find((p) => p.spec.name === o.name);
          const loaded = found?.status === 'loaded' ? found.feature.name : undefined;
          ctx.register(ABILITIES, o.name, {
            title: o.title, ...(o.technical ? { technical: true } : {}), about: `${o.summary}.`, component: `plugin:${loaded ?? o.name}`,
            state: () => ({ on: found !== undefined }),
            setup: `stop the agent, then \`agento plugin add ${o.name}\`.`,
          });
        }
      },
    },
  };
}

export interface PluginSpec {
  name: string;
  critical: boolean;
}

/** The `plugins:` list, names and `{name, critical}` entries alike; duplicates keep the first. */
export function pluginSpecs(raw: unknown): PluginSpec[] {
  const out: PluginSpec[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const spec = typeof item === 'string' ? { name: item, critical: false } : item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string' ? { name: (item as { name: string }).name, critical: (item as { critical?: unknown }).critical === true } : undefined;
    if (!spec?.name.trim()) continue;
    const name = pluginName(spec.name.trim());
    if (!out.some((s) => s.name === name)) out.push({ ...spec, name });
  }
  return out;
}

export type LoadedPlugin =
  | { spec: PluginSpec; status: 'loaded'; feature: Feature; from: string; outdated?: string }
  | { spec: PluginSpec; status: 'missing' | 'invalid'; error: string };

/** Where `agento plugin add` installs packages this build does not include. */
export const pluginDir = (root: string) => join(root, 'plugins');

const isPath = (name: string) => name.startsWith('.') || isAbsolute(name);

/** The entry file of a plugin folder named by path: its package.json `exports`, then `main`, then index.ts/js. */
function entryOfFolder(dir: string): string | undefined {
  const pkgFile = join(dir, 'package.json');
  if (existsSync(pkgFile)) {
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { exports?: unknown; main?: string };
    const exp = pkg.exports;
    const dot = typeof exp === 'string' ? exp : exp && typeof exp === 'object' ? (exp as Record<string, unknown>)['.'] : undefined;
    const target = typeof dot === 'string' ? dot : dot && typeof dot === 'object' ? ((dot as Record<string, unknown>).import ?? (dot as Record<string, unknown>).default) : undefined;
    if (typeof target === 'string') return join(dir, target);
    if (pkg.main) return join(dir, pkg.main);
  }
  return ['index.ts', 'index.js', 'src/index.ts'].map((f) => join(dir, f)).find((f) => existsSync(f));
}

/**
 * Finds a plugin: a path (relative to the instance), then the instance's plugin folder, then
 * this build (workspace or bundled packages). Returns a file URL, or undefined when absent.
 */
export function resolvePlugin(name: string, root: string): string | undefined {
  if (isPath(name)) {
    const target = resolve(root, name);
    const file = existsSync(target) && !target.match(/\.[cm]?[jt]s$/) ? entryOfFolder(target) : target;
    return file && existsSync(file) ? pathToFileURL(file).href : undefined;
  }
  const installed = join(pluginDir(root), 'package.json');
  // Node remembers for the life of the process that a package's manifest was not there, and
  // `plugin add` asks before and after it installs: so only a folder that exists is put to it.
  const folder = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/');
  if (existsSync(join(pluginDir(root), 'node_modules', folder))) {
    try {
      return pathToFileURL(createRequire(installed).resolve(name)).href;
    } catch {
      // not installed there
    }
  }
  try {
    return import.meta.resolve(name);
  } catch {
    return undefined;
  }
}

/** Builds from source carry no release number, so there is nothing to match a plugin against. */
const UNRELEASED = '0.0.0';

/**
 * The version of one of this project's own plugins in the instance's plugin folder, when it is
 * not this release's. They are released together: after `agento` is upgraded, `agento plugin add`
 * brings the plugin along.
 */
export function outdatedPlugin(name: string, root: string, version = VERSION): string | undefined {
  if (version === UNRELEASED || !OPTIONAL_PLUGINS.some((o) => o.name === name)) return undefined;
  const manifest = join(pluginDir(root), 'node_modules', name, 'package.json');
  if (!existsSync(manifest)) return undefined;
  const found = (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string }).version;
  return found === version ? undefined : found;
}

/** Imports each wanted plugin. Never throws: a plugin that is absent or broken is reported, and the rest load. */
export async function loadPlugins(specs: readonly PluginSpec[], context: PluginContext): Promise<LoadedPlugin[]> {
  const out: LoadedPlugin[] = [];
  for (const spec of specs) {
    const url = resolvePlugin(spec.name, context.baseDir);
    if (!url) {
      out.push({ spec, status: 'missing', error: `not installed (\`agento plugin add ${spec.name}\`)` });
      continue;
    }
    try {
      const mod = (await import(url)) as Partial<PluginModule>;
      if (typeof mod.agentoFeature !== 'function') throw new Error('it does not export agentoFeature(), so it is not an agento plugin');
      const feature = mod.agentoFeature(context);
      if (!feature || typeof feature.name !== 'string') throw new Error('agentoFeature() did not return a feature');
      if (feature.plugin) feature.plugin.critical = spec.critical;
      const outdated = outdatedPlugin(spec.name, context.baseDir);
      out.push({ spec, status: 'loaded', feature, from: url, ...(outdated ? { outdated } : {}) });
    } catch (err) {
      out.push({ spec, status: 'invalid', error: err instanceof Error ? err.message.split('\n')[0] ?? err.name : String(err) });
    }
  }
  return out;
}

/** Adds or removes a name under `plugins:` in agento.yaml, keeping the rest of the file (comments included). */
export function editPluginList(configFile: string, name: string, action: 'add' | 'remove'): boolean {
  const doc = parseDocument(existsSync(configFile) ? readFileSync(configFile, 'utf8') : '');
  if (doc.errors.length) throw new Error(`${configFile} is not valid YAML: ${doc.errors[0]?.message ?? ''}`);
  const current = (doc.toJS() as { plugins?: unknown } | null)?.plugins;
  const list = Array.isArray(current) ? [...current] : [];
  const index = list.findIndex((p) => {
    const listed = typeof p === 'string' ? p : (p as { name?: unknown } | null)?.name;
    return typeof listed === 'string' && pluginName(listed) === name;
  });
  if (action === 'add' && index >= 0) return false;
  if (action === 'remove' && index < 0) return false;
  if (action === 'add') list.push(name);
  else list.splice(index, 1);
  const before = existsSync(configFile) ? readFileSync(configFile, 'utf8') : '';
  writeFileSync(configFile, editPluginsBlock(before, list) ?? (list.length ? doc.set('plugins', list) : doc.delete('plugins'), doc.toString()));
  return true;
}

const withoutPlugins = (v: unknown): unknown => {
  if (v === null || v === undefined) return {};
  if (typeof v !== 'object' || Array.isArray(v)) return v;
  const { plugins: _p, ...rest } = v as Record<string, unknown>;
  return rest;
};

/**
 * Rewrites only the top-level `plugins:` block, so the rest of the file stays byte for byte
 * (re-printing the whole document moves comments and blank lines). Undefined when the block
 * cannot be found safely or the result would not read back as intended; the caller then
 * re-prints the document.
 */
export function editPluginsBlock(text: string, list: unknown[]): string | undefined {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^plugins\s*:/.test(l));
  let end = start + 1;
  if (start >= 0) while (end < lines.length && /^(\s+\S|-)/.test(lines[end] ?? '')) end += 1;
  const block = list.length ? stringify({ plugins: list }).replace(/\n$/, '').split('\n') : [];
  let out: string;
  if (start >= 0) out = [...lines.slice(0, start), ...block, ...lines.slice(end)].join('\n');
  else if (!list.length) out = text;
  else out = `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${block.join('\n')}\n`;
  try {
    const was = parse(text) as unknown;
    const now = parse(out) as { plugins?: unknown } | null;
    if (JSON.stringify(withoutPlugins(now)) !== JSON.stringify(withoutPlugins(was))) return undefined;
    if (JSON.stringify(now?.plugins ?? []) !== JSON.stringify(list)) return undefined;
  } catch {
    return undefined;
  }
  return out;
}

export interface NpmResult {
  ok: boolean;
  output: string;
}

/** Runs npm in the instance's plugin folder (its own package.json, so nothing else is touched). */
export type NpmRunner = (args: string[], cwd: string) => NpmResult;

export const runNpm: NpmRunner = (args, cwd) => {
  const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: r.status === 0, output: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() || (r.error?.message ?? '') };
};

/** The package names `<root>/plugins/package.json` depends on. */
export function installedPlugins(root: string): string[] {
  const file = join(pluginDir(root), 'package.json');
  if (!existsSync(file)) return [];
  return Object.keys((JSON.parse(readFileSync(file, 'utf8')) as { dependencies?: Record<string, string> }).dependencies ?? {});
}

/**
 * Installs a package into the plugin folder and returns its name, read from what npm recorded.
 * One of this project's own plugins is installed in the version of this release.
 */
export function installPlugin(spec: string, root: string, npm: NpmRunner = runNpm, version = VERSION): string {
  const dir = pluginDir(root);
  mkdirSync(dir, { recursive: true });
  const manifest = join(dir, 'package.json');
  if (!existsSync(manifest)) writeFileSync(manifest, `${JSON.stringify({ name: 'agento-instance-plugins', private: true, description: 'Plugins installed by `agento plugin add`.', dependencies: {} }, null, 2)}\n`);
  const before = new Set(installedPlugins(root));
  const own = version !== UNRELEASED && OPTIONAL_PLUGINS.some((o) => o.name === spec);
  const r = npm(['install', '--no-audit', '--no-fund', '--save', ...(own ? ['--save-exact', `${spec}@${version}`] : [spec])], dir);
  if (!r.ok) throw new Error(`npm could not install ${spec}:\n${r.output}`);
  const added = installedPlugins(root).filter((n) => !before.has(n));
  // Reinstalling something already there adds nothing new; the spec is then its name.
  return added[0] ?? spec;
}

export function uninstallPlugin(name: string, root: string, npm: NpmRunner = runNpm): boolean {
  if (!installedPlugins(root).includes(name)) return false;
  const r = npm(['uninstall', '--no-audit', '--no-fund', '--save', name], pluginDir(root));
  if (!r.ok) throw new Error(`npm could not uninstall ${name}:\n${r.output}`);
  return true;
}
