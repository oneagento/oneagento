/**
 * A small Discord REST client (API v10): the few routes a chat bot needs, over `fetch`
 * (ADR 0016: no discord.js). The token travels only in the Authorization header and never
 * appears in an error or a log line.
 */

export interface DcUser {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface DcAttachment {
  id: string;
  filename: string;
  size: number;
  url: string;
  content_type?: string;
}

export interface DcMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  author: DcUser;
  content: string;
  type: number;
  attachments?: DcAttachment[];
  webhook_id?: string;
}

export interface DcInteraction {
  id: string;
  application_id: string;
  token: string;
  type: number;
  channel_id?: string;
  guild_id?: string;
  member?: { user: DcUser };
  user?: DcUser;
  message?: { id: string };
  /** Buttons: custom_id. Slash commands: name and options. */
  data?: { custom_id?: string; component_type?: number; name?: string; options?: { name: string; type: number; value?: string | number | boolean }[] };
}

export class DiscordError extends Error {
  readonly status: number;
  /** Discord's JSON error code (10003 unknown channel, 50001 missing access, 50007 cannot DM…). */
  readonly code: number | undefined;
  readonly retryAfter: number | undefined;

  constructor(status: number, message: string, code?: number, retryAfter?: number) {
    super(message);
    this.name = 'DiscordError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export interface DiscordApiOptions {
  token: string;
  /** Default https://discord.com/api/v10 (tests point it at a stand-in). */
  apiRoot?: string;
  fetch?: typeof fetch;
}

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Retry once after a rate limit of up to 30 s (default on). */
  retry?: boolean;
}

export interface Upload {
  filename: string;
  mime: string;
  data: Uint8Array;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const stop = () => (clearTimeout(t), resolve());
    const t = setTimeout(() => (signal?.removeEventListener('abort', stop), resolve()), ms);
    signal?.addEventListener('abort', stop, { once: true });
  });

export class DiscordApi {
  private readonly token: string;
  readonly root: string;
  private readonly fetch: typeof fetch;

  constructor(options: DiscordApiOptions) {
    this.token = options.token;
    this.root = (options.apiRoot || 'https://discord.com/api/v10').replace(/\/+$/, '');
    this.fetch = options.fetch ?? fetch;
  }

  /** Only the start of the token (the bot's id, which is public) may be shown. */
  get tokenHint(): string {
    return `${this.token.slice(0, 8)}…`;
  }

  /** The gateway's token, for identifying on the socket. */
  get gatewayToken(): string {
    return this.token;
  }

  private hide(text: string): string {
    return this.token ? text.split(this.token).join(this.tokenHint) : text;
  }

  call<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown, options: CallOptions = {}): Promise<T> {
    const empty: Record<string, string> = {};
    return this.send<T>(method, path, () => (body === undefined ? { headers: empty } : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), options);
  }

  /** A message with one file: `payload_json` plus `files[0]`. */
  upload<T>(path: string, payload: Record<string, unknown>, file: Upload, options: CallOptions = {}): Promise<T> {
    return this.send<T>('POST', path, () => {
      const form = new FormData();
      form.set('payload_json', JSON.stringify({ ...payload, attachments: [{ id: 0, filename: file.filename }] }));
      form.set('files[0]', new Blob([file.data as Uint8Array<ArrayBuffer>], { type: file.mime }), file.filename);
      return { body: form, headers: {} };
    }, { timeoutMs: 60_000, ...options });
  }

  private async send<T>(method: string, path: string, build: () => { body?: string | FormData; headers: Record<string, string> }, options: CallOptions): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const { body, headers } = build();
      const signals = [AbortSignal.timeout(options.timeoutMs ?? 15_000), ...(options.signal ? [options.signal] : [])];
      let res: Response;
      try {
        res = await this.fetch(`${this.root}${path}`, {
          method, ...(body !== undefined ? { body } : {}), signal: AbortSignal.any(signals),
          headers: { ...headers, authorization: `Bot ${this.token}`, 'user-agent': 'DiscordBot (https://github.com/agento, 0.1)' },
        });
      } catch (err) {
        // No `cause`: keep anything that could echo the request out of errors.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(this.hide(`Discord ${method} ${path} failed: ${err instanceof Error ? err.message : String(err)}`));
      }
      if (res.status === 204) return undefined as T;
      const text = await res.text();
      let reply: unknown;
      try {
        reply = text ? JSON.parse(text) : undefined;
      } catch {
        if (res.ok) throw new DiscordError(res.status, `${method} ${path}: not a Discord answer (HTTP ${res.status})`);
      }
      if (res.ok) return reply as T;
      const r = (reply ?? {}) as { message?: string; code?: number; retry_after?: number };
      const error = new DiscordError(res.status, this.hide(`${method} ${path}: ${r.message ?? `HTTP ${res.status}`}`), r.code, r.retry_after);
      if (res.status === 429 && r.retry_after !== undefined && r.retry_after <= 30 && attempt === 0 && options.retry !== false) {
        await sleep(r.retry_after * 1000, options.signal);
        continue;
      }
      throw error;
    }
  }

  /** Bytes of an attachment (Discord's CDN; the link itself is the permission). */
  async download(url: string, options: CallOptions = {}): Promise<Uint8Array> {
    let res: Response;
    try {
      res = await this.fetch(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 60_000) });
    } catch (err) {
      throw new Error(`could not download the attachment: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    if (!res.ok) throw new DiscordError(res.status, `could not download the attachment (HTTP ${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  }
}
