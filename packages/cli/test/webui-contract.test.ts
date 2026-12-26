import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { clientPaths, routeMatchers } from './contract-helpers.ts';

// Spec 16 §2.5: every API path the existing web app calls must reach a route on this server.
// Runs only when the agento-webui checkout sits next to this repository.
const WEBUI = fileURLToPath(new URL('../../../../agento-webui/src', import.meta.url));

/** Paths the web app calls that belong to features not built yet. Shrink this list; never grow it without a reason. */
const NOT_YET: Record<string, string> = {
  // Built at run time as `.../tools/${name}/${enable ? 'enable' : 'disable'}`; both endings are served.
  '/engine/sessions/{}/tools/{}/{}': 'served as /enable and /disable',
};

describe.skipIf(!existsSync(WEBUI))('agento-webui contract', () => {
  // TST-0764 TST-0765
  it('every path the web app calls reaches a route, or is listed with the phase that adds it', async () => {
    const reachable = await routeMatchers();
    const paths = clientPaths([WEBUI]);
    expect(paths.length).toBeGreaterThan(40);
    const missing = paths.filter((p) => !reachable(p));
    const unexpected = missing.filter((p) => !(p in NOT_YET));
    expect(unexpected, 'web app paths with no route and no entry in NOT_YET').toEqual([]);
    // An entry that now works must be taken off the list.
    const nowWorking = Object.keys(NOT_YET).filter((p) => paths.includes(p) && reachable(p));
    expect(nowWorking, 'NOT_YET entries that now reach a route').toEqual([]);
    // The chat screen's paths must all work today.
    for (const p of ['/health', '/engine/db/sessions', '/engine/db/sessions/{}', '/engine/db/sessions/{}/messages', '/engine/db/sessions/{}/media', '/sessions/{}/approvals', '/sessions/{}/approvals/{}', '/engine/models', '/engine/sessions/{}/model']) {
      expect(reachable(p), p).toBe(true);
    }
  });
});
