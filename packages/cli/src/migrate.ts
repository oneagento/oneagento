import { createPrivateKey } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { AgentIdentity } from '@oneagento/network';
import { BLOBS, DB } from '@oneagento/store';
import { importPython } from '@oneagento/migrate';
import type { ImportReport, ImportTarget } from '@oneagento/migrate';
import type { App } from './app.ts';
import { InstanceLockedError, acquireLock, pathsFor } from './instance.ts';
import type { RunMode } from './instance.ts';
import { migrateConfig } from './migrate-config.ts';

export interface MigrateFlags {
  from?: string;
  apply: boolean;
  users: string[];
  memoryExport?: string;
  replaceKey: boolean;
  workspace: boolean;
  engineDb?: string;
  schedulerDb?: string;
  sessionsDb?: string;
  memoryDir?: string;
  json: boolean;
  force?: boolean;
  quiet?: boolean;
}

interface MigrateIo {
  out(text: string): void;
  err(text: string): void;
  cwd: string;
}

const CONFIG_USAGE = 'migrate config --from <python instance root> [--apply] [--force] [--quiet]';
const USAGE = 'migrate import --from <python instance root> [--apply] [--user PY=NODE]... [--memory-export FILE] [--replace-key] [--no-workspace]';

/**
 * `agento migrate import` (ADR 0028): a Python AgentO instance into this one. Without
 * `--apply` it only reports. Holds the instance lock, so the agent must be stopped.
 */
export async function migrateCommand(root: string, io: MigrateIo, sub: string | undefined, flags: MigrateFlags, withApp: <T>(fn: (app: App) => Promise<T>) => Promise<T>, mode: RunMode = 'desktop'): Promise<number> {
  const abs0 = (p: string) => (isAbsolute(p) ? p : resolve(io.cwd, p));
  if (sub === 'config' && flags.from) {
    return migrateConfig(root, io, { from: abs0(flags.from), apply: flags.apply, force: flags.force === true, json: flags.json, quiet: flags.quiet === true }, mode, withApp);
  }
  if (sub !== 'import' || !flags.from) {
    io.err(`agento: usage: agento ${USAGE}\n       agento ${CONFIG_USAGE}`);
    return 2;
  }
  const users: Record<string, string> = {};
  for (const pair of flags.users) {
    const [py, node] = pair.split('=');
    if (!py || !node) {
      io.err(`agento: --user takes PYTHON_ID=NODE_ID, not '${pair}'`);
      return 2;
    }
    users[py] = node;
  }
  const abs = (p: string | undefined) => (p ? (isAbsolute(p) ? p : resolve(io.cwd, p)) : undefined);
  const paths = pathsFor(root);
  let release: () => void;
  try {
    release = acquireLock(paths);
  } catch (err) {
    if (err instanceof InstanceLockedError) {
      io.err(`agento: the agent is running (pid ${err.pid}); stop it before importing`);
      return 1;
    }
    throw err;
  }
  try {
    const report = await withApp(async (app) => {
      const s = app.kernel.services;
      const target: ImportTarget = {
        db: s.get(DB),
        blobs: s.get(BLOBS),
        defaultUser: String(app.config.get('identity.default_user_id') ?? 'owner'),
        defaultAgent: await defaultAgent(app),
        keyPath: paths.agentKeyFile,
        workspaceDir: workspaceDir(app, paths.root),
        agentIdOf: (pem) => new AgentIdentity(createPrivateKey(pem)).agentId,
        memoryEmbedded: Boolean(app.config.get('positions.embedding')),
        heartbeatArchiveDays: Number(app.config.get('heartbeat.archive_days') ?? 14),
        ...(await memoryWriter(app)),
      };
      return importPython(abs(flags.from) as string, target, {
        apply: flags.apply,
        users,
        replaceKey: flags.replaceKey,
        workspace: flags.workspace,
        ...(flags.memoryExport ? { memoryExport: abs(flags.memoryExport) as string } : {}),
        paths: {
          ...(flags.engineDb ? { engineDb: abs(flags.engineDb) as string } : {}),
          ...(flags.schedulerDb ? { schedulerDb: abs(flags.schedulerDb) as string } : {}),
          ...(flags.sessionsDb ? { sessionsDb: abs(flags.sessionsDb) as string } : {}),
          ...(flags.memoryDir ? { memoryDir: abs(flags.memoryDir) as string } : {}),
        },
      });
    });
    if (flags.json) io.out(JSON.stringify(report, null, 2));
    else io.out(render(report));
    return report.warnings.some((w) => w.includes('does not look like')) ? 1 : 0;
  } finally {
    release();
  }
}

async function defaultAgent(app: App): Promise<string> {
  const { AGENTS } = await import('@oneagento/engine');
  return app.kernel.services.has(AGENTS) ? app.kernel.services.get(AGENTS).defaultId : 'assistant';
}

function workspaceDir(app: App, root: string): string | undefined {
  const roots = app.config.get<string[] | undefined>('workspace.roots');
  const first = roots?.[0];
  return first ? (isAbsolute(first) ? first : resolve(root, first)) : undefined;
}

/** Memory records go through the Node memory store, embedded with this instance's model; `py_id` keeps a second run from adding them again. */
async function memoryWriter(app: App): Promise<Pick<ImportTarget, 'saveMemory'>> {
  if (app.config.get('memory.enabled') === false) return {};
  const { RAG, MEMORY_COLLECTION } = await import('@oneagento/memory');
  if (!app.kernel.services.has(RAG)) return {};
  const rag = app.kernel.services.get(RAG);
  return {
    saveMemory: async (r, apply) => {
      const existing = await rag.store.get(MEMORY_COLLECTION, { where: { field: 'py_id', op: 'eq', value: r.pyId }, limit: 1 });
      if (existing.length) return false;
      if (apply) {
        await rag.ingestText(MEMORY_COLLECTION, r.text, { kind: r.kind, user_id: r.userId, shared: r.shared, py_id: r.pyId, ...(r.sessionId ? { session_id: r.sessionId } : {}) }, { createdAt: r.createdAt });
      }
      return true;
    },
  };
}

export function render(r: ImportReport): string {
  const lines = [r.applied ? `Imported from ${r.from}` : `Import preview for ${r.from} (nothing written; run again with --apply to import)`, ''];
  lines.push('Python files:');
  for (const f of r.files) lines.push(`  ${f.found ? '✓' : '-'} ${f.name}: ${f.path}${f.empty ? ' (opened; nothing to import)' : ''}`);
  lines.push('');
  const verb = r.applied ? 'imported' : 'to import';
  for (const [name, sec] of Object.entries(r.sections)) {
    if (!sec.found && !sec.notes.length) continue;
    const bits = [`${sec.imported} ${verb}`, ...(sec.existing ? [`${sec.existing} already here`] : []), ...(sec.skipped ? [`${sec.skipped} skipped`] : [])];
    lines.push(`${name}: ${sec.found} found; ${bits.join(', ')}`);
    for (const note of sec.notes) lines.push(`  · ${note}`);
  }
  if (r.warnings.length) {
    lines.push('', 'Warnings:');
    for (const w of r.warnings) lines.push(`  ! ${w}`);
  }
  return lines.join('\n');
}
