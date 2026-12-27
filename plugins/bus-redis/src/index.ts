import type { Feature } from '@oneagento/config';
import { busRedisFeature } from './feature.ts';

export * from './alert-sink.ts';
export * from './feature.ts';
export * from './redis.ts';

/** The plugin entry point `agento` looks for (ADR 0020). */
export function agentoFeature(): Feature {
  return busRedisFeature();
}
