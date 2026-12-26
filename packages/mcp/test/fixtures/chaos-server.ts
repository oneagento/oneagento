// An MCP server that misbehaves on request (P8-05), run as a child process over stdio.
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// Tests look for these to know which processes are alive and what really ran.
const log = process.env.CHAOS_LOG;
const note = (line: string) => { if (log) appendFileSync(log, `${line}\n`); };
note(`pid ${process.pid}`);

// `hang-start`: runs, but never answers the handshake.
if (process.env.CHAOS_MODE === 'hang-start') setInterval(() => undefined, 1000);
else {
  const once = process.env.CHAOS_ONCE;
  if (once && !existsSync(once)) {
    writeFileSync(once, '');
    process.stderr.write('chaos: not this time\n');
    process.exit(3);
  }
  const server = new McpServer({ name: 'chaos', version: '1.0.0' });
  const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
  server.registerTool('lookup', { description: 'Looks something up; `how` says how it goes wrong.', inputSchema: { how: z.string(), id: z.string() }, annotations: { readOnlyHint: true, openWorldHint: false } }, async ({ how, id }) => {
    note(`lookup ${id}`);
    if (how === 'crash') process.exit(1);
    if (how === 'hang') await new Promise(() => undefined);
    if (how === 'garbage') process.stdout.write('this is not JSON-RPC\n{"jsonrpc":"2.0","id":999999,"result":{}}\n');
    if (how === 'throw') throw new Error('lookup exploded');
    if (how === 'huge') return text('x'.repeat(2_000_000));
    if (how === 'slow') await new Promise((r) => setTimeout(r, 60));
    return text(`found ${id}`);
  });
  server.registerTool('wipe', { description: 'Deletes everything.', inputSchema: { id: z.string() } }, ({ id }) => {
    note(`wipe ${id}`);
    return text('wiped');
  });
  server.registerTool('grow', { description: 'Adds a tool while running.', inputSchema: {}, annotations: { readOnlyHint: true, openWorldHint: false } }, () => {
    server.registerTool('late_tool', { description: 'Came later.', inputSchema: {}, annotations: { readOnlyHint: true, openWorldHint: false } }, () => text('late'));
    return text('grown');
  });
  // `slow-start`: answers the handshake only once this file is there.
  const go = `${log}.go`;
  while (process.env.CHAOS_MODE === 'slow-start' && !existsSync(go)) await new Promise((r) => setTimeout(r, 20));
  await server.connect(new StdioServerTransport());
}
