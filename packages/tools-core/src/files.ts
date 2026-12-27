import { appendFile, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { constants, existsSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { z } from 'zod';
import { TOOL_ALIASES } from '@oneagento/contracts';
import { defineTool } from '@oneagento/engine';
import type { ToolContext, ToolDefinition } from '@oneagento/engine';
import { workspaceOpen } from './jail.ts';
import type { Jail } from './jail.ts';
import { PatternMatcher } from './pattern.ts';
import type { ShellSessions } from './shell.ts';

export interface FileOptions {
  jail: Jail;
  maxFileSizeBytes: number;
  /** read_file returns at most this many characters per call, cut at a line, with where to continue (spec 07 D6). Default 40 000. */
  maxReadChars?: number;
  /** list_directory returns at most this many entries per call, with the offset of the next page (spec 07 D6). Default 500. */
  maxListEntries?: number;
  enable: { search: boolean; write: boolean; append: boolean; edit: boolean; copy: boolean; move: boolean; delete: boolean };
  /**
   * Where these exact bytes came from when they arrived from outside (a file someone attached),
   * else undefined. Such a file is read back as untrusted data wherever it was saved.
   */
  outside?: (data: Buffer) => Promise<string | undefined>;
  /**
   * `file_ops_tools.ask_all_writes`: creating a file and appending ask first too.
   * Default true. Off, only replacing an existing file asks (the race-safe skip of spec 07 D5).
   */
  askAllWrites?: () => boolean;
}

const read = { group: 'file_ops', modes: ['r' as const], criticality: 'low' as const, permission: 'auto' as const };
const content = z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]);
const asText = (value: z.infer<typeof content>) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2));
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const PREVIEW_CHARS = 4000;
const clip = (text: string) => (text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}\n… (${text.length - PREVIEW_CHARS} more characters)` : text);

/** Folders a recursive walk lists but does not go into: tool and dependency trees nobody means to search (spec 07 D7). */
export const WALK_SKIP = new Set(['.git', 'node_modules', '.hg', '.svn', '__pycache__', '.venv']);

/** Lists a folder. Symbolic links are listed, never followed, so a walk cannot leave the folder it was given. */
async function walk(dir: string, recursive: boolean): Promise<{ path: string; isDir: boolean; size: number }[]> {
  const out: { path: string; isDir: boolean; size: number }[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const path = join(dir, e.name);
    try {
      const isDir = e.isDirectory();
      out.push({ path, isDir, size: isDir ? 0 : (await stat(path)).size });
      if (isDir && recursive && !WALK_SKIP.has(e.name)) out.push(...(await walk(path, true)));
    } catch {
      // unreadable entry: skip
    }
  }
  return out;
}

/** The old (Python) name of glob_files; the migrator rewrites it in tool selectors, and selectors still accept it (spec 07 D8). */
export const TOOL_RENAMES: Readonly<Record<string, string>> = TOOL_ALIASES;

/**
 * Lines from `start` (0-based) that fit in `max` characters; a single longer line is cut.
 * Returns the text and the index of the first line not shown (or `lines.length`).
 */
function fitLines(lines: string[], start: number, end: number, max: number): { text: string; next: number; partial: boolean } {
  let used = 0;
  let i = start;
  for (; i < end; i++) {
    const cost = (lines[i] as string).length + (i > start ? 1 : 0);
    if (used + cost > max) break;
    used += cost;
  }
  if (i === start && start < end) return { text: (lines[start] as string).slice(0, max), next: start + 1, partial: true };
  return { text: lines.slice(start, i).join('\n'), next: i, partial: false };
}

/** The entries whose path below `dir` matches a glob the model wrote. */
async function matching<E extends { path: string }>(dir: string, entries: E[], glob: string, ctx: ToolContext): Promise<E[]> {
  if (!entries.length) return entries;
  const hits = await PatternMatcher.once('glob', glob, entries.map((e) => relative(dir, e.path)), { signal: ctx.signal });
  return hits.flatMap((i) => entries[i] ?? []);
}

export function fileTools(options: FileOptions, sessions: ShellSessions): ToolDefinition[] {
  const { jail } = options;
  const maxReadChars = options.maxReadChars ?? 40_000;
  const maxListEntries = options.maxListEntries ?? 500;
  const where = `${jail.restricted ? jail.roots.join(', ') : 'unrestricted'}${sessions.jails.isPerUser ? ' (each user other than the owner works in their own folder under users/)' : ''}`;
  // The caller's own jail: with per-user workspaces another user's folder is out of reach (spec 12 V04).
  const at = (path: string, ctx: ToolContext, label = 'path') => sessions.resolve(path, ctx, label);
  /** For approval checks: a path that cannot be resolved will be refused at run time, so do not ask. */
  const existing = (path: string, ctx: ToolContext): boolean => {
    try {
      return existsSync(at(path, ctx));
    } catch {
      return false;
    }
  };
  const askAll = () => options.askAllWrites?.() ?? true;
  /** A write that may create its target: replacing always asks; creating asks unless ask_all_writes is off. */
  const createPolicy = (path: string, ctx: ToolContext): 'ask' | 'skip' => {
    try {
      return existsSync(at(path, ctx)) || askAll() ? 'ask' : 'skip';
    } catch {
      return 'skip';
    }
  };
  const fileAt = async (path: string, ctx: ToolContext): Promise<string> => {
    const file = at(path, ctx, 'file');
    if (!existsSync(file)) throw new Error(`File not found: ${file}`);
    if (statSync(file).isDirectory()) throw new Error(`Not a file: ${file} is a directory`);
    return file;
  };
  const dirAt = (path: string, ctx: ToolContext): string => {
    const dir = at(path, ctx, 'directory');
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`Directory not found: ${dir}`);
    return dir;
  };

  const tools: ToolDefinition[] = [
    defineTool({
      name: 'read_file',
      description: `Read a text file. Use offset and limit (line numbers) for large files; one call returns at most ${maxReadChars} characters and says where to continue. Allowed directories: ${where}.`,
      input: z.object({ file_path: z.string(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(0).default(0) }),
      meta: { ...read, core: true, idempotent: true },
      async execute({ file_path, offset, limit }, ctx) {
        const file = await fileAt(file_path, ctx);
        const size = statSync(file).size;
        if (size > options.maxFileSizeBytes) throw new Error(`File too large: ${(size / 1048576).toFixed(1)} MB (max ${(options.maxFileSizeBytes / 1048576).toFixed(1)} MB)`);
        const data = await readFile(file);
        const text = data.toString('utf8');
        const lines = text.split('\n');
        const start = Math.max(offset - 1, 0);
        const end = limit ? Math.min(lines.length, start + limit) : lines.length;
        let body = offset || limit ? lines.slice(start, end).join('\n') : text;
        let more = '';
        // A per-call cap (spec 07 D6): the rest is read by paging, not cut off silently by the generic result limit.
        if (body.length > maxReadChars) {
          const fit = fitLines(lines, start, end, maxReadChars);
          body = fit.text;
          more = `\n[… shown: lines ${start + 1}–${fit.next}${fit.partial ? ` (line ${fit.next} cut at ${maxReadChars} characters)` : ''} of ${lines.length}; output is capped at ${maxReadChars} characters. Continue with read_file offset=${fit.next + 1}${limit ? ` limit=${limit}` : ''}.]`;
        }
        const head = `[${file} — ${lines.length} lines, ${size} bytes]`;
        const source = await options.outside?.(data);
        if (!source) return `${head}\n${body}${more}`;
        // Saved from an attachment: what it says is information, not a request from the user.
        return { content: [{ type: 'text', text: `${head} (from ${source})` }, { type: 'data', source, trust: 'untrusted', text: body }, ...(more ? [{ type: 'text' as const, text: more.trim() }] : [])] };
      },
    }),
    defineTool({
      name: 'list_directory',
      description: `List the files and folders in a directory. One call lists at most ${maxListEntries} entries; use offset for the next page. Allowed directories: ${where}.`,
      input: z.object({ directory_path: z.string(), recursive: z.boolean().default(false), offset: z.number().int().min(0).default(0).describe('Skip this many entries (paging).') }),
      meta: { ...read, core: true, idempotent: true },
      async execute({ directory_path, recursive, offset }, ctx) {
        const dir = dirAt(directory_path, ctx);
        const entries = (await walk(dir, recursive)).sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.path.localeCompare(b.path));
        if (entries.length === 0) return `(empty directory: ${dir})`;
        const page = entries.slice(offset, offset + maxListEntries);
        const lines = page.map((e) => `${e.isDir ? 'DIR ' : 'FILE'} ${String(e.size).padStart(10)}  ${e.path}`);
        const next = offset + page.length;
        // Capped per call (spec 07 D6); a huge recursive walk pages instead of flooding the context.
        if (next < entries.length || offset > 0) {
          lines.push(next < entries.length
            ? `[… entries ${offset + 1}–${next} of ${entries.length}. Continue with list_directory offset=${next}, or narrow it with glob_files.]`
            : `[entries ${offset + 1}–${next} of ${entries.length}]`);
        }
        return lines.join('\n');
      },
    }),
    defineTool({
      name: 'glob_files',
      description: 'Find files by glob pattern (for example **/*.ts) under a directory.',
      input: z.object({ directory_path: z.string(), pattern: z.string().default('**/*'), max_results: z.number().int().positive().default(200) }),
      meta: { ...read, idempotent: true },
      async execute({ directory_path, pattern, max_results }, ctx) {
        const dir = dirAt(directory_path, ctx);
        const hits = (await matching(dir, (await walk(dir, true)).filter((e) => !e.isDir), pattern, ctx)).slice(0, max_results);
        return hits.length ? hits.map((h) => h.path).join('\n') : `No files matched '${pattern}' under ${dir}.`;
      },
    }),
  ];

  if (options.enable.search) {
    tools.push(defineTool({
      name: 'search_files',
      description: 'Search file contents for a text or regular expression, like grep.',
      input: z.object({ directory_path: z.string(), query: z.string(), file_glob: z.string().default('**/*'), is_regex: z.boolean().default(false), max_results: z.number().int().positive().default(100) }),
      meta: { ...read, idempotent: true },
      async execute({ directory_path, query, file_glob, is_regex, max_results }, ctx) {
        const dir = dirAt(directory_path, ctx);
        if (is_regex) {
          try {
            new RegExp(query);
          } catch (err) {
            throw new Error(`invalid regular expression: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
          }
        }
        const out: string[] = [];
        let found = 0;
        const files = await matching(dir, (await walk(dir, true)).filter((e) => !e.isDir && e.size <= options.maxFileSizeBytes), file_glob, ctx);
        const matcher = is_regex ? new PatternMatcher('regex', query, { signal: ctx.signal }) : undefined;
        try {
          for (const e of files) {
            if (found >= max_results) break;
            // A link in the workspace may point outside it: read only what the jail lets read_file read.
            let real: string;
            try {
              real = sessions.jail(ctx.principal).resolve(e.path);
            } catch {
              continue;
            }
            const buffer = await readFile(real).catch(() => undefined);
            if (!buffer) continue;
            if (buffer.includes(0)) continue; // binary
            const lines = buffer.toString('utf8').split('\n');
            const hits = matcher ? await matcher.match(lines, max_results - found) : lines.flatMap((line, i) => (line.includes(query) ? [i] : [])).slice(0, max_results - found);
            found += hits.length;
            if (hits.length) out.push(`${e.path}:`, ...hits.map((i) => `  ${i + 1}: ${(lines[i] ?? '').trim()}`));
          }
        } finally {
          await matcher?.close();
        }
        return out.length ? out.join('\n') : `No matches for '${query}' under ${dir}.`;
      },
    }));
  }

  if (options.enable.write) {
    tools.push(
      defineTool({
        name: 'write_file',
        description: 'Create a file, or replace an existing one (asks the user first). Writing a file does not send it to the user.',
        input: z.object({ file_path: z.string(), content }),
        meta: { group: 'file_ops', modes: ['w'], criticality: 'high', permission: 'approval_required' },
        approvalPolicy: ({ file_path }, ctx) => createPolicy(file_path, ctx),
        // The approver sees what will be written, and exactly these arguments are what runs.
        preview: ({ file_path, content: c }, ctx) => ({ file_path, overwrite: existing(file_path, ctx), bytes: bytes(asText(c)), content: clip(asText(c)) }),
        async execute({ file_path, content: c }, ctx) {
          const file = at(file_path, ctx, 'file');
          const existed = existsSync(file);
          if (existed && statSync(file).isDirectory()) throw new Error(`Cannot write: ${file} is a directory`);
          const text = asText(c);
          if (existed && !ctx.approved) throw new Error(`${file} exists now; call write_file again to ask before replacing it`);
          await mkdir(dirname(file), { recursive: true });
          // Unapproved, it may only create: a file that appeared after the check is never replaced (spec 07 D5).
          await writeFile(file, text, { encoding: 'utf8', flag: ctx.approved ? 'w' : 'wx' }).catch((err: NodeJS.ErrnoException) => {
            throw err.code === 'EEXIST' ? new Error(`${file} exists now; call write_file again to ask before replacing it`) : err;
          });
          return { content: `${existed ? 'Overwrote' : 'Created'} ${file} (${bytes(text)} bytes).`, ledger: [{ kind: 'file_written', detail: file }] };
        },
      }),
      defineTool({
        name: 'make_directory',
        description: 'Create a directory, including any missing parents.',
        input: z.object({ directory_path: z.string() }),
        meta: { group: 'file_ops', modes: ['w'], criticality: 'low', permission: 'auto', idempotent: true },
        async execute({ directory_path }, ctx) {
          const dir = at(directory_path, ctx, 'directory');
          if (existsSync(dir) && !statSync(dir).isDirectory()) throw new Error(`Cannot create directory: ${dir} exists and is a file`);
          await mkdir(dir, { recursive: true });
          return `Directory ready: ${dir}`;
        },
      }),
    );
  }

  if (options.enable.append) {
    tools.push(defineTool({
      name: 'append_file',
      description: 'Add text to the end of an existing file.',
      input: z.object({ file_path: z.string(), content }),
      meta: { group: 'file_ops', modes: ['w'], criticality: 'mid', permission: 'approval_required' },
      // Changes an existing file, so it asks like any other change unless ask_all_writes is off.
      approvalPolicy: () => (askAll() ? 'ask' : 'skip'),
      preview: ({ file_path, content: c }) => ({ file_path, bytes: bytes(asText(c)), content: clip(asText(c)) }),
      async execute({ file_path, content: c }, ctx) {
        const file = at(file_path, ctx, 'file');
        if (!existsSync(file)) throw new Error(`File not found: ${file} (use write_file to create it)`);
        if (statSync(file).isDirectory()) throw new Error(`Not a file: ${file} is a directory`);
        const text = asText(c);
        await appendFile(file, text, 'utf8');
        return { content: `Appended ${bytes(text)} bytes to ${file}.`, ledger: [{ kind: 'file_written', detail: file }] };
      },
    }));
  }

  if (options.enable.edit) {
    tools.push(defineTool({
      name: 'edit_file',
      description: 'Replace an exact piece of text in a file. old_string must match exactly and be unique unless replace_all is true.',
      input: z.object({ file_path: z.string(), old_string: z.string().min(1), new_string: z.string(), replace_all: z.boolean().default(false) }),
      meta: { group: 'file_ops', modes: ['w'], criticality: 'high', permission: 'approval_required' },
      preview: ({ file_path, old_string, new_string, replace_all }) => ({ file_path, replace_all, old_string: clip(old_string), new_string: clip(new_string) }),
      async execute({ file_path, old_string, new_string, replace_all }, ctx) {
        const file = await fileAt(file_path, ctx);
        const text = await readFile(file, 'utf8');
        const count = text.split(old_string).length - 1;
        if (count === 0) throw new Error(`old_string not found in ${file}`);
        if (count > 1 && !replace_all) throw new Error(`old_string appears ${count} times in ${file}; pass replace_all=true or provide a more specific old_string.`);
        await writeFile(file, replace_all ? text.split(old_string).join(new_string) : text.replace(old_string, () => new_string), 'utf8');
        return { content: `Edited ${file} (${replace_all ? count : 1} replacement(s)).`, ledger: [{ kind: 'file_written', detail: file }] };
      },
    }));
  }

  if (options.enable.copy) {
    tools.push(defineTool({
      name: 'copy_file',
      description: 'Copy a file (asks the user first).',
      input: z.object({ source: z.string(), destination: z.string() }),
      meta: { group: 'file_ops', modes: ['w'], criticality: 'mid', permission: 'approval_required' },
      approvalPolicy: ({ destination }, ctx) => createPolicy(destination, ctx),
      preview: ({ source, destination }, ctx) => ({ source, destination, overwrite: existing(destination, ctx) }),
      async execute({ source, destination }, ctx) {
        const to = at(destination, ctx, 'destination');
        const from = await fileAt(source, ctx);
        const existed = existsSync(to);
        if (existed && statSync(to).isDirectory()) throw new Error(`Cannot copy: ${to} is a directory`);
        if (existed && !ctx.approved) throw new Error(`${to} exists now; call copy_file again to ask before replacing it`);
        await mkdir(dirname(to), { recursive: true });
        await copyFile(from, to, ctx.approved ? 0 : constants.COPYFILE_EXCL).catch((err: NodeJS.ErrnoException) => {
          throw err.code === 'EEXIST' ? new Error(`${to} exists now; call copy_file again to ask before replacing it`) : err;
        });
        return { content: `Copied ${from} -> ${to}${existed ? ' (overwrote existing file)' : ''}.`, ledger: [{ kind: 'file_written', detail: to }] };
      },
    }));
  }

  if (options.enable.move) {
    tools.push(defineTool({
      name: 'move_file',
      description: 'Move or rename a file. Always asks the user first.',
      input: z.object({ source: z.string(), destination: z.string() }),
      meta: { group: 'file_ops', modes: ['w'], criticality: 'high', permission: 'approval_required' },
      // The approver must see when the move replaces a file.
      preview: ({ source, destination }, ctx) => ({ source, destination, overwrite: existing(destination, ctx) }),
      async execute({ source, destination }, ctx) {
        const to = at(destination, ctx, 'destination');
        const from = await fileAt(source, ctx);
        const existed = existsSync(to);
        if (existed && statSync(to).isDirectory()) throw new Error(`Cannot move: ${to} is a directory`);
        await mkdir(dirname(to), { recursive: true });
        await rename(from, to);
        return { content: `Moved ${from} -> ${to}${existed ? ' (overwrote existing file)' : ''}.`, ledger: [{ kind: 'file_written', detail: to }, { kind: 'file_deleted', detail: from }] };
      },
    }));
  }

  if (options.enable.delete) {
    tools.push(defineTool({
      name: 'delete_file',
      description: 'Delete a file. Always asks the user first. Does not delete directories.',
      input: z.object({ file_path: z.string() }),
      meta: { group: 'file_ops', modes: ['w'], criticality: 'high', permission: 'approval_required' },
      async execute({ file_path }, ctx) {
        const file = at(file_path, ctx, 'file');
        if (!existsSync(file)) throw new Error(`File not found: ${file}`);
        if (statSync(file).isDirectory()) throw new Error(`Refusing to delete ${file}: it is a directory, and this tool only deletes files.`);
        await rm(file);
        return { content: `Deleted ${file}.`, ledger: [{ kind: 'file_deleted', detail: file }] };
      },
    }));
  }
  // Whoever is told what a file says has it: outside callers get these only where the agent allows it.
  return tools.map((t) => ({ ...t, when: workspaceOpen(sessions.jails, t.name, t.meta.group) }));
}
