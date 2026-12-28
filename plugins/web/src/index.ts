import type { Feature } from '@oneagento/config';
import { webFeature } from './feature.ts';

export * from './feature.ts';
export * from './pages.ts';

/** The plugin entry point `agento` looks for (ADR 0020). */
export function agentoFeature(): Feature {
  return webFeature();
}
