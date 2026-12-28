import type { ConfigService } from '@oneagento/config';
import { EXIT, usage, withApp } from './cli-io.ts';
import type { Io } from './cli-io.ts';
import type { App } from './app.ts';
import { readIfExists } from './instance.ts';
import type { RunMode } from './instance.ts';
import { WEB_APP } from './plugins.ts';
import { api, baseUrl, readServerInfo } from './remote.ts';

const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

/** An agent that trusts its own computer lets its page in there without a code. */
const trustsComputer = (config: ConfigService) => config.get<{ type: string }[]>('auth.authenticators').some((e) => e.type === 'local');

/** Where the web app is and how to get in, for the start of `agento run`. */
export const webAppLine = (config: ConfigService, url: string) =>
  `Web app: ${url}${WEB_APP.path}  (${trustsComputer(config) ? 'no sign-in on this computer; for another device' : 'to sign in'}: \`agento pair --admin\`)`;

/** Changes `pairing.enabled` where it takes effect: in the running agent, otherwise in the instance folder. */
async function turnOn(app: App): Promise<string | undefined> {
  const running = readServerInfo(app.paths);
  const op = { path: 'pairing.enabled', value: true };
  try {
    const { rejected } = running
      ? await api<{ rejected: { reason: string }[] }>(baseUrl(running), readIfExists(app.paths.adminTokenFile)?.trim() ?? '', 'PATCH', '/api/v2/config', { ops: [op] })
      : app.config.patch([op], { kind: 'operator', id: 'cli', via: 'cli' });
    return rejected[0]?.reason;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * `agento pair`: a one-time code for a browser or phone. Whoever can run this can already read the
 * admin token in the instance folder, so it gives nothing new; the device gets a token of its own
 * instead, which can be taken back.
 */
export async function pairCommand(root: string, mode: RunMode, io: Io, opts: { admin: boolean; force: boolean; json: boolean }): Promise<number> {
  const [{ PAIRING, chainOf }, { DB, SECURITY_EVENTS }] = await Promise.all([import('@oneagento/auth'), import('@oneagento/store')]);
  return withApp(root, mode, io, async (app) => {
    const services = app.kernel.services;
    const refuse = (why: string) => {
      io.err(`agento: ${why}`);
      return EXIT.usage;
    };
    if (!services.has(DB)) return refuse('the database could not be opened; run `agento doctor`');
    const entry = chainOf(app.config).find((e) => e.type === 'device_token');
    if (!entry) return refuse('this agent does not accept paired devices: add {type: device_token, role: device, admin_role: operator} to auth.authenticators in agento.yaml');
    if (opts.admin && !entry.admin_role) return refuse(`this agent gives every paired device the role '${entry.role}', so --admin would change nothing (admin_role of device_token in auth.authenticators)`);
    const pairing = services.get(PAIRING);
    let turnedOn = false;
    if (!app.config.get<boolean>('pairing.enabled')) {
      const earlier = (await pairing.list()).filter((d) => d.revokedAt === null);
      if (earlier.length && !opts.force) {
        return refuse(`pairing is off, and turning it on lets these devices sign in again:\n${earlier.map((d) => `  ${d.deviceId}  ${d.deviceName}${d.isAdmin ? ' (full control)' : ''}`).join('\n')}\nSign out what you do not know with \`agento devices revoke <id>\`, then run this again with --force.`);
      }
      const problem = await turnOn(app);
      if (problem) return refuse(`pairing is off and could not be turned on: ${problem}`);
      turnedOn = true;
    }
    const code = await pairing.mint({ grantAdmin: opts.admin, createdBy: 'cli' });
    await services.tryGet(SECURITY_EVENTS)?.append('pairing.code_minted', { grantAdmin: opts.admin, userId: null, via: 'cli' }, 'cli').catch(() => undefined);
    const running = readServerInfo(app.paths);
    const web = app.plugins.some((p) => p.spec.name === WEB_APP.plugin && p.status === 'loaded');
    const link = running && web ? `${baseUrl(running)}${WEB_APP.path}#/pair/${code.code}` : undefined;
    if (opts.json) {
      io.out(JSON.stringify({ code: code.code, expiresAt: code.expiresAt, grantAdmin: code.grantAdmin, link: link ?? null, pairingTurnedOn: turnedOn }, null, 2));
      return EXIT.ok;
    }
    const minutes = Math.max(1, Math.round(app.config.get<number>('pairing.code_ttl_seconds') / 60));
    if (turnedOn) io.out('Pairing was off and is now on (pairing.enabled).');
    io.out(`Code: ${code.code}   (works once, for ${minutes} minute${minutes === 1 ? '' : 's'}; gives ${code.grantAdmin ? 'full control of this agent' : 'chat only, --admin gives full control'})`);
    if (link) io.out(`Web app on this computer: ${trustsComputer(app.config) ? `${link.split('#')[0]} (needs no code)` : link}`);
    io.out(`${link ? 'On another device' : 'In the web app or phone app'}, enter the address of the agent and this code.`);
    if (!running) io.out('The agent is not running in this folder. Start it before the code expires: `agento run`.');
    io.out('Signed-in devices: `agento devices list`. Sign one out: `agento devices revoke <id>`.');
    return EXIT.ok;
  });
}

/** `agento devices …`: what `agento pair` signed in. Works whether or not the agent is running. */
export async function devicesCommand(root: string, mode: RunMode, io: Io, sub: string | undefined, id: string | undefined, json: boolean): Promise<number> {
  if (sub !== 'list' && !(sub === 'revoke' && id)) return usage(io, 'devices list | devices revoke <id>');
  const [{ PAIRING }, { DB, SECURITY_EVENTS }] = await Promise.all([import('@oneagento/auth'), import('@oneagento/store')]);
  return withApp(root, mode, io, async (app) => {
    const services = app.kernel.services;
    if (!services.has(DB)) {
      io.err('agento: the database could not be opened; run `agento doctor`');
      return EXIT.usage;
    }
    const pairing = services.get(PAIRING);
    if (sub === 'list') {
      const devices = (await pairing.list()).filter((d) => d.revokedAt === null);
      if (json) io.out(JSON.stringify(devices, null, 2));
      else if (!devices.length) io.out('No devices are signed in.');
      else for (const d of devices) io.out(`${d.deviceId}  ${d.deviceName}  ${d.isAdmin ? 'full control' : 'chat only'}  since ${when(d.createdAt)}, ${d.lastSeenAt ? `last used ${when(d.lastSeenAt)}` : 'not used yet'}`);
      if (devices.length && !json && !app.config.get<boolean>('pairing.enabled')) io.out('Pairing is off (pairing.enabled), so none of them can sign in now.');
      return EXIT.ok;
    }
    // The running agent also closes the connections the device has open.
    const running = readServerInfo(app.paths);
    let done = false;
    if (running) {
      try {
        await api(baseUrl(running), readIfExists(app.paths.adminTokenFile)?.trim() ?? '', 'DELETE', `/api/v2/devices/${encodeURIComponent(id as string)}`);
        done = true;
      } catch {
        // Unknown there, pairing is off, or no answer: the database decides below.
      }
    }
    if (!done) {
      done = await pairing.revoke(id as string);
      if (done) await services.tryGet(SECURITY_EVENTS)?.append('device.revoked', { deviceId: id }, 'cli').catch(() => undefined);
    }
    if (!done) {
      io.err(`agento: no signed-in device '${id}' (see \`agento devices list\`)`);
      return EXIT.usage;
    }
    io.out(`Signed out ${id}.`);
    return EXIT.ok;
  });
}
