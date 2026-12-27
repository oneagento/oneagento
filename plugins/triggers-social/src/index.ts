import type { Feature } from '@oneagento/config';
import { socialFeature } from './feature.ts';

export * from './feature.ts';
export * from './social.ts';
export * from './sources.ts';
export * from './watch.ts';

/** The plugin entry point `agento` looks for (ADR 0020). */
export function agentoFeature(): Feature {
  return socialFeature();
}
