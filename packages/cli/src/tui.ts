import { join } from 'node:path';
import { fileSink } from '@oneagento/kernel';
import { createApp } from './app.ts';
import { InstanceLockedError, pathsFor, readIfExists } from './instance.ts';
import type { RunMode } from './instance.ts';
import { resolvePlugin } from './plugins.ts';
import { baseUrl, readServerInfo } from './remote.ts';
import { VERSION } from './version.ts';

export interface TuiIo {
  out(text: string): void;
  err(text: string): void;
  env: Record<string, string | undefined>;
}

/** The part of `@oneagento/tui` this command uses. */
export interface TuiModule {
  runTui(options: { baseUrl: string; token: string; info: { version: string; instance?: string; where: string }; theme?: string }): Promise<void>;
  THEME_NAMES?: readonly string[];
}

export const TUI_PACKAGE = '@oneagento/tui';
export const TUI_MISSING = `the terminal app is the optional package ${TUI_PACKAGE}: install it with \`agento plugin add ${TUI_PACKAGE}\` (or \`npm i -g ${TUI_PACKAGE}\`). \`agento chat\` works without it.`;

/** Loads `@oneagento/tui` from this build or the instance's plugin folder (ADR 0020 resolution). */
export async function loadTui(root: string): Promise<TuiModule | undefined> {
  const url = resolvePlugin(TUI_PACKAGE, root);
  if (!url) return undefined;
  const mod = (await import(url)) as Partial<TuiModule>;
  return typeof mod.runTui === 'function' ? (mod as TuiModule) : undefined;
}

export interface TuiFlags {
  connect?: string;
  token?: string;
  theme?: string;
}

/**
 * `agento tui [--connect URL --token T]` (spec 01 §4.18, architecture 08 §5): the full-screen
 * app, always a client of an agent's WebSocket and API. With `--connect` it talks to that agent;
 * otherwise to the agent already running on this folder; otherwise it starts the agent here
 * (its logs go to logs/tui.log, never the screen — CH-065) and talks to it.
 */
export async function tuiCommand(root: string, mode: RunMode, io: TuiIo, flags: TuiFlags, load: (root: string) => Promise<TuiModule | undefined> = loadTui): Promise<number> {
  if (!process.stdout.isTTY && !io.env.AGENTO_TUI_FORCE) {
    io.err('agento: the terminal app needs an interactive terminal; use `agento chat` or `agento task` in scripts.');
    return 2;
  }
  const tui = await load(root);
  if (!tui) {
    io.err(`agento: ${TUI_MISSING}`);
    return 2;
  }
  if (flags.theme && !tui.THEME_NAMES?.includes(flags.theme)) {
    io.err(`agento: no theme '${flags.theme}'; there are: ${tui.THEME_NAMES?.join(', ') ?? 'none'}`);
    return 1;
  }
  const theme = flags.theme ? { theme: flags.theme } : {};
  const info = (where: string) => ({ version: VERSION, instance: root, where });
  if (flags.connect) {
    const token = flags.token ?? io.env.AGENTO_TOKEN;
    if (!token) {
      io.err('agento: --connect needs a credential: --token <token> or the AGENTO_TOKEN environment variable (an admin token, API key or device token).');
      return 2;
    }
    await tui.runTui({ baseUrl: flags.connect, token, info: info(flags.connect), ...theme });
    return 0;
  }
  const paths = pathsFor(root);
  const running = readServerInfo(paths);
  if (running) {
    const token = readIfExists(paths.adminTokenFile)?.trim() ?? '';
    await tui.runTui({ baseUrl: baseUrl(running), token, info: info(`port ${running.port}`), ...theme });
    return 0;
  }
  const logFile = join(paths.logsDir, 'tui.log');
  const app = await createApp({ root, mode, env: io.env, logSink: fileSink({ path: logFile }) });
  try {
    const started = await app.start();
    const port = app.http?.boundPort;
    const failed = started.failed.find((f) => f.name === 'engine' || f.name === 'llm' || f.name === 'http');
    if (failed || !port) {
      io.err(`agento: the agent could not start${failed ? `: ${failed.error}` : ' its listener'} (details in ${logFile})`);
      return 1;
    }
    const host = String(app.config.get('server.host'));
    app.logger.info('agento tui started the agent in this process', { port });
    const token = readIfExists(paths.adminTokenFile)?.trim() ?? '';
    await tui.runTui({ baseUrl: baseUrl({ pid: process.pid, host, port }), token, info: info(`port ${port}`), ...theme });
    io.out(`Logs of this session: ${logFile}`);
    return 0;
  } catch (err) {
    if (err instanceof InstanceLockedError) {
      io.err(`agento: ${err.message}`);
      return 1;
    }
    throw err;
  } finally {
    await app.stop();
  }
}
