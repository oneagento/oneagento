import type { Feature } from '@oneagento/config';
import { imageFeature } from './feature.ts';

export * from './feature.ts';
export * from './ocr.ts';
export * from './tools.ts';

/** The plugin entry point `agento` looks for (ADR 0020). */
export function agentoFeature(): Feature {
  return imageFeature();
}
