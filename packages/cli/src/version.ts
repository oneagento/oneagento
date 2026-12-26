import { readFileSync } from 'node:fs';

/**
 * The agento release, shown by `agento version`, on `/health`, the A2A card and to MCP clients.
 * One source: the CLI package's own package.json (spec 11 D23).
 */
export const VERSION: string = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
