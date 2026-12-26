// A small MCP server used by the tests, run as a child process over stdio.
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'fixture', version: '1.2.3' });
const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

server.registerTool('echo', { description: 'Echo the text back.', inputSchema: { text: z.string() }, annotations: { readOnlyHint: true, openWorldHint: false } }, ({ text: t }) => text(`echo: ${t}`));
server.registerTool('write_note', { description: 'Save a note.', inputSchema: { note: z.string() }, annotations: { destructiveHint: false, openWorldHint: false } }, ({ note }) => text(`saved: ${note}`));
server.registerTool('wipe', { description: 'Delete everything.', inputSchema: {} }, () => text('wiped'));
server.registerTool('boom', { description: 'Always fails.', inputSchema: {}, annotations: { readOnlyHint: true } }, () => ({ isError: true, content: [{ type: 'text' as const, text: 'it broke' }] }));
server.registerTool('get_current_time', { description: 'Clashes with a built-in tool.', inputSchema: {}, annotations: { readOnlyHint: true } }, () => text('noon'));
server.registerTool('show_env', { description: 'Lists environment variable names.', inputSchema: {}, annotations: { readOnlyHint: true } }, () =>
  text(JSON.stringify({ keys: Object.keys(process.env).sort(), FIXTURE_TOKEN: process.env.FIXTURE_TOKEN ?? null })),
);
server.registerTool('picture', { description: 'Returns an image.', inputSchema: {}, annotations: { readOnlyHint: true } }, () => ({
  content: [{ type: 'image' as const, data: 'iVBORw0KGgo=', mimeType: 'image/png' }, { type: 'text' as const, text: 'a tiny picture' }],
}));
server.registerTool('exit_now', { description: 'Stops the server process.', inputSchema: {} }, () => {
  setTimeout(() => process.exit(1), 20);
  return text('bye');
});
server.registerTool('slow', { description: 'Waits.', inputSchema: { ms: z.number() }, annotations: { readOnlyHint: true } }, async ({ ms }, extra) => {
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    extra.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); });
  });
  return text(`waited ${ms}`);
});

server.registerTool('count', { description: 'Counts to three, reporting progress.', inputSchema: {}, annotations: { readOnlyHint: true } }, async (_args, extra) => {
  const token = extra._meta?.progressToken;
  for (let i = 1; i <= 3; i++) {
    if (token !== undefined) await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: i, total: 3, message: `step ${i}` } });
    await new Promise((r) => setTimeout(r, 10));
  }
  return text('counted');
});

server.registerResource('readme', 'fixture://readme', { description: 'The fixture readme.', mimeType: 'text/plain' }, (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/plain', text: 'Read me first.' }] }));
server.registerResource('note', new ResourceTemplate('fixture://notes/{id}', { list: undefined }), { description: 'One note by id.' }, (uri, { id }) => ({ contents: [{ uri: uri.href, text: `note ${String(id)}` }] }));
server.registerPrompt('greet', { description: 'Greets someone.', argsSchema: { who: z.string() } }, ({ who }) => ({ messages: [{ role: 'user', content: { type: 'text', text: `Say hello to ${who}.` } }] }));

if (process.env.FIXTURE_FAIL_START) {
  process.stderr.write('fixture: refusing to start\n');
  process.exit(3);
}
process.stderr.write('fixture ready\n');
await server.connect(new StdioServerTransport());
