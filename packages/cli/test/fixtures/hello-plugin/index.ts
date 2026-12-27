import { z } from 'zod';
import type { Feature } from '@oneagento/config';

/** A minimal plugin for the loader tests: one config section, one started service. */
export function agentoFeature(context: { baseDir: string; mode: string }): Feature {
  return {
    name: 'hello',
    schema(registry) {
      registry.section('hello', z.object({ greeting: z.string().default('hi') }).prefault({}), 'hello');
    },
    plugin: {
      name: 'hello',
      setup(ctx) {
        ctx.onStart(() => ctx.diagnostics.ok(`started in ${context.mode} for ${context.baseDir}`));
      },
    },
  };
}
