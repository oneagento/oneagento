import { createElement as h } from 'react';
import { render } from 'ink';
import { App } from './app.ts';
import type { AppInfo } from './app.ts';
import { connect } from './client.ts';
import type { TuiClient } from './client.ts';
import { applyTheme, chooseTheme } from './theme.ts';

export * from './app.ts';
export * from './client.ts';
export * from './commands.ts';
export * from './modals.ts';
export * from './state.ts';
export * from './feature.ts';
export * from './theme.ts';

/** The plugin entry point `agento` looks for (ADR 0020). */
export { tuiFeature as agentoFeature } from './feature.ts';

export interface RunTuiOptions {
  baseUrl: string;
  token: string;
  info: AppInfo;
  /** One of THEME_NAMES; anything else, or nothing, means the usual one. */
  theme?: string;
  /** An already open client (tests). */
  client?: TuiClient;
}

/**
 * The full-screen terminal app (spec 01 §4.18, architecture 08 §5, decision N7): a client of a
 * running agent's WebSocket and HTTP API, never a runtime of its own. Resolves when it quits.
 */
export async function runTui(options: RunTuiOptions): Promise<void> {
  const client = options.client ?? (await connect({ baseUrl: options.baseUrl, token: options.token }));
  applyTheme(chooseTheme(options.theme, process.env));
  const app = render(h(App, { client, info: options.info }), { exitOnCtrlC: false, alternateScreen: true, patchConsole: true });
  try {
    await app.waitUntilExit();
  } finally {
    client.close();
  }
}
