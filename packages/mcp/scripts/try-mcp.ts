// Calls one of agento's MCP tools the way a desktop MCP client would: it starts
// `agento mcp serve-stdio` (which relays to a running `agento run`, or starts the agent itself).
//
//   node --env-file=.env packages/mcp/scripts/try-mcp.ts                 # list the tools
//   node --env-file=.env packages/mcp/scripts/try-mcp.ts chat '{"session_id":"t","message":"hi"}'
//
// AGENTO_HOME (or --home <dir> before the tool name) picks the instance.
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

const argv = process.argv.slice(2);
const home = argv[0] === '--home' ? (argv.splice(0, 2)[1] as string) : undefined;
const [tool, rawArgs] = argv;
const bin = fileURLToPath(new URL('../../cli/bin/agento.mjs', import.meta.url));
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;

const client = new Client({ name: 'try-mcp', version: '1.0.0' });
client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => console.error(`  … ${String(n.params.data)}`));
await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp', 'serve-stdio', ...(home ? ['--home', home] : [])], env, stderr: 'ignore' }));
try {
  if (!tool) {
    for (const t of (await client.listTools()).tools) console.log(`${t.name}(${Object.keys((t.inputSchema.properties ?? {}) as object).join(', ')})`);
  } else {
    const result = (await client.callTool({ name: tool, arguments: rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {} })) as { content: { text?: string }[]; isError?: boolean };
    console.log(result.content.map((c) => c.text ?? '').join('\n'));
    if (result.isError) process.exitCode = 1;
  }
} finally {
  await client.close();
}
