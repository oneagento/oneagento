import { fileURLToPath } from 'node:url';
import type { Feature } from '@oneagento/config';
import { HTTP_ROUTES, notFound } from '@oneagento/server';
import type { RouteModule } from '@oneagento/server';
import { PAGE_POLICY, readPages } from './pages.ts';
import type { PageFile } from './pages.ts';

/** Where the pages are, beside `src` in the workspace and beside `dist` in the published package. */
export const PAGES_FOLDER = fileURLToPath(new URL('../pages', import.meta.url));
/** Where the agent serves them. */
export const WEB_PATH = '/ui/';

const WHY_PUBLIC = 'the files of the web app are the same for everyone and hold nothing of this instance; the app signs in when it calls the API';

/** The pages under `/ui/`, and `/` leading there. Never on the public listener: they are for the people who run the agent. */
export function webRoutes(files: ReadonlyMap<string, PageFile>): RouteModule {
  return (router) => {
    for (const path of ['/', '/ui']) {
      // Relative: a gateway in front may publish the agent under a path that only the browser knows.
      router.add({ method: 'GET', path, public: WHY_PUBLIC, hidden: true, handler: ({ reply }) => reply.redirect('ui/', 302) });
    }
    router.add({
      method: 'GET', path: `${WEB_PATH}*`, public: WHY_PUBLIC, hidden: true,
      handler: async ({ params, req, reply }) => {
        const file = files.get(params['*'] || 'index.html');
        if (!file) throw notFound('no such page');
        const packed = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? '')) ? await file.packed() : undefined;
        if (packed) reply.header('content-encoding', 'gzip');
        return reply
          .headers({
            'content-security-policy': PAGE_POLICY,
            'cache-control': file.lasting ? 'public, max-age=31536000, immutable' : 'no-cache',
            vary: 'Accept-Encoding',
          })
          .type(file.type)
          .send(packed ?? file.body);
      },
    });
  };
}

/** The web app, served by the agent it talks to. Without this plugin an instance has no web pages. */
export function webFeature(folder = PAGES_FOLDER): Feature {
  return {
    name: 'web',
    plugin: {
      name: 'web',
      requires: ['server'],
      setup(ctx) {
        const files = readPages(folder);
        if (files) {
          ctx.register(HTTP_ROUTES, 'web', webRoutes(files));
          return;
        }
        const missing = () => ctx.diagnostics.degraded('the web pages are not built, so there is no web app', { fix: { kind: 'install', hint: 'npm run web:build (in the OneAgento source folder)' } });
        ctx.onCheck(missing);
        ctx.onStart(missing);
      },
    },
  };
}
