import { EXIT, usage, withApp } from './cli-io.ts';
import type { Io } from './cli-io.ts';
import type { RunMode } from './instance.ts';

/**
 * `agento auth …`: how this agent proves who it is to other systems (`auth: { mode: … }`). Works whether
 * or not the agent is running: both read the key from the same database.
 */
export async function authCommand(root: string, mode: RunMode, io: Io, sub: string | undefined, json: boolean): Promise<number> {
  if (!['public-key', 'rotate-key', 'new-secret'].includes(sub ?? '')) return usage(io, 'auth public-key | auth rotate-key | auth new-secret');
  const [{ IDENTITY_KEYS, JWKS_PATH, newSignatureSecret }, { DB, SECURITY_EVENTS }, { publicAddress }] = await Promise.all([import('@oneagento/auth'), import('@oneagento/store'), import('@oneagento/config')]);
  if (sub === 'new-secret') {
    // Not stored: the same value has to go to both sides.
    const secret = newSignatureSecret();
    io.out(json ? JSON.stringify({ secret }) : secret);
    return EXIT.ok;
  }
  return withApp(root, mode, io, async (app) => {
    const services = app.kernel.services;
    if (!services.has(DB)) {
      io.err('agento: the database could not be opened; run `agento doctor`');
      return EXIT.usage;
    }
    const keys = services.get(IDENTITY_KEYS);
    if (sub === 'rotate-key') {
      const { kid } = await keys.rotate();
      await services.tryGet(SECURITY_EVENTS)?.append('identity.key_rotated', { kid, via: 'cli' }, 'cli').catch(() => undefined);
      io.out(json ? JSON.stringify({ kid }) : `New signing key ${kid}. A running agent uses it within half a minute.\nSystems that read ${JWKS_PATH} follow by themselves; the key before stays listed there for a day.\nWhere you copied the key by hand, copy it again: \`agento auth public-key\`.`);
      return EXIT.ok;
    }
    const { kid, pem, jwk } = await keys.publicKey();
    if (json) {
      io.out(JSON.stringify(jwk, null, 2));
      return EXIT.ok;
    }
    const address = publicAddress(app.config);
    io.out(`${pem.trim()}\n\nKey id: ${kid}, ES256. It is public; give it to systems that check this agent's tokens.`);
    io.out(address ? `Systems that can reach this agent need no copy: ${address}${JWKS_PATH}` : 'With server.public_url set, systems that can reach this agent read it from there and need no copy.');
    return EXIT.ok;
  });
}
