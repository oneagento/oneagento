import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentSpec } from '@oneagento/contracts';
import { TOOLS } from '@oneagento/engine';
import { NOTIFIER } from '@oneagento/triggers';
import { OPTIONAL_PLUGINS, TUI_MISSING, createApp, editPluginList, editPluginsBlock, installPlugin, loadPlugins, outdatedPlugin, pluginCommand, pluginSpecs, resolvePlugin, tuiCommand } from '../src/index.ts';
import type { TuiModule } from '../src/index.ts';
import { createServer } from 'node:net';
import type { Io, NpmRunner } from '../src/index.ts';

const HELLO = join(import.meta.dirname, 'fixtures', 'hello-plugin');
const NOT_A_PLUGIN = join(import.meta.dirname, 'fixtures', 'not-a-plugin', 'index.js');

const instance = (yaml = '') => {
  const root = mkdtempSync(join(tmpdir(), 'agento-plugins-'));
  writeFileSync(join(root, 'agento.yaml'), yaml);
  return root;
};

function io(cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: (t) => void stdout.push(t), err: (t) => void stderr.push(t), env: {}, cwd };
}

async function app(root: string, mode: 'desktop' | 'server' = 'desktop') {
  return createApp({ root, mode, env: {}, listen: false, logSink: () => undefined });
}

describe('plugins: list (ADR 0020)', () => {
  it('reads names and {name, critical} entries, dropping blanks and duplicates', () => {
    expect(pluginSpecs(['a', { name: 'b', critical: true }, 'a', '  ', 7, { nope: 1 }])).toEqual([{ name: 'a', critical: false }, { name: 'b', critical: true }]);
    expect(pluginSpecs(undefined)).toEqual([]);
  });

  it('understands the old names of our own plugins, and leaves other packages alone', async () => {
    expect(pluginSpecs(['@agento/otel', { name: '@oneagento/otel', critical: true }, '@agento/not-ours', 'agento-other'])).toEqual([
      { name: '@oneagento/otel', critical: false }, { name: '@agento/not-ours', critical: false }, { name: 'agento-other', critical: false },
    ]);
    const root = instance('plugins:\n  - "@agento/otel"   # traces\n');
    const t = io(root);
    const npm = () => { throw new Error('npm must not be asked'); };
    expect(await pluginCommand(root, 'server', t, 'add', ['@agento/otel'], false, npm)).toBe(0);
    expect(t.stdout.join('\n')).toContain('Already on: @oneagento/otel');
    expect(await pluginCommand(root, 'server', t, 'add', ['@agento/tools-image'], false, npm)).toBe(0);
    expect(readFileSync(join(root, 'agento.yaml'), 'utf8')).toContain('- "@oneagento/tools-image"');
    expect(await pluginCommand(root, 'server', t, 'remove', ['@oneagento/otel'], false, npm)).toBe(0);
    expect(readFileSync(join(root, 'agento.yaml'), 'utf8')).not.toContain('otel');
  });

  it('finds a plugin by path, in the instance plugin folder, or in this build', () => {
    const root = instance();
    expect(resolvePlugin(HELLO, root)).toMatch(/hello-plugin\/index\.ts$/);
    expect(resolvePlugin('@oneagento/tools-image', root)).toMatch(/^file:/);
    expect(resolvePlugin('@oneagento/no-such-plugin', root)).toBeUndefined();
  });
});

describe('plugins: loading', () => {
  it('the notification channel of the guide works as printed there', async () => {
    const guide = readFileSync(join(import.meta.dirname, '../../../site/how-to/notifications.md'), 'utf8');
    const block = (label: string, holding: string) => [...guide.matchAll(/```\w+ \[([^\]]+)\]\n([\s\S]*?)```/g)].find((m) => m[1] === label && m[2]?.includes(holding))?.[2] ?? '';
    const root = instance(block('agento.yaml', 'file-channel.mjs'));
    writeFileSync(join(root, 'file-channel.mjs'), block('file-channel.mjs', 'agentoFeature'));
    const a = await app(root);
    try {
      expect((await a.start()).failed).toEqual([]);
      expect(a.plugins.map((p) => p.status)).toEqual(['loaded']);
      const r = await a.kernel.services.get(NOTIFIER).notify({ userId: 'owner', source: 'agent', level: 'info', text: 'It works' });
      expect(r).toMatchObject({ sent: ['diary'], failed: [] });
      expect(readFileSync(join(root, 'alerts.txt'), 'utf8')).toBe('info: It works\n');
    } finally {
      await a.stop();
    }
  });

  it('loads a named plugin: its settings exist and its kernel plugin starts', async () => {
    const root = instance(`plugins: ["${HELLO}"]\nhello:\n  greeting: hello there\n`);
    const a = await app(root);
    try {
      await a.check();
      expect(a.plugins.map((p) => [p.spec.name, p.status])).toEqual([[HELLO, 'loaded']]);
      expect(a.config.get('hello.greeting')).toBe('hello there');
      expect(a.config.issues().filter((i) => i.path?.startsWith('hello'))).toEqual([]);
      const started = await a.start();
      expect(started.fatal).toBe(false);
      expect(a.kernel.diagnostics.get('plugin:hello')).toMatchObject({ status: 'ok', summary: `started in desktop for ${a.paths.root}` });
    } finally {
      await a.stop();
    }
  });

  it('a missing or broken plugin is reported and the rest still start; a critical one makes the start fatal', async () => {
    const root = instance(`plugins:\n  - "@oneagento/no-such-plugin"\n  - "${NOT_A_PLUGIN}"\n  - "${HELLO}"\n`);
    const a = await app(root);
    try {
      await a.check();
      expect(a.plugins.map((p) => p.status)).toEqual(['missing', 'invalid', 'loaded']);
      expect(a.kernel.diagnostics.get('plugin:@oneagento/no-such-plugin')).toMatchObject({ status: 'failed', fix: { kind: 'install', hint: 'agento plugin add @oneagento/no-such-plugin' } });
      expect(a.kernel.diagnostics.get(`plugin:${NOT_A_PLUGIN}`)?.summary).toContain('does not export agentoFeature()');
      expect(a.kernel.diagnostics.snapshot().ready).toBe(true);
    } finally {
      await a.stop();
    }
    const crit = await app(instance('plugins:\n  - { name: "@oneagento/no-such-plugin", critical: true }\n'));
    try {
      const started = await crit.start();
      expect(started.fatal).toBe(true);
      expect(crit.kernel.diagnostics.snapshot().ready).toBe(false);
    } finally {
      await crit.stop();
    }
  });

  it('settings for an optional plugin that is not loaded are named as its, not as a typo', async () => {
    const a = await app(instance('image_tools:\n  enabled: true\n'));
    try {
      await a.check();
      const issue = a.config.issues().find((i) => i.path === 'image_tools');
      expect(issue?.message).toBe('settings for the plugin @oneagento/tools-image, which is not loaded; they do nothing until it is (`agento plugin add @oneagento/tools-image`)');
    } finally {
      await a.stop();
    }
  });

  it('@oneagento/tools-image, once listed, adds the image tools to a running instance', async () => {
    const a = await app(instance('plugins: ["@oneagento/tools-image"]\n'));
    try {
      await a.start();
      const names = a.kernel.services.get(TOOLS).list().map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(['read_image', 'save_image', 'extract_text']));
      expect(a.kernel.diagnostics.get('plugin:tools-image')).toMatchObject({ status: 'ok', summary: 'read_image, save_image, extract_text' });
    } finally {
      await a.stop();
    }
    // Without it nothing of the plugin is there.
    const slim = await app(instance());
    try {
      await slim.start();
      expect(slim.kernel.services.get(TOOLS).list().map((t) => t.name)).not.toContain('read_image');
    } finally {
      await slim.stop();
    }
  });

  // TST-0668, TST-0669, TST-0670
  it('@oneagento/tools-imagegen offers generate_image only while enabled and an image model is configured', async () => {
    const plugin = 'plugins: ["@oneagento/tools-imagegen"]\n';
    const model = 'providers: [{ id: oa, type: openai-compatible, base_url: "http://127.0.0.1:9/v1" }]\nmodels: [{ id: img, provider: oa, model: gpt-image-1, kind: image }]\n';
    const offered = (a: Awaited<ReturnType<typeof app>>) => a.kernel.services.get(TOOLS).list().some((t) => t.name === 'generate_image' && (t.when?.(AgentSpec.parse({ id: 'a' }), { trust: 'trusted' }) ?? true));
    const withModel = await app(instance(plugin + model));
    try {
      await withModel.start();
      expect(offered(withModel)).toBe(true);
      expect(withModel.kernel.diagnostics.get('plugin:tools-imagegen')).toMatchObject({ status: 'ok', summary: 'generate_image with img' });
    } finally {
      await withModel.stop();
    }
    const noModel = await app(instance(plugin));
    try {
      await noModel.start();
      expect(offered(noModel)).toBe(false);
      expect(noModel.kernel.diagnostics.get('plugin:tools-imagegen')).toMatchObject({ status: 'degraded', summary: 'no image model: generate_image is not offered' });
    } finally {
      await noModel.stop();
    }
    const disabled = await app(instance(`${plugin + model}image_gen_tools: { enabled: false }\n`));
    try {
      await disabled.start();
      expect(disabled.kernel.services.get(TOOLS).list().map((t) => t.name)).not.toContain('generate_image');
      expect(disabled.kernel.diagnostics.get('plugin:tools-imagegen')).toMatchObject({ status: 'disabled' });
    } finally {
      await disabled.stop();
    }
  });

  it('@oneagento/tools-videogen offers its tools only while enabled and a video model is configured; doctor says which', async () => {
    const plugin = 'plugins: ["@oneagento/tools-videogen"]\n';
    const model = 'providers: [{ id: or, type: openrouter, api_key: "sk-test" }]\nmodels: [{ id: vid, provider: or, model: google/veo-3.1, kind: video }]\n';
    const names = (a: Awaited<ReturnType<typeof app>>) => a.kernel.services.get(TOOLS).list().filter((t) => t.when?.(AgentSpec.parse({ id: 'a' }), { trust: 'trusted' }) ?? true).map((t) => t.name);
    const withModel = await app(instance(`${plugin + model}positions: { video_edit: vid }\n`));
    try {
      await withModel.start();
      expect(names(withModel)).toEqual(expect.arrayContaining(['generate_video', 'continue_video', 'edit_video']));
      expect(names(withModel)).not.toContain('upscale_video');
      expect(withModel.kernel.diagnostics.get('plugin:tools-videogen')).toMatchObject({ status: 'ok', summary: 'generate_video, continue_video, edit_video with vid' });
    } finally {
      await withModel.stop();
    }
    const noModel = await app(instance(plugin));
    try {
      await noModel.start();
      expect(names(noModel)).not.toContain('generate_video');
      expect(noModel.kernel.diagnostics.get('plugin:tools-videogen')).toMatchObject({ status: 'degraded', summary: 'no video model: the video tools are not offered' });
    } finally {
      await noModel.stop();
    }
    const disabled = await app(instance(`${plugin + model}video_gen_tools: { enabled: false }\n`));
    try {
      await disabled.start();
      expect(disabled.kernel.services.get(TOOLS).list().map((t) => t.name)).not.toContain('generate_video');
      expect(disabled.kernel.diagnostics.get('plugin:tools-videogen')).toMatchObject({ status: 'disabled' });
    } finally {
      await disabled.stop();
    }
  });

  it('@oneagento/tools-audio offers transcribe_audio and text_to_speech with their models; doctor says which, and what to add', async () => {
    const plugin = 'plugins: ["@oneagento/tools-audio"]\n';
    const providers = 'providers: [{ id: oa, type: openai, api_key: "sk-test" }, { id: cl, type: anthropic, api_key: "sk-test" }]\n';
    const names = (a: Awaited<ReturnType<typeof app>>) => a.kernel.services.get(TOOLS).list().filter((t) => t.when?.(AgentSpec.parse({ id: 'a' }), { trust: 'trusted' }) ?? true).map((t) => t.name);
    const both = await app(instance(`${plugin + providers}models: [{ id: w, provider: oa, model: whisper-1, kind: transcription }, { id: t, provider: oa, model: gpt-4o-mini-tts, kind: speech, params: { voice: alloy } }]\n`));
    try {
      await both.start();
      expect(names(both)).toEqual(expect.arrayContaining(['transcribe_audio', 'text_to_speech', 'save_audio']));
      expect(both.kernel.diagnostics.get('plugin:tools-audio')).toMatchObject({ status: 'ok', summary: 'transcribe_audio with w, voice messages transcribed, text_to_speech with t, save_audio' });
    } finally {
      await both.stop();
    }
    const none = await app(instance(plugin));
    try {
      await none.start();
      expect(names(none)).toEqual(expect.arrayContaining(['save_audio']));
      expect(names(none)).not.toContain('transcribe_audio');
      expect(none.kernel.diagnostics.get('plugin:tools-audio')).toMatchObject({ status: 'degraded', summary: 'no transcription or speech model: only save_audio is offered' });
    } finally {
      await none.stop();
    }
    // A model that cannot work is reported, not offered silently.
    const broken = await app(instance(`${plugin + providers}models: [{ id: c, provider: cl, model: claude-x, kind: transcription }]\n`));
    try {
      await broken.start();
      expect(broken.kernel.diagnostics.get('plugin:tools-audio')).toMatchObject({ status: 'degraded', summary: "transcription model 'c': anthropic models cannot be sent audio" });
    } finally {
      await broken.stop();
    }
  });

  // In a container there is no desktop, and the plugin says so.
  it.skipIf(existsSync('/.dockerenv'))('@oneagento/tools-desktop offers its tools on a desktop and nothing in server mode', async () => {
    const plugin = 'plugins: ["@oneagento/tools-desktop"]\n';
    const names = (a: Awaited<ReturnType<typeof app>>) => a.kernel.services.get(TOOLS).list().filter((t) => t.when?.(AgentSpec.parse({ id: 'a' }), { trust: 'trusted' }) ?? true).map((t) => t.name);
    const desktop = await app(instance(plugin));
    try {
      await desktop.start();
      expect(names(desktop)).toEqual(expect.arrayContaining(['screenshot', 'record_audio', 'play_audio', 'speak']));
      // Which programs exist depends on the machine; the report is never "disabled" here.
      expect(desktop.kernel.diagnostics.get('plugin:tools-desktop')?.status).not.toBe('disabled');
    } finally {
      await desktop.stop();
    }
    const server = await app(instance(plugin), 'server');
    try {
      await server.start();
      expect(server.kernel.services.get(TOOLS).list().map((t) => t.name)).not.toContain('screenshot');
      expect(server.kernel.diagnostics.get('plugin:tools-desktop')).toMatchObject({ status: 'disabled', summary: "off in server mode: the desktop tools need this computer's screen, microphone and speakers (agento run --mode desktop)" });
    } finally {
      await server.stop();
    }
  });

  it('@oneagento/triggers-social adds the social source types and names what each source still needs', async () => {
    const sources = 'notifications:\n  enabled: true\n  sources:\n    - { name: subs, type: reddit, subreddits: [node] }\n    - { name: shop, type: telegram, chat_ids: [-100123] }\n    - { name: tube, type: youtube, channel_ids: [UC_x5XG1OV2P6uZZ5FSM9Ttw] }\n';
    const without = await app(instance(sources));
    try {
      await without.check();
      expect(without.kernel.diagnostics.get('plugin:inbound')?.summary).toContain("source 'subs': type 'reddit' is not available");
    } finally {
      await without.stop();
    }
    const a = await app(instance(`plugins: ["@oneagento/triggers-social"]\n${sources}`));
    try {
      await a.check();
      expect(a.kernel.diagnostics.get('plugin:inbound')).toMatchObject({ status: 'ok', summary: '3 source(s): subs (reddit), shop (telegram), tube (youtube)' });
      expect(a.kernel.diagnostics.get('plugin:triggers-social')).toMatchObject({
        status: 'degraded',
        summary: "source 'subs' (reddit) needs REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET (agento secrets set REDDIT_CLIENT_ID <value>); source 'shop': the telegram bot is off: set channels.telegram.enabled: true (with its bot token); the source reads the chats through that bot",
      });
    } finally {
      await a.stop();
    }
  });

  it('loadPlugins never throws, whatever it is given', async () => {
    const out = await loadPlugins([{ name: '/does/not/exist.js', critical: false }], { baseDir: instance(), mode: 'desktop' });
    expect(out[0]).toMatchObject({ status: 'missing' });
  });
});

describe('agento plugin add|remove|list', () => {
  it('editing plugins changes only the plugins block: the rest stays byte for byte (G7)', () => {
    const text = '# top\napiVersion: agento/v1\nkind: Instance\n# profile: personal   # a commented key\n\n# server:\n#   port: 1\nplugins:\n- "@oneagento/a"\n- {name: "@oneagento/b", critical: true}\n# after\nmodels: []\n';
    expect(editPluginsBlock(text, ['@oneagento/a', { name: '@oneagento/b', critical: true }, '@oneagento/c'])).toBe(
      '# top\napiVersion: agento/v1\nkind: Instance\n# profile: personal   # a commented key\n\n# server:\n#   port: 1\nplugins:\n  - "@oneagento/a"\n  - name: "@oneagento/b"\n    critical: true\n  - "@oneagento/c"\n# after\nmodels: []\n');
    expect(editPluginsBlock(text, [])).toBe('# top\napiVersion: agento/v1\nkind: Instance\n# profile: personal   # a commented key\n\n# server:\n#   port: 1\n# after\nmodels: []\n');
    expect(editPluginsBlock('a: 1', ['@oneagento/x'])).toBe('a: 1\nplugins:\n  - "@oneagento/x"\n');
    expect(editPluginsBlock('', ['@oneagento/x'])).toBe('plugins:\n  - "@oneagento/x"\n');
    expect(editPluginsBlock('plugins: ["@oneagento/x"]\nb: 2\n', [])).toBe('b: 2\n');
    // A layout it cannot edit safely (a flow list over two lines) is left to the full re-print.
    expect(editPluginsBlock('plugins: ["@oneagento/x",\n  "@oneagento/y"]\nb: 2\n', [])).toBe('b: 2\n');
    expect(editPluginsBlock('plugins: [\n"@oneagento/x"]\nb: 2\n', [])).toBeUndefined();
  });

  it('editing plugins: keeps the rest of agento.yaml, comments included', () => {
    const root = instance('# my agent\nlogging:\n  level: debug # loud\n');
    const file = join(root, 'agento.yaml');
    expect(editPluginList(file, 'x', 'add')).toBe(true);
    expect(editPluginList(file, 'x', 'add')).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('# my agent\nlogging:\n  level: debug # loud\nplugins:\n  - x\n');
    expect(editPluginList(file, 'x', 'remove')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('# my agent\nlogging:\n  level: debug # loud\n');
  });

  it('adds a plugin this build has without installing anything, then lists and removes it', async () => {
    const root = instance();
    const calls: string[][] = [];
    const npm: NpmRunner = (args) => (calls.push(args), { ok: true, output: '' });
    const out = io(root);
    expect(await pluginCommand(root, 'desktop', out, 'add', ['@oneagento/tools-image'], false, npm)).toBe(0);
    expect(calls).toEqual([]);
    expect(out.stdout.join('\n')).toContain('Added @oneagento/tools-image — read and save images');
    expect(out.stdout.join('\n')).toContain('Settings: image_tools');
    expect(readFileSync(join(root, 'agento.yaml'), 'utf8')).toContain('- "@oneagento/tools-image"');

    const listed = io(root);
    expect(await pluginCommand(root, 'desktop', listed, 'list', [], true, npm)).toBe(0);
    expect(JSON.parse(listed.stdout.join(''))).toMatchObject({ plugins: [{ name: '@oneagento/tools-image', status: 'loaded' }] });

    const removed = io(root);
    expect(await pluginCommand(root, 'desktop', removed, 'remove', ['@oneagento/tools-image'], false, npm)).toBe(0);
    expect(calls).toEqual([]);
    expect(readFileSync(join(root, 'agento.yaml'), 'utf8')).not.toContain('tools-image');
    expect(await pluginCommand(root, 'desktop', io(root), 'remove', ['@oneagento/tools-image'], false, npm)).toBe(1);
  });

  // Gate G7: every plugin in the catalogue installs and uninstalls cleanly.
  it.each(OPTIONAL_PLUGINS.map((p) => [p.name, p] as const))('%s: add, start and stop cleanly, remove, and the instance is as before (G7)', async (name, spec) => {
    const yaml = '# my agent\nidentity:\n  default_user_id: owner\n';
    const root = instance(yaml);
    const npm: NpmRunner = () => {
      throw new Error('nothing should be installed: this build has every plugin');
    };
    expect(await pluginCommand(root, 'desktop', io(root), 'add', [name], false, npm)).toBe(0);
    const on = await app(root);
    try {
      await on.check();
      expect(on.plugins.map((p) => [p.spec.name, p.status])).toEqual([[name, 'loaded']]);
      const started = await on.start();
      expect(started.fatal).toBe(false);
      expect(started.failed).toEqual([]);
      // Its settings exist with their defaults, and nothing about them is an issue.
      for (const section of spec.sections) expect(on.config.get(section)).toBeDefined();
      expect(on.config.issues().filter((i) => spec.sections.some((sec) => i.path?.startsWith(sec)))).toEqual([]);
    } finally {
      await on.stop();
    }
    expect(await pluginCommand(root, 'desktop', io(root), 'remove', [name], false, npm)).toBe(0);
    // The file is exactly as it was, comment included.
    expect(readFileSync(join(root, 'agento.yaml'), 'utf8')).toBe(yaml);
    const off = await app(root);
    try {
      expect(off.plugins).toEqual([]);
      expect((await off.start()).failed).toEqual([]);
      for (const section of spec.sections) expect(off.config.get(section)).toBeUndefined();
    } finally {
      await off.stop();
    }
  });

  it('installs a plugin this build lacks into <instance>/plugins, and uninstalls it on remove', async () => {
    const root = instance();
    const calls: { args: string[]; cwd: string }[] = [];
    // Stands in for npm: records what it was asked and lays the package out as npm would.
    const npm: NpmRunner = (args, cwd) => {
      calls.push({ args, cwd });
      const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
      const pkg = join(cwd, 'node_modules', '@acme', 'hello');
      if (args[0] === 'install') {
        mkdirSync(pkg, { recursive: true });
        writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@acme/hello', type: 'module', exports: './index.js' }));
        writeFileSync(join(pkg, 'index.js'), "export function agentoFeature() { return { name: 'acme-hello', plugin: { name: 'acme-hello', setup() {} } }; }\n");
        manifest.dependencies['@acme/hello'] = '^1.0.0';
      } else delete manifest.dependencies['@acme/hello'];
      writeFileSync(join(cwd, 'package.json'), JSON.stringify(manifest));
      return { ok: true, output: '' };
    };
    const out = io(root);
    expect(await pluginCommand(root, 'desktop', out, 'add', ['@acme/hello@1'], false, npm)).toBe(0);
    expect(calls[0]).toEqual({ args: ['install', '--no-audit', '--no-fund', '--save', '@acme/hello@1'], cwd: join(root, 'plugins') });
    expect(readFileSync(join(root, 'agento.yaml'), 'utf8')).toContain('- "@acme/hello"');
    const a = await app(root);
    try {
      await a.check();
      expect(a.plugins).toMatchObject([{ spec: { name: '@acme/hello' }, status: 'loaded' }]);
    } finally {
      await a.stop();
    }
    expect(await pluginCommand(root, 'desktop', io(root), 'remove', ['@acme/hello'], false, npm)).toBe(0);
    expect(calls[1]?.args).toEqual(['uninstall', '--no-audit', '--no-fund', '--save', '@acme/hello']);
    expect(readFileSync(join(root, 'agento.yaml'), 'utf8')).not.toContain('acme');
  });

  it('a package that is not a plugin is uninstalled again and not listed', async () => {
    const root = instance();
    const npm: NpmRunner = (args, cwd) => {
      const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
      if (args[0] === 'install') {
        mkdirSync(join(cwd, 'node_modules', 'left-pad'), { recursive: true });
        writeFileSync(join(cwd, 'node_modules', 'left-pad', 'package.json'), JSON.stringify({ name: 'left-pad', type: 'module', exports: './index.js' }));
        writeFileSync(join(cwd, 'node_modules', 'left-pad', 'index.js'), 'export default (s) => s;\n');
        manifest.dependencies['left-pad'] = '1';
      } else delete manifest.dependencies['left-pad'];
      writeFileSync(join(cwd, 'package.json'), JSON.stringify(manifest));
      return { ok: true, output: '' };
    };
    const out = io(root);
    expect(await pluginCommand(root, 'desktop', out, 'add', ['left-pad'], false, npm)).toBe(1);
    expect(out.stderr.join('\n')).toContain('left-pad cannot be used as a plugin: it does not export agentoFeature()');
    expect(existsSync(join(root, 'agento.yaml')) && readFileSync(join(root, 'agento.yaml'), 'utf8')).not.toContain('left-pad');
    expect(JSON.parse(readFileSync(join(root, 'plugins', 'package.json'), 'utf8')).dependencies).toEqual({});
  });

  // Node remembers that a package's manifest was not there, once the scope's folder exists: the
  // first plugin of an instance never met that. Like the released packages, these have no index.js
  // at the top, which Node would find without the manifest.
  it('adds a second plugin to an instance that already has one', async () => {
    const root = instance();
    // Vitest resolves modules its own way, so this runs in a Node process of its own.
    const script = `
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const { installPlugin, resolvePlugin } = await import(${JSON.stringify(new URL('../src/plugins.ts', import.meta.url).href)});
      const root = ${JSON.stringify(root)};
      const npm = (args, cwd) => {
        const dir = join(cwd, 'node_modules', args.at(-1));
        mkdirSync(join(dir, 'dist'), { recursive: true });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: args.at(-1), type: 'module', exports: { '.': { default: './dist/index.js' } } }));
        writeFileSync(join(dir, 'dist', 'index.js'), '');
        return { ok: true, output: '' };
      };
      for (const name of ['@acme/one', '@acme/two']) {
        const before = resolvePlugin(name, root);
        installPlugin(name, root, npm);
        console.log(before === undefined, resolvePlugin(name, root)?.endsWith(name + '/dist/index.js'));
      }
      // The short commands load this file: without the database, for which Node 22 prints a warning.
      console.log(process.moduleLoadList.some((m) => m.endsWith(' sqlite')));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.stdout.trim().split('\n')).toEqual(['true true', 'true true', 'false']);
  });

  it("installs this project's own plugins in the version of this release, and spots one left behind by an upgrade", () => {
    const root = instance();
    const calls: string[][] = [];
    const npm: NpmRunner = (args) => (calls.push(args), { ok: true, output: '' });
    // The name comes back without the version: it is what goes into agento.yaml.
    expect(installPlugin('@oneagento/tools-image', root, npm, '1.2.0')).toBe('@oneagento/tools-image');
    installPlugin('@acme/hello', root, npm, '1.2.0');
    installPlugin('@oneagento/tools-image', root, npm, '0.0.0');
    expect(calls.map((c) => c.slice(4))).toEqual([['--save-exact', '@oneagento/tools-image@1.2.0'], ['@acme/hello'], ['@oneagento/tools-image']]);

    const pkg = join(root, 'plugins', 'node_modules', '@oneagento', 'tools-image');
    expect(outdatedPlugin('@oneagento/tools-image', root, '1.2.0')).toBeUndefined();
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@oneagento/tools-image', version: '1.1.0' }));
    expect(outdatedPlugin('@oneagento/tools-image', root, '1.2.0')).toBe('1.1.0');
    expect(outdatedPlugin('@oneagento/tools-image', root, '1.1.0')).toBeUndefined();
    expect(outdatedPlugin('@oneagento/tools-image', root, '0.0.0')).toBeUndefined();
  });

  it('a failed npm install is reported and changes nothing', async () => {
    const root = instance();
    const out = io(root);
    expect(await pluginCommand(root, 'desktop', out, 'add', ['@acme/missing'], false, () => ({ ok: false, output: 'E404 Not Found' }))).toBe(2);
    expect(out.stderr.join('\n')).toContain('npm could not install @acme/missing:\nE404 Not Found');
    expect(readFileSync(join(root, 'agento.yaml'), 'utf8')).toBe('');
  });
});

describe('agento tui (P7-07)', () => {
  const tuiIo = () => {
    const out: string[] = [];
    return { out, io: { out: (t: string) => void out.push(t), err: (t: string) => void out.push(t), env: { AGENTO_TUI_FORCE: '1' } as Record<string, string | undefined> } };
  };
  const freePort = () => new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

  it('says how to install the app when this build lacks it, and needs a token for --connect', async () => {
    const t = tuiIo();
    expect(await tuiCommand(instance(), 'desktop', t.io, {}, async () => undefined)).toBe(2);
    expect(t.out).toEqual([`agento: ${TUI_MISSING}`]);
    const calls: unknown[] = [];
    const fake: TuiModule = { runTui: async (o) => void calls.push(o) };
    expect(await tuiCommand(instance(), 'desktop', t.io, { connect: 'http://10.0.0.5:14014' }, async () => fake)).toBe(2);
    expect(t.out.at(-1)).toContain('--connect needs a credential');
    expect(await tuiCommand(instance(), 'desktop', { ...t.io, env: { ...t.io.env, AGENTO_TOKEN: 'tok' } }, { connect: 'http://10.0.0.5:14014' }, async () => fake)).toBe(0);
    expect(calls).toEqual([expect.objectContaining({ baseUrl: 'http://10.0.0.5:14014', token: 'tok', info: expect.objectContaining({ where: 'http://10.0.0.5:14014' }) })]);
    // The real package is found in this build, as an optional plugin.
    expect(resolvePlugin('@oneagento/tui', instance())).toMatch(/^file:/);
  });

  it('with no agent running, starts one here (logs to logs/tui.log, not the screen) and connects to it', async () => {
    const root = instance(`server:\n  port: ${await freePort()}\n`);
    const t = tuiIo();
    let seen: { status: number; role?: string } | undefined;
    const fake: TuiModule = {
      runTui: async ({ baseUrl, token }) => {
        const res = await fetch(`${baseUrl}/api/v2/me`, { headers: { authorization: `Bearer ${token}`, connection: 'close' } });
        seen = { status: res.status, role: ((await res.json()) as { role?: string }).role };
      },
    };
    expect(await tuiCommand(root, 'desktop', t.io, {}, async () => fake)).toBe(0);
    expect(seen).toEqual({ status: 200, role: 'operator' });
    expect(t.out.at(-1)).toBe(`Logs of this session: ${join(root, 'logs', 'tui.log')}`);
    expect(t.out).toHaveLength(1);
    expect(readFileSync(join(root, 'logs', 'tui.log'), 'utf8')).toContain('agento tui started the agent in this process');
  });
});

