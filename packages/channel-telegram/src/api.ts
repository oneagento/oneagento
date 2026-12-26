/** A small Telegram Bot API client over `fetch` (ADR 0015 §2): the dozen methods a chat channel needs. */

export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
}

export interface TgFileRef {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TgPhotoSize extends TgFileRef {
  width: number;
  height: number;
}

export interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: TgChat;
  date: number;
  text?: string;
  caption?: string;
  photo?: TgPhotoSize[];
  document?: TgFileRef;
  voice?: TgFileRef;
  audio?: TgFileRef;
  video?: TgFileRef;
  video_note?: TgFileRef;
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export class TelegramError extends Error {
  readonly code: number;
  readonly retryAfter?: number;
  constructor(code: number, description: string, retryAfter?: number) {
    super(`Telegram ${code}: ${description}`);
    this.name = 'TelegramError';
    this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

export interface TelegramApiOptions {
  token: string;
  /** Default https://api.telegram.org; a local Bot API server or a test double otherwise. */
  apiRoot?: string;
  fetch?: typeof fetch;
}

interface Reply<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Wait out one 429 and try again (not for long polls). Default true. */
  retry?: boolean;
}

export interface Upload {
  field: string;
  filename: string;
  mime: string;
  data: Uint8Array;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

export class TelegramApi {
  private readonly token: string;
  private readonly root: string;
  private readonly fetch: typeof fetch;

  constructor(options: TelegramApiOptions) {
    this.token = options.token;
    this.root = (options.apiRoot || 'https://api.telegram.org').replace(/\/+$/, '');
    this.fetch = options.fetch ?? fetch;
  }

  /** The token never appears in an error or a log line: only its first 8 characters (CH-113). */
  get tokenHint(): string {
    return `${this.token.slice(0, 8)}…`;
  }

  private hide(text: string): string {
    return this.token ? text.split(this.token).join(this.tokenHint) : text;
  }

  call<T>(method: string, params: Record<string, unknown> = {}, options: CallOptions = {}): Promise<T> {
    return this.send<T>(method, () => ({ body: JSON.stringify(params), headers: { 'content-type': 'application/json' } }), options);
  }

  /** A multipart call carrying one file (sendPhoto, sendDocument). */
  upload<T>(method: string, fields: Record<string, string | number>, file: Upload, options: CallOptions = {}): Promise<T> {
    return this.send<T>(method, () => {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.set(k, String(v));
      form.set(file.field, new Blob([file.data as Uint8Array<ArrayBuffer>], { type: file.mime }), file.filename);
      return { body: form, headers: {} };
    }, { timeoutMs: 60_000, ...options });
  }

  private async send<T>(method: string, build: () => { body: string | FormData; headers: Record<string, string> }, options: CallOptions): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const { body, headers } = build();
      const signals = [AbortSignal.timeout(options.timeoutMs ?? 15_000), ...(options.signal ? [options.signal] : [])];
      let res: Response;
      try {
        res = await this.fetch(`${this.root}/bot${this.token}/${method}`, { method: 'POST', body, headers, signal: AbortSignal.any(signals) });
      } catch (err) {
        // No `cause`: the original error can carry the request URL, which contains the token.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(this.hide(`Telegram ${method} failed: ${err instanceof Error ? err.message : String(err)}`));
      }
      let reply: Reply<T>;
      try {
        reply = (await res.json()) as Reply<T>;
      } catch {
        throw new TelegramError(res.status, `${method}: not a Bot API answer (HTTP ${res.status})`);
      }
      if (reply.ok) return reply.result as T;
      const retryAfter = reply.parameters?.retry_after;
      const error = new TelegramError(reply.error_code ?? res.status, this.hide(reply.description ?? 'request failed'), retryAfter);
      if (error.code === 429 && retryAfter !== undefined && retryAfter <= 30 && attempt === 0 && options.retry !== false) {
        await sleep(retryAfter * 1000, options.signal);
        continue;
      }
      throw error;
    }
  }

  /** Bytes of a file a user sent: `getFile`, then the download link. */
  async download(fileId: string, options: CallOptions = {}): Promise<Uint8Array> {
    const file = await this.call<{ file_path?: string }>('getFile', { file_id: fileId }, options);
    if (!file.file_path) throw new Error('Telegram did not give a download path (the file may be over 20 MB)');
    let res: Response;
    try {
      res = await this.fetch(`${this.root}/file/bot${this.token}/${file.file_path}`, { signal: AbortSignal.timeout(options.timeoutMs ?? 60_000) });
    } catch (err) {
      // eslint-disable-next-line preserve-caught-error -- the original error can carry the URL with the token
      throw new Error(this.hide(`download failed: ${err instanceof Error ? err.message : String(err)}`));
    }
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}
