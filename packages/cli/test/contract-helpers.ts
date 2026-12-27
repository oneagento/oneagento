// Shared by the contract tests for the apps that talk to this server (agento-webui, agento-mobile).
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/index.ts';

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? sources(p) : /\.(tsx?|jsx?)$/.test(name) ? [p] : [];
  });
}

/** Path literals the app sends requests to, with `${…}` segments as `{}` and no query string. */
export function clientPaths(dirs: string[]): string[] {
  const found = new Set<string>();
  for (const dir of dirs) collect(dir, found);
  return [...found].sort();
}

function collect(dir: string, found: Set<string>): void {
  const literal = /[`'"](\/(?:api|engine|config|env|tools|logs|health|sessions)[^`'"\s]*)/g;
  for (const file of sources(dir)) {
    for (const m of readFileSync(file, 'utf8').matchAll(literal)) {
      // `${…}` becomes `{}`; a segment cut short by quotes inside `${…}` is dynamic too.
      const path = (m[1] as string).replace(/\$\{[^}]*\}/g, '{}').split('?')[0]?.split('/').map((seg) => (seg.includes('$') ? '{}' : seg)).join('/').replace(/\/$/, '') ?? '';
      if (path) found.add(path);
    }
  }
}

/** Route matchers of a freshly built server (desktop mode, default config). */
export async function routeMatchers(): Promise<(path: string) => boolean> {
  const app = await createApp({ root: join(mkdtempSync(join(tmpdir(), 'agento-contract-')), '.agento'), mode: 'desktop', env: {}, listen: true, logSink: () => undefined });
  await app.check();
  const { HTTP_SERVER } = await import('@oneagento/server');
  const http = app.kernel.services.get(HTTP_SERVER);
  http.build();
  const routes = http.routes.map((r) => new RegExp(`^${r.path.replace(/:[A-Za-z_]+/g, '[^/]+')}$`));
  await app.stop();
  return (p: string) => p === '/engine/ws/{}' || routes.some((r) => r.test(p.replace(/\{\}/g, 'x')));
}

