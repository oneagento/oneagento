import type { Feature } from '@oneagento/config';
import { imageGenFeature } from './feature.ts';

export * from './feature.ts';
export * from './tools.ts';

/** The plugin entry point `agento` looks for (ADR 0020). */
export function agentoFeature(): Feature {
  return imageGenFeature();
}
