import type { TgUpdate } from '../src/api.ts';

export interface Call {
  method: string;
  params: Record<string, unknown>;
  file?: { field: string; filename: string; size: number; type: string };
}

/**
 * A stand-in for the Telegram Bot API, as a `fetch` function: queues updates for getUpdates,
 * records every call, serves files, and fails the ways Telegram does.
 */
export class FakeTelegram {
  readonly token: string;
  calls: Call[] = [];
  private updates: TgUpdate[] = [];
  private nextUpdate = 1;
  private nextMessage = 100;
  private waiters: (() => void)[] = [];
  files = new Map<string, Uint8Array>();
  /** Methods that never answer (a stuck connection). */
  hang = new Set<string>();
  /** Set to make the next calls of a method fail: [code, description, retry_after?]. */
  failures = new Map<string, [number, string, number?][]>();

  constructor(token = '123456:TEST-token-value') {
    this.token = token;
  }

  push(update: Omit<TgUpdate, 'update_id'>): number {
    const id = this.nextUpdate++;
    this.updates.push({ update_id: id, ...update });
    for (const w of this.waiters.splice(0)) w();
    return id;
  }

  /** A private-chat text message from a person. */
  text(text: string, from = 100, chat = from, extra: Record<string, unknown> = {}): number {
    return this.push(this.message(text, from, chat, extra));
  }

  /** The same message as an update to post to a webhook (not queued for getUpdates). */
  update(text: string, from = 100, chat = from): TgUpdate {
    return { update_id: this.nextUpdate++, ...this.message(text, from, chat) };
  }

  private message(text: string, from: number, chat: number, extra: Record<string, unknown> = {}): Omit<TgUpdate, 'update_id'> {
    return { message: { message_id: this.nextMessage++, date: 0, from: { id: from, is_bot: false, first_name: `User${from}` }, chat: { id: chat, type: chat === from ? 'private' : 'group' }, text, ...extra } as TgUpdate['message'] };
  }

  /** getUpdates calls so far (they are not kept in `calls`). */
  polls = 0;

  sent(method = 'sendMessage'): Call[] {
    return this.calls.filter((c) => c.method === method);
  }

  texts(): string[] {
    return this.sent().map((c) => String(c.params.text));
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname);
    if (file) {
      const data = this.files.get(file[2] ?? '');
      return data ? new Response(data as Uint8Array<ArrayBuffer>) : new Response('not found', { status: 404 });
    }
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname);
    if (!m) return new Response('bad path', { status: 404 });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (m[1] !== this.token) return json({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
    const method = m[2] ?? '';
    let params: Record<string, unknown> = {};
    let upload: Call['file'];
    if (init?.body instanceof FormData) {
      for (const [k, v] of init.body.entries()) {
        if (typeof v === 'string') params[k] = v;
        else upload = { field: k, filename: (v as File).name, size: (v as File).size, type: (v as File).type };
      }
    } else if (typeof init?.body === 'string') params = JSON.parse(init.body) as Record<string, unknown>;

    const fail = this.failures.get(method)?.shift();
    if (fail) {
      this.calls.push({ method: `${method}!`, params });
      return json({ ok: false, error_code: fail[0], description: fail[1], ...(fail[2] !== undefined ? { parameters: { retry_after: fail[2] } } : {}) }, fail[0]);
    }
    if (method !== 'getUpdates') this.calls.push({ method, params, ...(upload ? { file: upload } : {}) });
    if (this.hang.has(method)) return new Promise<Response>(() => undefined);

    switch (method) {
      case 'getMe':
        return json({ ok: true, result: { id: 4242, is_bot: true, first_name: 'Agento', username: 'agento_test_bot' } });
      case 'getUpdates': {
        this.polls++;
        const offset = Number(params.offset ?? 0);
        this.updates = this.updates.filter((u) => u.update_id >= offset);
        if (!this.updates.length) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 50);
            this.waiters.push(() => (clearTimeout(t), resolve()));
            init?.signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
          });
        }
        if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
        return json({ ok: true, result: this.updates.slice(0, 100) });
      }
      case 'sendMessage':
        if (params.parse_mode === 'HTML' && String(params.text).includes('refuse-markup')) return json({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }, 400);
        return json({ ok: true, result: { message_id: this.nextMessage++ } });
      case 'sendPhoto':
      case 'sendVideo':
      case 'sendVoice':
      case 'sendAudio':
      case 'sendDocument':
        return json({ ok: true, result: { message_id: this.nextMessage++ } });
      case 'getFile':
        return json({ ok: true, result: { file_id: params.file_id, file_path: `files/${String(params.file_id)}` } });
      default:
        return json({ ok: true, result: true });
    }
  };
}

export const until = async (check: () => boolean, ms = 2000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};
