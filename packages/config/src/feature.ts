import type { Clock } from '@oneagento/contracts';
import { token } from '@oneagento/kernel';
import type { AgentoPlugin } from '@oneagento/kernel';
import type { SchemaRegistry } from './schema.ts';
import type { Redactor, SecretResolver } from './secrets.ts';
import type { ConfigService } from './service.ts';

export const CONFIG = token<ConfigService>('config');
export const SECRETS = token<SecretResolver>('secrets');
export const CLOCK = token<Clock>('clock');
/** Masks known secret values; use it on anything that is stored, logged or shown. */
export const REDACTOR = token<Redactor>('redactor');

/**
 * A feature package: its config sections plus the plugin that runs it. Sections are
 * registered before config loads; the plugin is loaded by the kernel afterwards.
 */
export interface Feature {
  name: string;
  schema?(registry: SchemaRegistry): void;
  plugin?: AgentoPlugin;
}
