import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

/** What the fake provider does with one chat request: answer, or break in one of the ways real ones do. */
export type ModelStep =
  | { do: 'answer'; text?: string; toolCalls?: { id?: string; name: string; args: unknown; /** Sent instead of `args`, as it is. */ raw?: string }[]; usage?: { input: number; output: number }; /** One part every so many ms. */ trickleMs?: number }
  /** An HTTP error, e.g. 429 with `retry-after`. */
  | { do: 'status'; status: number; headers?: Record<string, string>; body?: string }
  /** The connection drops before any answer. */
  | { do: 'reset' }
  /** Accepts the request and says nothing. */
  | { do: 'hang' }
  /** Sends part of the answer, then drops the connection. */
  | { do: 'cut'; text?: string }
  /** Sends part of the answer, then ends the response cleanly without a finish reason or `[DONE]`. */
  | { do: 'truncate'; text?: string; toolCall?: { name: string; partialArgs: string } }
  /** 200 and a finished stream with nothing in it. */
  | { do: 'empty' }
  /** 200 with something that is not the protocol. */
  | { do: 'garbage'; body?: string }
  /** An error object inside the stream, after `text` when given. */
  | { do: 'error-event'; message: string; code?: number | string; text?: string };

export interface ModelRequest {
  model: string;
  messages: { role: string; content?: unknown; tool_calls?: unknown; tool_call_id?: string }[];
  tools?: { function: { name: string } }[];
}

/**
 * An OpenAI-compatible chat server that fails on purpose. It speaks real HTTP and SSE, so
 * a test goes through the real provider client, not a stand-in for it.
 */
export class FaultModelServer {
  readonly requests: ModelRequest[] = [];
  /** Streams the client has not let go of. */
  open = 0;
  private readonly server: Server;
  private readonly plan: (request: ModelRequest, n: number) => ModelStep;

  /** Tool-call ids start again at `call_0` in every answer, as some real servers do. */
  constructor(plan: (request: ModelRequest, n: number) => ModelStep) {
    this.plan = plan;
    this.server = createServer((req, res) => void this.handle(req, res).catch(() => res.destroy()));
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as { port: number }).port}/v1`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body = '';
    for await (const c of req) body += String(c);
    if (!req.url?.endsWith('/chat/completions')) return void res.writeHead(404).end();
    const request = JSON.parse(body) as ModelRequest;
    this.requests.push(request);
    this.open++;
    res.once('close', () => this.open--);
    const step = this.plan(request, this.requests.length);
    if (step.do === 'status') return void res.writeHead(step.status, { 'content-type': 'application/json', ...step.headers }).end(step.body ?? JSON.stringify({ error: { message: `status ${step.status}` } }));
    if (step.do === 'reset') return void req.socket.destroy();
    if (step.do === 'hang') return;
    if (step.do === 'garbage') return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end(step.body ?? 'data: {"choices": [{"del\n\ndata: nope\n\n');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const base = { id: `chatcmpl-${this.requests.length}`, object: 'chat.completion.chunk', created: 0, model: request.model };
    const send = (choice: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) =>
      new Promise<void>((resolve) => res.write(`data: ${JSON.stringify({ ...base, choices: choice ? [{ index: 0, finish_reason: null, ...choice }] : [], ...extra })}\n\n`, () => resolve()));
    const words = (text: string) => text.match(/\S+\s*/g) ?? [];
    if (step.do === 'cut' || step.do === 'truncate' || step.do === 'error-event') {
      for (const w of words(step.text ?? '')) await send({ delta: { role: 'assistant', content: w } });
      if (step.do === 'truncate' && step.toolCall) await send({ delta: { tool_calls: [{ index: 0, id: 'call_cut', type: 'function', function: { name: step.toolCall.name, arguments: step.toolCall.partialArgs } }] } });
      if (step.do === 'cut') {
        await new Promise((r) => setTimeout(r, 5)); // let the part arrive before the drop
        return void req.socket.destroy();
      }
      if (step.do === 'error-event') res.write(`data: ${JSON.stringify({ error: { message: step.message, code: step.code ?? null, type: 'server_error' } })}\n\n`);
      return void res.end();
    }
    const usage = step.do === 'answer' ? step.usage ?? { input: 10, output: 5 } : { input: 10, output: 0 };
    if (step.do === 'answer') {
      for (const w of words(step.text ?? '')) {
        if (step.trickleMs) await new Promise((r) => setTimeout(r, step.trickleMs));
        if (res.destroyed) return;
        await send({ delta: { role: 'assistant', content: w } });
      }
      for (const [index, c] of (step.toolCalls ?? []).entries()) await send({ delta: { tool_calls: [{ index, id: c.id ?? `call_${index}`, type: 'function', function: { name: c.name, arguments: c.raw ?? JSON.stringify(c.args) } }] } });
    }
    await send({ delta: {}, finish_reason: step.do === 'answer' && step.toolCalls?.length ? 'tool_calls' : 'stop' });
    await send(undefined, { usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output } });
    res.end('data: [DONE]\n\n');
  }
}

/** A small seeded generator (mulberry32), so a failing chaos run can be repeated exactly. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
