import { createHmac, timingSafeEqual } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Clock, ContentPart, Principal, SessionCommand } from '@oneagento/contracts';
import { describeError, registryKind } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import type { ConversationStore, InboundStateStore } from '@oneagento/store';

/** What changed at a source (spec 15 §3.2). */
export interface Change {
  added: unknown[];
  removed: unknown[];
  changed: Record<string, unknown>;
}

export interface ChangeEvent {
  /** The source's name. */
  source: string;
  /** What happened: `file_change`, `http_poll_change`, a webhook's event name. */
  event: string;
  change: Change;
  /** Set by senders that number their deliveries (webhooks): a repeat is dropped. */
  deliveryId?: string;
}

export interface SourceDef {
  name: string;
  type: string;
  enabled: boolean;
  pollIntervalMs: number;
  settings: Record<string, unknown>;
  /** What the agent is asked to do with an event. */
  instructions: string;
  agent?: string;
  runAs: { userId: string; role: string };
  /** Which parts of a change start a turn (NTF-009: only additions by default). */
  triggerOn: ('added' | 'removed' | 'changed')[];
  maxEventsPerHour: number;
}

/**
 * A polled source (NTF-001). `start` takes the snapshot saved before a restart as its baseline,
 * so the first poll reports what changed while the agent was stopped; without one it
 * seeds what is there now, so the first poll reports only news.
 */
export interface PolledSource {
  start(): Promise<void>;
  poll(): Promise<ChangeEvent[]>;
  stop(): Promise<void>;
}

export interface SourceContext {
  baseDir: string;
  /** `${secret:NAME}` (and Python's `secret:NAME`) in setting values. */
  interpolate(value: string): { value: string; missing: string[] };
  fetch: typeof fetch;
  logger: Logger;
  clock: Clock;
  /** This source's saved snapshot; absent in contexts without a database. */
  state?: SourceState;
}

export interface SourceState {
  /** What was saved for this source with the same settings, if anything. */
  load(): Promise<unknown>;
  save(value: unknown): Promise<void>;
}

/** Polled source types; `@oneagento/triggers-social` adds reddit, youtube, … the same way. */
export type SourceFactory = (def: SourceDef, ctx: SourceContext) => PolledSource;
export const INBOUND_SOURCE_TYPES = registryKind<SourceFactory>('inbound-source');

const canonical = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : x));

/** The difference between two fetches (NTF-023). */
export function diffValues(before: unknown, after: unknown): Change {
  if (Array.isArray(before) && Array.isArray(after)) {
    const was = new Map(before.map((x) => [canonical(x), x]));
    const now = new Map(after.map((x) => [canonical(x), x]));
    return { added: [...now].filter(([k]) => !was.has(k)).map(([, v]) => v), removed: [...was].filter(([k]) => !now.has(k)).map(([, v]) => v), changed: {} };
  }
  const isObj = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
  if (isObj(before) && isObj(after)) {
    const change: Change = { added: [], removed: [], changed: {} };
    for (const [k, v] of Object.entries(after)) {
      if (!(k in before)) change.added.push({ [k]: v });
      else if (canonical(before[k]) !== canonical(v)) change.changed[k] = { old: before[k], new: v };
    }
    for (const [k, v] of Object.entries(before)) if (!(k in after)) change.removed.push({ [k]: v });
    return change;
  }
  return canonical(before) === canonical(after) ? { added: [], removed: [], changed: {} } : { added: [after], removed: [before], changed: {} };
}

const isEmpty = (c: Change) => !c.added.length && !c.removed.length && !Object.keys(c.changed).length;

/**
 * file_watch (NTF-020): names, sizes and modification times under a file or folder (relative
 * paths start at the instance folder). Contents are never read. Hidden files and folders are
 * skipped, and at most 10,000 files are tracked.
 */
export function fileWatchSource(def: SourceDef, ctx: SourceContext): PolledSource {
  const raw = String(def.settings.watch_path ?? './inbox');
  const root = raw.startsWith('/') ? raw : join(ctx.baseDir, raw);
  let snapshot = new Map<string, { size: number; mtime: number }>();
  const scan = async (): Promise<Map<string, { size: number; mtime: number }>> => {
    const out = new Map<string, { size: number; mtime: number }>();
    const walk = async (path: string): Promise<void> => {
      if (out.size >= 10_000) return;
      let st;
      try {
        st = await stat(path);
      } catch {
        return;
      }
      if (st.isFile()) out.set(path, { size: st.size, mtime: Math.floor(st.mtimeMs) });
      else if (st.isDirectory()) {
        for (const name of (await readdir(path).catch(() => [] as string[])).sort()) if (!name.startsWith('.')) await walk(join(path, name));
      }
    };
    await walk(root);
    return out;
  };
  const save = (snap: Map<string, { size: number; mtime: number }>) => ctx.state?.save([...snap]).catch((err: unknown) => ctx.logger.warn('could not save an inbound snapshot', { source: def.name, error: describeError(err) }));
  return {
    async start() {
      const stored = await ctx.state?.load();
      if (Array.isArray(stored)) snapshot = new Map(stored as [string, { size: number; mtime: number }][]);
      else {
        snapshot = await scan();
        await save(snapshot);
      }
    },
    async poll() {
      const now = await scan();
      const change: Change = { added: [], removed: [], changed: {} };
      for (const [path, f] of now) {
        const was = snapshot.get(path);
        if (!was) change.added.push({ path, size: f.size, mtime: new Date(f.mtime).toISOString() });
        else if (was.mtime !== f.mtime || was.size !== f.size) change.changed[path] = { mtime: new Date(f.mtime).toISOString(), size: f.size };
      }
      for (const path of snapshot.keys()) if (!now.has(path)) change.removed.push({ path });
      snapshot = now;
      if (isEmpty(change)) return [];
      await save(now);
      return [{ source: def.name, event: 'file_change', change }];
    },
    async stop() {},
  };
}

/**
 * http_poll (NTF-021..024): GET a URL the operator configured (headers may use secrets), 10 s
 * timeout, at most 1 MiB, JSON or text; reports the difference from the previous answer. After
 * a network failure it waits 30 s before trying again and logs going offline and back once.
 */
export function httpPollSource(def: SourceDef, ctx: SourceContext): PolledSource {
  const url = String(def.settings.url ?? '');
  const headers = (def.settings.headers ?? {}) as Record<string, string>;
  let last: { value: unknown } | undefined;
  let offlineUntil = 0;
  let offline = false;
  const get = async (): Promise<unknown> => {
    const h: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      const r = ctx.interpolate(String(v).replace(/^secret:([A-Za-z_][A-Za-z0-9_.-]*)$/, '${secret:$1}'));
      if (r.missing.length) throw new Error(`missing secret(s): ${r.missing.join(', ')}`);
      h[k] = r.value;
    }
    const res = await ctx.fetch(url, { headers: h, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 1024 * 1024) {
        await reader.cancel();
        throw new Error('the answer is larger than 1 MiB');
      }
      chunks.push(value);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  const networkError = (err: unknown) => err instanceof TypeError || (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'));
  return {
    async start() {
      if (!url) {
        ctx.logger.warn('http_poll source has no url and does nothing', { source: def.name });
        return;
      }
      const stored = (await ctx.state?.load()) as { value: unknown } | undefined;
      if (stored && typeof stored === 'object' && 'value' in stored) {
        last = { value: stored.value };
        return;
      }
      try {
        last = { value: await get() };
        await ctx.state?.save(last);
      } catch (err) {
        ctx.logger.warn('http_poll source could not fetch yet; it will keep trying', { source: def.name, error: describeError(err) });
      }
    },
    async poll() {
      if (!url || ctx.clock.now() < offlineUntil) return [];
      let value: unknown;
      try {
        value = await get();
      } catch (err) {
        if (networkError(err)) {
          offlineUntil = ctx.clock.now() + 30_000;
          if (!offline) ctx.logger.warn('http_poll source is offline; trying again in 30 s', { source: def.name, error: describeError(err) });
          offline = true;
        } else ctx.logger.warn('http_poll source failed', { source: def.name, error: describeError(err) });
        return [];
      }
      if (offline) ctx.logger.info('http_poll source is back online', { source: def.name });
      offline = false;
      const before = last;
      last = { value };
      const change = before ? diffValues(before.value, value) : undefined;
      if (!before || !isEmpty(change ?? { added: [], removed: [], changed: {} })) {
        await ctx.state?.save(last)?.catch((err: unknown) => ctx.logger.warn('could not save an inbound snapshot', { source: def.name, error: describeError(err) }));
      }
      // The first answer after a failed start only seeds.
      if (!before || !change || isEmpty(change)) return [];
      return [{ source: def.name, event: 'http_poll_change', change }];
    },
    async stop() {},
  };
}

/** Checks a webhook signature: `sha256=<hex HMAC of the exact body>` (GitHub's form, also as X-Agento-Signature). */
export function signatureValid(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!header) return false;
  const given = header.trim().replace(/^sha256=/i, '');
  if (!/^[0-9a-f]{64}$/i.test(given)) return false;
  const want = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(want, Buffer.from(given, 'hex'));
}

/** A webhook body as an event (NTF-026): `event` names it; `items` (or a top-level array) are the additions. */
export function webhookEvent(source: string, payload: unknown, opts: { event?: string; deliveryId?: string } = {}): ChangeEvent {
  const obj = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : undefined;
  const event = (typeof obj?.event === 'string' && obj.event) || opts.event || 'webhook_event';
  const added = Array.isArray(payload) ? payload : Array.isArray(obj?.items) ? (obj.items as unknown[]) : [payload];
  return { source, event, change: { added, removed: [], changed: {} }, ...(opts.deliveryId ? { deliveryId: opts.deliveryId } : {}) };
}

export interface InboundDeps {
  store: ConversationStore;
  submit(sessionId: string, command: SessionCommand, idempotencyKey: string): Promise<{ duplicate: boolean } | unknown>;
  principalFor(userId: string, role: string): Principal;
  /** The agent a source's conversation runs: the named one if it exists, else the default. */
  agentFor(name: string | undefined): string;
  clock: Clock;
  logger: Logger;
}

const SURFACE = 'inbound';
const MAX_DATA_CHARS = 20_000;

/**
 * Inbound events become turns (architecture 12 §4, fixes Python's "configured but inert"):
 * each source has its own conversation; the event reaches the agent as untrusted data with
 * the source's instructions, so its tools are those an agent allows on outside content
 * (`trust.untrustedTools`, by default read-only and low impact).
 */
export class Inbound {
  private readonly deps: InboundDeps;
  private readonly counts = new Map<string, number[]>();

  constructor(deps: InboundDeps) {
    this.deps = deps;
  }

  /** Delivers an event. `accepted: false` with a reason when it does not start a turn. */
  async deliver(def: SourceDef, event: ChangeEvent): Promise<{ accepted: boolean; sessionId?: string; reason?: string }> {
    const parts = def.triggerOn.filter((p) => (p === 'changed' ? Object.keys(event.change.changed).length > 0 : event.change[p].length > 0));
    if (!parts.length) return { accepted: false, reason: `nothing ${def.triggerOn.join('/')} in this event` };
    const now = this.deps.clock.now();
    const recent = (this.counts.get(def.name) ?? []).filter((t) => t > now - 3_600_000);
    if (recent.length >= def.maxEventsPerHour) {
      this.deps.logger.warn('inbound event dropped: the source is over its hourly limit', { source: def.name, limit: def.maxEventsPerHour });
      return { accepted: false, reason: `source '${def.name}' is over its limit of ${def.maxEventsPerHour} events per hour` };
    }
    recent.push(now);
    this.counts.set(def.name, recent);

    const { store } = this.deps;
    const base = this.deps.principalFor(def.runAs.userId, def.runAs.role);
    const principal: Principal = { ...base, id: `inbound:${def.name}`, kind: 'system', trust: 'untrusted' };
    let session = await store.boundSession(SURFACE, def.runAs.userId, def.name);
    if (!session || session.state === 'closed') {
      session = await store.createSession({ ownerUserId: def.runAs.userId, agent: this.deps.agentFor(def.agent), kind: 'trigger', title: `Inbound: ${def.name}` });
      await store.bindSession(SURFACE, def.runAs.userId, def.name, session.id);
    }
    const shown: Partial<Change> = Object.fromEntries(parts.map((p) => [p, event.change[p]]));
    let data = JSON.stringify(shown, null, 2);
    if (data.length > MAX_DATA_CHARS) data = `${data.slice(0, MAX_DATA_CHARS)}\n… (cut: ${data.length - MAX_DATA_CHARS} more characters)`;
    const content: ContentPart[] = [
      { type: 'text', text: `[Inbound event from source '${def.name}' (${def.type}): ${event.event}]\n${def.instructions}` },
      { type: 'data', source: `inbound:${def.name}`, trust: 'untrusted', text: data },
    ];
    const id = event.deliveryId ?? `${now.toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
    await this.deps.submit(session.id, { t: 'trigger_fire', jobId: `inbound:${def.name}`, source: `inbound:${def.name}`, content, trust: 'untrusted', principal }, `inbound:${def.name}:${id}`);
    return { accepted: true, sessionId: session.id };
  }
}

/** Runs the polled sources: each on its own timer, first poll one interval after start (NTF-006). */
export class SourceRunner {
  private readonly running = new Map<string, { source: PolledSource; timer?: NodeJS.Timeout }>();
  private readonly deps: { types: { get(type: string): SourceFactory | undefined }; context: SourceContext; inbound: Inbound; report: (problems: string[]) => void; states?: InboundStateStore };

  constructor(deps: SourceRunner['deps']) {
    this.deps = deps;
  }

  /** Stops everything and starts the enabled sources of `defs` (called again on every config change). */
  async configure(defs: readonly SourceDef[]): Promise<void> {
    await this.stop();
    const problems: string[] = [];
    const states = this.deps.states;
    await states?.keepOnly(defs.map((d) => d.name)).catch(() => undefined);
    for (const def of defs) {
      if (!def.enabled || def.type === 'webhook') continue;
      const factory = this.deps.types.get(def.type);
      if (!factory) {
        problems.push(`source '${def.name}': type '${def.type}' is not available${['twitter', 'reddit', 'discord', 'telegram', 'youtube', 'instagram'].includes(def.type) ? ' (social sources come with @oneagento/triggers-social)' : ''}`);
        continue;
      }
      let source: PolledSource;
      try {
        // A snapshot belongs to what the source watches: other settings, a fresh start.
        const fingerprint = canonical({ type: def.type, settings: def.settings });
        const context: SourceContext = states ? { ...this.deps.context, state: { load: () => states.load(def.name, fingerprint), save: (value) => states.save(def.name, fingerprint, value) } } : this.deps.context;
        source = factory(def, context);
        await source.start();
      } catch (err) {
        // One source failing to start never stops the others (NTF-005).
        problems.push(`source '${def.name}' could not start: ${describeError(err)}`);
        continue;
      }
      const entry: { source: PolledSource; timer?: NodeJS.Timeout } = { source };
      const loop = () => {
        entry.timer = setTimeout(async () => {
          try {
            for (const e of await source.poll()) await this.deps.inbound.deliver(def, e);
          } catch (err) {
            this.deps.context.logger.warn('inbound source poll failed', { source: def.name, error: describeError(err) });
          }
          if (this.running.get(def.name) === entry) loop();
        }, def.pollIntervalMs);
        entry.timer.unref();
      };
      this.running.set(def.name, entry);
      loop();
    }
    this.deps.report(problems);
    if (this.running.size) this.deps.context.logger.info('inbound sources started', { sources: [...this.running.keys()] });
  }

  async stop(): Promise<void> {
    const all = [...this.running.values()];
    this.running.clear();
    for (const e of all) {
      clearTimeout(e.timer);
      await e.source.stop().catch(() => undefined);
    }
  }

  names(): string[] {
    return [...this.running.keys()];
  }
}
