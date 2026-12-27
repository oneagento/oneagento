import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { z } from 'zod';
import { defineTool } from '@oneagento/engine';
import type { ToolDefinition } from '@oneagento/engine';
import { MediaStore } from '@oneagento/store';
import { workspaceOpen } from './jail.ts';
import type { ShellSessions } from './shell.ts';

/**
 * Hands a workspace file to the person as an attachment. The bytes go to the media store and
 * never into the model's context. Rated high and asks first: it is the way data leaves.
 */
export function sendFileTool(options: { media: () => MediaStore | undefined; maxBytes: number }, sessions: ShellSessions): ToolDefinition {
  return defineTool({
    name: 'send_file',
    description: 'Send a file from the workspace to the person as an attachment (image, audio, document…). Writing a file does not deliver it; this does.',
    input: z.object({ file_path: z.string().min(1), caption: z.string().max(2000).default('') }),
    meta: { group: 'delivery', modes: ['r'], criticality: 'high', permission: 'approval_required' },
    when: workspaceOpen(sessions.jails, 'send_file', 'delivery'),
    preview: ({ file_path, caption }) => ({ file_path, caption }),
    async execute({ file_path, caption }, ctx) {
      const media = options.media();
      if (!media) throw new Error('files cannot be sent: the database is unavailable');
      const file = sessions.resolve(file_path, ctx, 'file');
      if (!existsSync(file) || statSync(file).isDirectory()) throw new Error(`No such file: '${file_path}'`);
      const size = statSync(file).size;
      if (size > options.maxBytes) {
        throw new Error(`File '${basename(file)}' is ${size} bytes, over the ${options.maxBytes}-byte limit (send_file_tool.max_file_size_bytes). Send a smaller file, or split or compress it first.`);
      }
      const item = await media.put({ data: await readFile(file), filename: basename(file), ownerUserId: ctx.session.ownerUserId, sessionId: ctx.session.id, turnId: ctx.turnId, direction: 'outbound' });
      const summary = `[Sent file: ${item.filename} (${(item.size / 1024).toFixed(1)} KB, ${item.mime})]${caption ? `\n${caption}` : ''}`;
      return { content: [{ type: 'text', text: summary }, MediaStore.part(item)] };
    },
  });
}
