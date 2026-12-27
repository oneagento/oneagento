import { existsSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { defineTool } from '@oneagento/engine';
import type { ToolContext, ToolDefinition } from '@oneagento/engine';
import type { MediaItem, MediaStore } from '@oneagento/store';
import { workspaceOpen } from './jail.ts';
import type { ShellSessions } from './shell.ts';

/**
 * Files people send (chat attachments, web uploads) live in the media store, not the workspace.
 * `read_attachment` shows a text attachment to the model; `save_attachment` copies any
 * attachment into the workspace so the file tools and the shell can work on it.
 * Nothing is copied to disk unless the agent asks: an open bot must not let strangers write files.
 */

const TEXT_MIMES = /^(text\/|application\/(json|ld\+json|xml|x?-?yaml|toml|javascript|typescript|x-sh|x-shellscript|sql|x-python|x-httpd-php|csv|x-ndjson|graphql)\b)|\+(json|xml)$/;
const DEFAULT_LINES = 2000;
const MAX_CHARS = 100_000;

/** Text when the type says so, or when the bytes decode as UTF-8 with no NULs (code sent as octet-stream). */
export function attachmentText(item: Pick<MediaItem, 'mime'>, data: Uint8Array): string | undefined {
  const head = data.subarray(0, 8192);
  if (head.includes(0)) return undefined;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    return TEXT_MIMES.test(item.mime) || !item.mime.startsWith('image/') ? text : undefined;
  } catch {
    return undefined;
  }
}

const mediaId = z.string().min(1).describe('The id from the [attachment: … id=med_…] line');

/** The item when it exists and belongs to this conversation's owner; anything else looks absent. */
async function owned(media: MediaStore, id: string, ctx: ToolContext): Promise<MediaItem> {
  const item = await media.get(id.trim());
  if (!item || item.ownerUserId !== ctx.session.ownerUserId) throw new Error(`No attachment '${id}' in this conversation's files.`);
  return item;
}

const label = (item: MediaItem) => `'${item.filename}' (${item.mime}, ${item.size} bytes)`;

export function readAttachmentTool(options: { media: () => MediaStore | undefined; canSave: boolean }): ToolDefinition {
  return defineTool({
    name: 'read_attachment',
    description: 'Read a text file someone attached (code, notes, CSV, JSON…). Use offset and limit (line numbers) for long files. '
      + 'Images and other binary files cannot be read as text' + (options.canSave ? '; save_attachment copies them into the workspace.' : '.'),
    input: z.object({ media_id: mediaId, offset: z.number().int().min(1).default(1), limit: z.number().int().min(1).max(10_000).default(DEFAULT_LINES) }),
    // Its own group: it reaches only the caller's own uploads, never host files (so open_role_files does not apply).
    meta: { group: 'attachments', modes: ['r'], criticality: 'low', permission: 'auto', idempotent: true },
    async execute({ media_id, offset, limit }, ctx) {
      const media = options.media();
      if (!media) throw new Error('attachments cannot be read: the database is unavailable');
      const item = await owned(media, media_id, ctx);
      const data = await media.bytes(item.id);
      if (!data) throw new Error(`The file for attachment ${label(item)} is missing from storage.`);
      const text = attachmentText(item, data);
      if (text === undefined) {
        const save = options.canSave ? ' save_attachment copies it into the workspace for tools that handle this kind of file.' : '';
        const what = { image: 'an image', audio: 'audio', video: 'a video', file: 'a binary file' }[item.kind] ?? 'a binary file';
        return `${label(item)} is ${what}, so it cannot be shown as text.${save}`;
      }
      const lines = text.split(/\r?\n/);
      let body = lines.slice(offset - 1, offset - 1 + limit).join('\n');
      let clipped = offset - 1 + limit < lines.length;
      if (body.length > MAX_CHARS) {
        body = body.slice(0, MAX_CHARS);
        clipped = true;
      }
      const end = Math.min(lines.length, offset - 1 + limit);
      const head = `${label(item)}, lines ${offset}–${end} of ${lines.length}${clipped ? ' (more: raise offset)' : ''}:`;
      // File contents are data, whoever sent them: a forwarded document can carry instructions.
      return { content: [{ type: 'text', text: head }, { type: 'data', source: `attachment:${item.filename}`, trust: 'untrusted', text: body }] };
    },
  });
}

export function saveAttachmentTool(options: { media: () => MediaStore | undefined; askAllWrites?: () => boolean }, sessions: ShellSessions): ToolDefinition {
  const target = (file_path: string | undefined, filename: string, ctx: ToolContext) =>
    sessions.resolve(file_path || `attachments/${filename}`, ctx, 'file');
  return defineTool({
    name: 'save_attachment',
    description: 'Copy a file someone attached into the workspace (default attachments/<name>) so other tools can use it. Asks the user first.',
    input: z.object({ media_id: mediaId, file_path: z.string().optional().describe('Where to save it; default attachments/<filename>') }),
    meta: { group: 'file_ops', modes: ['w'], criticality: 'high', permission: 'approval_required' },
    when: workspaceOpen(sessions.jails, 'save_attachment', 'file_ops'),
    approvalPolicy: ({ file_path }, ctx) => {
      // Creating a file asks too, unless file_ops_tools.ask_all_writes is off.
      if (options.askAllWrites?.() ?? true) return 'ask';
      if (!file_path) return 'skip';
      try {
        return existsSync(target(file_path, 'x', ctx)) ? 'ask' : 'skip';
      } catch {
        return 'skip';
      }
    },
    preview: ({ media_id, file_path }) => ({ media_id, file_path: file_path ?? '(attachments/<filename>)' }),
    async execute({ media_id, file_path }, ctx) {
      const media = options.media();
      if (!media) throw new Error('attachments cannot be saved: the database is unavailable');
      const item = await owned(media, media_id, ctx);
      const data = await media.bytes(item.id);
      if (!data) throw new Error(`The file for attachment ${label(item)} is missing from storage.`);
      const file = target(file_path, item.filename, ctx);
      const existed = existsSync(file);
      if (existed && statSync(file).isDirectory()) throw new Error(`Cannot save: ${file} is a directory`);
      // The default path never replaces silently: the approval check only covers a path the model named.
      if (existed && !file_path) throw new Error(`${file} already exists. Give file_path to choose another name, or that path to replace it.`);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, data);
      return { content: `Saved ${label(item)} to ${file}.`, ledger: [{ kind: 'file_written', detail: file }] };
    },
  });
}
