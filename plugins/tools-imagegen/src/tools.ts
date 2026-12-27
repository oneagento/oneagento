import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { ContentPart } from '@oneagento/contracts';
import { defineTool } from '@oneagento/engine';
import type { ToolContext, ToolDefinition } from '@oneagento/engine';
import type { GeneratedImage, ImageGenRequest, ImageGenResult } from '@oneagento/llm';
import { MediaStore } from '@oneagento/store';
import type { Workspace } from '@oneagento/tools-core';

/** The part of the gateway the tool needs (tests pass a fake). */
export interface ImageMaker {
  imageModel(): { id: string } | undefined;
  generateImage(request: ImageGenRequest): Promise<ImageGenResult>;
}

export interface ImageGenSettings {
  /** Workspace folder for copies of the images; relative to the workspace root. */
  outputDir: string;
  saveToDisk: boolean;
  maxPerCall: number;
  /** `path`: the model is told where the images are; `inline`: a vision model also sees them. */
  returnMode: 'path' | 'inline';
  timeoutMs: number;
}

export interface ImageGenToolOptions {
  maker: () => ImageMaker;
  media: () => MediaStore | undefined;
  workspace: Workspace;
  /** Read on every call, so changes apply without a restart. */
  settings: () => ImageGenSettings;
}

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/svg+xml': 'svg' };

function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** `gen_<YYYYmmdd_HHMMSS>_image_<i>.<ext>` (TCAT-072); a later call in the same second never replaces it. */
function fileNameFor(dir: string, when: number, index: number, image: GeneratedImage): string {
  const ext = EXT[image.mime] ?? 'png';
  const base = `gen_${stamp(when)}_image_${index}`;
  for (let k = 1; ; k++) {
    const name = k === 1 ? `${base}.${ext}` : `${base}_${k}.${ext}`;
    if (!existsSync(join(dir, name))) return name;
  }
}

async function saveAll(images: GeneratedImage[], ctx: ToolContext, o: ImageGenToolOptions, s: ImageGenSettings): Promise<string[]> {
  const jail = o.workspace.jail(ctx.principal);
  if (!jail) throw new Error('the workspace is not available (see `agento doctor`)');
  const dir = jail.resolve(s.outputDir, { label: 'image_gen_tools.output_dir' });
  await mkdir(dir, { recursive: true });
  const when = ctx.clock.now();
  const paths: string[] = [];
  for (const [i, image] of images.entries()) {
    const path = join(dir, fileNameFor(dir, when, i, image));
    await writeFile(path, image.data, { flag: 'wx' });
    paths.push(path);
  }
  return paths;
}

/**
 * generate_image (spec 07 TCAT-072). The images always go to the person, as files of the reply
 * (Python's artifact); what the model is told depends on `return_mode`. Offered only while an
 * image model is configured, and never to untrusted callers (it writes, and costs money).
 */
export function imageGenTools(o: ImageGenToolOptions): ToolDefinition[] {
  return [defineTool({
    name: 'generate_image',
    description: 'Make an image from a text description with the configured image-generation model. Only call this when the user asks for an image to be created, drawn or generated: '
      + 'each call costs the user money. Not for looking at an existing image (use read_image). The images are sent to the user with your reply.',
    input: z.object({
      prompt: z.string().min(1).describe('A detailed description of the image to make'),
      // Models copy examples into calls, and each provider takes different values: leave these empty by default.
      size: z.string().default('').describe('Leave empty (the configured default) unless the user asks for a particular size; then WIDTHxHEIGHT, e.g. 1536x1024'),
      quality: z.string().default('').describe('Leave empty (the configured default) unless the user asks for a particular quality'),
      n: z.number().int().min(1).default(1).describe('How many images to make'),
    }),
    // Costs money per call and writes to image_gen_tools.output_dir; no approval, as in Python.
    meta: { group: 'image_gen', modes: ['w', 'net'], criticality: 'mid', permission: 'auto' },
    timeoutMs: 300_000,
    when: () => o.maker().imageModel() !== undefined,
    async execute({ prompt, size, quality, n }, ctx) {
      const s = o.settings();
      if (n > s.maxPerCall) throw new Error(`n=${n} exceeds the configured max_images_per_call (${s.maxPerCall}).`);
      const media = o.media();
      if (!media) throw new Error('images cannot be stored: the database is unavailable');
      const result = await o.maker().generateImage({ prompt, n, ...(size ? { size } : {}), ...(quality ? { quality } : {}), signal: ctx.signal, timeoutMs: s.timeoutMs, sessionId: ctx.session.id, turnId: ctx.turnId });
      const saved = s.saveToDisk ? await saveAll(result.images, ctx, o, s) : [];
      const items = await Promise.all(result.images.map((image, i) =>
        media.put({ data: image.data, filename: `image_${i}.${EXT[image.mime] ?? 'png'}`, mime: image.mime, ownerUserId: ctx.session.ownerUserId, sessionId: ctx.session.id, turnId: ctx.turnId, direction: 'outbound' })));
      const count = `${items.length} image${items.length === 1 ? '' : 's'}`;
      const notes = result.warnings.length ? `\nNote from the provider: ${result.warnings.join('; ')}` : '';
      const ledger = [{ kind: 'network_call' as const, detail: `image model '${result.model.id}': ${count}` }, ...saved.map((p) => ({ kind: 'file_written' as const, detail: p }))];
      const content: ContentPart[] = [];
      if (s.returnMode === 'inline') {
        // The model sees each picture (if it can see images; otherwise the gateway leaves a line naming it).
        for (const [i, item] of items.entries()) {
          content.push({ type: 'text', text: `[Generated image: ${item.filename} (${item.mime})]${saved[i] ? `\nSaved to: ${saved[i]}` : ''}` });
          content.push({ ...MediaStore.part(item), inline: true });
        }
        if (notes) content.push({ type: 'text', text: notes.trim() });
      } else {
        const where = saved.length
          ? `\nSaved to:\n${saved.join('\n')}`
          : '\nDid not save them to the workspace (image_gen_tools.enable_save_to_disk is false).';
        content.push({ type: 'text', text: `Generated ${count} with ${result.model.id}; the user is sent ${items.length === 1 ? 'it' : 'them'} with your reply, so there is no need to describe where ${items.length === 1 ? 'it is' : 'they are'}.${where}${notes}` });
        for (const item of items) content.push(MediaStore.part(item));
      }
      return { content, ledger };
    },
  })];
}
