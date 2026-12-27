import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Principal } from '@oneagento/contracts';
import type { ServiceContainer } from '@oneagento/kernel';
import { buildMcpServer } from './server.ts';

/**
 * Serves the agent over this process's stdin/stdout (how desktop MCP clients start servers).
 * Resolves when the client closes the connection. The caller is the local operator: whoever
 * can start this process already has the instance's files.
 */
export async function serveStdio(services: ServiceContainer, principal: Principal, version: string, io: { stdin?: NodeJS.ReadableStream; stdout?: NodeJS.WritableStream } = {}): Promise<void> {
  const server = buildMcpServer(services, principal, version);
  const transport = new StdioServerTransport(io.stdin as never, io.stdout as never);
  const closed = new Promise<void>((resolve) => {
    transport.onclose = resolve;
    const input: NodeJS.ReadableStream = io.stdin ?? process.stdin;
    input.once('end', resolve);
  });
  await server.connect(transport);
  await closed;
  await server.close().catch(() => undefined);
}

/**
 * Relays stdin/stdout to an instance that is already running, through its `/mcp` endpoint.
 * Lets a desktop MCP client use `agento mcp serve-stdio` whether or not `agento run` is up.
 */
export async function relayStdio(url: string, token: string, io: { stdin?: NodeJS.ReadableStream; stdout?: NodeJS.WritableStream } = {}): Promise<void> {
  const local = new StdioServerTransport(io.stdin as never, io.stdout as never);
  const remote = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  let done!: () => void;
  const closed = new Promise<void>((resolve) => (done = resolve));
  local.onmessage = (m) => {
    remote.send(m).catch((err: unknown) => {
      // A request that could not be delivered gets an error answer instead of hanging the client.
      if ('id' in m && 'method' in m) void local.send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: `agento is not reachable: ${err instanceof Error ? err.message : String(err)}` } });
    });
  };
  remote.onmessage = (m) => void local.send(m);
  local.onclose = done;
  const input: NodeJS.ReadableStream = io.stdin ?? process.stdin;
  input.once('end', done);
  await remote.start();
  await local.start();
  await closed;
  await remote.close().catch(() => undefined);
}
