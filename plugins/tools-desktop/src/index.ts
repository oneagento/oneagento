import type { Feature } from '@oneagento/config';
import { desktopFeature } from './feature.ts';

export * from './feature.ts';
export * from './platform.ts';
export * from './tools.ts';

/** The plugin entry point `agento` looks for (ADR 0020); the run mode decides whether the tools exist. */
export function agentoFeature(context?: { mode?: 'desktop' | 'server' }): Feature {
  return desktopFeature(context?.mode ? { mode: context.mode } : {});
}
