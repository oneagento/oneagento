import { z } from 'zod';
import { CONFIG, meta } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { TOOLS } from '@oneagento/engine';
import { MEDIA } from '@oneagento/store';
import { egressGuard, WORKSPACE } from '@oneagento/tools-core';
import { tesseractOcr } from './ocr.ts';
import type { Ocr } from './ocr.ts';
import { imageTools } from './tools.ts';

export const IMAGE_SECTION = 'image_tools';

export interface ImageFeatureOptions {
  /** Replaces tesseract.js (tests). */
  ocr?: (languages: readonly string[]) => Ocr;
}

/**
 * Image I/O (spec 07 §4.3): read_image, save_image, extract_text. The screenshot tool is
 * in the desktop plugin, never in a server image (ADR 0020).
 */
export function imageFeature(options: ImageFeatureOptions = {}): Feature {
  return {
    name: 'tools-image',
    schema(registry) {
      registry.section(
        IMAGE_SECTION,
        z
          .object({
            enabled: z.boolean().default(true).meta(meta({ description: 'Offer the image tools (the plugin being listed under plugins: is the switch; this turns them off without removing it).' })),
            enable_save: z.boolean().default(true).meta(meta({ description: 'Offer save_image (writes into the workspace).' })),
            enable_ocr: z.boolean().default(true).meta(meta({ description: 'Offer extract_text (reads the text in an image; runs locally).' })),
            ocr_language: z.string().regex(/^[a-z_]{3,10}$/).default('eng').meta(meta({ description: 'Tesseract language code. Other than eng, install @tesseract.js-data/<code> in the instance plugins folder.' })),
            max_file_size_bytes: z.number().int().positive().default(20 * 1024 * 1024).meta(meta({ description: 'Largest image read, saved or downloaded.' })),
            download_timeout_seconds: z.number().positive().default(30).meta(meta({ description: 'How long an image download may take.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'restart', mutableBy: 'operator' })),
      );
    },
    plugin: {
      name: 'tools-image',
      requires: ['tools-core'],
      setup(ctx) {
        let ocr: Ocr | undefined;
        // What `agento doctor` shows; the same as once started.
        ctx.onCheck(() => {
          const c = <T,>(key: string) => ctx.services.get(CONFIG).get<T>(`${IMAGE_SECTION}.${key}`);
          if (!c<boolean>('enabled')) ctx.diagnostics.disabled('image_tools.enabled is false');
          else ctx.diagnostics.ok(['read_image', ...(c<boolean>('enable_save') ? ['save_image'] : []), ...(c<boolean>('enable_ocr') ? ['extract_text'] : [])].join(', '));
        });
        ctx.onStart(() => {
          const config = ctx.services.get(CONFIG);
          const c = <T,>(key: string) => config.get<T>(`${IMAGE_SECTION}.${key}`);
          if (!c<boolean>('enabled')) {
            ctx.diagnostics.disabled('image_tools.enabled is false');
            return;
          }
          ocr = c<boolean>('enable_ocr') ? (options.ocr ?? tesseractOcr)([c<string>('ocr_language')]) : undefined;
          const tools = imageTools({
            workspace: ctx.services.get(WORKSPACE),
            media: () => ctx.services.tryGet(MEDIA),
            egress: egressGuard(config),
            maxBytes: c<number>('max_file_size_bytes'),
            timeoutMs: c<number>('download_timeout_seconds') * 1000,
            enableSave: c<boolean>('enable_save'),
            ocr,
          });
          const registry = ctx.services.get(TOOLS);
          for (const t of tools) registry.add(t, { source: 'plugin:tools-image', priority: 30 });
          ctx.diagnostics.ok(tools.map((t) => t.name).join(', '));
        });
        ctx.onStop(async () => {
          await ocr?.close();
        });
      },
    },
  };
}
