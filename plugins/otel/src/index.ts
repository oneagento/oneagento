import type { Feature } from '@oneagento/config';
import { otelFeature } from './feature.ts';

export * from './exporter.ts';
export * from './feature.ts';

/** The plugin entry point `agento` looks for (ADR 0020). */
export function agentoFeature(): Feature {
  return otelFeature();
}
