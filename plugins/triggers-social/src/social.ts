import type { z } from 'zod';
import { describeError } from '@oneagento/kernel';
import type { ChangeEvent, PolledSource, SourceContext, SourceDef } from '@oneagento/triggers';

/** One post, message or video; `id` is unique within the source. */
export type SocialItem = { id: string } & Record<string, unknown>;

/** The platform said "slow down": nothing is asked for `retryAfterS` seconds (NTF-031). */
export class RateLimited extends Error {
  readonly retryAfterS: number;
  constructor(retryAfterS: number, message = 'rate limited') {
    super(message);
    this.name = 'RateLimited';
    this.retryAfterS = retryAfterS;
  }
}

/** The platform could not be reached: try again in 30 s, logging once (NTF-031). */
export class Offline extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'Offline';
  }
}

export interface SocialImpl {
  /** Checks credentials; throws a readable error when the source cannot work (NTF-035). */
  start?(): Promise<void>;
  /** The newest items, newest first or in any order. */
  fetch(): Promise<SocialItem[]>;
  stop?(): Promise<void>;
  /** Whether `start` marks what is there now as seen (polled APIs); a buffer of pushed messages does not need it. */
  seed?: boolean;
}

export const MAX_SEEN = 5_000;
const OFFLINE_WAIT_MS = 30_000;

/** Text of an item for the keyword filter (NTF-033). */
const textOf = (item: SocialItem) => String(item.text ?? item.title ?? item.content ?? item.caption ?? item.subject ?? '').toLowerCase();

/**
 * The common part of every social source (spec 15 NTF-030–035):
 * - a rate-limit window and a 30 s offline window, each logged once;
 * - items already seen are dropped. The seen ids (at most 5,000, oldest forgotten; fixes D-4)
 *   are saved with the source, so a restart neither repeats nor loses what came meanwhile;
 * - `keywords` (any, case-insensitive, in the text or title) filter what is reported; items
 *   filtered out are not marked seen;
 * - what is left is one event per poll, `<name>_event` (NTF-034).
 */
export function socialSource(def: SourceDef, ctx: SourceContext, impl: SocialImpl): PolledSource {
  const keywords = ((def.settings.keywords as string[] | undefined) ?? []).map((k) => k.toLowerCase()).filter(Boolean);
  const seen = new Set<string>();
  let order: string[] = [];
  let limitedUntil = 0;
  let offlineUntil = 0;
  let offline = false;
  let started = false;
  let signedIn = false;
  let pendingSeed = false;

  const remember = (ids: string[]) => {
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      order.push(id);
    }
    if (order.length > MAX_SEEN) {
      for (const old of order.slice(0, order.length - MAX_SEEN)) seen.delete(old);
      order = order.slice(-MAX_SEEN);
    }
  };
  const save = () => ctx.state?.save({ seen: order }).catch((err: unknown) => ctx.logger.warn('could not save an inbound snapshot', { source: def.name, error: describeError(err) }));

  /** Runs a fetch, opening the windows NTF-031 describes; undefined when nothing could be fetched. */
  const attempt = async (): Promise<SocialItem[] | undefined> => {
    try {
      const items = await impl.fetch();
      if (offline) ctx.logger.info('social source is back online', { source: def.name });
      offline = false;
      return items;
    } catch (err) {
      if (err instanceof RateLimited) {
        limitedUntil = ctx.clock.now() + err.retryAfterS * 1000;
        ctx.logger.warn('social source is rate limited', { source: def.name, seconds: err.retryAfterS, error: err.message });
      } else if (err instanceof Offline) {
        offlineUntil = ctx.clock.now() + OFFLINE_WAIT_MS;
        if (!offline) ctx.logger.warn('social source is offline; trying again in 30 s', { source: def.name, error: err.message });
        offline = true;
      } else ctx.logger.warn('social source failed', { source: def.name, error: describeError(err) });
      return undefined;
    }
  };

  /**
   * Signs in and takes the first snapshot (NTF-035). A platform that is offline or rate limited
   * is tried again at the next poll; anything else (a wrong token, an unknown user) throws, so
   * start fails with the platform's words.
   */
  const ready = async (): Promise<boolean> => {
    try {
      if (!signedIn) {
        await impl.start?.();
        signedIn = true;
      }
      if (pendingSeed) {
        // What is there now is old news: only what comes later is reported.
        remember((await impl.fetch()).map((i) => i.id).filter(Boolean));
        pendingSeed = false;
        await save();
      }
      return true;
    } catch (err) {
      if (!(err instanceof RateLimited || err instanceof Offline)) throw err;
      if (err instanceof RateLimited) limitedUntil = ctx.clock.now() + err.retryAfterS * 1000;
      else offlineUntil = ctx.clock.now() + OFFLINE_WAIT_MS;
      if (!offline) ctx.logger.warn(`social source cannot start yet (${err.message}); trying again later`, { source: def.name });
      offline = true;
      return false;
    }
  };

  return {
    async start() {
      started = true;
      const stored = (await ctx.state?.load()) as { seen?: unknown } | undefined;
      if (stored && Array.isArray(stored.seen)) remember(stored.seen.filter((x): x is string => typeof x === 'string'));
      else pendingSeed = impl.seed !== false;
      await ready();
    },
    async poll(): Promise<ChangeEvent[]> {
      const now = ctx.clock.now();
      if (!started || now < limitedUntil || now < offlineUntil) return [];
      if (!(await ready().catch((err: unknown) => void ctx.logger.warn('social source failed', { source: def.name, error: describeError(err) })))) return [];
      const items = await attempt();
      if (!items) return [];
      const batch = new Set<string>();
      // Not seen before, and once each even when a fetch repeats an item.
      const fresh = items.filter((i) => !i.id || (!seen.has(i.id) && !batch.has(i.id) && Boolean(batch.add(i.id))));
      const kept = keywords.length ? fresh.filter((i) => keywords.some((k) => textOf(i).includes(k))) : fresh;
      if (!kept.length) return [];
      remember(kept.map((i) => i.id).filter(Boolean));
      await save();
      return [{ source: def.name, event: `${def.name}_event`, change: { added: kept, removed: [], changed: {} } }];
    },
    async stop() {
      started = false;
      signedIn = false;
      await impl.stop?.();
    },
  };
}

/** Reads a source's settings with its schema; a readable error names the source and the field. */
export function settingsOf<S extends z.ZodType>(def: SourceDef, schema: S): z.infer<S> {
  const r = schema.safeParse(def.settings);
  if (!r.success) {
    const issue = r.error.issues[0];
    throw new Error(`source '${def.name}' (${def.type}): ${issue?.path.join('.') || 'settings'}: ${issue?.message ?? 'invalid'}`);
  }
  return r.data;
}

/** A setting that may use `${secret:NAME}`; missing secrets are named. */
export function secretValue(ctx: SourceContext, def: SourceDef, field: string, value: string | undefined, required: boolean): string | undefined {
  if (!value) {
    if (required) throw new Error(`source '${def.name}' (${def.type}) needs ${field}`);
    return undefined;
  }
  const r = ctx.interpolate(value);
  if (r.missing.length) {
    if (required) throw new Error(`source '${def.name}' (${def.type}): ${field} uses secret(s) that are not set: ${r.missing.join(', ')} (agento secrets set ${r.missing[0]} <value>)`);
    return undefined;
  }
  return r.value || undefined;
}

/** A GET or POST with a timeout; connection failures become Offline, 429 RateLimited. */
export async function call(ctx: SourceContext, url: string, init: RequestInit & { rateLimitS?: number; retryAfter?: (res: Response) => number | undefined } = {}): Promise<Response> {
  let res: Response;
  try {
    const { rateLimitS: _r, retryAfter: _a, ...request } = init;
    res = await ctx.fetch(url, { ...request, signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new Offline(err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err), { cause: err });
  }
  if (res.status === 429) {
    const header = Number(res.headers.get('retry-after') ?? '');
    const wait = Number.isFinite(header) && header > 0 ? header : (init.retryAfter?.(res) ?? init.rateLimitS ?? 60);
    await res.body?.cancel().catch(() => undefined);
    throw new RateLimited(wait, `HTTP 429 from ${new URL(url).host}`);
  }
  return res;
}

/** The body as JSON, or an error with the platform's own words. */
export async function jsonOf<T>(res: Response, what: string): Promise<T> {
  const text = await res.text();
  if (!res.ok) {
    let msg = text.trim().slice(0, 300);
    try {
      const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string; detail?: string; title?: string };
      msg = (typeof j.error === 'string' ? j.error : j.error?.message) ?? j.detail ?? j.message ?? j.title ?? msg;
    } catch {
      // not JSON
    }
    throw new Error(`${what}: HTTP ${res.status}${msg ? ` — ${msg}` : ''}`);
  }
  return JSON.parse(text) as T;
}

export const cut = (s: unknown, n: number): string => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
