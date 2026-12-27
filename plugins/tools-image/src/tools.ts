import { existsSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { defineTool } from '@oneagento/engine';
import type { ToolContext, ToolDefinition } from '@oneagento/engine';
import { MediaStore } from '@oneagento/store';
import type { MediaItem } from '@oneagento/store';
import { IMAGE_TYPES, isUrl, linkAsks, readMediaInput } from '@oneagento/tools-core';
import type { EgressGuard, Workspace } from '@oneagento/tools-core';
import type { Ocr } from './ocr.ts';

export interface ImageToolOptions {
  workspace: Workspace;
  media: () => MediaStore | undefined;
  egress: EgressGuard;
  /** Largest image read or downloaded (TCAT-060: 20 MiB). */
  maxBytes: number;
  timeoutMs: number;
  enableSave: boolean;
  /** Present when OCR is on. */
  ocr?: Ocr;
}

interface LoadedImage {
  data: Uint8Array;
  mime: string;
  fileName: string;
  /** Already in the media store (an attachment), so it need not be stored again. */
  item?: MediaItem;
}

const source = z.string().min(1).describe('A workspace path, an http(s) URL, or an attachment id (med_…) from an [attachment: …] line');

/**
 * Where an image comes from: an attachment of this conversation's owner, a URL (through the
 * egress guard), or a workspace file (through the workspace jail, spec 07 D2). Untrusted callers
 * (visitors, open channels) may not read files on this machine: read-only tools reach them.
 */
async function loadImage(input: string, ctx: ToolContext, o: ImageToolOptions): Promise<LoadedImage> {
  const ref = input.trim();
  if (/^med_[A-Za-z0-9_-]+$/.test(ref)) {
    const media = o.media();
    const item = media && (await media.get(ref));
    // Someone else's file looks the same as one that does not exist.
    if (!media || !item || item.ownerUserId !== ctx.session.ownerUserId) throw new Error(`No attachment '${ref}' in this conversation's files.`);
    if (item.kind !== 'image') throw new Error(`Attachment '${item.filename}' is ${item.mime}, not an image.`);
    const data = await media.bytes(item.id);
    if (!data) throw new Error(`The file for attachment '${item.filename}' is missing from storage.`);
    return { data, mime: item.mime, fileName: item.filename, item };
  }
  const common = { egress: o.egress, maxBytes: o.maxBytes, timeoutMs: o.timeoutMs, fallbackName: 'image', approved: ctx.approved === true, types: IMAGE_TYPES, family: 'image' as const };
  if (isUrl(ref)) return readMediaInput(ref, common);
  if (ctx.trust === 'untrusted') throw new Error('Files on this machine cannot be read in this conversation; attach the image or give its URL.');
  const jail = o.workspace.jail(ctx.principal);
  if (!jail) throw new Error('Workspace files cannot be read: the workspace is not available (see `agento doctor`).');
  return readMediaInput(ref, { ...common, jail, cwd: o.workspace.cwd(ctx.session.id, ctx.principal) });
}

export function imageTools(o: ImageToolOptions): ToolDefinition[] {
  const tools: ToolDefinition[] = [];

  // TCAT-062: the model looks at the image itself (vision); the person is not sent it again.
  tools.push(defineTool({
    name: 'read_image',
    description: 'Look at an image: a workspace file, an image URL, or an attachment someone sent (med_… id). The user is asked before a link is opened. '
      + 'The image is shown to you with your question. Pictures people send are usually shown already; use this for files, links and older attachments.',
    input: z.object({ file_path: source, question: z.string().default('Describe this image in detail.') }),
    meta: { group: 'media', modes: ['r'], criticality: 'low', permission: 'approval_required', idempotent: true },
    approvalPolicy: ({ file_path }) => (linkAsks(file_path, o.egress) ? 'ask' : 'skip'),
    async execute({ file_path, question }, ctx) {
      const media = o.media();
      if (!media) throw new Error('images cannot be shown: the database is unavailable');
      const image = await loadImage(file_path, ctx, o);
      const item = image.item ?? (await media.put({ data: image.data, filename: image.fileName, mime: image.mime, ownerUserId: ctx.session.ownerUserId, sessionId: ctx.session.id, turnId: ctx.turnId, direction: 'outbound' }));
      return {
        content: [
          { type: 'text', text: `[Image: ${item.filename} (${item.size} bytes, ${item.mime})]\n${question}` },
          { ...MediaStore.part(item), inline: true, deliver: false },
        ],
      };
    },
  }));

  // TCAT-063: copy an image into the workspace. Replacing a file asks first, as copy_file does.
  if (o.enableSave) {
    const target = (destination: string, ctx: ToolContext): string => {
      if (ctx.trust === 'untrusted') throw new Error('Files on this machine cannot be written in this conversation.');
      const jail = o.workspace.jail(ctx.principal);
      if (!jail) throw new Error('Workspace files cannot be written: the workspace is not available (see `agento doctor`).');
      return jail.resolve(destination, { cwd: o.workspace.cwd(ctx.session.id, ctx.principal), label: 'destination' });
    };
    tools.push(defineTool({
      name: 'save_image',
      description: 'Save an image (from a URL, an attachment med_… id, or another workspace file) to a workspace path. Replacing an existing file, or opening a link, asks the user first.',
      input: z.object({ source, destination: z.string().min(1) }),
      meta: { group: 'media', modes: ['w'], criticality: 'mid', permission: 'approval_required' },
      approvalPolicy: ({ source: from, destination }, ctx) => {
        try {
          return existsSync(target(destination, ctx)) || linkAsks(from, o.egress) ? 'ask' : 'skip';
        } catch {
          return 'skip'; // the call itself reports why the path is refused
        }
      },
      preview: ({ source: from, destination }, ctx) => ({ source: from, destination, overwrite: existsSync(target(destination, ctx)) }),
      async execute({ source: from, destination }, ctx) {
        const to = target(destination, ctx);
        if (existsSync(to) && statSync(to).isDirectory()) throw new Error(`Cannot save: ${to} is a directory`);
        const image = await loadImage(from, ctx, o);
        await mkdir(dirname(to), { recursive: true });
        await writeFile(to, image.data);
        return { content: `Image saved successfully.\n  Path: ${to}\n  Size: ${image.data.byteLength} bytes`, ledger: [{ kind: 'file_written', detail: to }] };
      },
    }));
  }

  // TCAT-065: the text is from an image anyone may have made, so it is data, never instructions.
  if (o.ocr) {
    const ocr = o.ocr;
    tools.push(defineTool({
      name: 'extract_text',
      description: 'Read the text in an image (OCR): a workspace file, an image URL, or an attachment med_… id. Works with any model, including ones that cannot see images.',
      input: z.object({ file_path: source }),
      meta: { group: 'media', modes: ['r'], criticality: 'low', permission: 'approval_required', idempotent: true },
      approvalPolicy: ({ file_path }) => (linkAsks(file_path, o.egress) ? 'ask' : 'skip'),
      timeoutMs: 180_000,
      async execute({ file_path }, ctx) {
        const image = await loadImage(file_path, ctx, o);
        if (image.mime === 'image/svg+xml') throw new Error('SVG images are drawings described as text; read the file with read_file instead.');
        const text = (await ocr.recognize(image.data)).trim();
        if (!text) return '(No text detected in image)';
        return { content: [{ type: 'text', text: `Text found in ${image.fileName}:` }, { type: 'data', source: `image:${image.fileName}`, trust: 'untrusted', text }] };
      },
    }));
  }
  return tools;
}
