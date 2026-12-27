import { z } from 'zod';
import { CONFIG, meta } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { TOOLS } from '@oneagento/engine';
import { LLM } from '@oneagento/llm';
import { MEDIA } from '@oneagento/store';
import { WORKSPACE } from '@oneagento/tools-core';
import { imageGenTools } from './tools.ts';
import type { ImageGenSettings, ImageMaker } from './tools.ts';

export const IMAGE_GEN_SECTION = 'image_gen_tools';

export interface ImageGenFeatureOptions {
  /** Replaces the gateway (tests). */
  maker?: ImageMaker;
}

/**
 * Image generation (spec 07 §4.4, ADR 0021). The model is a `models:` entry of kind
 * `image`, chosen by `positions.image_gen` (else the first one); this section holds what the
 * tool does with the images.
 */
export function imageGenFeature(options: ImageGenFeatureOptions = {}): Feature {
  return {
    name: 'tools-imagegen',
    schema(registry) {
      registry.section(
        IMAGE_GEN_SECTION,
        z
          .object({
            enabled: z.boolean().default(true).meta(meta({ description: 'Offer generate_image (the plugin being listed under plugins: is the switch; this turns it off without removing it). It is offered only while a model of kind image is configured.' })),
            output_dir: z.string().min(1).default('generated_images').meta(meta({ description: 'Workspace folder for copies of the images (relative to the workspace root).' })),
            enable_save_to_disk: z.boolean().default(true).meta(meta({ description: 'Also save each image in output_dir. The images are sent to the person either way.' })),
            max_images_per_call: z.number().int().min(1).max(10).default(1).meta(meta({ description: 'Most images one call may ask for (each one costs money).' })),
            return_mode: z.enum(['path', 'inline']).default('path').meta(meta({ description: 'path: the model is told the images were made and where they are saved. inline: a model that can see images is also shown them (costs input tokens).' })),
            timeout_seconds: z.number().positive().max(600).default(120).meta(meta({ description: 'How long one generation call may take.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'live', mutableBy: 'operator' })),
      );
    },
    plugin: {
      name: 'tools-imagegen',
      requires: ['tools-core', 'llm'],
      setup(ctx) {
        const config = () => ctx.services.get(CONFIG);
        const c = <T,>(key: string) => config().get<T>(`${IMAGE_GEN_SECTION}.${key}`);
        const maker = (): ImageMaker => options.maker ?? ctx.services.get(LLM);
        // Also run by `agento doctor`. Models can be added at runtime: the tool appears when one is.
        const check = () => {
          if (!c<boolean>('enabled')) {
            ctx.diagnostics.disabled('image_gen_tools.enabled is false');
            return;
          }
          const model = maker().imageModel();
          if (!model) {
            ctx.diagnostics.degraded('no image model: generate_image is not offered', { fix: { kind: 'config', path: 'models', hint: 'add a model with kind: image (and set positions.image_gen), e.g. provider openai, model gpt-image-1' } });
            return;
          }
          try {
            if (!options.maker) ctx.services.get(LLM).imageTarget({ id: model.id });
            ctx.diagnostics.ok(`generate_image with ${model.id}`);
          } catch (err) {
            ctx.diagnostics.degraded(err instanceof Error ? err.message : String(err), { fix: { kind: 'config', path: 'models', hint: `fix the image model '${model.id}' or its provider` } });
          }
        };
        ctx.onCheck(check);
        ctx.onStart(() => {
          check();
          if (!c<boolean>('enabled')) return;
          const settings = (): ImageGenSettings => ({
            outputDir: c<string>('output_dir'), saveToDisk: c<boolean>('enable_save_to_disk'), maxPerCall: c<number>('max_images_per_call'),
            returnMode: c<'path' | 'inline'>('return_mode'), timeoutMs: c<number>('timeout_seconds') * 1000,
          });
          const registry = ctx.services.get(TOOLS);
          for (const t of imageGenTools({ maker, media: () => ctx.services.tryGet(MEDIA), workspace: ctx.services.get(WORKSPACE), settings })) {
            registry.add(t, { source: 'plugin:tools-imagegen', priority: 30 });
          }
          for (const section of ['providers', 'models', 'positions']) config().subscribe(section, check);
        });
      },
    },
  };
}
