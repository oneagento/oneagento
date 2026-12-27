import { chainOf, channelConfigured, postureBlocking } from '@oneagento/auth';
import type { PostureRule } from '@oneagento/auth';
import { CONFIG, SECRETS } from '@oneagento/config';
import type { ConfigService, SecretResolver } from '@oneagento/config';
import { ABILITIES } from '@oneagento/engine';
import { LOCKS, Singleton, describeError } from '@oneagento/kernel';
import type { FixHint, PluginContext } from '@oneagento/kernel';
import { CommandRouter } from './commands.ts';
import { channelSettings, hostDeps } from './feature.ts';
import type { ChatChannelConfig } from './feature.ts';
import { ChannelHost } from './host.ts';
import type { ChannelAdapter } from './types.ts';
import { CHANNEL_WATCHERS } from './watchers.ts';

export interface RunnableChannelConfig extends ChatChannelConfig {
  enabled: boolean;
}

/**
 * What differs between chat platforms when running one (ADR 0015 §11, ADR 0016): everything
 * else — starting, stopping, restarting on a token change, refusing to run open as the owner,
 * diagnostics — is `runChannel`.
 */
export interface ChannelRunnerSpec<C extends RunnableChannelConfig, A extends ChannelAdapter> {
  /** Platform id: `telegram`, `discord`. Also the auth chain's `channel` and the config key. */
  type: string;
  /** For log lines: "Telegram bot". */
  title: string;
  settings(config: ConfigService): C;
  /** How the owner sets the bot up, step by step (the agent tells it when asked). */
  setup: string;
  /** Ids the channel's own list allows (chats or senders; `all` = anyone). */
  allowed(c: C): string[];
  /** Where the list lives, for the fix hint. */
  allowedPath: string;
  token(config: ConfigService, secrets: SecretResolver): { token?: string; problem?: string };
  tokenFix: FixHint;
  /** Settings that need a fresh connection when they change (the token always does). */
  restartKey(c: C): string;
  /** A setting that keeps the bot from starting (checked after the token), with its fix. */
  problem?(config: ConfigService, c: C): { summary: string; fix: FixHint } | undefined;
  adapter(token: string, router: CommandRouter, onFatal: (message: string) => void): A;
  /** "@bot is listening". */
  listening(adapter: A): string;
  /**
   * Set when this run must not start the bot (`agento run --no-telegram`): the flag, for the
   * status line. Config changes do not start it; alert sinks and posture rules still work.
   */
  offForRun?: string;
  /** How long stopping the bot may take before shutdown goes on without it (ENG-103). Default 10 s. */
  stopBudgetMs?: number;
  /** Retry after a failed start: the first wait, doubled each time up to the max (spec 10 D-20). Default 5 s → 5 min. */
  startRetry?: { firstMs: number; maxMs: number };
}

/** The wait before start attempt `failures + 1` (spec 10 D-20): doubling, capped. */
export function startRetryDelay(failures: number, retry: { firstMs: number; maxMs: number } = { firstMs: 5_000, maxMs: 300_000 }): number {
  return Math.min(retry.maxMs, retry.firstMs * 2 ** Math.max(0, failures - 1));
}

/** The posture code for "anyone may talk to it, and everyone is the owner". */
export const openRiskCode = (type: string): string => `${type}_open_as_owner`;

/** Anyone may talk to the bot, and the channel's own list makes them the owner. */
export function openAsOwner(config: ConfigService, type: string, allowed: string[]): boolean {
  return allowed.some((id) => id.trim().toLowerCase() === 'all') && !channelConfigured(chainOf(config), type);
}

/** TST-0832: `"all"` in the channel's list without an auth chain entry gives every stranger the owner's rights. */
export function openAsOwnerRule<C extends RunnableChannelConfig>(spec: Pick<ChannelRunnerSpec<C, ChannelAdapter>, 'type' | 'title' | 'settings' | 'allowed' | 'allowedPath'>): PostureRule {
  return ({ config }) => {
    const c = spec.settings(config);
    return c.enabled && openAsOwner(config, spec.type, spec.allowed(c))
      ? [{
          code: openRiskCode(spec.type), level: 'error', surface: spec.type,
          message: `the ${spec.title} answers anyone, and everyone it answers is the owner, with the owner's tools and data`,
          fix: `list who may use it in ${spec.allowedPath}, or add an auth.authenticators channel_allowlist entry for ${spec.type} (each stranger then gets their own user and its role)`,
        }]
      : [];
  };
}

/**
 * Runs a chat channel inside a feature: while `channels.<type>.enabled` is on and a token is
 * set, and it is not open as the owner (unless that risk is accepted). A change of token or of
 * `restartKey` reconnects; other settings apply at once (the host reads them per message).
 */
export function runChannel<C extends RunnableChannelConfig, A extends ChannelAdapter>(ctx: PluginContext, spec: ChannelRunnerSpec<C, A>): void {
  const s = ctx.services;
  const risk = openRiskCode(spec.type);
  const blockedFix: FixHint = { kind: 'config', path: spec.allowedPath, hint: `list who may use it, add an auth.authenticators channel_allowlist entry for ${spec.type}, or accept the risk in security.accept_risks` };
  const off = `off (channels.${spec.type}.enabled is false)`;
  const blockedText = `not started: it would answer anyone as the owner (${risk})`;
  // The shared posture check: the same test, and the same accept_risks, as every other surface.
  const ownRule = openAsOwnerRule(spec);
  const isBlocked = () => postureBlocking(s, spec.type, { rule: ownRule }).length > 0;
  // CLI-151/152: a missing token skips the bot with a warning; everything else starts normally.
  const noToken = (problem: string | undefined) => ctx.diagnostics.degraded(`${problem ?? 'no bot token'}: the ${spec.title} is skipped; everything else starts normally`, { fix: spec.tokenFix });
  ctx.register(ABILITIES, spec.type, {
    title: spec.title, about: 'people you allow talk to the agent there, with buttons for approvals, and alerts can go there.', setup: spec.setup,
    state: ({ session }) => {
      const on = spec.settings(s.get(CONFIG)).enabled;
      if (!on || session.surface === spec.type) return { on };
      return { on, detail: spec.offForRun ? `It is set up, but kept off in this run (${spec.offForRun}).` : 'It answers while `agento run` is running.' };
    },
  });
  if (spec.offForRun) {
    const reason = `off for this run (${spec.offForRun})`;
    ctx.onStart(() => {
      ctx.logger.info(`${spec.type} bot not started: ${spec.offForRun}`);
      ctx.diagnostics.ok(reason);
    });
    ctx.onCheck(() => ctx.diagnostics.ok(reason));
    return;
  }

  let host: ChannelHost | undefined;
  let runningKey = '';
  // Several replicas: only the one holding `channel:<type>` runs the bot (two would both answer, or
  // fight over Telegram's updates). The others wait on standby and take over if it stops.
  let active = false;
  let standbyProblem: string | undefined;
  const standbyText = () => `on standby: another replica runs the ${spec.title}${standbyProblem ? ` (${standbyProblem})` : ''}`;
  // A bot that hangs while stopping (a send that never returns) must not hold up shutdown or a restart.
  const stopHost = async (h: ChannelHost) => {
    const budget = spec.stopBudgetMs ?? 10_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      h.stop().then(() => 'stopped' as const, (err: unknown) => (ctx.logger.warn(`the ${spec.title} failed while stopping`, { error: describeError(err) }), 'stopped' as const)),
      new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), budget))),
    ]);
    clearTimeout(timer);
    if (outcome === 'timeout') ctx.logger.warn(`the ${spec.title} did not stop within ${budget / 1000} s; going on without it`);
  };
  let chain = Promise.resolve();
  // A bot that failed to start (network down, Telegram unreachable) tries again by itself, with
  // backoff, until it runs, the settings change or the instance stops (spec 10 D-20).
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let attemptKey = '';
  let stopped = false;
  const clearRetry = () => {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };
  const sync = async () => {
    clearRetry();
    if (stopped) return;
    const config = s.get(CONFIG);
    const c = spec.settings(config);
    const { token, problem: tokenProblem } = c.enabled ? spec.token(config, s.get(SECRETS)) : {};
    const blocked = c.enabled && isBlocked();
    const problem = c.enabled && token ? spec.problem?.(config, c) : undefined;
    const key = c.enabled && token && !blocked && !problem ? `${token}\n${spec.restartKey(c)}` : '';
    // Running with the same settings: nothing to do. Not running: the status is set again below,
    // since what keeps it off (switched off, no token, a bad setting) may have changed.
    if (key && key === runningKey && host) return;
    if (host) {
      await stopHost(host);
      host = undefined;
      ctx.logger.info(`${spec.type} bot stopped`);
    }
    runningKey = key;
    if (key !== attemptKey) failures = 0;
    attemptKey = key;
    if (!c.enabled) return ctx.diagnostics.ok(off);
    if (!token) return noToken(tokenProblem);
    if (blocked) return ctx.diagnostics.failed(blockedText, { fix: blockedFix });
    if (problem) return ctx.diagnostics.failed(problem.summary, { fix: problem.fix });
    if (!active) {
      runningKey = '';
      return standbyProblem ? ctx.diagnostics.degraded(standbyText()) : ctx.diagnostics.ok(standbyText());
    }
    const router = new CommandRouter();
    const adapter = spec.adapter(token, router, (message) => {
      ctx.diagnostics.failed(message, { fix: spec.tokenFix });
      runningKey = ''; // a fixed token starts it again
    });
    const watchers = ctx.registry(CHANNEL_WATCHERS);
    const next = new ChannelHost({ ...hostDeps(s, adapter, () => { const now = spec.settings(s.get(CONFIG)); return channelSettings(now, spec.allowed(now)); }, ctx.logger), commands: router, watchers: () => watchers.entries().map((e) => e.value) });
    try {
      await next.start();
      host = next;
      failures = 0;
      ctx.diagnostics.ok(spec.listening(adapter));
    } catch (err) {
      runningKey = '';
      await stopHost(next);
      failures++;
      const wait = startRetryDelay(failures, spec.startRetry);
      const again = wait >= 1000 ? `${Math.round(wait / 1000)} s` : `${wait} ms`;
      ctx.logger.error(`the ${spec.title} could not start; trying again in ${again}`, { error: describeError(err), attempt: failures });
      ctx.diagnostics.failed(`could not start: ${describeError(err)} (trying again in ${again})`, { fix: spec.tokenFix });
      if (!stopped) {
        retryTimer = setTimeout(() => void resync(), wait);
        retryTimer.unref?.();
      }
    }
  };
  const resync = () => (chain = chain.then(sync, sync));

  const singleton = new Singleton({
    name: `channel:${spec.type}`, locks: () => s.tryGet(LOCKS), logger: ctx.logger,
    start: async () => {
      active = true;
      await resync();
    },
    stop: async () => {
      active = false;
      await resync();
    },
    onState: (state, problem) => {
      standbyProblem = problem;
      if (state === 'standby') void resync();
    },
  });

  let unsubscribe: (() => void)[] = [];
  ctx.onStart(async () => {
    stopped = false;
    unsubscribe = ['channels', 'auth', 'security', 'media'].map((section) => s.get(CONFIG).subscribe(section, () => void resync()));
    await singleton.begin();
  });
  ctx.onStop(async () => {
    // A config change during or after shutdown must not start the bot again.
    for (const off of unsubscribe) off();
    unsubscribe = [];
    stopped = true;
    clearRetry();
    active = false;
    await singleton.end();
    await chain;
    if (host) {
      await stopHost(host);
      ctx.logger.info(`${spec.type} bot stopped`);
    }
    host = undefined;
  });
  // Config-only view for one-shot commands; keeps "listening" while the bot runs.
  ctx.onCheck(() => {
    const config = s.get(CONFIG);
    const c = spec.settings(config);
    const token = c.enabled ? spec.token(config, s.get(SECRETS)) : {};
    if (!c.enabled) ctx.diagnostics.ok(off);
    else if (!token.token) noToken(token.problem);
    else if (isBlocked()) ctx.diagnostics.failed(blockedText, { fix: blockedFix });
    else if (spec.problem?.(config, c)) {
      const p = spec.problem(config, c);
      if (p) ctx.diagnostics.failed(p.summary, { fix: p.fix });
    } else if (!host) ctx.diagnostics.ok('configured');
  });
}

/** `channels.<type>.bot_token` (a secret reference), else the `<ENV>` secret or variable. */
export function botToken(config: ConfigService, secrets: SecretResolver, type: string, env: string): { token?: string; problem?: string } {
  const r = secrets.resolve(config.get<string | undefined>(`channels.${type}.bot_token`));
  if (r?.ok) return { token: r.value };
  if (r && !r.ok) return { problem: `channels.${type}.bot_token names the secret '${r.name}', which is not set` };
  const value = secrets.lookup(env);
  return value ? { token: value } : { problem: 'no bot token' };
}
