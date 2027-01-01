import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Router } from '@oneagento/server';
import type { RouteContext } from '@oneagento/server';
import { PAGE_POLICY, readPages, webRoutes } from '../src/index.ts';

function built(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agento-web-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<head><meta name="agento-server" content="" /></head>');
  writeFileSync(join(dir, 'assets', 'app-1a2b.js'), 'console.log(1);'.repeat(100));
  writeFileSync(join(dir, 'assets', 'font.woff2'), 'x'.repeat(1000));
  return dir;
}

/** Asks a route the way the server does, and says what it answered. */
async function get(path: string, headers: Record<string, string> = {}) {
  const pages = readPages(built());
  if (!pages) throw new Error('no pages');
  const router = new Router();
  webRoutes(pages)(router, undefined as never);
  const star = path.startsWith('/ui/');
  const route = router.routes.find((r) => r.path === (star ? '/ui/*' : path));
  const out: { headers: Record<string, unknown>; type?: string; body?: Buffer; to?: string } = { headers: {} };
  const reply = {
    header: (k: string, v: unknown) => ((out.headers[k] = v), reply),
    headers: (h: object) => (Object.assign(out.headers, h), reply),
    type: (t: string) => ((out.type = t), reply),
    send: (b: Buffer) => ((out.body = b), reply),
    redirect: (to: string) => ((out.to = to), reply),
  };
  await route?.handler({ params: { '*': path.slice('/ui/'.length) }, req: { headers }, reply } as unknown as RouteContext);
  return out;
}

describe('the web app, served by the agent', () => {
  it('leads / and /ui to the pages, also below the path of a gateway', async () => {
    for (const root of ['http://127.0.0.1:14014', 'https://api.example.com/support/1.0']) {
      for (const path of ['/', '/ui']) expect(new URL((await get(path)).to ?? '', root + path).href).toBe(`${root}/ui/`);
    }
  });

  it('tells its own page which server to talk to', async () => {
    const r = await get('/ui/');
    expect(r.type).toBe('text/html; charset=utf-8');
    expect(r.body?.toString()).toContain('<meta name="agento-server" content="self" />');
    expect(r.headers).toMatchObject({ 'cache-control': 'no-cache', 'content-security-policy': PAGE_POLICY });
  });

  it('lets the page load from and report to nowhere else', () => {
    expect(PAGE_POLICY).toContain("default-src 'none'");
    expect(PAGE_POLICY).toContain("connect-src 'self'");
    expect(PAGE_POLICY).not.toMatch(/https?:|\*|script-src[^;]*unsafe/);
  });

  it('packs text for browsers that take it, and leaves fonts alone', async () => {
    const js = await get('/ui/assets/app-1a2b.js', { 'accept-encoding': 'gzip, br' });
    expect(js.headers).toMatchObject({ 'content-encoding': 'gzip', 'cache-control': expect.stringContaining('immutable') });
    expect(js.body?.length).toBeLessThan(200);
    expect((await get('/ui/assets/app-1a2b.js')).headers['content-encoding']).toBeUndefined();
    expect((await get('/ui/assets/font.woff2', { 'accept-encoding': 'gzip' })).headers['content-encoding']).toBeUndefined();
  });

  it('answers only for files that were built', async () => {
    for (const name of ['nothing.js', '../package.json', 'assets/../index.html', '..%2f..%2fpackage.json', 'assets']) {
      await expect(get(`/ui/${name}`), name).rejects.toMatchObject({ status: 404 });
    }
  });

  it('says so when the pages were not built', () => {
    expect(readPages(mkdtempSync(join(tmpdir(), 'agento-web-')))).toBeUndefined();
  });
});
