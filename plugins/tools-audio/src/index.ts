import type { Feature } from '@oneagento/config';
import { audioFeature } from './feature.ts';

export * from './feature.ts';
export * from './speech.ts';
export * from './tools.ts';
export * from './voice.ts';

/** The plugin entry point `agento` looks for (ADR 0020). */
export function agentoFeature(): Feature {
  return audioFeature();
}
