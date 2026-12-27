import type { Feature } from '@oneagento/config';
import { videoGenFeature } from './feature.ts';

export * from './feature.ts';
export * from './ffmpeg.ts';
export * from './tools.ts';
export * from './worker.ts';

/** The plugin entry point `agento` looks for (ADR 0020). */
export function agentoFeature(): Feature {
  return videoGenFeature();
}
