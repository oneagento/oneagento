import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

type Headers = Record<string, string | string[] | undefined>;
export interface FakeMcpCall {
  tool: string;
  args: Record<string, unknown>;
  headers: Headers;
  connection: string;
}

/**
 * An MCP server on this computer (streamable HTTP, with a session per connection) with two tools: `my_orders`, read-only,
 * and `cancel_order`. It writes down every header it gets.
 */
export class FakeMcpServer {
  readonly calls: FakeMcpCall[] = [];
  readonly requests: { method: string; rpc?: string; headers: Headers }[] = [];
  /** Decides about each request: a status to refuse it with, or undefined. */
  refuse: (headers: Headers, rpc: string | undefined) => number | undefined = () => undefined;
  /** Sends every request there. */
  redirectTo = '';
  answer: (call: FakeMcpCall) => string = () => 'order 7: on its way';
  url = '';
  /** Answers to GET, by path. */
  readonly pages: Record<string, unknown> = {};
  tools: Record<string, unknown>[] = [
    { name: 'my_orders', description: 'The orders of the person who asks.', inputSchema: { type: 'object', properties: { user: { type: 'string' } } }, annotations: { readOnlyHint: true, openWorldHint: false } },
    { name: 'cancel_order', description: 'Cancels an order.', inputSchema: { type: 'object', properties: { user: { type: 'string' } } }, annotations: { destructiveHint: true } },
  ];
  private readonly sessions = new Set<string>();
  private readonly server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => this.handle(req, res, body ? (JSON.parse(body) as Rpc) : undefined));
    });
  }

  private handle(req: IncomingMessage, res: ServerResponse, rpc: Rpc | undefined): void {
    const { headers } = req;
    const found = req.method === 'GET' ? this.pages[(req.url ?? '').split('?')[0] ?? ''] : undefined;
    if (found) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(found));
    this.requests.push({ method: req.method ?? '', ...(rpc ? { rpc: rpc.method } : {}), headers });
    const status = (code: number) => void res.writeHead(code, { 'content-type': 'text/plain' }).end('no');
    if (this.redirectTo) return void res.writeHead(307, { location: this.redirectTo }).end();
    const refused = this.refuse(headers, rpc?.method);
    if (refused) return status(refused);
    if (req.method === 'DELETE') return void res.writeHead(200).end();
    if (!rpc) return status(405);
    const reply = (result: unknown, extra: Record<string, string> = {}) => void res.writeHead(200, { 'content-type': 'application/json', ...extra }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    if (rpc.method === 'initialize') {
      const id = randomUUID();
      this.sessions.add(id);
      return reply({ protocolVersion: String(rpc.params?.protocolVersion), capabilities: { tools: {} }, serverInfo: { name: 'orders', version: '1.0.0' } }, { 'mcp-session-id': id });
    }
    const connection = String(headers['mcp-session-id'] ?? '');
    if (!this.sessions.has(connection)) return status(404);
    if (rpc.id === undefined) return void res.writeHead(202).end();
    if (rpc.method === 'ping') return reply({});
    if (rpc.method === 'tools/list') {
      return reply({ tools: this.tools });
    }
    const call: FakeMcpCall = { tool: String(rpc.params?.name), args: (rpc.params?.arguments ?? {}) as Record<string, unknown>, headers, connection };
    this.calls.push(call);
    return reply({ content: [{ type: 'text', text: this.answer(call) }] });
  }

  /** What a restart does: it knows no connection any more. */
  forgetConnections(): void {
    this.sessions.clear();
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/mcp`;
    return this;
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }
}

interface Rpc {
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}
