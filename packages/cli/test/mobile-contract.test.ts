import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { clientPaths, routeMatchers } from './contract-helpers.ts';

// Spec 16 §2.5: every API path the existing phone app calls must reach a route on this server.
// Runs only when the agento-mobile checkout sits next to this repository.
const MOBILE = fileURLToPath(new URL('../../../../agento-mobile', import.meta.url));
const DIRS = [`${MOBILE}/app`, `${MOBILE}/src`];

/** Paths the phone app calls that belong to features not built yet. Shrink this list; never grow it without a reason. */
const NOT_YET: Record<string, string> = {
};

/** Literals that look like API paths but are screens of the app (expo-router). */
const SCREENS = new Set(['/sessions']);

/** Built from the server address at run time, so the literal scan cannot see them. */
const ALSO_CALLED = ['/api/v1/pairing/exchange', '/engine/ws/{}', '/media/{}'];

describe.skipIf(!existsSync(MOBILE))('agento-mobile contract', () => {
  it('every path the phone app calls reaches a route, or is listed with the phase that adds it', async () => {
    const reachable = await routeMatchers();
    const paths = [...new Set([...clientPaths(DIRS).filter((p) => !SCREENS.has(p)), ...ALSO_CALLED])].sort();
    expect(paths.length).toBeGreaterThan(40);
    const missing = paths.filter((p) => !reachable(p));
    expect(missing.filter((p) => !(p in NOT_YET)), 'phone app paths with no route and no entry in NOT_YET').toEqual([]);
    expect(Object.keys(NOT_YET).filter((p) => paths.includes(p) && reachable(p)), 'NOT_YET entries that now reach a route').toEqual([]);
    // Pairing and the chat screen must work today.
    for (const p of ['/api/v1/pairing/exchange', '/engine/ws/{}', '/engine/db/sessions', '/engine/db/sessions/{}/messages', '/engine/db/sessions/{}/media', '/engine/sessions/{}', '/media/{}']) {
      expect(reachable(p), p).toBe(true);
    }
  });
});
