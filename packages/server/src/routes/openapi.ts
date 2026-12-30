import { CONFIG } from '@oneagento/config';
import { API_DESCRIPTION, openApiDocument } from '../openapi.ts';
import { notFound } from '../http.ts';
import type { RouteModule } from '../http.ts';
import { HTTP_SERVER } from '../feature.ts';
import { SHARED_SCHEMAS } from '../schemas.ts';

/**
 * The API contract's version (OpenAPI `info.version`): it changes when the API's shape does,
 * not with each release. The release is the package version, on `/health` and `agento version`
 * (spec 11 D23).
 */
export const API_VERSION = '2.0';

/** The API document, built from the routes this server actually has. With `server.docs_enabled: false` only signed-in callers get it. */
export const openApiRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'GET', path: '/api/v2/openapi.json', public: 'describes the API, not any data', summary: 'This API document (OpenAPI 3.1)', hidden: true,
    handler: async ({ identify }) => {
      // Off: only signed-in callers can read it.
      if (services.get(CONFIG).get<boolean>('server.docs_enabled') === false && !(await identify())) throw notFound('no such route');
      return openApiDocument(services.get(HTTP_SERVER).routes, { version: API_VERSION, description: API_DESCRIPTION, shared: SHARED_SCHEMAS });
    },
  });
};
