import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { FileSecretStore } from '@oneagento/config';
import { convertPythonConfig } from '@oneagento/migrate';
import type { ConfigConversion, ConfigNote } from '@oneagento/migrate';
import { DEFAULT_INIT_PROFILE, createApp } from './app.ts';
import type { App } from './app.ts';
import { InstanceLockedError, acquireLock, ensureLayout, pathsFor } from './instance.ts';
import type { RunMode } from './instance.ts';

/**
 * `agento migrate config --from <python root>` (ADR 0029). Converts Python AgentO's
 * configuration into this instance's agento.yaml (with the prompt file, secrets, admin token and
 * MCP sign-ins). Without `--apply` it shows the result. Either way the result is first checked by
 * starting the app on it in a scratch folder (nothing listens, no model is called).
 */

export interface MigrateConfigFlags {
  from: string;
  apply: boolean;
  force: boolean;
  json: boolean;
  quiet: boolean;
}

interface Io {
  out(text: string): void;
  err(text: string): void;
}

interface Check {
  errors: string[];
  warnings: string[];
  unknownTools: string[];
}

/** Starts the app on the converted config in a scratch folder and collects what it reports. */
async function check(conv: ConfigConversion, mode: RunMode): Promise<Check> {
  const dir = mkdtempSync(join(tmpdir(), 'agento-migrate-config-'));
  try {
    const paths = pathsFor(dir);
    ensureLayout(paths);
    writeFileSync(paths.configFile, conv.yaml);
    for (const [rel, text] of conv.files) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    // The secrets go along, so a copied token or key is not reported missing (the folder is removed after).
    const store = new FileSecretStore(paths.secretsFile);
    for (const [name, value] of conv.secrets) store.set(name, value);
    // No environment: the check must not depend on (or reveal) the shell's.
    const app = await createApp({ root: dir, mode, env: {}, listen: false, logSink: () => undefined });
    try {
      await app.check();
      const issues = app.config.issues().filter((i) => i.severity !== 'info');
      const fmt = (i: (typeof issues)[number]) => `${i.path ? `${i.path}: ` : ''}${i.message}`;
      // A part that would not start (an open bot the posture refuses, a missing key) is reported, not fatal.
      const failed = app.kernel.diagnostics.snapshot().components.filter((c) => c.status === 'failed' || c.status === 'degraded' || c.status === 'notice').map((c) => `${c.component}: ${c.summary}`);
      return {
        errors: issues.filter((i) => i.severity === 'error').map(fmt),
        warnings: [...issues.filter((i) => i.severity !== 'error').map(fmt), ...failed],
        unknownTools: await unknownTools(app, conv.toolNames),
      };
    } finally {
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function unknownTools(app: App, names: string[]): Promise<string[]> {
  if (!names.length) return [];
  const { TOOLS } = await import('@oneagento/engine');
  if (!app.kernel.services.has(TOOLS)) return [];
  const known = new Set(app.kernel.services.get(TOOLS).list().map((t) => t.name));
  return names.filter((n) => !known.has(n) && !n.includes('__'));
}

/** An agento.yaml nobody has changed since `agento init` (only comments, apiVersion, kind and the profile init picks by default). */
function isStarter(file: string): boolean {
  if (!existsSync(file)) return true;
  try {
    const doc: unknown = parse(readFileSync(file, 'utf8'));
    if (doc === null || doc === undefined) return true;
    return typeof doc === 'object' && !Array.isArray(doc) && Object.entries(doc).every(([k, v]) => k === 'apiVersion' || k === 'kind' || (k === 'profile' && v === DEFAULT_INIT_PROFILE));
  } catch {
    return false;
  }
}

const LABEL: Record<ConfigNote['level'], string> = { action: 'To do', warn: 'Changed or left out', info: 'For your information' };

export function renderConversion(conv: ConfigConversion, result: Check, applied: string[] | undefined, showYaml: boolean): string {
  const lines: string[] = [];
  const py = conv.python;
  lines.push(applied ? `Converted the configuration of ${py.root}` : `Config preview for ${py.root} (nothing written; run again with --apply to write it)`, '');
  lines.push('Python sources:');
  lines.push(`  ${py.sources.configYaml ? '✓' : '-'} config.yaml${py.sources.profile ? ` (profile: ${py.sources.profile})` : ''}`);
  lines.push(`  ${py.sources.overlay ? '✓' : '-'} runtime_overlay.json`);
  lines.push(`  ${py.sources.mcpFile ? '✓' : '-'} mcp_clients.json`);
  if (py.overlayApplied.length) lines.push(`  Runtime changes folded in: ${py.overlayApplied.join(', ')}`);
  if (py.overlayDropped.length) lines.push(`  Runtime changes Python itself ignored (left out): ${py.overlayDropped.join(', ')}`);
  lines.push('');
  if (showYaml) lines.push('agento.yaml:', '', conv.yaml.trimEnd(), '');
  lines.push(`Secrets: ${conv.secrets.size} to copy into secrets.env${conv.secrets.size ? ` (${[...conv.secrets.keys()].sort().join(', ')})` : ''}`);
  if (conv.adminToken) lines.push("Admin token: Python's, so its web and phone apps keep working");
  if (conv.oauth.length) lines.push(`MCP sign-ins: ${conv.oauth.map((o) => o.id).join(', ')}`);
  if (conv.plugins.length) lines.push(`Plugins: ${conv.plugins.join(', ')}`);
  if (applied) for (const a of applied) lines.push(`  · ${a}`);
  for (const level of ['action', 'warn', 'info'] as const) {
    const notes = conv.notes.filter((n) => n.level === level);
    if (!notes.length) continue;
    lines.push('', `${LABEL[level]}:`);
    for (const n of notes) lines.push(`  ${level === 'action' ? '→' : level === 'warn' ? '!' : '·'} ${n.key}: ${n.text}`);
  }
  if (result.unknownTools.length) lines.push('', `Tool names the agents mention that this build does not have: ${result.unknownTools.join(', ')}`);
  lines.push('', result.errors.length ? `Check: ✗ ${result.errors.length} error(s)` : `Check: ✓ the app starts on it${result.warnings.length ? `, with ${result.warnings.length} warning(s)` : ''}`);
  for (const e of result.errors) lines.push(`  ✗ ${e}`);
  for (const w of result.warnings) lines.push(`  ! ${w}`);
  return lines.join('\n');
}

export async function migrateConfig(root: string, io: Io, flags: MigrateConfigFlags, mode: RunMode, withApp: <T>(fn: (app: App) => Promise<T>) => Promise<T>): Promise<number> {
  if (!existsSync(join(flags.from, 'config.yaml'))) {
    io.err(`agento: ${flags.from} has no config.yaml; point --from at a Python AgentO instance folder (the one with config.yaml)`);
    return 1;
  }
  const conv = convertPythonConfig(flags.from);
  const result = await check(conv, mode);
  const out = (applied?: string[]) => {
    if (flags.json) {
      io.out(JSON.stringify({ python: conv.python, yaml: conv.yaml, secrets: [...conv.secrets.keys()].sort(), adminToken: Boolean(conv.adminToken), oauth: conv.oauth.map((o) => o.id), plugins: conv.plugins, notes: conv.notes, check: result, ...(applied ? { applied } : {}) }, null, 2));
    } else io.out(renderConversion(conv, result, applied, !applied && !flags.quiet));
  };
  if (!flags.apply) {
    out();
    return result.errors.length ? 1 : 0;
  }
  if (result.errors.length) {
    out();
    io.err('agento: the converted configuration does not pass the check; nothing was written');
    return 1;
  }
  const paths = pathsFor(root);
  ensureLayout(paths);
  let release: () => void;
  try {
    release = acquireLock(paths);
  } catch (err) {
    if (err instanceof InstanceLockedError) {
      io.err(`agento: the agent is running (pid ${err.pid}); stop it before converting its configuration`);
      return 1;
    }
    throw err;
  }
  try {
    const fresh = isStarter(paths.configFile);
    if (!fresh && !flags.force) {
      io.err(`agento: ${paths.configFile} already has settings; run again with --force to replace it (a copy is kept as agento.yaml.bak)`);
      return 1;
    }
    const applied: string[] = [];
    if (existsSync(paths.configFile) && !fresh) {
      copyFileSync(paths.configFile, `${paths.configFile}.bak`);
      applied.push('the old agento.yaml is kept as agento.yaml.bak');
    }
    writeFileSync(paths.configFile, conv.yaml);
    applied.push(`wrote ${paths.configFile}`);
    for (const [rel, text] of conv.files) {
      const file = join(paths.root, rel);
      mkdirSync(dirname(file), { recursive: true });
      if (existsSync(file) && readFileSync(file, 'utf8') !== text) copyFileSync(file, `${file}.bak`);
      writeFileSync(file, text);
      applied.push(`wrote ${file}`);
    }
    // Secrets: a value this instance already has is never replaced (--force is only about agento.yaml).
    const store = new FileSecretStore(paths.secretsFile);
    let copied = 0;
    const kept: string[] = [];
    for (const [name, value] of conv.secrets) {
      const have = store.get(name);
      if (have === value || (have !== undefined && conv.generatedSecrets.includes(name))) continue;
      if (have !== undefined) kept.push(name);
      else {
        store.set(name, value);
        copied++;
      }
    }
    applied.push(`${copied} secret(s) copied into ${paths.secretsFile}`);
    if (kept.length) applied.push(`kept this instance's own value of ${kept.join(', ')} (Python's differs; \`agento secrets set NAME <value>\` changes it)`);
    if (conv.adminToken) {
      const current = existsSync(paths.adminTokenFile) ? readFileSync(paths.adminTokenFile, 'utf8').trim() : '';
      if (current === conv.adminToken) applied.push('the admin token is already Python\'s');
      else if (fresh || flags.force) {
        mkdirSync(dirname(paths.adminTokenFile), { recursive: true });
        writeFileSync(paths.adminTokenFile, `${conv.adminToken}\n`, { mode: 0o600 });
        chmodSync(paths.adminTokenFile, 0o600);
        applied.push("state/admin-token is now Python's admin token");
      } else applied.push("kept this instance's admin token (--force uses Python's)");
    }
    release();
    release = () => undefined;
    if (conv.oauth.length) {
      // The credential store needs the app (its database and encryption key).
      const n = await withApp(async (app) => {
        const { CREDENTIALS } = await import('@oneagento/store');
        if (!app.kernel.services.has(CREDENTIALS)) return 0;
        const creds = app.kernel.services.get(CREDENTIALS);
        for (const o of conv.oauth) await creds.put('mcp_oauth', o.id, { ...o.record, signedInAt: Date.now() });
        return conv.oauth.length;
      });
      applied.push(`${n} MCP sign-in(s) stored (encrypted)`);
    }
    out(applied);
    return 0;
  } finally {
    release();
  }
}
